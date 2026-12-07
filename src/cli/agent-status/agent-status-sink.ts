export type AgentState = "idle" | "working" | "blocked";

export interface AgentSessionSpec {
  sessionId: string;
  persona?: string;
}

/** A destination that wants to know what REI is doing (Herdr pane, notifier, ...). */
export interface AgentStatusSink {
  readonly enabled: boolean;
  reportState(state: AgentState, opts?: { message?: string; session?: AgentSessionSpec }): void;
  syncSession(spec: AgentSessionSpec): void;
  release(): Promise<void>;
}
