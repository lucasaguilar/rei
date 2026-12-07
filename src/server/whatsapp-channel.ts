/**
 * @fileoverview The WhatsApp channel — bridges the webhook (inbound) to the agent (turn) and the
 * Graph API (outbound). One channel instance per server. The customer policy (per-number sessions,
 * ask-only read tools, per-number serialization, the concurrency cap) lives in public-channel.ts;
 * this module keeps only what is Meta's:
 *
 *  - Slash-commands are refused with a WhatsApp reply (the check itself is public-channel's).
 *  - 24h window: Meta only allows free-form replies within 24h of the last inbound; after that it
 *    accepts the send and then fails it (131047, in a status webhook), so we skip the agent.
 *
 * Sending (and its 4096-char chunking) is whatsapp-send.ts's.
 *
 * @module rei/server/whatsapp-channel
 */
import type { Agent } from "../core/agent.js";
import type { WhatsAppInbound, WhatsAppStatus, WhatsAppWebhookDeps } from "./whatsapp-webhook.js";
import { waLog, waError, maskNumber, maskMessageId } from "./whatsapp-log.js";
import { createRateLimiter, turnsPerMinute } from "./whatsapp-limits.js";
import { createPublicChannel, isSlashCommand, type PublicChannel } from "./public-channel.js";
import { createWhatsAppReplica, type WhatsAppReplica } from "./whatsapp-replica.js";
import { createBackendApi } from "./backend-api.js";
import { sendWhatsAppText } from "./whatsapp-send.js";
import { createReplyWindow, REPLY_WINDOW_S } from "./whatsapp-window.js";
import type { OperatorDelivery, OperatorOutcome } from "./operator-delivery.js";

/**
 * Sends a reply and records it in the replica — only when it was delivered: the replica shows
 * what the customer received, and a failed send is already logged by sendWhatsAppText.
 */
async function replyAndRecord(
  replica: WhatsAppReplica,
  to: string,
  text: string,
  accessToken: string,
  phoneNumberId: string,
): Promise<void> {
  const sent = await sendWhatsAppText(to, text, accessToken, phoneNumberId);
  if (sent.ok && sent.id) await replica.recordReply(to, text, sent.id);
}

/**
 * Whether the inbound message is within Meta's 24h reply window.
 */
function withinReplyWindow(timestamp: string): boolean {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return true; // no timestamp = assume in window
  return Date.now() / 1000 - ts <= REPLY_WINDOW_S;
}

/**
 * Creates the WhatsApp channel. Returns the deps object to pass to `handleWhatsAppWebhook`.
 *
 * @param agent - the REI agent instance (shared with the OpenAI-compatible handler).
 * @param workspacePath - the workspace the agent operates in.
 * @param replica - mirrors the exchange into the conversation store; a no-op without REI_BACKEND_URL.
 */
export function createWhatsAppChannel(
  agent: Agent,
  workspacePath: string,
  replica: WhatsAppReplica = createWhatsAppReplica(createBackendApi()),
): WhatsAppWebhookDeps & OperatorDelivery {
  const channel = createPublicChannel(agent, workspacePath, "wa", "whatsapp");
  const perMinute = turnsPerMinute();
  const rateCheck = createRateLimiter(perMinute);
  const replyWindow = createReplyWindow(workspacePath);

  const handleInbound = async (msg: WhatsAppInbound): Promise<void> => {
    const from = msg.from;
    // Before every filter: whatever REI does with this message, it moved Meta's window, and an
    // operator's message is sent only inside it.
    replyWindow.record(from, msg.timestamp);

    // Before anything that costs: a flood from one number must not become a flood of turns.
    const rate = rateCheck(from);
    if (!rate.allowed) {
      waLog(`✗ ignored ${maskMessageId(msg.id)} from ${maskNumber(from)}: rate limit (${perMinute}/min)`);
      const accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? "";
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? "";
      if (rate.notify && accessToken && phoneNumberId) {
        await sendWhatsAppText(
          from,
          "You're sending messages too fast for me to answer — please wait a minute and try again.",
          accessToken,
          phoneNumberId,
        );
      }
      return;
    }

    // Everything past the rate limit runs in the number's queue: two first messages recorded at
    // once would each open a backend conversation, and an operator's takeover must be read when
    // this message's turn is due — not when it arrived, behind another turn.
    await channel.enqueue(from, () => handleAccepted(msg));
  };

  const handleAccepted = async (msg: WhatsAppInbound): Promise<void> => {
    const from = msg.from;
    // Before the filters: an image or a stale message still moved Meta's window, and the operator
    // must see it.
    const status = await replica.recordInbound(msg, msg.profileName);

    if (status === "human") {
      waLog(`✗ not answering ${maskMessageId(msg.id)} from ${maskNumber(from)}: an operator has this conversation`);
      // So the agent knows what was asked when the operator hands the conversation back. Text only:
      // an image has no body to note, and the operator sees it in the store anyway.
      if (msg.type === "text" && msg.body.trim()) await channel.note(from, { role: "user", content: msg.body });
      return;
    }

    // Non-text: acknowledge but don't run the agent.
    if (msg.type !== "text") {
      waLog(`✗ ignored ${maskMessageId(msg.id)}: ${msg.type} message (only text is supported)`);
      const accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? "";
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? "";
      if (accessToken && phoneNumberId) {
        await replyAndRecord(
          replica,
          from,
          "I can only process text messages for now. Please send a text message.",
          accessToken,
          phoneNumberId,
        );
      }
      return;
    }

    // Slash-commands: blocked. A phone user must not drive the agent's mode or run plans.
    if (isSlashCommand(msg.body)) {
      waLog(`✗ ignored ${maskMessageId(msg.id)}: slash command (blocked over WhatsApp)`);
      const accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? "";
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? "";
      if (accessToken && phoneNumberId) {
        await replyAndRecord(
          replica,
          from,
          "Slash commands are not available over WhatsApp. Just type your question.",
          accessToken,
          phoneNumberId,
        );
      }
      return;
    }

    // 24h window: if the message is stale, Meta will reject the reply. Skip the agent.
    if (!withinReplyWindow(msg.timestamp)) {
      waLog(`✗ ignored ${maskMessageId(msg.id)} from ${maskNumber(from)}: outside the 24h reply window`);
      return;
    }

    await runTurn(channel, replica, from, msg.body);
  };

  const onStatus = (status: WhatsAppStatus): void => {
    const who = maskNumber(status.recipientId);
    if (status.status === "failed") {
      const why = (status.errors ?? [])
        .map((e) => [e.code, e.title ?? e.message].filter(Boolean).join(" "))
        .join("; ");
      waError(`✗ delivery failed for ${who} (msg ${maskMessageId(status.id)}): ${why || "no reason given"}`);
      return;
    }
    waLog(`status ${status.status} for ${who} (msg ${maskMessageId(status.id)})`);
  };

  const deliverOperator: OperatorDelivery["deliverOperator"] = async (to, { content }) => {
    let outcome: OperatorOutcome = "send_failed";
    // In the number's queue: after the reply being written now, and before the next turn reads the
    // session.
    await channel.enqueue(to, async () => {
      // Meta would take it with a 200 and fail it later (131047), where nobody is waiting.
      if (!replyWindow.isOpen(to)) {
        waLog(`✗ operator message to ${maskNumber(to)} not sent: outside the 24h reply window`);
        outcome = "window_closed";
        return;
      }
      const accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? "";
      const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? "";
      if (!accessToken || !phoneNumberId) {
        waError("cannot send an operator message: WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID not set");
        return;
      }
      const sent = await sendWhatsAppText(to, content, accessToken, phoneNumberId);
      if (!sent.ok) return; // already logged, with Graph's answer
      // Only now: the agent must not believe the customer was told what never reached them.
      await channel.note(to, { role: "assistant", content });
      outcome = "delivered";
    });
    return outcome;
  };

  return { handleInbound, onStatus, deliverOperator };
}

/**
 * Runs one agent turn for a WhatsApp message on the number's session, and sends the reply via the
 * Graph API.
 */
async function runTurn(
  channel: PublicChannel,
  replica: WhatsAppReplica,
  from: string,
  prompt: string,
): Promise<void> {
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN ?? "";
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID ?? "";
  const who = maskNumber(from);
  const started = Date.now();
  waLog(`⟳ turn for ${who} started`);

  let response = "";
  try {
    response = await channel.turn(from, prompt);
  } catch (err) {
    // The 200 already went to Meta, so nobody else will report this: without the log it vanishes,
    // and without the reply the sender waits for an answer that is never coming.
    waError(`✗ turn for ${who} failed: ${err instanceof Error ? err.message : String(err)}`);
    if (accessToken && phoneNumberId) {
      await replyAndRecord(
        replica,
        from,
        "Sorry, something went wrong on my side — please try again.",
        accessToken,
        phoneNumberId,
      );
    }
    return;
  }
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  waLog(`✓ turn for ${who} done in ${seconds}s → reply ${response.trim().length} chars`);

  // Send the reply.
  if (!accessToken || !phoneNumberId) {
    waError("cannot reply: WHATSAPP_ACCESS_TOKEN or WHATSAPP_PHONE_NUMBER_ID not set");
    return;
  }
  await replyAndRecord(replica, from, response.trim() || "(no response)", accessToken, phoneNumberId);
}
