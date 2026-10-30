import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { sendWhatsAppText, toGraphRecipient } from "./whatsapp-send.js";

/**
 * The Graph API send, as a result the caller can act on: an operator's message needs to know
 * whether Meta took it and, if not, why — a bare null (what the reply path got) says neither.
 * Chunking and the reply path through the channel are covered in whatsapp-channel.test.ts.
 */

const TO = "5491100000000";
const PHONE_NUMBER_ID = "1000000000000001";

function mockGraph(responses: Array<() => Response>) {
  const bodies: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(init!.body as string).text.body);
      return responses[Math.min(bodies.length - 1, responses.length - 1)]();
    }),
  );
  return bodies;
}

const accepted = (id: string) => () => new Response(JSON.stringify({ messages: [{ id }] }), { status: 200 });
const graphError = (status: number, code: number) => () =>
  new Response(JSON.stringify({ error: { code, message: "nope" } }), { status });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("sendWhatsAppText", () => {
  it("returns Meta's id for the first piece when it took the message", async () => {
    mockGraph([accepted("wamid.first"), accepted("wamid.second")]);

    const result = await sendWhatsAppText(TO, "x".repeat(5000), "token", PHONE_NUMBER_ID);

    expect(result).toEqual({ ok: true, id: "wamid.first" });
  });

  it("returns the HTTP status and Graph's error code when Meta refused it", async () => {
    mockGraph([graphError(400, 131030)]);

    const result = await sendWhatsAppText(TO, "hola", "token", PHONE_NUMBER_ID);

    expect(result).toEqual({ ok: false, status: 400, code: 131030 });
  });

  it("stops at the first refused piece: the rest would arrive without their start", async () => {
    const bodies = mockGraph([graphError(500, 1)]);

    await sendWhatsAppText(TO, "x".repeat(5000), "token", PHONE_NUMBER_ID);

    expect(bodies).toHaveLength(1);
  });

  it("survives an error body that is not JSON", async () => {
    mockGraph([() => new Response("Bad Gateway", { status: 502 })]);

    expect(await sendWhatsAppText(TO, "hola", "token", PHONE_NUMBER_ID)).toEqual({ ok: false, status: 502 });
  });
});

describe("toGraphRecipient", () => {
  it("sends Argentine mobiles to the 54 form Meta's allowed list holds", () => {
    expect(toGraphRecipient("5491100000000")).toBe("541100000000");
    expect(toGraphRecipient("15550000000")).toBe("15550000000");
  });
});
