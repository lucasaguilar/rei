import type { ChatMessage } from "../chat/types.js";
import type {
  ModelProvider,
  CompletionOptions,
  ToolDefinition,
  ChatCompletionWithTools,
  ToolStreamDelta,
} from "./model-provider.js";
import {
  openaiCompleteChatWithTools,
  openaiStreamChatWithTools,
  toApiMessage,
} from "./openai-tool-caller.js";
import { getContextWindow, getMaxOutputTokens } from "../config/model-runtime.js";
import { getActiveModelTuning } from "../config/model-tuning.js";
import { configuredSampling, leavesSamplingToServer } from "../config/sampling-source.js";

interface OllamaChatResponse {
  message?: {
    role?: string;
    content?: string;
    thinking?: string; // Ollama 0.6+: thinking models stream reasoning here
  };
  error?: string;
  done?: boolean;
  done_reason?: string; // "stop" | "length" | "abort"
}

const OLLAMA_FETCH_MAX_RETRIES = 1;
const OLLAMA_FETCH_RETRY_DELAY_MS = 900;
const DEFAULT_OLLAMA_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_OLLAMA_KEEP_ALIVE = "30m";

export class OllamaProvider implements ModelProvider {
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly requestTimeoutMs: number;
  private readonly keepAlive: string;
  private readonly ollamaOptions: OllamaRequestOptions;

  constructor(params?: { baseUrl?: string; model?: string }) {
    this.baseUrl = normalizeBaseUrl(
      params?.baseUrl ??
        process.env.OLLAMA_BASE_URL ??
        "http://127.0.0.1:11434",
    );
    this.model = params?.model ?? process.env.OLLAMA_MODEL ?? "llama3.2";
    this.requestTimeoutMs = parseRequestTimeoutMs(
      process.env.OLLAMA_REQUEST_TIMEOUT_MS,
      DEFAULT_OLLAMA_REQUEST_TIMEOUT_MS,
    );
    this.keepAlive = process.env.OLLAMA_KEEP_ALIVE ?? DEFAULT_OLLAMA_KEEP_ALIVE;
    this.ollamaOptions = buildOllamaRequestOptions();
  }

  /** The provider's default model id — lets callers resolve its per-model tuning (rei.config.json). */
  getModel(): string {
    return this.model;
  }

  /** ollamaOptions with the active per-model tuning (rei.config.json) applied on top — so the chat
   *  path honors it too, not just the tools path. Config overrides the env defaults; absent → env. */
  private tunedOptions(): OllamaRequestOptions {
    const t = getActiveModelTuning();
    if (!t) return this.ollamaOptions;
    return {
      ...this.ollamaOptions,
      ...(t.temperature !== undefined ? { temperature: t.temperature } : {}),
      ...(t.topP !== undefined ? { top_p: t.topP } : {}),
      ...(t.topK !== undefined ? { top_k: t.topK } : {}),
      ...(t.frequencyPenalty !== undefined ? { frequency_penalty: t.frequencyPenalty } : {}),
      ...(t.presencePenalty !== undefined ? { presence_penalty: t.presencePenalty } : {}),
    };
  }

  async complete(prompt: string, options?: CompletionOptions): Promise<string> {
    return this.completeChat([{ role: "user", content: prompt }], options);
  }

  async completeChat(
    messages: ChatMessage[],
    options?: CompletionOptions,
  ): Promise<string> {
    const response = await this.fetchChat({
      messages,
      stream: false,
      operation: "request",
      modelOverride: options?.model,
    });

    if (!response.ok) {
      const details = await safeReadText(response);
      throw new Error(
        `Ollama request failed (${response.status} ${response.statusText})${details ? `: ${details}` : ""}`,
      );
    }

    const data = (await response.json()) as OllamaChatResponse;
    if (data.error) {
      throw new Error(`Ollama error: ${data.error}`);
    }

    const content = data.message?.content;
    if (typeof content !== "string") {
      const sanitizedDetails = JSON.stringify({
        hasMessage: !!data.message,
        hasContentProperty:
          data.message != null &&
          Object.prototype.hasOwnProperty.call(data.message, "content"),
        contentType: typeof content,
      });
      throw new Error(
        `Ollama response missing message content or content is not a string: ${sanitizedDetails}`,
      );
    }

    // Empty content on thinking models means num_predict was exhausted by the
    // <think> block. Raise num_predict (32768+ for 35B thinking models).
    if (!content.trim()) {
      const hasThinking = !!data.message?.thinking;
      const hint = hasThinking
        ? `Model used all tokens on thinking. Increase OLLAMA_NUM_PREDICT (32768+ recommended for thinking models).`
        : `Check OLLAMA_NUM_PREDICT (recommended: 16384+).`;
      throw new Error(
        `Ollama returned empty response. ${hint} Current model: ${options?.model ?? this.model}`,
      );
    }

    options?.onFinish?.(data.done_reason ?? "stop");
    return content;
  }

  async *streamChat(
    messages: ChatMessage[],
    options?: CompletionOptions,
  ): AsyncIterable<string> {
    const response = await this.fetchChat({
      messages,
      stream: true,
      operation: "stream",
      modelOverride: options?.model,
    });

    if (!response.ok) {
      const details = await safeReadText(response);
      throw new Error(
        `Ollama stream failed (${response.status} ${response.statusText})${details ? `: ${details}` : ""}`,
      );
    }

    if (!response.body) {
      throw new Error("Ollama stream failed: empty response body");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let inThinking = false;

    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });

      let lineBreak = buffer.indexOf("\n");
      while (lineBreak !== -1) {
        const line = buffer.slice(0, lineBreak).trim();
        buffer = buffer.slice(lineBreak + 1);

        if (line) {
          const data = parseOllamaLine(line);
          if (data.error) {
            throw new Error(`Ollama error: ${data.error}`);
          }
          const content = data.message?.content || "";
          const thinking = data.message?.thinking || "";
          if (data.done) {
            options?.onFinish?.(data.done_reason ?? "stop");
          }
          if (thinking) {
            if (!inThinking) {
              yield "<think>";
              inThinking = true;
            }
            yield thinking;
          } else if (content) {
            if (inThinking) {
              yield "</think>";
              inThinking = false;
            }
            yield content;
          }
        }

        lineBreak = buffer.indexOf("\n");
      }
    }

    const trailing = buffer.trim();
    if (trailing) {
      const data = parseOllamaLine(trailing);
      if (data.error) {
        throw new Error(`Ollama error: ${data.error}`);
      }
      if (data.done) {
        options?.onFinish?.(data.done_reason ?? "stop");
      }
      const content = data.message?.content || "";
      const thinking = data.message?.thinking || "";
      if (thinking) {
        if (!inThinking) {
          yield "<think>";
          inThinking = true;
        }
        yield thinking;
      } else if (content) {
        if (inThinking) {
          yield "</think>";
          inThinking = false;
        }
        yield content;
      }
    }

    if (inThinking) {
      yield "</think>";
    }
  }

  async completeChatWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    options?: CompletionOptions,
  ): Promise<ChatCompletionWithTools> {
    return openaiCompleteChatWithTools({
      // Ollama's OpenAI-compatible API lives under /v1 (native chat is at /api/chat).
      baseUrl: `${this.baseUrl}/v1`,
      headers: {},
      model: options?.model ?? this.model,
      messages,
      tools,
      timeoutMs: this.requestTimeoutMs,
      options,
    });
  }

  async streamChatWithTools(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    onDelta: (delta: ToolStreamDelta) => void,
    options?: CompletionOptions,
  ): Promise<ChatCompletionWithTools> {
    // Same /v1 OpenAI-compat path as completeChatWithTools, but streams reasoning/text deltas live.
    return openaiStreamChatWithTools(
      {
        baseUrl: `${this.baseUrl}/v1`,
        headers: {},
        model: options?.model ?? this.model,
        messages,
        tools,
        timeoutMs: this.requestTimeoutMs,
        options,
      },
      onDelta,
    );
  }

  private async fetchChat(params: {
    messages: ChatMessage[];
    stream: boolean;
    operation: "request" | "stream";
    modelOverride?: string;
  }): Promise<Response> {
    const { messages, stream, operation, modelOverride } = params;
    const endpoint = `${this.baseUrl}/api/chat`;
    const resolvedModel = modelOverride ?? this.model;

    const requestInit: RequestInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: resolvedModel,
        messages: messages.map(toApiMessage).map(toOllamaNativeToolArgs),
        stream,
        keep_alive: this.keepAlive,
        // temperature + repetition penalties live inside the options. tunedOptions() layers the
        // per-model rei.config.json tuning on top of the env defaults (chat path). Non-zero temp +
        // penalties also prevent greedy-decoding repetition loops.
        options: this.tunedOptions(),
      }),
    };

    let lastError: unknown;
    for (let attempt = 0; attempt <= OLLAMA_FETCH_MAX_RETRIES; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        this.requestTimeoutMs,
      );
      try {
        return await fetch(endpoint, {
          ...requestInit,
          signal: controller.signal,
        });
      } catch (error: unknown) {
        lastError = error;
        if (
          attempt === OLLAMA_FETCH_MAX_RETRIES ||
          !isRetryableFetchError(error)
        ) {
          break;
        }
        await sleep(OLLAMA_FETCH_RETRY_DELAY_MS);
      }
    }

    throw new Error(
      buildOllamaFetchFailureMessage({
        operation,
        endpoint,
        model: resolvedModel,
        error: lastError,
        retries: OLLAMA_FETCH_MAX_RETRIES,
        requestTimeoutMs: this.requestTimeoutMs,
      }),
    );
  }
}

interface OllamaRequestOptions {
  num_ctx?: number;
  num_predict?: number;
  num_thread?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  repeat_penalty?: number;
}

// REI_SAMPLING_DEFAULTS=rei only: non-zero temperature + repetition penalties to stop
// cyclic repetition loops ("I will check X. I will check Y. I will check X...").
const DEFAULT_OLLAMA_TEMPERATURE = 0.6;
const DEFAULT_OLLAMA_FREQUENCY_PENALTY = 0.3;
const DEFAULT_OLLAMA_PRESENCE_PENALTY = 0.3;

function parseOllamaLine(line: string): OllamaChatResponse {
  try {
    return JSON.parse(line) as OllamaChatResponse;
  } catch {
    throw new Error("Ollama stream returned invalid JSON line");
  }
}

/**
 * Ollama's NATIVE /api/chat expects `tool_calls[].function.arguments` as a JSON OBJECT,
 * whereas toApiMessage emits the OpenAI-compatible JSON STRING (correct for the /v1 path
 * and for LM Studio/Groq/OpenRouter). Sending the string to /api/chat makes Ollama's
 * parser fail with "Value looks like object, but can't find closing '}' symbol" (400).
 * Parse any string arguments into objects before hitting the native endpoint.
 */
function toOllamaNativeToolArgs(
  msg: Record<string, unknown>,
): Record<string, unknown> {
  const toolCalls = msg.tool_calls;
  if (!Array.isArray(toolCalls)) return msg;
  return {
    ...msg,
    tool_calls: toolCalls.map((tc) => {
      const call = tc as {
        function?: { name?: string; arguments?: unknown };
      };
      const args = call.function?.arguments;
      if (typeof args !== "string") return tc;
      let parsed: unknown = {};
      try {
        parsed = JSON.parse(args || "{}");
      } catch {
        parsed = {};
      }
      return { ...call, function: { ...call.function, arguments: parsed } };
    }),
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

async function safeReadText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim();
  } catch {
    return "";
  }
}

function buildOllamaFetchFailureMessage(params: {
  operation: "request" | "stream";
  endpoint: string;
  model: string;
  error: unknown;
  retries?: number;
  requestTimeoutMs?: number;
}): string {
  const {
    operation,
    endpoint,
    model,
    error,
    retries = 0,
    requestTimeoutMs,
  } = params;
  const raw = error instanceof Error ? error.message : String(error);
  const lower = raw.toLowerCase();

  const hints: string[] = [
    `operation=${operation}`,
    `model=${model}`,
    `endpoint=${endpoint}`,
    `retries=${retries}`,
  ];
  if (typeof requestTimeoutMs === "number") {
    hints.push(`timeoutMs=${requestTimeoutMs}`);
  }

  if (
    lower.includes("timeout") ||
    lower.includes("timed out") ||
    lower.includes("context canceled")
  ) {
    hints.push(
      'Hint: model runner timed out starting. Try a smaller model or pre-warm with `ollama run <model> "hi"`.',
    );
  }

  if (
    lower.includes("econnrefused") ||
    lower.includes("connect") ||
    lower.includes("fetch failed")
  ) {
    hints.push(
      "Hint: check Ollama server with `ollama ps` and `curl http://127.0.0.1:11434/api/tags`.",
    );
  }

  return `Ollama ${operation} failed: ${raw}. ${hints.join(" | ")}`;
}

function isRetryableFetchError(error: unknown): boolean {
  const msg = (
    error instanceof Error ? error.message : String(error)
  ).toLowerCase();
  return (
    msg.includes("fetch failed") ||
    msg.includes("econnreset") ||
    msg.includes("econnrefused") ||
    msg.includes("socket hang up") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("context canceled")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRequestTimeoutMs(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1000) {
    return fallback;
  }
  return Math.floor(parsed);
}

function buildOllamaRequestOptions(): OllamaRequestOptions {
  // Unified budget: REI_CONTEXT_WINDOW (falls back to OLLAMA_NUM_CTX) and
  // REI_MAX_OUTPUT_TOKENS (falls back to OLLAMA_NUM_PREDICT). A context window of
  // 0 means "unknown" → leave num_ctx unset so Ollama uses the model's default.
  const contextWindow = getContextWindow();
  const options: OllamaRequestOptions = {
    num_ctx: contextWindow > 0 ? contextWindow : undefined,
    num_predict: getMaxOutputTokens(),
    num_thread: parseOptionalPositiveInteger(process.env.OLLAMA_NUM_THREAD),
    ...ollamaSampling(),
  };
  // Opt-in only — otherwise Ollama uses its own repeat_penalty default (1.1).
  if (process.env.OLLAMA_REPEAT_PENALTY) {
    options.repeat_penalty = parseOptionalFloat(
      process.env.OLLAMA_REPEAT_PENALTY,
      1.1,
      { min: 1, max: 2 },
    );
  }
  return options;
}

/** Temperature and penalties: what OLLAMA_* configures, the Modelfile's for the rest (see
 *  config/sampling-source); REI's anti-loop defaults only under REI_SAMPLING_DEFAULTS=rei. */
function ollamaSampling(): Pick<OllamaRequestOptions, "temperature" | "frequency_penalty" | "presence_penalty"> {
  const knob = (env: string | undefined, reiDefault: number) =>
    leavesSamplingToServer()
      ? configuredSampling(env)
      : // Float-aware (the old integer parser floored 0.6 → 0, forcing greedy decoding).
        parseOptionalFloat(env, reiDefault, { min: 0, max: 2 });
  const picked = {
    temperature: knob(process.env.OLLAMA_TEMPERATURE, DEFAULT_OLLAMA_TEMPERATURE),
    frequency_penalty: knob(process.env.OLLAMA_FREQUENCY_PENALTY, DEFAULT_OLLAMA_FREQUENCY_PENALTY),
    presence_penalty: knob(process.env.OLLAMA_PRESENCE_PENALTY, DEFAULT_OLLAMA_PRESENCE_PENALTY),
  };
  // An unset key must be absent, not `undefined`: the request body is spread into, and tuned on top.
  return Object.fromEntries(Object.entries(picked).filter(([, v]) => v !== undefined));
}

function parseOptionalPositiveInteger(
  value: string | undefined,
  fallback?: number,
): number | undefined {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseOptionalFloat(
  value: string | undefined,
  fallback: number,
  bounds: { min: number; max: number },
): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < bounds.min || parsed > bounds.max) {
    return fallback;
  }
  return parsed;
}
