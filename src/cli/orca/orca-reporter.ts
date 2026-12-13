import * as fs from "node:fs";
import type {
  AgentSessionSpec,
  AgentState,
  AgentStatusSink,
} from "../agent-status/agent-status-sink.js";

export const ORCA_CUSTOM_AGENT_ID = "rei";

const POST_TIMEOUT_MS = 2000;
const MAX_MESSAGE_CHARS = 200;

type OrcaRoute = "custom" | "opencode";

/**
 * Orca's generic `/hook/custom` route (stablyai/orca#67298) lets REI report as itself, with the
 * Claude-compatible lifecycle events Orca already shares across agents. Orca builds without it
 * answer 404, and there REI falls back to OpenCode's route, whose events also map 1:1 onto REI's
 * three states, at the cost of the pane being labelled "OpenCode".
 */
const EVENT_BY_ROUTE: Record<OrcaRoute, Record<AgentState, string>> = {
  custom: { working: "UserPromptSubmit", blocked: "PermissionRequest", idle: "Stop" },
  opencode: { working: "SessionBusy", blocked: "PermissionRequest", idle: "SessionIdle" },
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

/** Resolves with the HTTP status when one is known; the route fallback keys off a 404. */
export type OrcaPoster = (post: OrcaHookPost, timeoutMs: number) => Promise<number | void>;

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
  const response = await fetch(post.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Orca-Agent-Hook-Token": post.token },
    body: JSON.stringify(post.body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return response.status;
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
  private route: OrcaRoute = "custom";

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
    const status = await this.post(this.route, next);
    // Only a 404 proves the route is missing; a network error says nothing about the Orca build.
    if (status === 404 && this.route === "custom") {
      this.route = "opencode";
      await this.post("opencode", next);
    }
  }

  private async post(
    route: OrcaRoute,
    next: { state: AgentState; message?: string },
  ): Promise<number | void> {
    const cfg = readOrcaEnv(this.env);
    if (!cfg) return;
    const payload: OrcaHookPost["body"]["payload"] = {
      hook_event_name: EVENT_BY_ROUTE[route][next.state],
    };
    if (route === "custom") {
      payload.custom_agent_id = ORCA_CUSTOM_AGENT_ID;
      if (this.sessionId) payload.session_id = this.sessionId;
    } else if (this.sessionId) {
      payload.sessionID = this.sessionId;
    }
    if (next.message) payload.message = next.message.slice(0, MAX_MESSAGE_CHARS);
    try {
      return await this.poster(
        {
          url: `http://127.0.0.1:${cfg.port}/hook/${route}`,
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
