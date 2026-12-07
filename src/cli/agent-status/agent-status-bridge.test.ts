import { describe, it, expect, vi, afterEach } from "vitest";
import type { ElicitFn } from "../../chat/elicitation.js";
import { createAgentStatusBridge, withAgentStatusOneShot } from "./agent-status-bridge.js";
import type { AgentSessionSpec, AgentState, AgentStatusSink } from "./agent-status-sink.js";

type SinkEvent =
  | { type: "state"; state: AgentState; message?: string; session?: AgentSessionSpec }
  | { type: "session"; spec: AgentSessionSpec }
  | { type: "release" };

class FakeSink implements AgentStatusSink {
  readonly events: SinkEvent[] = [];
  readonly enabled: boolean;
  private readonly throwOn?: "reportState" | "syncSession" | "release";

  constructor(
    enabled = true,
    throwOn?: "reportState" | "syncSession" | "release",
  ) {
    this.enabled = enabled;
    this.throwOn = throwOn;
  }

  reportState(
    state: AgentState,
    opts?: { message?: string; session?: AgentSessionSpec },
  ): void {
    if (this.throwOn === "reportState") throw new Error("sink report failed");
    this.events.push({
      type: "state",
      state,
      ...(opts?.message !== undefined ? { message: opts.message } : {}),
      ...(opts?.session !== undefined ? { session: opts.session } : {}),
    });
  }

  syncSession(spec: AgentSessionSpec): void {
    if (this.throwOn === "syncSession") throw new Error("sink sync failed");
    this.events.push({ type: "session", spec });
  }

  async release(): Promise<void> {
    if (this.throwOn === "release") throw new Error("sink release failed");
    this.events.push({ type: "release" });
  }
}

function eventLabels(events: SinkEvent[]): string[] {
  return events.map((e) => {
    if (e.type === "state") return e.state;
    if (e.type === "session") return "session";
    return "release";
  });
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("AgentStatusBridge", () => {
  it("reports initial idle with session on onReady", () => {
    const sink = new FakeSink();
    const bridge = createAgentStatusBridge([sink], { workingDelayMs: 20 });

    bridge.onReady("2026-12-06-120000", "daily");

    expect(bridge.enabled).toBe(true);
    expect(bridge.currentState).toBe("idle");
    expect(sink.events).toEqual([
      {
        type: "state",
        state: "idle",
        session: { sessionId: "2026-12-06-120000", persona: "daily" },
      },
    ]);
  });

  it("cancels working timer for instant commands (< workingDelayMs) while still syncing session", async () => {
    const sink = new FakeSink();
    const bridge = createAgentStatusBridge([sink], { workingDelayMs: 40 });

    bridge.onReady("s1");

    // Instant command like /help or /index finishes immediately without changing session
    await bridge.trackSubmit(async () => {}, () => ({ sessionId: "s1" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(eventLabels(sink.events)).toEqual(["idle", "session"]);

    // Instant command like /session save-as foo syncs session without flickering working/idle
    await bridge.trackSubmit(async () => {}, () => ({ sessionId: "foo", persona: "daily" }));
    expect(eventLabels(sink.events)).toEqual(["idle", "session", "session"]);
    expect(sink.events[2]).toEqual({
      type: "session",
      spec: { sessionId: "foo", persona: "daily" },
    });
  });

  it("reports working then idle for slow submits, including when the submit throws", async () => {
    const sink = new FakeSink();
    const bridge = createAgentStatusBridge([sink], { workingDelayMs: 15 });

    bridge.onReady("s1");

    await bridge.trackSubmit(
      async () => {
        await new Promise((r) => setTimeout(r, 35));
      },
      () => ({ sessionId: "s1" }),
    );
    expect(eventLabels(sink.events)).toEqual(["idle", "working", "session", "idle"]);

    await expect(
      bridge.trackSubmit(
        async () => {
          await new Promise((r) => setTimeout(r, 35));
          throw new Error("turn failed");
        },
        () => ({ sessionId: "s1" }),
      ),
    ).rejects.toThrow("turn failed");
    expect(eventLabels(sink.events)).toEqual([
      "idle",
      "working",
      "session",
      "idle",
      "working",
      "session",
      "idle",
    ]);
  });

  it("keeps working across nested/queued submissions until the outer submit finishes", async () => {
    const sink = new FakeSink();
    const bridge = createAgentStatusBridge([sink], { workingDelayMs: 10 });

    bridge.onReady("s1");

    await bridge.trackSubmit(
      async () => {
        await new Promise((r) => setTimeout(r, 25));
        // Queued user message submitted while outer turn is active
        await bridge.trackSubmit(async () => {}, () => ({ sessionId: "s1" }));
        expect(bridge.currentState).toBe("working");
        await new Promise((r) => setTimeout(r, 15));
      },
      () => ({ sessionId: "s1" }),
    );

    expect(eventLabels(sink.events)).toEqual(["idle", "working", "session", "session", "idle"]);
  });

  it("reports blocked during wrapElicit (even across nested elicitations) and resumes working on answer", async () => {
    const sink = new FakeSink();
    const bridge = createAgentStatusBridge([sink], { workingDelayMs: 50 });

    bridge.onReady("s1");

    let resolveOuter!: (val: { id: string; value: string }) => void;
    let resolveInner!: (val: { id: string; value: string }) => void;
    let callCount = 0;
    const baseElicit: ElicitFn = () =>
      new Promise((resolve) => {
        callCount += 1;
        if (callCount === 1) resolveOuter = resolve;
        else resolveInner = resolve;
      });
    const elicit = bridge.wrapElicit(baseElicit);

    const submitPromise = bridge.trackSubmit(
      async () => {
        const p1 = elicit({ id: "e1", kind: "confirm", message: "Delete file?", default: "no" });
        const p2 = elicit({ id: "e2", kind: "confirm", message: "Really?", default: "no" });
        resolveInner({ id: "e2", value: "yes" });
        await p2;
        expect(bridge.currentState).toBe("blocked");
        resolveOuter({ id: "e1", value: "yes" });
        const res = await p1;
        expect(res.value).toBe("yes");
        await new Promise((r) => setTimeout(r, 15));
      },
      () => ({ sessionId: "s1" }),
    );

    await submitPromise;

    expect(eventLabels(sink.events)).toEqual([
      "idle",
      "blocked",
      "blocked",
      "working",
      "session",
      "idle",
    ]);
    expect(sink.events[1]).toEqual({ type: "state", state: "blocked", message: "Delete file?" });
  });

  it("releases only on explicit onUserQuit(), not on PTY hangup", async () => {
    const hangupSink = new FakeSink();
    const hangupBridge = createAgentStatusBridge([hangupSink]);
    hangupBridge.onReady("s1");
    await hangupBridge.onExit();
    expect(eventLabels(hangupSink.events)).toEqual(["idle"]);

    const quitSink = new FakeSink();
    const quitBridge = createAgentStatusBridge([quitSink], { workingDelayMs: 10 });
    quitBridge.onReady("s1");
    await quitBridge.trackSubmit(
      async () => {
        quitBridge.onUserQuit();
      },
      () => ({ sessionId: "s1" }),
    );
    await quitBridge.onExit();
    expect(eventLabels(quitSink.events)).toEqual(["idle", "release"]);
  });

  it("is a complete no-op when all sinks are disabled and returns baseElicit untouched", async () => {
    const disabled = new FakeSink(false);
    const bridge = createAgentStatusBridge([disabled], { workingDelayMs: 0 });
    const baseElicit: ElicitFn = async (req) => ({ id: req.id, value: "ok" });

    expect(bridge.enabled).toBe(false);
    expect(bridge.wrapElicit(baseElicit)).toBe(baseElicit);

    bridge.onReady("s1");
    await bridge.trackSubmit(async () => {}, () => ({ sessionId: "s1" }));
    bridge.onUserQuit();
    await bridge.onExit();

    expect(disabled.events).toEqual([]);
  });

  it("fans out identical transitions to all enabled sinks, skips disabled sinks, and isolates sink errors", async () => {
    const sinkA = new FakeSink(true);
    const sinkB = new FakeSink(true);
    const disabled = new FakeSink(false);
    const failingReport = new FakeSink(true, "reportState");
    const failingSync = new FakeSink(true, "syncSession");
    const failingRelease = new FakeSink(true, "release");

    const bridge = createAgentStatusBridge(
      [disabled, failingReport, sinkA, failingSync, failingRelease, sinkB],
      { workingDelayMs: 20 },
    );

    let resolveElicit!: (val: { id: string; value: string }) => void;
    const elicit = bridge.wrapElicit(
      () =>
        new Promise((resolve) => {
          resolveElicit = resolve;
        }),
    );

    bridge.onReady("s1", "daily");

    await bridge.trackSubmit(
      async () => {
        const p = elicit({ id: "e1", kind: "confirm", message: "Approve?", default: "no" });
        await flushMicrotasks();
        resolveElicit({ id: "e1", value: "yes" });
        await p;
        await new Promise((r) => setTimeout(r, 10));
      },
      () => ({ sessionId: "s2", persona: "daily" }),
    );

    bridge.onUserQuit();
    await bridge.onExit();

    expect(disabled.events).toEqual([]);
    expect(sinkA.events).toEqual(sinkB.events);
    expect(eventLabels(sinkA.events)).toEqual([
      "idle",
      "blocked",
      "working",
      "session",
      "idle",
      "release",
    ]);
    expect(sinkA.events[0]).toEqual({
      type: "state",
      state: "idle",
      session: { sessionId: "s1", persona: "daily" },
    });
    expect(sinkA.events[3]).toEqual({
      type: "session",
      spec: { sessionId: "s2", persona: "daily" },
    });
  });
});

describe("withAgentStatusOneShot", () => {
  it("reports working for slow runs and releases on completion and error", async () => {
    const okSink = new FakeSink();
    await withAgentStatusOneShot(
      [okSink],
      async () => {
        await new Promise((r) => setTimeout(r, 25));
      },
      { workingDelayMs: 10 },
    );
    expect(eventLabels(okSink.events)).toEqual(["working", "release"]);

    const failSink = new FakeSink();
    await expect(
      withAgentStatusOneShot(
        [failSink],
        async () => {
          await new Promise((r) => setTimeout(r, 25));
          throw new Error("boom");
        },
        { workingDelayMs: 10 },
      ),
    ).rejects.toThrow("boom");
    expect(eventLabels(failSink.events)).toEqual(["working", "release"]);
  });

  it("does not claim destinations if the run exits before workingDelayMs (e.g. invalid --persona)", async () => {
    const fastSink = new FakeSink();
    await withAgentStatusOneShot([fastSink], async () => {}, { workingDelayMs: 50 });
    await new Promise((r) => setTimeout(r, 70));
    expect(fastSink.events).toEqual([]);
  });

  it("releases sinks on SIGINT and cleans up the listener afterward", async () => {
    const sink = new FakeSink();
    const exitSpy = vi.fn();
    const beforeListeners = process.listenerCount("SIGINT");

    await withAgentStatusOneShot(
      [sink],
      async () => {
        await new Promise((r) => setTimeout(r, 25));
        process.emit("SIGINT");
        await flushMicrotasks();
      },
      { workingDelayMs: 10, onSigintExit: exitSpy },
    );

    expect(process.listenerCount("SIGINT")).toBe(beforeListeners);
    expect(exitSpy).toHaveBeenCalledWith(130);
    expect(eventLabels(sink.events)).toEqual(["working", "release"]);
  });

  it("fans out one-shot transitions to all enabled sinks and skips disabled sinks", async () => {
    const sinkA = new FakeSink(true);
    const sinkB = new FakeSink(true);
    const disabled = new FakeSink(false);
    const failing = new FakeSink(true, "release");

    await withAgentStatusOneShot(
      [disabled, failing, sinkA, sinkB],
      async () => {
        await new Promise((r) => setTimeout(r, 25));
      },
      { workingDelayMs: 10 },
    );

    expect(disabled.events).toEqual([]);
    expect(sinkA.events).toEqual(sinkB.events);
    expect(eventLabels(sinkA.events)).toEqual(["working", "release"]);
  });
});
