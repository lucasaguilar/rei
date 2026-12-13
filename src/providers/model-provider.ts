import type { ChatMessage } from "../chat/types.js";

export interface CompletionOptions {
  model?: string;
  /** OpenAI-standard reasoning budget ("none" | "low" | "medium" | "high"). Sent to
   *  backends that support it (e.g. LM Studio) to cap/disable a reasoning model's
   *  thinking phase; omitted when undefined. */
  reasoningEffort?: string;
  /** Called when generation finishes. reason is "stop", "length" (truncated), "tool_calls", etc. */
  onFinish?: (reason: string) => void;
}

// ── Structured tool calling ──────────────────────────────────────────────────

export interface ToolParameterSchema {
  type: string;
  description?: string;
  properties?: Record<string, ToolParameterSchema>;
  items?: ToolParameterSchema;
  required?: string[];
  enum?: string[];
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, ToolParameterSchema>;
      required: string[];
    };
  };
  /**
   * When true, the tool result must be fed back to the model so it can act on
   * it (e.g. MCP tools that chain multiple calls before producing an edit).
   * When false or absent, the result is shown to the user only (fire-and-forget,
   * e.g. weather, web search).
   */
  modelFeedback?: boolean;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string; // JSON-encoded string
  };
}

/**
 * Token counts reported by the backend for a single completion. All fields are optional:
 * providers (or backends) that don't report usage leave them absent, and callers fall
 * back to character-based estimation. Values are the provider's own numbers — never a guess.
 */
export interface TokenUsage {
  promptTokens?: number;      // PEAK tokens in a request this turn (the biggest single prompt sent)
  completionTokens?: number;  // tokens generated (includes reasoning + tool-call JSON)
  /** Tokens in the LAST request of the turn — the context as it stands now, which is what the
   *  sticky gauge must show. It differs from the peak only when the history SHRANK mid-turn, i.e.
   *  after a compaction: the peak is then a state that no longer exists. */
  lastPromptTokens?: number;
  /** Tokens of the calls whose generation was timed, and the time spent generating them. The
   *  turn's speed is measured over this alone: an agent turn's wall clock also holds tool runs, the
   *  prefill of every call, and waits on the user, and dividing by it reported ~5 tok/s for a model
   *  decoding at 80. Absent when no call was observed streaming. */
  decode?: { tokens: number; ms: number };
}

export interface ChatCompletionWithTools {
  content: string;        // text portion of the response (may be empty)
  toolCalls: ToolCall[];  // structured tool calls (may be empty)
  finishReason: string;   // "stop" | "tool_calls" | "length" | ...
  reasoning?: string;     // model reasoning (reasoning_content) — present for reasoning models
                          // even when content is empty (e.g. qwen3.6 in tool-calling mode)
  usage?: TokenUsage;     // real token counts from the backend, when reported (see above)
  /** Set when the stream was cut short by a consumer rather than by the model — today, the loop
   *  guard. The content is whatever had arrived; the caller should say so rather than present it
   *  as a finished answer. */
  stoppedEarly?: "repetition";
}

/** A live fragment surfaced while streaming a tool-calling completion (see streamChatWithTools). */
export interface ToolStreamDelta {
  type: "text" | "reasoning";
  content: string; // incremental fragment (not the accumulated buffer)
}

/**
 * What a delta consumer may answer.
 *
 * `"stop"` asks the provider to end the stream NOW and return what it has. It exists so a policy
 * that lives outside the provider — the loop guard — can cut a runaway generation without
 * throwing: an exception would lose the accumulated response and send the caller down its
 * non-streaming fallback, re-running the very call we are trying to stop.
 */
export type ToolStreamVerdict = void | "stop";

// ── Provider interface ───────────────────────────────────────────────────────

export interface ModelProvider {
  complete(prompt: string, options?: CompletionOptions): Promise<string>;
  completeChat(messages: ChatMessage[], options?: CompletionOptions): Promise<string>;
  /** The provider's default model id, when it exposes one — used to resolve per-model tuning. */
  getModel?(): string;
  streamChat?(messages: ChatMessage[], options?: CompletionOptions): AsyncIterable<string>;
  /** Structured function/tool calling. Optional — providers that don't support it return undefined. */
  completeChatWithTools?(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: CompletionOptions,
  ): Promise<ChatCompletionWithTools>;
  /**
   * Streaming variant of completeChatWithTools: surfaces text/reasoning fragments live via
   * `onDelta` while accumulating tool calls, then resolves to the SAME ChatCompletionWithTools as
   * the non-streaming call. Optional — callers fall back to completeChatWithTools when absent.
   */
  streamChatWithTools?(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    onDelta: (delta: ToolStreamDelta) => ToolStreamVerdict,
    options?: CompletionOptions,
  ): Promise<ChatCompletionWithTools>;
}
