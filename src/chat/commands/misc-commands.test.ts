import { describe, it, expect, afterEach } from "vitest";
import { miscCommands, MISC_COMMAND_NAMES } from "./misc-commands.js";
import { COMMANDS } from "../../cli/constants/chat.constants.js";
import type { ChatSession } from "../types.js";
import type { ModelProvider } from "../../providers/model-provider.js";

const ctx = (command: string, mode: ChatSession["mode"] = "ask") => ({
  command,
  workspacePath: "/tmp/rei-misc-test-nonexistent",
  session: { messages: [], mode } as ChatSession,
  provider: {} as unknown as ModelProvider,
});

describe("miscCommands handler", () => {
  const savedTdd = process.env.REI_TDD_MODE;
  afterEach(() => {
    if (savedTdd === undefined) delete process.env.REI_TDD_MODE;
    else process.env.REI_TDD_MODE = savedTdd;
  });

  it("matches its commands but not others (behavior-preserving)", () => {
    expect(miscCommands.match("/help")).toBe(true);
    expect(miscCommands.match("/tdd")).toBe(true);
    expect(miscCommands.match("/reloadprompts")).toBe(true);
    expect(miscCommands.match("/mode agent")).toBe(true);
    expect(miscCommands.match("/mode")).toBe(false); // no arg → legacy fallback
    expect(miscCommands.match("/ask-document x q")).toBe(false);
  });

  it("matches every name in MISC_COMMAND_NAMES", () => {
    for (const name of MISC_COMMAND_NAMES) {
      expect(miscCommands.match(name), name).toBe(true);
    }
  });

  it("every MISC_COMMAND_NAMES entry is listed in COMMANDS (help + tab completion)", () => {
    // Same first-token rule as RESERVED_COMMAND_NAMES, so "/mode ask" counts as "/mode".
    const listed = new Set(COMMANDS.map((c) => c.command.split(/\s+/)[0]));
    const missing = MISC_COMMAND_NAMES.filter((name) => !listed.has(name));
    expect(missing).toEqual([]);
  });

  it("/help returns the command list", async () => {
    const r = await miscCommands.run(ctx("/help"));
    expect(r.success).toBe(true);
    expect(r.response).toContain("Available commands");
  });

  it("/tdd toggles REI_TDD_MODE", async () => {
    process.env.REI_TDD_MODE = "false";
    const r = await miscCommands.run(ctx("/tdd"));
    expect(process.env.REI_TDD_MODE).toBe("true");
    expect(r.response).toContain("activated");
  });

  describe("/env", () => {
    const keys = [
      "OLLAMA_MODEL",
      "OPENROUTER_API_KEY",
      "MODEL_PROVIDER",
      "REI_ALLOW_SENSITIVE_READS",
    ] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    afterEach(() => {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    it("lists REI variables grouped, with secrets masked", async () => {
      delete process.env.REI_ALLOW_SENSITIVE_READS;
      process.env.OLLAMA_MODEL = "qwen3.8-27b";
      process.env.OPENROUTER_API_KEY = "sk-or-v1-abcdefghijklmnop";
      process.env.MODEL_PROVIDER = "ollama";

      expect(miscCommands.match("/env")).toBe(true);
      const r = await miscCommands.run(ctx("/env"));
      expect(r.success).toBe(true);
      expect(r.response).toContain("Provider selection:");
      expect(r.response).toContain("ollama (OLLAMA_*):");
      expect(r.response).toContain("OPENROUTER_API_KEY=***REI-MASKED***");
      expect(r.response).not.toContain("sk-or-v1-abcdefghijklmnop");
    });
  });

  it("/mode rejects an invalid mode", async () => {
    const r = await miscCommands.run(ctx("/mode banana"));
    expect(r.success).toBe(false);
    expect(r.response).toContain("Unknown mode");
  });
});
