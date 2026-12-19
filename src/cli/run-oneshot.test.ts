import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, TurnOutcomeSummary } from "../core/agent.js";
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
function fakeAgent(
  chunks: string[],
  final = "",
  tail: string[] = [],
  outcome?: TurnOutcomeSummary,
): Agent {
  return {
    async *streamTurn(session: ChatSession) {
      seen = session;
      session.messages.push({ role: "user", content: "task" });
      yield* chunks;
      session.messages.push({ role: "assistant", content: final });
      yield* tail;
    },
    getLastTurnUsage: () => undefined,
    getLastTurnOutcome: () => outcome,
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

describe("an answer that is not a success", () => {
  // A script sees only stdout and the exit code: a run that stopped halfway must not read as done.
  it("fails when the turn stopped at the turn limit, and keeps the answer", async () => {
    await run(fakeAgent(["\x11Fixed a.ts"], "Fixed a.ts", ["Applied 1 edit"], { turnLimitReached: true }));
    expect(stdout).toBe("Fixed a.ts\n");
    expect(stderr).toMatch(/turn limit/i);
    expect(process.exitCode).toBe(1);
  });

  it("fails when the applied changes do not pass the verify command", async () => {
    await run(fakeAgent(["\x11Done"], "Done", [], { verified: false, editCount: 1 }));
    expect(stderr).toMatch(/verif/i);
    expect(process.exitCode).toBe(1);
  });

  it("succeeds on a turn that edited nothing, though no verify vouched for it", async () => {
    // A read-only answer has nothing to verify: the outcome then says verified:false, and that
    // used to make every read-only one-shot exit 1.
    await run(fakeAgent(["\x11It says hi"], "It says hi", [], { verified: false, editCount: 0 }));
    expect(stderr).toBe("");
    expect(process.exitCode).toBeUndefined();
  });

  it("fails when the turn itself reported a failure", async () => {
    await run(fakeAgent(["\x11Could not do it"], "Could not do it", [], { failed: true }));
    expect(stderr).toMatch(/failed/i);
    expect(process.exitCode).toBe(1);
  });

  it("names the new files nothing uses, without failing the run", async () => {
    // Leftover probe scripts are a cleanup to point at, not a failed task.
    await run(fakeAgent(["\x11Done"], "Done", [], { verified: true, unusedNewFiles: ["probe.mjs"] }));
    expect(stdout).toBe("Done\n");
    expect(stderr).toMatch(/probe\.mjs/);
    expect(process.exitCode).toBeUndefined();
  });

  it("succeeds when the verify passed", async () => {
    await run(fakeAgent(["\x11Done"], "Done", [], { verified: true }));
    expect(stderr).toBe("");
    expect(process.exitCode).toBeUndefined();
  });
});

describe("--role", () => {
  const writeRole = () => {
    fs.mkdirSync(path.join(ws, ".rei/roles"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".rei/roles/critic.md"), "---\nname: critic\nbaseMode: agent\n---\nBe harsh.");
  };

  it("activates the role and keeps the mode of the subcommand", async () => {
    writeRole();
    await run(fakeAgent(["\x11ok"], "ok"), { role: "Critic" });
    expect(seen?.activeRole).toBe("critic");
    expect(seen?.mode).toBe("planning"); // typed `plan`: a role must not turn that into edits
  });

  it("fails without running the turn when the role does not exist", async () => {
    await run(fakeAgent(["\x11ok"], "ok"), { role: "nope" });
    expect(seen).toBeUndefined();
    expect(stderr).toMatch(/nope.*auditor/s);
    expect(process.exitCode).toBe(1);
  });

  it("refuses --role together with --persona, which would silently ignore the role", async () => {
    await run(fakeAgent(["\x11ok"], "ok"), { role: "auditor", persona: "daily" });
    expect(seen).toBeUndefined();
    expect(stderr).toMatch(/--role.*--persona/);
    expect(process.exitCode).toBe(1);
  });

  it("beats the project's default persona", async () => {
    vi.stubEnv("REI_PERSONA", "nope");
    await run(fakeAgent(["\x11ok"], "ok"), { role: "auditor" });
    expect(seen?.activeRole).toBe("auditor");
    expect(seen?.persona).toBeUndefined();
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
