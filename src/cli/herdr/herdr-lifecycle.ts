import type { ElicitFn } from "../../chat/elicitation.js";
import { isVerboseOutput } from "../../config/output-verbosity.js";
import {
  createHerdrReporter,
  type HerdrReporter,
  type HerdrSessionSpec,
} from "./herdr-reporter.js";

const DEFAULT_WORKING_DELAY_MS = 50;

export interface HerdrChatBridgeOptions {
  workspacePath: string;
  noAutoIndex?: boolean;
  reporter?: HerdrReporter;
  /** Delay before reporting `working` so instant commands (/help, /mode, /index, /exit) don't flicker. */
  workingDelayMs?: number;
}

/**
 * Decoupled Herdr lifecycle adapter for `runChat`. Wraps submission and elicitation at the UI
 * boundary so inner turn/command/shell modules stay completely unaware of Herdr.
 */
export class HerdrChatBridge {
  private readonly reporter: HerdrReporter;
  private readonly workingDelayMs: number;

  private userQuit = false;
  private submitDepth = 0;
  private blockedDepth = 0;
  private workingTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: HerdrChatBridgeOptions) {
    this.reporter =
      options.reporter ??
      createHerdrReporter({
        resumeContext: {
          workspacePath: options.workspacePath,
          launchCwd: process.cwd(),
          noAutoIndex: options.noAutoIndex,
          verbose: isVerboseOutput(),
        },
      });
    this.workingDelayMs = options.workingDelayMs ?? DEFAULT_WORKING_DELAY_MS;
  }

  get enabled(): boolean {
    return this.reporter.enabled;
  }

  /** Claims the pane as `idle` and registers the initial session + resume command. */
  onReady(sessionId: string, persona?: string): void {
    this.reporter.reportState("idle", { session: { sessionId, persona } });
  }

  /** Marks an explicit user quit (/exit, Ctrl+C) so exit cleanup releases the pane. */
  onUserQuit(): void {
    this.userQuit = true;
    this.clearWorkingTimer();
  }

  /** Wraps `ElicitFn` to report `blocked` while waiting on the user, then `working` on resume. */
  wrapElicit(baseElicit: ElicitFn): ElicitFn {
    if (!this.reporter.enabled) return baseElicit;

    return async (req) => {
      this.blockedDepth += 1;
      this.clearWorkingTimer();
      if (!this.userQuit) {
        this.reporter.reportState("blocked", { message: req.message });
      }
      try {
        return await baseElicit(req);
      } finally {
        this.blockedDepth -= 1;
        if (this.blockedDepth === 0 && !this.userQuit && this.submitDepth > 0) {
          this.reporter.reportState("working");
        }
      }
    };
  }

  /** Tracks input submission depth; reports `working` after `workingDelayMs` and `idle` on settle. */
  async trackSubmit<T>(fn: () => Promise<T>, getSession: () => HerdrSessionSpec): Promise<T> {
    if (!this.reporter.enabled) return fn();

    this.submitDepth += 1;
    this.scheduleWorking();
    try {
      return await fn();
    } finally {
      this.submitDepth -= 1;
      if (!this.userQuit) {
        this.reporter.syncSession(getSession());
      }
      if (this.submitDepth === 0) {
        this.clearWorkingTimer();
        if (
          !this.userQuit &&
          this.blockedDepth === 0 &&
          this.reporter.currentState &&
          this.reporter.currentState !== "idle"
        ) {
          this.reporter.reportState("idle");
        }
      }
    }
  }

  /** Releases the pane only on explicit user quit; PTY hangup on Herdr restart preserves resume_argv. */
  async onExit(): Promise<void> {
    this.clearWorkingTimer();
    if (this.userQuit) {
      await this.reporter.release();
    }
  }

  private scheduleWorking(): void {
    if (
      this.blockedDepth > 0 ||
      this.userQuit ||
      this.reporter.currentState === "working" ||
      this.workingTimer !== undefined
    ) {
      return;
    }

    if (this.workingDelayMs <= 0) {
      this.reporter.reportState("working");
      return;
    }

    this.workingTimer = setTimeout(() => {
      this.workingTimer = undefined;
      if (this.submitDepth > 0 && this.blockedDepth === 0 && !this.userQuit) {
        this.reporter.reportState("working");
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

export function createHerdrChatBridge(options: HerdrChatBridgeOptions): HerdrChatBridge {
  return new HerdrChatBridge(options);
}

export interface HerdrOneShotOptions {
  reporter?: HerdrReporter;
  workingDelayMs?: number;
  onSigintExit?: (code: number) => void;
}

/**
 * Wraps a one-shot CLI run (`ask`, `plan`, `agent`) with delayed `working` reporting,
 * `SIGINT` release handling, and `finally` cleanup without modifying `runOneShot`.
 */
export async function withHerdrOneShot<T>(
  fn: () => Promise<T>,
  options: HerdrOneShotOptions = {},
): Promise<T> {
  const reporter = options.reporter ?? createHerdrReporter();
  if (!reporter.enabled) return fn();

  const workingDelayMs = options.workingDelayMs ?? DEFAULT_WORKING_DELAY_MS;
  const onSigintExit = options.onSigintExit ?? ((code: number) => process.exit(code));

  let workingTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = (): void => {
    if (workingTimer === undefined) return;
    clearTimeout(workingTimer);
    workingTimer = undefined;
  };

  if (workingDelayMs <= 0) {
    reporter.reportState("working");
  } else {
    workingTimer = setTimeout(() => {
      workingTimer = undefined;
      reporter.reportState("working");
    }, workingDelayMs);
    workingTimer.unref?.();
  }

  let sigintHandled = false;
  const onSigint = (): void => {
    if (sigintHandled) return;
    sigintHandled = true;
    clearTimer();
    void reporter.release().finally(() => {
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
      await reporter.release();
    }
  }
}
