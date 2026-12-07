/**
 * @fileoverview `POST /channels/operator` — where the conversation store tells REI that an operator
 * wrote to a customer from its dashboard. The store has already saved the message; REI delivers it
 * through the customer's channel (operator-delivery.ts) and answers how it went, which the store
 * shows to the operator.
 *
 * The store is a server, not a browser, and holds no bearer token of REI's, so the route is gated
 * by what the store signs:
 *
 *  - **Signature** — `X-REI-Signature: sha256=<hex>`, HMAC-SHA256 of the RAW body with
 *    `REI_OPERATOR_WEBHOOK_SECRET` (the store's WEBHOOK_SECRET). Without the secret the route does
 *    not exist.
 *  - **Timestamp** — at most 5 minutes off, so a captured request cannot be replayed later.
 *  - **Message id** — a retry of the same message is delivered once and gets the first answer.
 *    A `send_failed` is forgotten, so the store can retry it.
 *
 * The store sends its other events to the same URL; they are acknowledged and ignored.
 *
 * @module rei/server/operator-webhook
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeRoutePath } from "./health.js";
import { maskNumber } from "./whatsapp-log.js";
import { maskSession } from "./web-channel.js";
import type { OperatorDelivery, OperatorOutcome } from "./operator-delivery.js";

type Env = Record<string, string | undefined>;

export const OPERATOR_PATH = "/channels/operator";

const MAX_BODY_BYTES = 64 * 1024;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
/** Longer than the skew window: past it, a repeat is refused by its timestamp anyway. */
const SEEN_TTL_MS = 10 * 60_000;
const MAX_NAME_CHARS = 60;
const WHATSAPP_KEY = /^\d{6,20}$/;
/** The store's contact key for a widget visitor: `web_` + the widget's session id. */
const WEB_KEY = /^web_([A-Za-z0-9_-]{1,64})$/;

/** Whether this request is for the route — never, unless the secret is configured. */
export function isOperatorRequest(url: string | undefined, env: Env = process.env): boolean {
  return !!env.REI_OPERATOR_WEBHOOK_SECRET?.trim() && normalizeRoutePath(url) === OPERATOR_PATH;
}

/** The startup banner's line, or null when the route is off. */
export function describeOperatorRoute(env: Env = process.env): string | null {
  return env.REI_OPERATOR_WEBHOOK_SECRET?.trim() ? `Operator messages: POST ${OPERATOR_PATH} (signed)` : null;
}

export interface OperatorRoutes {
  whatsapp: OperatorDelivery;
  web: OperatorDelivery;
}

interface Answer {
  status: number;
  body: unknown;
}

const ANSWERS: Record<OperatorOutcome, Answer> = {
  delivered: { status: 200, body: { delivered: true } },
  visitor_offline: { status: 200, body: { delivered: false, reason: "visitor_offline" } },
  window_closed: { status: 409, body: { reason: "whatsapp_window_closed" } },
  send_failed: { status: 502, body: { reason: "send_failed" } },
};

export function createOperatorWebhook(routes: OperatorRoutes) {
  // message_id → the answer, shared by a concurrent retry while the first is still delivering.
  const seen = new Map<string, { answer: Promise<Answer>; expires: number }>();

  return async function handleOperatorRequest(req: IncomingMessage, res: ServerResponse, env: Env = process.env) {
    if (req.method !== "POST") return send(res, 405, { error: { message: `Use POST ${OPERATOR_PATH}.` } });

    const raw = await readRawBody(req);
    if (raw === null) return send(res, 413, { error: { message: "Body too large." } });

    const sent = req.headers["x-rei-signature"];
    const secret = env.REI_OPERATOR_WEBHOOK_SECRET?.trim() ?? "";
    if (typeof sent !== "string" || !verifySignature(raw, sent, secret)) {
      opError("✗ refused: invalid signature — check REI_OPERATOR_WEBHOOK_SECRET against the store's WEBHOOK_SECRET");
      return send(res, 401, { error: { message: "Invalid signature." } });
    }

    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: { message: "Body must be JSON." } });
    }

    const signedAt = Date.parse(body?.timestamp);
    if (!Number.isFinite(signedAt) || Math.abs(Date.now() - signedAt) > MAX_CLOCK_SKEW_MS) {
      opError("✗ refused: timestamp missing or more than 5 minutes off");
      return send(res, 401, { error: { message: "Stale or missing timestamp." } });
    }

    if (body.event !== "message.operator") return send(res, 200, { ignored: true });

    const parsed = parse(body);
    if (typeof parsed === "string") return send(res, 400, { error: { message: parsed } });
    const { messageId, route, key, who, content, operatorName } = parsed;

    const now = Date.now();
    for (const [id, entry] of seen) if (entry.expires < now) seen.delete(id);
    let entry = seen.get(messageId);
    if (!entry) {
      const answer = routes[route]
        .deliverOperator(key, { content, ...(operatorName ? { operatorName } : {}) })
        .catch((err): OperatorOutcome => {
          opError(`✗ delivery to ${who} threw: ${err instanceof Error ? err.message : String(err)}`);
          return "send_failed";
        })
        .then((outcome) => {
          opLog(`${outcome === "delivered" ? "✓" : "✗"} ${route} message to ${who}: ${outcome}`);
          // Not kept: the store may retry a failed send with the same id.
          if (outcome === "send_failed") seen.delete(messageId);
          return ANSWERS[outcome];
        });
      entry = { answer, expires: now + SEEN_TTL_MS };
      seen.set(messageId, entry);
    }
    const { status, body: answerBody } = await entry.answer;
    send(res, status, answerBody);
  };
}

interface Parsed {
  messageId: string;
  route: keyof OperatorRoutes;
  /** The channel's own key: the number, or the widget's session id. */
  key: string;
  /** Masked, for the log. */
  who: string;
  content: string;
  operatorName?: string;
}

/** The fields the delivery needs, or why the body cannot be delivered. */
function parse(body: any): Parsed | string {
  const messageId = body.message_id;
  if (typeof messageId !== "string" || !messageId || messageId.length > 128) return "message_id is required.";
  const content = typeof body.content === "string" ? body.content.trim() : "";
  if (!content) return "content is required.";
  const name = typeof body.operator_name === "string" ? body.operator_name.trim().slice(0, MAX_NAME_CHARS) : "";
  const operatorName = name || undefined;
  const waId = typeof body.wa_id === "string" ? body.wa_id : "";

  if (body.channel === "whatsapp") {
    if (!WHATSAPP_KEY.test(waId)) return "wa_id must be the customer's WhatsApp number.";
    return { messageId, route: "whatsapp", key: waId, who: maskNumber(waId), content, operatorName };
  }
  if (body.channel === "web") {
    const session = WEB_KEY.exec(waId)?.[1];
    if (!session) return "wa_id must be web_<session_id> for the web channel.";
    return { messageId, route: "web", key: session, who: maskSession(session), content, operatorName };
  }
  return "channel must be whatsapp or web.";
}

function verifySignature(raw: string, sent: string, secret: string): boolean {
  if (!secret) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`);
  const got = Buffer.from(sent);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

/** The body as text, or null past MAX_BODY_BYTES (read before the signature can be checked). */
function readRawBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY_BYTES) chunks.push(c);
    });
    req.on("end", () => resolve(size > MAX_BODY_BYTES ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function opLog(line: string): void {
  console.log(`[operator] ${line}`);
}

function opError(line: string): void {
  console.error(`[operator] ${line}`);
}
