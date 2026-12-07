import * as path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import { createAgentStatusBridge } from "../agent-status/agent-status-bridge.js";
import {
  HERDR_AGENT,
  HERDR_SOURCE,
  HerdrReporter,
  buildReiResumeArgv,
  createHerdrReporter,
  isValidHerdrSessionId,
  isValidResumeArgv,
  readHerdrEnv,
  sanitizeHerdrMessage,
  type HerdrCommandRunner,
} from "./herdr-reporter.js";

const VALID_ENV: NodeJS.ProcessEnv = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "w1:p1",
  HERDR_BIN_PATH: "/usr/local/bin/herdr",
  HERDR_SOCKET_PATH: "/tmp/herdr.sock",
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readHerdrEnv & env gating", () => {
  it("returns null when HERDR_ENV is missing or not '1'", () => {
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_ENV: undefined })).toBeNull();
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_ENV: "0" })).toBeNull();
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_ENV: "true" })).toBeNull();
  });

  it("returns null when any required Herdr variable is missing or blank", () => {
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_PANE_ID: undefined })).toBeNull();
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_PANE_ID: "   " })).toBeNull();
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_BIN_PATH: "" })).toBeNull();
    expect(readHerdrEnv({ ...VALID_ENV, HERDR_SOCKET_PATH: " \t " })).toBeNull();
  });

  it("returns trimmed config when HERDR_ENV=1 and all required vars are set", () => {
    expect(
      readHerdrEnv({
        HERDR_ENV: "1",
        HERDR_PANE_ID: " w1:p2 ",
        HERDR_BIN_PATH: " C:\\bin\\herdr.exe ",
        HERDR_SOCKET_PATH: " \\\\.\\pipe\\herdr ",
      }),
    ).toEqual({
      paneId: "w1:p2",
      binPath: "C:\\bin\\herdr.exe",
      socketPath: "\\\\.\\pipe\\herdr",
    });
  });

  it("disables reporter and never invokes runner outside Herdr", async () => {
    const runner = vi.fn<HerdrCommandRunner>(async () => {});
    const reporter = createHerdrReporter({
      env: { ...VALID_ENV, HERDR_ENV: undefined },
      runner,
    });

    expect(reporter.enabled).toBe(false);
    reporter.reportState("working", { session: { sessionId: "s1" } });
    reporter.syncSession({ sessionId: "s2" });
    await reporter.release();

    expect(runner).not.toHaveBeenCalled();
  });

  it("enables reporter when HERDR_ENV=1 and required vars are set, even with default runner env", () => {
    const withDefaultRunner = createHerdrReporter({ env: VALID_ENV });
    expect(withDefaultRunner.enabled).toBe(true);

    const runner = vi.fn<HerdrCommandRunner>(async () => {});
    const reporter = new HerdrReporter({ env: VALID_ENV, runner });
    expect(reporter.enabled).toBe(true);
  });
});

describe("state reporting & message sanitization", () => {
  it("reports exact argv for idle, working, and blocked states", async () => {
    const calls: Array<{ binPath: string; args: string[]; timeoutMs: number }> = [];
    const runner: HerdrCommandRunner = async (binPath, args, timeoutMs) => {
      calls.push({ binPath, args, timeoutMs });
    };
    let tick = 1000;
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner,
      timeoutMs: 1500,
      now: () => tick++,
    });

    reporter.reportState("idle");
    await flushMicrotasks();
    reporter.reportState("working");
    await flushMicrotasks();
    reporter.reportState("blocked");
    await flushMicrotasks();

    expect(calls).toEqual([
      {
        binPath: VALID_ENV.HERDR_BIN_PATH,
        timeoutMs: 1500,
        args: [
          "pane",
          "report-agent",
          "w1:p1",
          "--source",
          HERDR_SOURCE,
          "--agent",
          HERDR_AGENT,
          "--state",
          "idle",
          "--seq",
          "1000",
        ],
      },
      {
        binPath: VALID_ENV.HERDR_BIN_PATH,
        timeoutMs: 1500,
        args: [
          "pane",
          "report-agent",
          "w1:p1",
          "--source",
          HERDR_SOURCE,
          "--agent",
          HERDR_AGENT,
          "--state",
          "working",
          "--seq",
          "1001",
        ],
      },
      {
        binPath: VALID_ENV.HERDR_BIN_PATH,
        timeoutMs: 1500,
        args: [
          "pane",
          "report-agent",
          "w1:p1",
          "--source",
          HERDR_SOURCE,
          "--agent",
          HERDR_AGENT,
          "--state",
          "blocked",
          "--seq",
          "1002",
        ],
      },
    ]);
  });

  it("sanitizes blocked --message (OSC, private CSI, control chars, whitespace, surrogate-safe 200-char cap)", async () => {
    const dirty = `\x1b[?25h\x1b]8;;https://example.com\x07Hello\x1b]8;;\x07\x1b[36m\t\n  world!\x07  ${"x".repeat(250)}`;
    const sanitized = sanitizeHerdrMessage(dirty);
    expect(sanitized).toBeDefined();
    expect(Array.from(sanitized!).length).toBe(200);
    expect(sanitized!.startsWith("Hello world! x")).toBe(true);
    expect(sanitizeHerdrMessage("\x1b[31m  \n\t\x00 \x1b[0m")).toBeUndefined();

    // Emoji at index 199 (straddling UTF-16 code units 199..200) must not leave an unpaired surrogate.
    const withEmojiBoundary = `${"a".repeat(199)}🚀tail`;
    const capped = sanitizeHerdrMessage(withEmojiBoundary)!;
    expect(Array.from(capped).length).toBe(200);
    expect(capped).toBe(`${"a".repeat(199)}🚀`);

    const calls: string[][] = [];
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
      },
      now: () => 500,
    });

    reporter.reportState("blocked", { message: "\x1b[33mPick\n\t option 1\x1b[0m" });
    await flushMicrotasks();
    reporter.reportState("blocked", { message: "   \n\x1b[0m  " });
    await flushMicrotasks();
    reporter.reportState("working", { message: "should be omitted" });
    await flushMicrotasks();

    expect(calls[0]).toContain("--message");
    expect(calls[0]).toContain("Pick option 1");
    expect(calls[1]).not.toContain("--message");
    expect(calls[2]).not.toContain("--message");
  });

  it("enforces strictly monotonic --seq even if clock is stuck or moves backwards", async () => {
    const seqs: string[] = [];
    const clockValues = [5000, 5000, 4999, 5000];
    let idx = 0;
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        const seqIndex = args.indexOf("--seq");
        seqs.push(args[seqIndex + 1]);
      },
      now: () => clockValues[idx++] ?? 4000,
    });

    reporter.reportState("idle");
    await flushMicrotasks();
    reporter.reportState("working");
    await flushMicrotasks();
    reporter.reportState("blocked");
    await flushMicrotasks();
    reporter.reportState("idle");
    await flushMicrotasks();

    expect(seqs).toEqual(["5000", "5001", "5002", "5003"]);
  });
});

describe("resume command & session reporting", () => {
  it("builds rei resume argv matching launch flags and resolves relative workspace paths", () => {
    const cwd = path.resolve("/repo/project");
    expect(
      buildReiResumeArgv(
        { sessionId: "2026-12-06-120000" },
        { workspacePath: cwd, launchCwd: cwd },
      ),
    ).toEqual(["rei", "chat", "--session", "2026-12-06-120000"]);

    const otherWorkspace = path.resolve("/repo/other");
    expect(
      buildReiResumeArgv(
        { sessionId: "feat", persona: "daily" },
        {
          workspacePath: otherWorkspace,
          launchCwd: cwd,
          noAutoIndex: true,
          verbose: true,
        },
      ),
    ).toEqual([
      "rei",
      "chat",
      "--session",
      "feat",
      "--workspace",
      otherWorkspace,
      "--persona",
      "daily",
      "--no-auto-index",
      "--verbose",
    ]);

    expect(
      buildReiResumeArgv(
        { sessionId: "rel-sess" },
        { workspacePath: "./sub-dir", launchCwd: cwd },
      ),
    ).toEqual([
      "rei",
      "chat",
      "--session",
      "rel-sess",
      "--workspace",
      path.resolve("./sub-dir"),
    ]);
  });

  it("validates resume argv rules and session IDs", () => {
    expect(isValidHerdrSessionId("abc-123")).toBe(true);
    expect(isValidHerdrSessionId("")).toBe(false);
    expect(isValidHerdrSessionId("bad\nid")).toBe(false);

    expect(isValidResumeArgv(["rei", "chat", "--session", "s1"])).toBe(true);
    expect(isValidResumeArgv([])).toBe(false);
    expect(isValidResumeArgv(["."])).toBe(false);
    expect(isValidResumeArgv([".."])).toBe(false);
    expect(isValidResumeArgv(["/usr/bin/rei"])).toBe(false);
    expect(isValidResumeArgv(["C:\\bin\\rei.exe"])).toBe(false);
    expect(isValidResumeArgv(["rei:bin"])).toBe(false);
    expect(isValidResumeArgv(["rei cli"])).toBe(false);
    expect(isValidResumeArgv(["rei", "chat", "--workspace", "/tmp/o'reilly"])).toBe(false);
    expect(isValidResumeArgv(["rei", "chat", "--session", "bad\x07id"])).toBe(false);

    const tooManyArgs = ["rei", ...Array.from({ length: 64 }, (_, i) => `a${i}`)];
    expect(tooManyArgs.length).toBe(65);
    expect(isValidResumeArgv(tooManyArgs)).toBe(false);

    const tooManyBytes = ["rei", "x".repeat(8190)];
    expect(isValidResumeArgv(tooManyBytes)).toBe(false);
  });

  it("omits -- <resumeArgv> when resume argv is invalid (e.g. apostrophe in workspace) while still reporting state", async () => {
    const calls: string[][] = [];
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
      },
      now: () => 10,
      resumeContext: {
        workspacePath: "/tmp/o'reilly-repo",
        launchCwd: "/tmp",
      },
    });

    reporter.reportState("idle", { session: { sessionId: "my-session" } });
    await flushMicrotasks();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual([
      "pane",
      "report-agent",
      "w1:p1",
      "--source",
      "rei",
      "--agent",
      "rei",
      "--state",
      "idle",
      "--seq",
      "10",
      "--agent-session-id",
      "my-session",
    ]);
    expect(calls[0]).not.toContain("--");
  });

  it("attaches initial session/resume argv to reportState and sends report-agent-session only on change", async () => {
    const calls: string[][] = [];
    const cwd = path.resolve("/repo");
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
      },
      now: () => 100,
      resumeContext: { workspacePath: cwd, launchCwd: cwd },
    });

    reporter.reportState("idle", { session: { sessionId: "s1" } });
    await flushMicrotasks();

    reporter.syncSession({ sessionId: "s1" });
    await flushMicrotasks();

    reporter.syncSession({ sessionId: "s1", persona: "daily" });
    await flushMicrotasks();

    reporter.syncSession({ sessionId: "s2", persona: "daily" });
    await flushMicrotasks();

    expect(calls).toEqual([
      [
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--state",
        "idle",
        "--seq",
        "100",
        "--agent-session-id",
        "s1",
        "--",
        "rei",
        "chat",
        "--session",
        "s1",
      ],
      [
        "pane",
        "report-agent-session",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--seq",
        "101",
        "--agent-session-id",
        "s1",
        "--",
        "rei",
        "chat",
        "--session",
        "s1",
        "--persona",
        "daily",
      ],
      [
        "pane",
        "report-agent-session",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--seq",
        "102",
        "--agent-session-id",
        "s2",
        "--",
        "rei",
        "chat",
        "--session",
        "s2",
        "--persona",
        "daily",
      ],
    ]);
  });

  it("defers syncSession called before any reportState and attaches it to the first reportState", async () => {
    const calls: string[][] = [];
    const cwd = path.resolve("/repo");
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
      },
      now: () => 200,
      resumeContext: { workspacePath: cwd, launchCwd: cwd },
    });

    reporter.syncSession({ sessionId: "early-s1", persona: "reviewer" });
    await flushMicrotasks();
    expect(calls).toHaveLength(0);

    reporter.reportState("idle");
    await flushMicrotasks();
    expect(calls).toEqual([
      [
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--state",
        "idle",
        "--seq",
        "200",
        "--agent-session-id",
        "early-s1",
        "--",
        "rei",
        "chat",
        "--session",
        "early-s1",
        "--persona",
        "reviewer",
      ],
    ]);
  });

  it("coalesces queued syncSession + reportState into a single pane report-agent call", async () => {
    const gate = deferred<void>();
    const calls: string[][] = [];
    let callNum = 0;
    const cwd = path.resolve("/repo");
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
        callNum += 1;
        if (callNum === 1) await gate.promise;
      },
      now: () => 300,
      resumeContext: { workspacePath: cwd, launchCwd: cwd },
    });

    reporter.reportState("working", { session: { sessionId: "s1" } });
    reporter.syncSession({ sessionId: "s2", persona: "daily" });
    reporter.reportState("idle");

    gate.resolve();
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([
      "pane",
      "report-agent",
      "w1:p1",
      "--source",
      "rei",
      "--agent",
      "rei",
      "--state",
      "idle",
      "--seq",
      "301",
      "--agent-session-id",
      "s2",
      "--",
      "rei",
      "chat",
      "--session",
      "s2",
      "--persona",
      "daily",
    ]);
  });
});

describe("latest-wins coalescing & non-blocking errors", () => {
  it("drops intermediate queued states while a report is in flight", async () => {
    const gate = deferred<void>();
    const calls: string[][] = [];
    let callNum = 0;
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
        callNum += 1;
        if (callNum === 1) await gate.promise;
      },
      now: () => 400,
    });

    reporter.reportState("working");
    reporter.reportState("blocked", { message: "confirm?" });
    reporter.reportState("working");
    reporter.reportState("idle");

    gate.resolve();
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("working");
    expect(calls[1]).toContain("idle");
    expect(calls[1]).not.toContain("blocked");
  });

  it("ignores runner errors and keeps flushing subsequent reports", async () => {
    const calls: string[][] = [];
    let shouldFail = true;
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
        if (shouldFail) {
          shouldFail = false;
          throw new Error("socket down");
        }
      },
      now: () => 600,
    });

    reporter.reportState("working");
    await flushMicrotasks();
    reporter.reportState("idle");
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain("working");
    expect(calls[1]).toContain("idle");
  });
});

describe("release()", () => {
  it("aborts and awaits an in-flight report-agent before spawning release-agent and drops pending work", async () => {
    const events: string[] = [];
    const calls: string[][] = [];
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args, _timeoutMs, signal) => {
        calls.push(args);
        events.push(`start:${args[1]}`);
        if (args[1] === "report-agent") {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              events.push("aborted:report-agent");
              resolve();
              return;
            }
            signal?.addEventListener("abort", () => {
              events.push("aborted:report-agent");
              resolve();
            });
          });
        }
        events.push(`end:${args[1]}`);
      },
      now: () => 700,
    });

    reporter.reportState("working");
    reporter.reportState("idle");
    const releasePromise = reporter.release();

    // Subsequent calls after release are no-ops
    reporter.reportState("working");
    reporter.syncSession({ sessionId: "s-after" });

    await releasePromise;
    await flushMicrotasks();

    // Idempotent second release does nothing
    await reporter.release();

    expect(events).toEqual([
      "start:report-agent",
      "aborted:report-agent",
      "end:report-agent",
      "start:release-agent",
      "end:release-agent",
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0].slice(0, 2)).toEqual(["pane", "report-agent"]);
    expect(calls[0]).toContain("700");
    expect(calls[1]).toEqual([
      "pane",
      "release-agent",
      "w1:p1",
      "--source",
      "rei",
      "--agent",
      "rei",
      "--seq",
      "701",
    ]);
  });

  it("is a no-op if the pane was never claimed", async () => {
    const runner = vi.fn<HerdrCommandRunner>(async () => {});
    const reporter = new HerdrReporter({ env: VALID_ENV, runner });

    await reporter.release();
    reporter.reportState("working");
    await flushMicrotasks();

    expect(runner).not.toHaveBeenCalled();
  });

  it("integrates with AgentStatusBridge to emit report-agent, report-agent-session, and release-agent", async () => {
    const calls: string[][] = [];
    const cwd = path.resolve("/repo");
    let seq = 800;
    const reporter = new HerdrReporter({
      env: VALID_ENV,
      runner: async (_bin, args) => {
        calls.push(args);
      },
      now: () => seq++,
      resumeContext: { workspacePath: cwd, launchCwd: cwd },
    });

    const bridge = createAgentStatusBridge([reporter], { workingDelayMs: 25 });
    bridge.onReady("s1", "daily");
    await flushMicrotasks();

    // Fast command (< workingDelayMs) emits report-agent-session without flickering working/idle.
    await bridge.trackSubmit(
      async () => {},
      () => ({ sessionId: "s2", persona: "daily" }),
    );
    await flushMicrotasks();

    // Slow submit (> workingDelayMs) emits working then idle.
    await bridge.trackSubmit(
      async () => {
        await new Promise((r) => setTimeout(r, 40));
      },
      () => ({ sessionId: "s2", persona: "daily" }),
    );
    await flushMicrotasks();

    bridge.onUserQuit();
    await bridge.onExit();
    await flushMicrotasks();

    expect(calls).toEqual([
      [
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--state",
        "idle",
        "--seq",
        "800",
        "--agent-session-id",
        "s1",
        "--",
        "rei",
        "chat",
        "--session",
        "s1",
        "--persona",
        "daily",
      ],
      [
        "pane",
        "report-agent-session",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--seq",
        "801",
        "--agent-session-id",
        "s2",
        "--",
        "rei",
        "chat",
        "--session",
        "s2",
        "--persona",
        "daily",
      ],
      [
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--state",
        "working",
        "--seq",
        "802",
      ],
      [
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--state",
        "idle",
        "--seq",
        "803",
      ],
      [
        "pane",
        "release-agent",
        "w1:p1",
        "--source",
        "rei",
        "--agent",
        "rei",
        "--seq",
        "804",
      ],
    ]);
  });
});
