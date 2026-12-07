import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as http from "node:http";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createOperatorWebhook, isOperatorRequest } from "./operator-webhook.js";
import type { OperatorDelivery, OperatorMessage, OperatorOutcome } from "./operator-delivery.js";

/**
 * The route the conversation store calls when an operator writes from its dashboard. It is reached
 * from the internet with no bearer token, so it is gated by an HMAC over the raw body (the store's
 * WEBHOOK_SECRET = REI_OPERATOR_WEBHOOK_SECRET), a timestamp at most 5 minutes off — a captured
 * request cannot be replayed later — and the message id, so a retry is delivered once.
 */

const SECRET = "test-operator-secret-0000";
const ENV = { REI_OPERATOR_WEBHOOK_SECRET: SECRET };
const NUMBER = "5490000000000";
const SESSION = "3f2b9c1e-0000-4000-8000-000000000001";

function fakeDelivery(outcomes: OperatorOutcome[] = ["delivered"]) {
  const calls: Array<{ key: string; message: OperatorMessage }> = [];
  const delivery: OperatorDelivery = {
    deliverOperator: async (key, message) => {
      calls.push({ key, message });
      return outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
    },
  };
  return { delivery, calls };
}

let server: http.Server;
let base: string;
let whatsapp: ReturnType<typeof fakeDelivery>;
let web: ReturnType<typeof fakeDelivery>;

function listen(wa = fakeDelivery(), w = fakeDelivery()) {
  whatsapp = wa;
  web = w;
  const handle = createOperatorWebhook({ whatsapp: wa.delivery, web: w.delivery });
  server = http.createServer((req, res) => void handle(req, res, ENV));
  return new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    }),
  );
}

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await listen();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const payload = (overrides: Record<string, unknown> = {}) => ({
  event: "message.operator",
  message_id: "00000000-0000-4000-8000-000000000001",
  conversation_id: "00000000-0000-4000-8000-000000000002",
  channel: "whatsapp",
  wa_id: NUMBER,
  content: "Hola, soy Martín del equipo",
  operator_name: "Martín",
  timestamp: new Date().toISOString(),
  ...overrides,
});

/** Signed the way the store signs: HMAC-SHA256 of the exact bytes it sends. */
function post(body: unknown, { secret = SECRET, signature }: { secret?: string; signature?: string } = {}) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const sig = signature ?? `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
  return fetch(`${base}/channels/operator`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-REI-Signature": sig },
    body: raw,
  });
}

describe("isOperatorRequest", () => {
  it("is off without REI_OPERATOR_WEBHOOK_SECRET, so the route does not exist", () => {
    expect(isOperatorRequest("/channels/operator", {})).toBe(false);
    expect(isOperatorRequest("/channels/operator", ENV)).toBe(true);
    expect(isOperatorRequest("/channels/operator?x=1", ENV)).toBe(true);
    expect(isOperatorRequest("/channels/web/message", ENV)).toBe(false);
  });
});

describe("createOperatorWebhook", () => {
  it("delivers a WhatsApp message to the number, with the operator's name", async () => {
    const res = await post(payload());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ delivered: true });
    expect(whatsapp.calls).toEqual([
      { key: NUMBER, message: { content: "Hola, soy Martín del equipo", operatorName: "Martín" } },
    ]);
    expect(web.calls).toEqual([]);
  });

  it("delivers a web message to the widget session its contact key names", async () => {
    const res = await post(payload({ channel: "web", wa_id: `web_${SESSION}`, operator_name: undefined }));

    expect(res.status).toBe(200);
    expect(web.calls).toEqual([{ key: SESSION, message: { content: "Hola, soy Martín del equipo" } }]);
  });

  it("answers each outcome the way the dashboard tells them apart", async () => {
    server.close();
    await listen(fakeDelivery(["window_closed", "send_failed"]), fakeDelivery(["visitor_offline"]));

    const closed = await post(payload({ message_id: "m-1" }));
    expect(closed.status).toBe(409);
    expect(await closed.json()).toEqual({ reason: "whatsapp_window_closed" });

    const failed = await post(payload({ message_id: "m-2" }));
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ reason: "send_failed" });

    const offline = await post(payload({ message_id: "m-3", channel: "web", wa_id: `web_${SESSION}` }));
    expect(offline.status).toBe(200);
    expect(await offline.json()).toEqual({ delivered: false, reason: "visitor_offline" });
  });

  it("refuses a wrong, missing or other-secret signature, without delivering", async () => {
    expect((await post(payload(), { signature: "sha256=00" })).status).toBe(401);
    expect((await post(payload(), { signature: "" })).status).toBe(401);
    expect((await post(payload(), { secret: "another-secret" })).status).toBe(401);
    expect(whatsapp.calls).toEqual([]);
  });

  it("refuses a request signed more than 5 minutes ago: a captured one cannot be replayed", async () => {
    const old = new Date(Date.now() - 6 * 60_000).toISOString();
    expect((await post(payload({ timestamp: old }))).status).toBe(401);
    expect((await post(payload({ timestamp: "yesterday" }))).status).toBe(401);
    expect(whatsapp.calls).toEqual([]);
  });

  it("acknowledges the store's other events without acting on them", async () => {
    const res = await post(payload({ event: "conversation.human" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ignored: true });
    expect(whatsapp.calls).toEqual([]);
  });

  it("delivers a message id once: a retry, even a concurrent one, gets the first answer", async () => {
    const [a, b] = await Promise.all([post(payload()), post(payload())]);
    const c = await post(payload());

    for (const res of [a, b, c]) expect(await res.json()).toEqual({ delivered: true });
    expect(whatsapp.calls).toHaveLength(1);
  });

  it("lets a failed send be retried with the same message id", async () => {
    server.close();
    await listen(fakeDelivery(["send_failed", "delivered"]));

    expect((await post(payload())).status).toBe(502);
    expect((await post(payload())).status).toBe(200);
    expect(whatsapp.calls).toHaveLength(2);
  });

  it("refuses a body it cannot deliver: unknown channel, a contact key of the other channel, no text", async () => {
    expect((await post(payload({ channel: "sms" }))).status).toBe(400);
    expect((await post(payload({ channel: "web", wa_id: NUMBER }))).status).toBe(400);
    expect((await post(payload({ channel: "whatsapp", wa_id: `web_${SESSION}` }))).status).toBe(400);
    expect((await post(payload({ channel: "web", wa_id: "web_../../x" }))).status).toBe(400);
    expect((await post(payload({ content: "  " }))).status).toBe(400);
    expect((await post(payload({ message_id: undefined }))).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    expect(whatsapp.calls).toEqual([]);
    expect(web.calls).toEqual([]);
  });

  it("answers anything but a POST with 405", async () => {
    expect((await fetch(`${base}/channels/operator`)).status).toBe(405);
  });
});
