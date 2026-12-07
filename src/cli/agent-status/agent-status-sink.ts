export type AgentState = "idle" | "working" | "blocked";

export interface AgentSessionSpec {
  sessionId: string;
  persona?: string;
}

export interface AgentStatusContext {
  workspacePath?: string;
  launchCwd?: string;
  noAutoIndex?: boolean;
  verbose?: boolean;
}

/** A destination that wants to know what REI is doing (Herdr pane, notifier, ...). */
export interface AgentStatusSink {
  readonly enabled: boolean;
  reportState(state: AgentState, opts?: { message?: string; session?: AgentSessionSpec }): void;
  syncSession(spec: AgentSessionSpec): void;
  /**
   * Releases destination ownership. Only invoked after at least one `reportState()` call
   * (e.g. skipped for fast one-shot runs that exit before the `working` debounce), and must
   * remain idempotent.
   */
  release(): Promise<void>;
}
