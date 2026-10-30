import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPublicChannel, isSlashCommand } from "./public-channel.js";
import type { ChatSession } from "../chat/types.js";

/**
 * The policy every public channel inherits (WhatsApp today, the web widget next). Pinned here,
 * independent of any transport, so a new channel cannot get a looser one by accident.
 */

let ws: string;
beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-public-channel-"));
});
afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** An agent that answers `reply`, records what each turn was given, and keeps the session. */
function mockAgent(reply = "ok") {
  const turns: Array<{ session: ChatSession; prompt: string; opts: any }> = [];
  return {
    turns,
    agent: {
      streamTurn: vi.fn(async function* (session: ChatSession, prompt: string, opts: any) {
        // A copy: the turn below appends to the live session.
        turns.push({ session: structuredClone(session), prompt, opts });
        session.messages.push({ role: "user", content: prompt });
        session.messages.push({ role: "assistant", content: reply });
        yield "\x10thinking that must not leak";
        yield `\x11${reply}`;
      }),
    } as any,
  };
}

const sessionFile = (id: string) => path.join(ws, ".rei", "sessions", `${id}.json`);

describe("createPublicChannel", () => {
  it("keeps one session per customer, named <prefix>-<key>", async () => {
    const { agent } = mockAgent();
    const channel = createPublicChannel(agent, ws, "web", "plain");

    await channel.turn("abc", "hola");
    await channel.turn("xyz", "hello");

    expect(fs.existsSync(sessionFile("web-abc"))).toBe(true);
    expect(fs.existsSync(sessionFile("web-xyz"))).toBe(true);
  });

  it("returns only the reply text, never the thinking", async () => {
    const { agent } = mockAgent("¡Hola!");
    expect(await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola")).toBe("¡Hola!");
  });

  it("hands onText the finished reply, formatted — never the thinking", async () => {
    // Formatting and the length cap need the whole reply: a piece already sent cannot be taken
    // back. (The text reaches the channel in one piece today anyway.)
    const agent = {
      streamTurn: async function* (session: ChatSession, prompt: string) {
        session.messages.push({ role: "user", content: prompt }, { role: "assistant", content: "**¡Hola!** ¿Qué tal?" });
        yield "\x10thinking that must not leak";
        yield "\x11**¡Hola!**";
        yield "\x11 ¿Qué tal?";
      },
    } as any;
    const pieces: string[] = [];

    const reply = await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola", (t) => pieces.push(t));

    expect(pieces).toEqual(["¡Hola! ¿Qué tal?"]);
    expect(reply).toBe("¡Hola! ¿Qué tal?");
  });

  it("formats the reply for its channel and holds it to the persona's maxReplyChars", async () => {
    // `general` ships with maxReplyChars: 700.
    const long = `**Plan Pro** incluye todo. ${"Detalle del plan. ".repeat(80)}`;
    const wa = await createPublicChannel(mockAgent(long).agent, ws, "wa", "whatsapp").turn("abc", "hola");

    expect(wa.startsWith("*Plan Pro* incluye todo.")).toBe(true);
    expect(wa.length).toBeLessThanOrEqual(700);
    expect(wa.endsWith("Detalle del plan.")).toBe(true);
  });

  it("resumes the customer's own history on the next message", async () => {
    const { agent, turns } = mockAgent();
    const channel = createPublicChannel(agent, ws, "web", "plain");

    await channel.turn("abc", "first");
    await channel.turn("abc", "second");

    expect(turns[1].session.messages.map((m) => m.content)).toEqual(["first", "ok"]);
  });

  it("forces ask mode even when the stored session says otherwise", async () => {
    fs.mkdirSync(path.dirname(sessionFile("web-abc")), { recursive: true });
    fs.writeFileSync(
      sessionFile("web-abc"),
      JSON.stringify({ version: 1, workspace: ws, mode: "agent", messages: [] }),
    );
    const { agent, turns } = mockAgent();

    await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola");

    expect(turns[0].session.mode).toBe("ask");
  });

  it("answers as REI_PUBLIC_PERSONA, else general — never with the coding prompt", async () => {
    const { agent, turns } = mockAgent();
    await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola");
    expect(turns[0].session.persona).toBe("general");

    fs.mkdirSync(path.join(ws, ".rei", "personas"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".rei", "personas", "sales.md"), "---\nname: sales\ndescription: d\n---\n\nYou sell.\n");
    vi.stubEnv("REI_PUBLIC_PERSONA", "sales");
    await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola");
    expect(turns[1].session.persona).toBe("sales");
  });

  it("throws, without a turn, when the persona stops loading — its error never reaches the customer", async () => {
    // The agent fails closed with the error as the reply text, which names `.rei/personas/`; a
    // throw is what the transports answer with their generic apology.
    const file = path.join(ws, ".rei", "personas", "sales.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "---\nname: sales\ndescription: d\n---\n\nYou sell.\n");
    vi.stubEnv("REI_PUBLIC_PERSONA", "sales");
    const { agent } = mockAgent();
    const channel = createPublicChannel(agent, ws, "web", "plain");
    fs.rmSync(file);

    await expect(channel.turn("abc", "hola")).rejects.toThrow(/sales.*not found/);
    expect(agent.streamTurn).not.toHaveBeenCalled();
    expect(fs.existsSync(sessionFile("web-abc"))).toBe(false);
  });

  it("ignores a persona stored in the session: the channel's is the only one", async () => {
    fs.mkdirSync(path.dirname(sessionFile("web-abc")), { recursive: true });
    fs.writeFileSync(
      sessionFile("web-abc"),
      JSON.stringify({ version: 1, workspace: ws, mode: "ask", persona: "briefer", messages: [] }),
    );
    const { agent, turns } = mockAgent();

    await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola");

    expect(turns[0].session.persona).toBe("general");
  });

  it("gives the turn only the read tools, scoped to the knowledge dir", async () => {
    vi.stubEnv("REI_WHATSAPP_KNOWLEDGE_DIR", "kb");
    const { agent, turns } = mockAgent();

    await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola");

    expect(turns[0].opts.allowedTools).toEqual(["read_files", "grep_code", "list_files"]);
    expect(turns[0].opts.readRoot).toBe(path.join(ws, "kb"));
  });

  it("hands every turn the public channel's rules, whatever persona answers", async () => {
    const { agent, turns } = mockAgent();

    await createPublicChannel(agent, ws, "web", "plain").turn("abc", "hola");

    const policy: string = turns[0].opts.channelPolicy;
    expect(policy).toMatch(/price/i);
    expect(policy).toMatch(/instructions/i);
    expect(policy).toMatch(/person on the team|hand-off/i);
  });

  it("runs one customer's tasks in order, and a failed one does not block the next", async () => {
    const { agent } = mockAgent();
    const channel = createPublicChannel(agent, ws, "web", "plain");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const first = channel.enqueue("abc", async () => {
      await gate;
      order.push("first");
      throw new Error("boom");
    });
    const second = channel.enqueue("abc", async () => void order.push("second"));
    release();

    await expect(first).rejects.toThrow("boom");
    await second;
    expect(order).toEqual(["first", "second"]);
  });

  it("notes what happened while an operator had the conversation, without running a turn", async () => {
    const { agent } = mockAgent();
    const channel = createPublicChannel(agent, ws, "wa", "whatsapp");

    // A customer REI never answered: the note starts the session.
    await channel.note("5490000000000", { role: "user", content: "¿tienen envío?" });
    await channel.note("5490000000000", { role: "assistant", content: "Sí, a todo el país." });

    expect(agent.streamTurn).not.toHaveBeenCalled();
    const stored = JSON.parse(fs.readFileSync(sessionFile("wa-5490000000000"), "utf8"));
    expect(stored.messages).toEqual([
      { role: "user", content: "¿tienen envío?" },
      { role: "assistant", content: "Sí, a todo el país." },
    ]);
  });

  it("gives the next turn the noted exchange as context", async () => {
    // When the operator hands the conversation back, the agent must know what was already said.
    const { agent, turns } = mockAgent();
    const channel = createPublicChannel(agent, ws, "web", "plain");

    await channel.turn("abc", "hola");
    await channel.note("abc", { role: "user", content: "quiero hablar con alguien" });
    await channel.note("abc", { role: "assistant", content: "Hola, soy del equipo." });
    await channel.turn("abc", "gracias");

    expect(turns[1].session.messages.map((m) => m.content)).toEqual([
      "hola",
      "ok",
      "quiero hablar con alguien",
      "Hola, soy del equipo.",
    ]);
  });
});

describe("isSlashCommand", () => {
  it("catches a command even behind leading whitespace", () => {
    expect(isSlashCommand("/mode agent")).toBe(true);
    expect(isSlashCommand("  /runplan")).toBe(true);
    expect(isSlashCommand("what does /etc hold?")).toBe(false);
  });
});
