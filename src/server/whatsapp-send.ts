/**
 * @fileoverview Sending text through the WhatsApp Graph API — the agent's replies and, next, an
 * operator's messages. Returns what happened instead of a bare null, so a caller that must report
 * it (the operator's dashboard) can tell "Meta took it" from "Meta refused it, and why".
 *
 * "Took it" is all a send can say: Meta answers 200 and reports a delivery failure later, in a
 * status webhook — e.g. 131047, a free-form message outside the 24h window. Whoever must not send
 * outside the window has to check it before calling here.
 *
 * @module rei/server/whatsapp-send
 */
import { waLog, waError, maskNumber, maskMessageId } from "./whatsapp-log.js";

/** WhatsApp Graph API text message limit. */
const MAX_MESSAGE_CHARS = 4096;

/** The Graph API base URL (version pinned; bump when Meta deprecates). */
const GRAPH_BASE = "https://graph.facebook.com/v25.0";

export type SendResult =
  /** `id` is the first piece's — the one the replica stores. Null if Meta's answer carried none. */
  | { ok: true; id: string | null }
  /** `code` is Graph's error code (e.g. 131030, recipient not allowed), when its body had one. */
  | { ok: false; status: number; code?: number };

/**
 * Splits text into chunks of at most `max` characters, breaking on newlines when possible to
 * avoid splitting a word mid-character.
 */
function chunkText(text: string, max: number = MAX_MESSAGE_CHARS): string[] {
  if (text.length <= max) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > max) {
    // Prefer a newline within the window; fall back to a hard cut.
    let cut = remaining.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max; // no good newline — hard cut
    chunks.push(remaining.slice(0, cut));
    remaining = remaining.slice(cut);
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

/**
 * The number to SEND to, for a sender's wa_id. Argentine mobiles arrive as 549 + area + number,
 * but Meta's allowed-recipient list holds the same phone as 54 + area + number, so replying to
 * the wa_id fails with 131030 "Recipient phone number not in allowed list" — while Meta's own
 * test messages, sent to the listed form, arrive fine. Only the send uses this: sessions and the
 * allowlist stay keyed by the wa_id exactly as Meta delivered it.
 */
export function toGraphRecipient(waId: string): string {
  const ar = /^549(\d{10})$/.exec(waId);
  return ar ? `54${ar[1]}` : waId;
}

/** Sends one piece of at most MAX_MESSAGE_CHARS. */
async function sendPiece(to: string, body: string, accessToken: string, phoneNumberId: string): Promise<SendResult> {
  const res = await fetch(`${GRAPH_BASE}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: toGraphRecipient(to),
      type: "text",
      text: { body },
    }),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => "");
    waError(`Graph API ${res.status} sending to ${maskNumber(to)}: ${errBody.slice(0, 200)}`);
    const code = graphErrorCode(errBody);
    return code === undefined ? { ok: false, status: res.status } : { ok: false, status: res.status, code };
  }
  const json = (await res.json()) as { messages?: Array<{ id: string }> };
  const id = json.messages?.[0]?.id ?? null;
  waLog(`→ sent ${maskMessageId(id)} to ${maskNumber(to)}`);
  return { ok: true, id };
}

function graphErrorCode(body: string): number | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } }).error?.code;
    return typeof code === "number" ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Sends a (possibly long) text, chunking at the Graph API limit. Stops at the first refused piece:
 * the rest would reach the customer without their beginning.
 */
export async function sendWhatsAppText(
  to: string,
  text: string,
  accessToken: string,
  phoneNumberId: string,
): Promise<SendResult> {
  let first: SendResult | undefined;
  for (const chunk of chunkText(text)) {
    const result = await sendPiece(to, chunk, accessToken, phoneNumberId);
    if (!result.ok) return result;
    first ??= result;
  }
  return first ?? { ok: true, id: null };
}
