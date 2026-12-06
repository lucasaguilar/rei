import { execFile } from "node:child_process";
import * as path from "node:path";

export const HERDR_SOURCE = "rei";
export const HERDR_AGENT = "rei";

const DEFAULT_TIMEOUT_MS = 2000;
const MAX_RESUME_ARGS = 64;
const MAX_RESUME_BYTES = 8192;
const MAX_MESSAGE_CHARS = 200;

export type HerdrAgentState = "idle" | "working" | "blocked";

export interface HerdrEnvConfig {
  paneId: string;
  binPath: string;
  socketPath: string;
}

export interface HerdrSessionSpec {
  sessionId: string;
  persona?: string;
}

export interface HerdrResumeContext {
  workspacePath?: string;
  launchCwd?: string;
  noAutoIndex?: boolean;
  verbose?: boolean;
}

export type HerdrCommandRunner = (
  binPath: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<void>;

export interface HerdrReporterOptions {
  env?: NodeJS.ProcessEnv;
  runner?: HerdrCommandRunner;
  timeoutMs?: number;
  now?: () => number;
  resumeContext?: HerdrResumeContext;
}

interface PreparedSession {
  key: string;
  sessionId?: string;
  resumeArgv?: string[];
}

/** Reads and validates Herdr's pane environment variables; returns null outside Herdr. */
export function readHerdrEnv(env: NodeJS.ProcessEnv = process.env): HerdrEnvConfig | null {
  if (env.HERDR_ENV !== "1") return null;
  const paneId = env.HERDR_PANE_ID?.trim();
  const binPath = env.HERDR_BIN_PATH?.trim();
  const socketPath = env.HERDR_SOCKET_PATH?.trim();
  if (!paneId || !binPath || !socketPath) return null;
  return { paneId, binPath, socketPath };
}

/** Strips OSC/CSI escapes, control chars, and repeated whitespace; caps by code points for `--message`. */
export function sanitizeHerdrMessage(message: string): string | undefined {
  const cleaned = message
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const capped = Array.from(cleaned).slice(0, MAX_MESSAGE_CHARS).join("").trim();
  return capped.length > 0 ? capped : undefined;
}

/** Checks that a session identifier contains no ASCII control characters and is non-empty. */
export function isValidHerdrSessionId(id: string): boolean {
  return id.length > 0 && !/[\x00-\x1f\x7f]/.test(id);
}

/** Enforces Herdr's `resume_argv` constraints so malformed commands never invalidate a report. */
export function isValidResumeArgv(argv: readonly string[]): boolean {
  if (argv.length === 0 || argv.length > MAX_RESUME_ARGS) return false;

  const cmd = argv[0];
  if (!cmd || cmd === "." || cmd === ".." || /[\/\\:\s]/.test(cmd)) {
    return false;
  }

  let totalBytes = 0;
  for (const arg of argv) {
    if (arg.includes("'") || /[\x00-\x1f\x7f]/.test(arg)) {
      return false;
    }
    totalBytes += Buffer.byteLength(arg, "utf8");
    if (totalBytes > MAX_RESUME_BYTES) {
      return false;
    }
  }
  return true;
}

/** Builds the `rei chat` command that reopens the current session after a Herdr restart. */
export function buildReiResumeArgv(
  spec: HerdrSessionSpec,
  ctx?: HerdrResumeContext,
): string[] | undefined {
  if (!isValidHerdrSessionId(spec.sessionId)) return undefined;

  const argv = ["rei", "chat", "--session", spec.sessionId];
  if (ctx?.workspacePath) {
    const resolvedWorkspace = path.resolve(ctx.workspacePath);
    const resolvedLaunchCwd = path.resolve(ctx.launchCwd ?? process.cwd());
    const sameDir =
      process.platform === "win32"
        ? resolvedWorkspace.toLowerCase() === resolvedLaunchCwd.toLowerCase()
        : resolvedWorkspace === resolvedLaunchCwd;
    if (!sameDir) {
      argv.push("--workspace", resolvedWorkspace);
    }
  }
  if (spec.persona) {
    argv.push("--persona", spec.persona);
  }
  if (ctx?.noAutoIndex) {
    argv.push("--no-auto-index");
  }
  if (ctx?.verbose) {
    argv.push("--verbose");
  }

  return isValidResumeArgv(argv) ? argv : undefined;
}

function createDefaultRunner(env?: NodeJS.ProcessEnv): HerdrCommandRunner {
  return (binPath, args, timeoutMs, signal) =>
    new Promise((resolve) => {
      // Spawn directly without a shell so arguments cannot be re-parsed and parent stdio stays clean.
      execFile(
        binPath,
        args,
        { timeout: timeoutMs, windowsHide: true, env, signal },
        () => resolve(),
      );
    });
}

/**
 * Non-blocking reporter for Herdr pane lifecycle state, resume commands, and release.
 * Coalesces rapid state changes to a single in-flight CLI invocation with latest-wins semantics.
 */
export class HerdrReporter {
  private readonly config: HerdrEnvConfig | null;
  private readonly runner: HerdrCommandRunner;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly resumeContext?: HerdrResumeContext;

  private lastSeq = 0;
  private inFlight = false;
  private flushPromise: Promise<void> | null = null;
  private activeAbort: AbortController | null = null;
  private released = false;
  private hasReportedState = false;
  private _currentState?: HerdrAgentState;
  private pendingState?: { state: HerdrAgentState; message?: string };
  private currentSession?: { sessionId?: string; resumeArgv?: string[] };
  private lastSessionKey?: string;
  private sessionDirty = false;

  constructor(options: HerdrReporterOptions = {}) {
    this.config = readHerdrEnv(options.env);
    this.runner = options.runner ?? createDefaultRunner(options.env);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.resumeContext = options.resumeContext;
  }

  get enabled(): boolean {
    return this.config !== null;
  }

  get currentState(): HerdrAgentState | undefined {
    return this._currentState;
  }

  /** Queues a semantic agent state report (`idle`, `working`, or `blocked`). */
  reportState(
    state: HerdrAgentState,
    opts?: { message?: string; session?: HerdrSessionSpec },
  ): void {
    if (!this.config || this.released) return;

    this._currentState = state;
    if (opts?.session) {
      this.stageSession(opts.session);
    }

    const message =
      state === "blocked" && opts?.message ? sanitizeHerdrMessage(opts.message) : undefined;
    this.pendingState = { state, message };
    this.kickFlush();
  }

  /** Updates the resumable session identity/flags; defers until the pane has been claimed. */
  syncSession(spec: HerdrSessionSpec): void {
    if (!this.config || this.released) return;
    if (!this.stageSession(spec)) return;

    // Herdr rejects `pane report-agent-session` before the source holds the pane (`resume_not_accepted`),
    // so only flush immediately once a state report has claimed or is claiming the pane.
    if (this.hasReportedState || this.pendingState) {
      this.kickFlush();
    }
  }

  /** Releases the pane on explicit user quit or one-shot completion. Idempotent. */
  async release(): Promise<void> {
    if (!this.config || this.released) {
      this.released = true;
      this.pendingState = undefined;
      this.sessionDirty = false;
      return;
    }

    this.released = true;
    this.pendingState = undefined;
    this.sessionDirty = false;

    // Abort and wait for any in-flight report-agent before releasing so a delayed
    // subprocess cannot arrive at Herdr after release-agent and re-claim the pane.
    if (this.flushPromise) {
      this.activeAbort?.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.flushPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    if (!this.hasReportedState) return;

    const args = [
      "pane",
      "release-agent",
      this.config.paneId,
      "--source",
      HERDR_SOURCE,
      "--agent",
      HERDR_AGENT,
      "--seq",
      String(this.nextSeq()),
    ];
    await this.runOne(args);
  }

  private stageSession(spec: HerdrSessionSpec): boolean {
    const prepared = this.prepareSession(spec);
    if (prepared.key === this.lastSessionKey) return false;

    this.lastSessionKey = prepared.key;
    this.currentSession = {
      sessionId: prepared.sessionId,
      resumeArgv: prepared.resumeArgv,
    };
    this.sessionDirty = true;
    return true;
  }

  private prepareSession(spec: HerdrSessionSpec): PreparedSession {
    const sessionId = isValidHerdrSessionId(spec.sessionId) ? spec.sessionId : undefined;
    const resumeArgv = buildReiResumeArgv(spec, this.resumeContext);
    const key = JSON.stringify([sessionId ?? null, resumeArgv ?? null]);
    return { key, sessionId, resumeArgv };
  }

  private nextSeq(): number {
    const ts = Math.floor(this.now());
    const seq = ts > this.lastSeq ? ts : this.lastSeq + 1;
    this.lastSeq = seq;
    return seq;
  }

  private kickFlush(): void {
    if (this.inFlight || !this.config || this.released) return;
    this.flushPromise = this.flush().finally(() => {
      this.flushPromise = null;
    });
  }

  private async flush(): Promise<void> {
    this.inFlight = true;
    try {
      while (!this.released && this.config) {
        if (this.pendingState) {
          const next = this.pendingState;
          this.pendingState = undefined;

          const attachSession =
            this.sessionDirty &&
            Boolean(this.currentSession?.sessionId || this.currentSession?.resumeArgv);
          this.sessionDirty = false;

          const args = [
            "pane",
            "report-agent",
            this.config.paneId,
            "--source",
            HERDR_SOURCE,
            "--agent",
            HERDR_AGENT,
            "--state",
            next.state,
            "--seq",
            String(this.nextSeq()),
          ];
          if (next.state === "blocked" && next.message) {
            args.push("--message", next.message);
          }
          if (attachSession && this.currentSession) {
            this.appendSessionArgs(args, this.currentSession);
          }

          this.hasReportedState = true;
          await this.runOne(args);
          continue;
        }

        if (this.sessionDirty && this.hasReportedState) {
          this.sessionDirty = false;
          if (this.currentSession?.sessionId || this.currentSession?.resumeArgv) {
            const args = [
              "pane",
              "report-agent-session",
              this.config.paneId,
              "--source",
              HERDR_SOURCE,
              "--agent",
              HERDR_AGENT,
              "--seq",
              String(this.nextSeq()),
            ];
            this.appendSessionArgs(args, this.currentSession);
            await this.runOne(args);
            continue;
          }
        }

        break;
      }
    } finally {
      this.inFlight = false;
    }
  }

  private appendSessionArgs(
    args: string[],
    session: { sessionId?: string; resumeArgv?: string[] },
  ): void {
    if (session.sessionId) {
      args.push("--agent-session-id", session.sessionId);
    }
    if (session.resumeArgv) {
      args.push("--", ...session.resumeArgv);
    }
  }

  private async runOne(args: string[]): Promise<void> {
    if (!this.config) return;
    const controller = new AbortController();
    this.activeAbort = controller;
    try {
      await this.runner(this.config.binPath, args, this.timeoutMs, controller.signal);
    } catch {
      // Herdr integration must never interrupt or crash the agent.
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = null;
      }
    }
  }
}

export function createHerdrReporter(options?: HerdrReporterOptions): HerdrReporter {
  return new HerdrReporter(options);
}
