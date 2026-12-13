import * as fs from "node:fs";
import type {
  AgentSessionSpec,
  AgentState,
  AgentStatusSink,
} from "../agent-status/agent-status-sink.js";

/**
 * Orca's hook server only accepts a closed list of agent routes and 404s anything else, so this
 * probe borrows OpenCode's: its envelope is plain JSON and its events map 1:1 onto REI's three
 * states. Once Orca ships `/hook/rei`, this constant (and the opt-in gate) is all that changes.
 */
export const ORCA_HOOK_ROUTE = "opencode";

const POST_TIMEOUT_MS = 2000;
const MAX_MESSAGE_CHARS = 200;

// Orca's normalizer reads SessionBusy as working, SessionIdle as done, PermissionRequest as waiting.
const EVENT_BY_STATE: Record<AgentState, string> = {
  working: "SessionBusy",
  idle: "SessionIdle",
  blocked: "PermissionRequest",
};

export interface OrcaEnvConfig {
  port: string;
  token: string;
  paneKey: string;
  tabId: string;
  worktreeId: string;
  launchToken: string;
  hookEnv: string;
  hookVersion: string;
}

export interface OrcaHookPost {
  url: string;
  token: string;
  body: {
    paneKey: string;
    tabId: string;
    worktreeId: string;
    launchToken: string;
    env: string;
    version: string;
    payload: { hook_event_name: string; [key: string]: unknown };
  };
}

export type OrcaPoster = (post: OrcaHookPost, timeoutMs: number) => Promise<void>;

export interface OrcaReporterOptions {
  env?: NodeJS.ProcessEnv;
  poster?: OrcaPoster;
  timeoutMs?: number;
}

function readEndpointFile(file: string | undefined): Record<string, string> {
  if (!file) return {};
  try {
    const out: Record<string, string> = {};
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^(?:set\s+)?([A-Z0-9_]+)=(.*)$/.exec(line);
      if (m) out[m[1]!] = m[2]!;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Resolves Orca's hook coordinates; null outside an Orca pane or without the opt-in.
 * Read per post: the endpoint file is rewritten when Orca restarts, while the PTY's
 * inherited port/token keep pointing at the dead server.
 */
export function readOrcaEnv(env: NodeJS.ProcessEnv = process.env): OrcaEnvConfig | null {
  if (env.REI_ORCA_STATUS !== "1") return null;
  const paneKey = (env.ORCA_PANE_KEY || env.ORCA_AGENT_PANE)?.trim();
  if (!paneKey) return null;
  const file = readEndpointFile(env.ORCA_AGENT_HOOK_ENDPOINT);
  const port = (file.ORCA_AGENT_HOOK_PORT || env.ORCA_AGENT_HOOK_PORT)?.trim();
  const token = (file.ORCA_AGENT_HOOK_TOKEN || env.ORCA_AGENT_HOOK_TOKEN)?.trim();
  if (!port || !/^\d+$/.test(port) || !token) return null;
  return {
    port,
    token,
    paneKey,
    tabId: env.ORCA_TAB_ID ?? "",
    worktreeId: env.ORCA_WORKTREE_ID ?? "",
    launchToken: env.ORCA_AGENT_LAUNCH_TOKEN || env.ORCA_AGENT_LAUNCH || "",
    hookEnv: file.ORCA_AGENT_HOOK_ENV || env.ORCA_AGENT_HOOK_ENV || "",
    hookVersion: file.ORCA_AGENT_HOOK_VERSION || env.ORCA_AGENT_HOOK_VERSION || "",
  };
}

const defaultPoster: OrcaPoster = async (post, timeoutMs) => {
  await fetch(post.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Orca-Agent-Hook-Token": post.token },
    body: JSON.stringify(post.body),
    signal: AbortSignal.timeout(timeoutMs),
  });
};

/** Reports REI's lifecycle to the Orca pane it runs in. Latest state wins; one post in flight. */
export class OrcaReporter implements AgentStatusSink {
  private readonly env: NodeJS.ProcessEnv;
  private readonly poster: OrcaPoster;
  private readonly timeoutMs: number;
  private pending?: { state: AgentState; message?: string };
  private sessionId?: string;
  private flushing: Promise<void> | null = null;
  private released = false;
  private reported = false;

  constructor(options: OrcaReporterOptions = {}) {
    this.env = options.env ?? process.env;
    this.poster = options.poster ?? defaultPoster;
    this.timeoutMs = options.timeoutMs ?? POST_TIMEOUT_MS;
  }

  get enabled(): boolean {
    return readOrcaEnv(this.env) !== null;
  }

  reportState(state: AgentState, opts?: { message?: string; session?: AgentSessionSpec }): void {
    if (this.released || !this.enabled) return;
    if (opts?.session) this.sessionId = opts.session.sessionId;
    this.pending = { state, message: state === "blocked" ? opts?.message : undefined };
    this.reported = true;
    this.flushing ??= this.flush().finally(() => (this.flushing = null));
  }

  syncSession(spec: AgentSessionSpec): void {
    this.sessionId = spec.sessionId;
  }

  /** Leaves the pane idle so Orca doesn't keep showing a spinner for a REI that has quit. */
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.pending = undefined;
    await this.flushing;
    if (this.reported) await this.send({ state: "idle" });
  }

  private async flush(): Promise<void> {
    while (this.pending && !this.released) {
      const next = this.pending;
      this.pending = undefined;
      await this.send(next);
    }
  }

  private async send(next: { state: AgentState; message?: string }): Promise<void> {
    const cfg = readOrcaEnv(this.env);
    if (!cfg) return;
    const payload: OrcaHookPost["body"]["payload"] = { hook_event_name: EVENT_BY_STATE[next.state] };
    if (this.sessionId) payload.sessionID = this.sessionId;
    if (next.message) payload.message = next.message.slice(0, MAX_MESSAGE_CHARS);
    try {
      await this.poster(
        {
          url: `http://127.0.0.1:${cfg.port}/hook/${ORCA_HOOK_ROUTE}`,
          token: cfg.token,
          body: {
            paneKey: cfg.paneKey,
            tabId: cfg.tabId,
            worktreeId: cfg.worktreeId,
            launchToken: cfg.launchToken,
            env: cfg.hookEnv,
            version: cfg.hookVersion,
            payload,
          },
        },
        this.timeoutMs,
      );
    } catch {
      // Orca is a passive observer: an unreachable hook server must never fail the agent.
    }
  }
}

export function createOrcaReporter(options?: OrcaReporterOptions): OrcaReporter {
  return new OrcaReporter(options);
}
