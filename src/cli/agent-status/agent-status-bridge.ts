import type { ElicitFn } from "../../chat/elicitation.js";
import type { AgentSessionSpec, AgentState, AgentStatusSink } from "./agent-status-sink.js";

const DEFAULT_WORKING_DELAY_MS = 50;

export interface AgentStatusBridgeOptions {
  /** Delay before reporting `working` so instant commands (/help, /mode, /index, /exit) don't flicker. */
  workingDelayMs?: number;
}

/**
 * Decoupled lifecycle adapter for `runChat`. Tracks submission/elicitation nesting, debouncing, and
 * explicit quit vs PTY hangup at the UI boundary and fans transitions out to enabled sinks.
 */
export class AgentStatusBridge {
  private readonly sinks: AgentStatusSink[];
  private readonly workingDelayMs: number;

  private _currentState?: AgentState;
  private userQuit = false;
  private submitDepth = 0;
  private blockedDepth = 0;
  private workingTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(sinks: AgentStatusSink[], options: AgentStatusBridgeOptions = {}) {
    this.sinks = sinks.filter((s) => s.enabled);
    this.workingDelayMs = options.workingDelayMs ?? DEFAULT_WORKING_DELAY_MS;
  }

  get enabled(): boolean {
    return this.sinks.length > 0;
  }

  get currentState(): AgentState | undefined {
    return this._currentState;
  }

  /** Claims the destination as `idle` and registers the initial session. */
  onReady(sessionId: string, persona?: string): void {
    this.report("idle", { session: { sessionId, persona } });
  }

  /** Marks an explicit user quit (/exit, Ctrl+C) so exit cleanup releases destinations. */
  onUserQuit(): void {
    this.userQuit = true;
    this.clearWorkingTimer();
  }

  /** Wraps `ElicitFn` to report `blocked` while waiting on the user, then `working` on resume. */
  wrapElicit(baseElicit: ElicitFn): ElicitFn {
    if (!this.enabled) return baseElicit;

    return async (req) => {
      this.blockedDepth += 1;
      this.clearWorkingTimer();
      if (!this.userQuit) {
        this.report("blocked", { message: req.message });
      }
      try {
        return await baseElicit(req);
      } finally {
        this.blockedDepth -= 1;
        if (this.blockedDepth === 0 && !this.userQuit && this.submitDepth > 0) {
          this.report("working");
        }
      }
    };
  }

  /** Tracks input submission depth; reports `working` after `workingDelayMs` and `idle` on settle. */
  async trackSubmit<T>(fn: () => Promise<T>, getSession: () => AgentSessionSpec): Promise<T> {
    if (!this.enabled) return fn();

    this.submitDepth += 1;
    this.scheduleWorking();
    try {
      return await fn();
    } finally {
      this.submitDepth -= 1;
      if (!this.userQuit) {
        this.syncAll(getSession());
      }
      if (this.submitDepth === 0) {
        this.clearWorkingTimer();
        if (
          !this.userQuit &&
          this.blockedDepth === 0 &&
          this._currentState &&
          this._currentState !== "idle"
        ) {
          this.report("idle");
        }
      }
    }
  }

  /** Releases sinks only on explicit user quit; PTY hangup preserves resumable state. */
  async onExit(): Promise<void> {
    this.clearWorkingTimer();
    if (this.userQuit && this.enabled) {
      await this.releaseAll();
    }
  }

  private report(
    state: AgentState,
    opts?: { message?: string; session?: AgentSessionSpec },
  ): void {
    if (!this.enabled) return;
    this._currentState = state;
    for (const sink of this.sinks) {
      try {
        sink.reportState(state, opts);
      } catch {
        // Sinks must never break the CLI.
      }
    }
  }

  private syncAll(spec: AgentSessionSpec): void {
    for (const sink of this.sinks) {
      try {
        sink.syncSession(spec);
      } catch {
        // Sinks must never break the CLI.
      }
    }
  }

  private async releaseAll(): Promise<void> {
    await Promise.allSettled(this.sinks.map((s) => Promise.resolve().then(() => s.release())));
  }

  private scheduleWorking(): void {
    if (
      this.blockedDepth > 0 ||
      this.userQuit ||
      this._currentState === "working" ||
      this.workingTimer !== undefined
    ) {
      return;
    }

    if (this.workingDelayMs <= 0) {
      this.report("working");
      return;
    }

    this.workingTimer = setTimeout(() => {
      this.workingTimer = undefined;
      if (this.submitDepth > 0 && this.blockedDepth === 0 && !this.userQuit) {
        this.report("working");
      }
    }, this.workingDelayMs);
    this.workingTimer.unref?.();
  }

  private clearWorkingTimer(): void {
    if (this.workingTimer === undefined) return;
    clearTimeout(this.workingTimer);
    this.workingTimer = undefined;
  }
}

export function createAgentStatusBridge(
  sinks: AgentStatusSink[],
  options?: AgentStatusBridgeOptions,
): AgentStatusBridge {
  return new AgentStatusBridge(sinks, options);
}

export interface AgentStatusOneShotOptions {
  workingDelayMs?: number;
  onSigintExit?: (code: number) => void;
}

/**
 * Wraps a one-shot CLI run (`ask`, `plan`, `agent`) with delayed `working` reporting,
 * `SIGINT` release handling, and `finally` cleanup without modifying `runOneShot`.
 */
export async function withAgentStatusOneShot<T>(
  sinks: AgentStatusSink[],
  fn: () => Promise<T>,
  options: AgentStatusOneShotOptions = {},
): Promise<T> {
  const active = sinks.filter((s) => s.enabled);
  if (active.length === 0) return fn();

  const workingDelayMs = options.workingDelayMs ?? DEFAULT_WORKING_DELAY_MS;
  const onSigintExit = options.onSigintExit ?? ((code: number) => process.exit(code));

  let claimed = false;
  const reportWorking = (): void => {
    claimed = true;
    for (const sink of active) {
      try {
        sink.reportState("working");
      } catch {
        // Sinks must never break the CLI.
      }
    }
  };
  const releaseAll = async (): Promise<void> => {
    if (!claimed) return;
    await Promise.allSettled(active.map((s) => Promise.resolve().then(() => s.release())));
  };

  let workingTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = (): void => {
    if (workingTimer === undefined) return;
    clearTimeout(workingTimer);
    workingTimer = undefined;
  };

  if (workingDelayMs <= 0) {
    reportWorking();
  } else {
    workingTimer = setTimeout(() => {
      workingTimer = undefined;
      reportWorking();
    }, workingDelayMs);
    workingTimer.unref?.();
  }

  let sigintHandled = false;
  const onSigint = (): void => {
    if (sigintHandled) return;
    sigintHandled = true;
    clearTimer();
    void releaseAll().finally(() => {
      onSigintExit(130);
    });
  };
  process.once("SIGINT", onSigint);

  try {
    return await fn();
  } finally {
    process.off("SIGINT", onSigint);
    clearTimer();
    if (!sigintHandled) {
      await releaseAll();
    }
  }
}
