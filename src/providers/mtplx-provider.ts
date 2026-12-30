import type { ChatMessage } from "../chat/types.js";
import type {
  ModelProvider,
  CompletionOptions,
  ToolDefinition,
  ChatCompletionWithTools,
  ToolStreamDelta,
} from "./model-provider.js";
import { OpenAiCompatibleProvider } from "./openai-compatible-provider.js";
import {
  forwardsTemplateKwargsFromEnv,
  normalizeBaseUrl,
  parseFloatEnv,
  parseRequestTimeoutMs,
} from "./provider-env.js";

/**
 * MTPLX provider — thin wrapper around the OpenAI-compatible base.
 *
 * Customizes only:
 *   - Env var prefix (MTPLX_*)
 *   - Default base URL (localhost:8000/v1)
 *   - Default API key ("") — MTPLX requires no auth by default
 *
 * Everything else (streaming, tool calling, reasoning, penalties) is handled by the base class.
 */
export class MtplxProvider extends OpenAiCompatibleProvider {
  protected samplingEnvPrefix = "MTPLX";
  constructor(params?: { baseUrl?: string; apiKey?: string; model?: string }) {
    super();

    this.baseUrl = normalizeBaseUrl(
      params?.baseUrl ?? process.env.MTPLX_BASE_URL ?? DEFAULT_MTPLX_BASE_URL,
    );
    this.apiKey = params?.apiKey ?? process.env.MTPLX_API_KEY ?? "";
    // MTPLX DOES forward chat_template_kwargs to the template (verified: enable_thinking:false turned
    // thinking off completely, reasoning_tokens=0). It is the only way to send Qwen3.8 its reasoning
    // level, because that is a template variable, not an engine parameter.
    // Can be disabled with MTPLX_TEMPLATE_KWARGS=false if the server's behaviour changes.
    this.forwardsTemplateKwargs = forwardsTemplateKwargsFromEnv("MTPLX", true);
    this.model = params?.model ?? process.env.MTPLX_MODEL ?? "";
    this.requestTimeoutMs = parseRequestTimeoutMs(
      process.env.MTPLX_REQUEST_TIMEOUT_MS,
      DEFAULT_MTPLX_REQUEST_TIMEOUT_MS,
    );
    this.temperature = parseFloatEnv(
      process.env.MTPLX_TEMPERATURE,
      DEFAULT_MTPLX_TEMPERATURE,
      { min: 0, max: 2 },
    );
    this.repeatPenalty = process.env.MTPLX_REPEAT_PENALTY
      ? parseFloatEnv(process.env.MTPLX_REPEAT_PENALTY, 1.1, { min: 1, max: 2 })
      : undefined;
    this.frequencyPenalty = parseFloatEnv(
      process.env.MTPLX_FREQUENCY_PENALTY,
      DEFAULT_MTPLX_FREQUENCY_PENALTY,
      { min: 0, max: 2 },
    );
    this.presencePenalty = parseFloatEnv(
      process.env.MTPLX_PRESENCE_PENALTY,
      DEFAULT_MTPLX_PRESENCE_PENALTY,
      { min: 0, max: 2 },
    );
  }
}

// ── MTPLX-specific defaults (overridable via MTPLX_* env vars) ──────────

const DEFAULT_MTPLX_BASE_URL = "http://localhost:8000/v1";
const DEFAULT_MTPLX_REQUEST_TIMEOUT_MS = 600_000; // 10 minutes fallback for local inference
const DEFAULT_MTPLX_TEMPERATURE = 0.6;
const DEFAULT_MTPLX_FREQUENCY_PENALTY = 0.3;
const DEFAULT_MTPLX_PRESENCE_PENALTY = 0.3;
