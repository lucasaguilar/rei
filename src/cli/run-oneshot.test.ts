import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent } from "../core/agent.js";
import type { ChatSession } from "../chat/types.js";
import { runOneShot, type OneShotOptions } from "./run-oneshot.js";

/**
 * The one-shot is what scripts call, and a script has two signals: stdout and the exit code. Both
 * used to lie — a failed run exited 0, and an agent turn that edited files printed nothing.
 */
const REPO = path.resolve(import.meta.dirname, "../..");

let ws: string;
let stdout: string;
let stderr: string;
let seen: ChatSession | undefined;

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-oneshot-"));
  stdout = "";
  stderr = "";
  seen = undefined;
  process.exitCode = undefined;
  vi.stubEnv("REI_PERSONA", "");
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((stdout += s), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((stderr += s), true));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined; // or the test runner itself would exit 1
  fs.rmSync(ws, { recursive: true, force: true });
});

/** An agent that streams `chunks`, then records `final` the way streamTurn does: before its tail. */
function fakeAgent(chunks: string[], final = "", tail: string[] = []): Agent {
  return {
    async *streamTurn(session: ChatSession) {
      seen = session;
      session.messages.push({ role: "user", content: "task" });
      yield* chunks;
      session.messages.push({ role: "assistant", content: final });
      yield* tail;
    },
    getLastTurnUsage: () => undefined,
  } as unknown as Agent;
}

const run = (agent: Agent, options: OneShotOptions = {}) =>
  runOneShot(agent, ws, "planning", "task", options);

describe("one-shot output and exit code", () => {
  it("prints only the text after the last tool call, and succeeds", async () => {
    await run(fakeAgent(["\x11Let me look…", "🔍 Reading: a.ts", "\x11The ", "\x11answer"], "The answer"));
    expect(stdout).toBe("The answer\n");
    expect(process.exitCode).toBeUndefined();
  });

  it("keeps the answer when notices follow it (an agent turn that applied edits)", async () => {
    await run(fakeAgent(["🛠️ Editing: a.ts", "\x11Fixed a.ts"], "Fixed a.ts", ["Applied 1 edit", "diff…"]));
    expect(stdout).toBe("Fixed a.ts\n");
    expect(process.exitCode).toBeUndefined();
  });

  it("fails, and says so on stderr, when the turn produced no answer", async () => {
    await run(fakeAgent(["\x11Let me look…", "🔍 Reading: a.ts"]));
    expect(stdout).toBe("");
    expect(stderr).toMatch(/no answer/i);
    expect(process.exitCode).toBe(1);
  });
});

describe("the process exit code", () => {
  it("is 1 when the one-shot refuses to run", () => {
    const r = spawnSync(
      path.join(REPO, "node_modules/.bin/tsx"),
      [path.join(REPO, "src/main.ts"), "ask", "hi", "--persona", "nope", "--workspace", ws],
      { cwd: ws, encoding: "utf8", env: { ...process.env, MODEL_PROVIDER: "mock", REI_WORKSPACE_PATH: ws }, timeout: 30_000 },
    );
    expect(r.stderr).toMatch(/nope/);
    expect(r.status).toBe(1);
  }, 35_000);
});
