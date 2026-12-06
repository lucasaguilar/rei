import * as path from "node:path";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { ElicitFn } from "../../chat/elicitation.js";
import { HerdrReporter } from "./herdr-reporter.js";
import { createHerdrChatBridge, withHerdrOneShot } from "./herdr-lifecycle.js";

const VALID_ENV: NodeJS.ProcessEnv = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "w1:p1",
  HERDR_BIN_PATH: "/usr/local/bin/herdr",
  HERDR_SOCKET_PATH: "/tmp/herdr.sock",
};

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeTestReporter(cwd = path.resolve("/repo")) {
  const calls: string[][] = [];
  let seq = 100;
  const reporter = new HerdrReporter({
    env: VALID_ENV,
    runner: async (_bin, args) => {
      calls.push(args);
    },
    now: () => seq++,
    resumeContext: { workspacePath: cwd, launchCwd: cwd },
  });
  return { reporter, calls };
}

function stateSequence(calls: string[][]): string[] {
  return calls.map((args) => {
    if (args[1] === "release-agent") return "release";
    if (args[1] === "report-agent-session") return "session";
    const idx = args.indexOf("--state");
    return idx >= 0 ? args[idx + 1] : args[1];
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("HerdrChatBridge", () => {
  it("reports initial idle with session & resume argv on onReady", async () => {
    const { reporter, calls } = makeTestReporter();
    const bridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter,
      workingDelayMs: 20,
    });

    bridge.onReady("2026-12-06-120000", "daily");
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
      "100",
      "--agent-session-id",
      "2026-12-06-120000",
      "--",
      "rei",
      "chat",
      "--session",
      "2026-12-06-120000",
      "--persona",
      "daily",
    ]);
  });

  it("cancels working timer for instant commands (< workingDelayMs) while still syncing session changes", async () => {
    const { reporter, calls } = makeTestReporter();
    const bridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter,
      workingDelayMs: 40,
    });

    bridge.onReady("s1");
    await flushMicrotasks();

    // Instant command like /help or /index finishes immediately without changing session
    await bridge.trackSubmit(async () => {}, () => ({ sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(stateSequence(calls)).toEqual(["idle"]);

    // Instant command like /session save-as foo syncs session without flickering working/idle
    await bridge.trackSubmit(async () => {}, () => ({ sessionId: "foo", persona: "daily" }));
    await flushMicrotasks();
    expect(stateSequence(calls)).toEqual(["idle", "session"]);
    expect(calls[1]).toContain("foo");
    expect(calls[1]).toContain("daily");
  });

  it("reports working then idle for slow submits, including when the submit throws", async () => {
    const { reporter, calls } = makeTestReporter();
    const bridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter,
      workingDelayMs: 15,
    });

    bridge.onReady("s1");
    await flushMicrotasks();

    await bridge.trackSubmit(
      async () => {
        await new Promise((r) => setTimeout(r, 35));
      },
      () => ({ sessionId: "s1" }),
    );
    await flushMicrotasks();
    expect(stateSequence(calls)).toEqual(["idle", "working", "idle"]);

    await expect(
      bridge.trackSubmit(
        async () => {
          await new Promise((r) => setTimeout(r, 35));
          throw new Error("turn failed");
        },
        () => ({ sessionId: "s1" }),
      ),
    ).rejects.toThrow("turn failed");
    await flushMicrotasks();
    expect(stateSequence(calls)).toEqual(["idle", "working", "idle", "working", "idle"]);
  });

  it("keeps working across nested/queued submissions until the outer submit finishes", async () => {
    const { reporter, calls } = makeTestReporter();
    const bridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter,
      workingDelayMs: 10,
    });

    bridge.onReady("s1");
    await flushMicrotasks();

    await bridge.trackSubmit(
      async () => {
        await new Promise((r) => setTimeout(r, 25));
        // Queued user message submitted while outer turn is active
        await bridge.trackSubmit(async () => {}, () => ({ sessionId: "s1" }));
        expect(reporter.currentState).toBe("working");
        await new Promise((r) => setTimeout(r, 15));
      },
      () => ({ sessionId: "s1" }),
    );
    await flushMicrotasks();

    expect(stateSequence(calls)).toEqual(["idle", "working", "idle"]);
  });

  it("reports blocked during wrapElicit (even before workingDelayMs) and resumes working on answer", async () => {
    const { reporter, calls } = makeTestReporter();
    const bridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter,
      workingDelayMs: 50,
    });

    bridge.onReady("s1");
    await flushMicrotasks();

    let resolveAnswer!: (val: { id: string; value: string }) => void;
    const baseElicit: ElicitFn = () =>
      new Promise((resolve) => {
        resolveAnswer = resolve;
      });
    const elicit = bridge.wrapElicit(baseElicit);

    const submitPromise = bridge.trackSubmit(
      async () => {
        const res = await elicit({ id: "e1", kind: "confirm", message: "Delete file?", default: "no" });
        expect(res.value).toBe("yes");
        await new Promise((r) => setTimeout(r, 15));
      },
      () => ({ sessionId: "s1" }),
    );

    await flushMicrotasks();
    expect(stateSequence(calls)).toEqual(["idle", "blocked"]);
    expect(calls[1]).toContain("Delete file?");

    resolveAnswer({ id: "e1", value: "yes" });
    await submitPromise;
    await flushMicrotasks();

    expect(stateSequence(calls)).toEqual(["idle", "blocked", "working", "idle"]);
  });

  it("releases only on explicit onUserQuit(), not on PTY hangup", async () => {
    const hangup = makeTestReporter();
    const hangupBridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter: hangup.reporter,
    });
    hangupBridge.onReady("s1");
    await flushMicrotasks();
    await hangupBridge.onExit();
    expect(stateSequence(hangup.calls)).toEqual(["idle"]);

    const quit = makeTestReporter();
    const quitBridge = createHerdrChatBridge({
      workspacePath: path.resolve("/repo"),
      reporter: quit.reporter,
      workingDelayMs: 10,
    });
    quitBridge.onReady("s1");
    await flushMicrotasks();
    await quitBridge.trackSubmit(
      async () => {
        quitBridge.onUserQuit();
      },
      () => ({ sessionId: "s1" }),
    );
    await quitBridge.onExit();
    await flushMicrotasks();
    expect(stateSequence(quit.calls)).toEqual(["idle", "release"]);
  });
});

describe("withHerdrOneShot", () => {
  it("reports working for slow runs and releases on completion and error", async () => {
    const ok = makeTestReporter();
    await withHerdrOneShot(
      async () => {
        await new Promise((r) => setTimeout(r, 25));
      },
      { reporter: ok.reporter, workingDelayMs: 10 },
    );
    expect(stateSequence(ok.calls)).toEqual(["working", "release"]);

    const fail = makeTestReporter();
    await expect(
      withHerdrOneShot(
        async () => {
          await new Promise((r) => setTimeout(r, 25));
          throw new Error("boom");
        },
        { reporter: fail.reporter, workingDelayMs: 10 },
      ),
    ).rejects.toThrow("boom");
    expect(stateSequence(fail.calls)).toEqual(["working", "release"]);
  });

  it("does not claim the pane if the run exits before workingDelayMs (e.g. invalid --persona)", async () => {
    const fast = makeTestReporter();
    await withHerdrOneShot(async () => {}, {
      reporter: fast.reporter,
      workingDelayMs: 50,
    });
    await new Promise((r) => setTimeout(r, 70));
    expect(fast.calls).toEqual([]);
  });

  it("releases the pane on SIGINT and cleans up the listener afterward", async () => {
    const { reporter, calls } = makeTestReporter();
    const exitSpy = vi.fn();
    const beforeListeners = process.listenerCount("SIGINT");

    await withHerdrOneShot(
      async () => {
        await new Promise((r) => setTimeout(r, 25));
        process.emit("SIGINT");
        await flushMicrotasks();
      },
      { reporter, workingDelayMs: 10, onSigintExit: exitSpy },
    );

    expect(process.listenerCount("SIGINT")).toBe(beforeListeners);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(stateSequence(calls)).toEqual(["working", "release"]);
  });
});
