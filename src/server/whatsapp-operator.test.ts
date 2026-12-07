import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createWhatsAppChannel } from "./whatsapp-channel.js";
import { createReplyWindow } from "./whatsapp-window.js";
import type { WhatsAppReplica } from "./whatsapp-replica.js";

/**
 * An operator's message over WhatsApp: sent only inside Meta's 24h window (outside it, Meta takes
 * it and fails it later, silently), and kept in the number's session only once Meta took it — the
 * agent must not believe the customer was told something they never received.
 */

const NUMBER = "5491100000000";
const PHONE_NUMBER_ID = "1000000000000001";

const replica = (): WhatsAppReplica => ({ recordInbound: vi.fn(async () => "human" as const), recordReply: vi.fn(async () => {}) });
const agent = () => ({ streamTurn: vi.fn() }) as any;

function mockGraph(status = 200) {
  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(init!.body as string).text.body);
      return status === 200
        ? new Response(JSON.stringify({ messages: [{ id: "wamid.op" }] }), { status })
        : new Response(JSON.stringify({ error: { code: 1 } }), { status });
    }),
  );
  return sent;
}

const session = () => {
  const file = path.join(ws, ".rei", "sessions", `wa-${NUMBER}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).messages : [];
};

let ws: string;
beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-wa-operator-"));
  vi.stubEnv("WHATSAPP_ACCESS_TOKEN", "test-access-token");
  vi.stubEnv("WHATSAPP_PHONE_NUMBER_ID", PHONE_NUMBER_ID);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WhatsApp channel → operator message", () => {
  it("sends it inside the window and keeps it in the session, without running a turn", async () => {
    const sent = mockGraph();
    createReplyWindow(ws).record(NUMBER, String(Math.floor(Date.now() / 1000) - 60));
    const a = agent();

    const outcome = await createWhatsAppChannel(a, ws, replica()).deliverOperator(NUMBER, {
      content: "Hola, soy Martín del equipo",
      operatorName: "Martín",
    });

    expect(outcome).toBe("delivered");
    expect(sent).toEqual(["Hola, soy Martín del equipo"]);
    expect(session()).toEqual([{ role: "assistant", content: "Hola, soy Martín del equipo" }]);
    expect(a.streamTurn).not.toHaveBeenCalled();
  });

  it("refuses it outside the window, before Meta can take it and fail it silently", async () => {
    const sent = mockGraph();

    const outcome = await createWhatsAppChannel(agent(), ws, replica()).deliverOperator(NUMBER, { content: "hola" });

    expect(outcome).toBe("window_closed");
    expect(sent).toEqual([]);
    expect(session()).toEqual([]);
  });

  it("reports a send Meta refused, and keeps nothing the customer did not get", async () => {
    mockGraph(500);
    createReplyWindow(ws).record(NUMBER, String(Math.floor(Date.now() / 1000) - 60));

    const outcome = await createWhatsAppChannel(agent(), ws, replica()).deliverOperator(NUMBER, { content: "hola" });

    expect(outcome).toBe("send_failed");
    expect(session()).toEqual([]);
  });
});
