/**
 * Single source of truth for the runtime context/token budget, resolved with
 * clear provider-agnostic `REI_*` names. Legacy provider-specific vars
 * (OLLAMA_NUM_CTX, LLM_STUDIO_MAX_TOKENS, …) are still honored as fallbacks so
 * existing .env files keep working.
 *
 * Resolved here (instead of scattered `process.env` reads) so the context budget,
 * the providers' output cap, and the agent-loop turn limit can never drift apart.
 *
 * Per-model overrides (rei.config.json, via getActiveModelTuning) take precedence over the env
 * defaults here — see docs/model-config-spec.md.
 */
import { getActiveModelTuning, type ModelTuning } from "./model-tuning.js";
import { normalizeProviderName } from "../providers/provider-names.js";
import { configuredSampling, leavesSamplingToServer } from "./sampling-source.js";

function positiveInt(value: string | undefined, fallback: number): number {
  const n = parseInt(value ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Sensible default context windows for CLOUD providers, applied ONLY when no explicit
// REI_CONTEXT_WINDOW is set. Cloud models have large windows, so reusing a small local
// budget (e.g. 61440) would trim/compact prematurely and degrade them. Override per
// provider with <PREFIX>_CONTEXT_WINDOW (e.g. OPENROUTER_CONTEXT_WINDOW=200000) for a
// model whose window differs from the default. Local providers stay 0 (user sets it to
// the loaded window). Defaults are conservative-large; raise via the per-provider var
// for big-context models, lower it for a small one to avoid overflow.
const CLOUD_CONTEXT_DEFAULTS: Record<
  string,
  { window: number; envPrefix: string }
> = {
  openrouter: { window: 128000, envPrefix: "OPENROUTER" },
  gemini: { window: 128000, envPrefix: "GEMINI" },
  groq: { window: 128000, envPrefix: "GROQ" },
  huggingface: { window: 32000, envPrefix: "HF" },
};

/** Per-provider runtime config. Local providers (ollama, lmstudio, mtplx) use contextWindow=0
 *  (no trimming; user sets the loaded window). Cloud providers get a large default so they
 *  aren't trimmed prematurely. */
const PROVIDER_RUNTIME_CONFIGS: Record<
  string,
  {
    contextWindow: number;
    maxOutputTokens?: number;
    tokenLimit?: number;
    supportsToolCalling: boolean;
    supportsReasoning: boolean;
    isLocal: boolean;
  }
> = {
  ollama: { contextWindow: 0, supportsToolCalling: true, supportsReasoning: false, isLocal: true },
  lmstudio: { contextWindow: 0, supportsToolCalling: true, supportsReasoning: false, isLocal: true },
  mtplx: { contextWindow: 0, supportsToolCalling: true, supportsReasoning: false, isLocal: true },
  openrouter: { contextWindow: 128000, supportsToolCalling: true, supportsReasoning: true, isLocal: false },
  gemini: { contextWindow: 128000, supportsToolCalling: true, supportsReasoning: false, isLocal: false },
  groq: { contextWindow: 128000, supportsToolCalling: true, supportsReasoning: false, isLocal: false },
  huggingface: { contextWindow: 32000, supportsToolCalling: true, supportsReasoning: false, isLocal: false },
  mock: { contextWindow: 4096, supportsToolCalling: false, supportsReasoning: false, isLocal: true },
};

/**
 * Total context window REI assumes for trimming (input + output).
 *
 * Resolution order:
 *  0. The active model's `contextWindow` in rei.config.json — beats the env, like every per-model value.
 *  1. `REI_CONTEXT_WINDOW` / `OLLAMA_NUM_CTX` — explicit, any provider.
 *  2. Cloud provider with no explicit value → `<PREFIX>_CONTEXT_WINDOW` override, else a
 *     large per-provider default — so cloud models aren't trimmed prematurely AND the gauge
 *     still shows a sensible %.
 *  3. Local/unknown provider → `0` (no trimming; LM Studio/Ollama windows are user-set).
 *
 * Uses the agent provider when set (it drives the heavy turns), else the primary provider.
 */
export function getContextWindow(): number {
  // Per-model override (rei.config.json) wins — and fixes the "stale global window on model switch"
  // footgun: each model can declare its own window.
  const tuned = getActiveModelTuning()?.contextWindow;
  if (tuned && tuned > 0) return tuned;

  const explicit = positiveInt(
    process.env.REI_CONTEXT_WINDOW ?? process.env.OLLAMA_NUM_CTX,
    0,
  );
  if (explicit > 0) return explicit;

  const provider = normalizeProviderName(
    process.env.AGENT_MODEL_PROVIDER || process.env.MODEL_PROVIDER || "",
  );

  // Check runtime config first (local providers like mtplx/lmstudio have contextWindow=0)
  const runtime = PROVIDER_RUNTIME_CONFIGS[provider];
  if (runtime && runtime.contextWindow === 0) return 0;

  const cloud = CLOUD_CONTEXT_DEFAULTS[provider];
  if (!cloud) return 0; // local/unknown → no trimming (user-configured)

  return positiveInt(
    process.env[`${cloud.envPrefix}_CONTEXT_WINDOW`],
    cloud.window,
  );
}

/**
 * Max output tokens. ONE value used both as the provider's hard cap AND as the
 * budget's response reserve — so what REI reserves always equals what the model
 * can actually emit (they used to be separate and could be set inconsistently).
 */
export function getMaxOutputTokens(): number {
  const tuned = getActiveModelTuning()?.maxTokens;
  if (tuned && tuned > 0) return tuned;
  return positiveInt(
    process.env.REI_MAX_OUTPUT_TOKENS ??
      process.env.LLM_STUDIO_MAX_TOKENS ??
      process.env.OLLAMA_NUM_PREDICT ??
      process.env.HF_MAX_TOKENS ??
      process.env.REI_RESPONSE_RESERVE,
    8192,
  );
}

/**
 * Maximum iterations of the agent tool-calling loop within a single turn. A safety net, not a task
 * budget: at 12 ordinary coding tasks ran out (the same model needed a median of 30 turns on
 * SWE-bench), and 150 is what the clean rei-bench run measured (37/50). Runaway loops have their own
 * guards (no-produce, blocked-repeat, cyclic-repetition).
 */
export function getMaxTurns(): number {
  return positiveInt(process.env.REI_MAX_TURNS, 150);
}

/** Whether the orchestrator may delegate to isolated-context sub-agents (the `delegate` tool).
 *  Opt-in (default OFF): delegation is experimental + model-dependent — enable it to evaluate.
 *  See docs/sub-agent-spec.md. */
export function subAgentsEnabled(): boolean {
  return process.env.REI_SUBAGENT_ENABLED === "true";
}

/** Whether the built-in internet tools (`web_search`, `weather`) are offered and run. Default ON.
 *  REI_WEB_TOOLS=false is for work that must stay offline: on SWE-bench the agent searched the
 *  web for each task's upstream fix, and the score measured copying, not fixing. */
export function webToolsEnabled(): boolean {
  return process.env.REI_WEB_TOOLS !== "false";
}

/** Whether `/runplan` executes each stage in an isolated sub-agent instead of the main session.
 *  Default ON: a plan stage is already the self-contained unit delegation wants, and running the
 *  whole plan in one session makes the last stage reason through every earlier stage's exploration.
 *  Set REI_RUNPLAN_DELEGATE=false to fall back to single-session execution. */
export function runplanDelegationEnabled(): boolean {
  return process.env.REI_RUNPLAN_DELEGATE !== "false";
}

// Values the OpenAI-compatible `reasoning_effort` param accepts (LM Studio rejects others,
// e.g. "on"/"off", with a 400). NOTE: a model may internally collapse these to on/off —
// e.g. qwen3.6-35b-a3b maps "none"→off and low/medium/high→on (a harmless server WARN),
// so granular levels only differ on models that actually support them.
const REASONING_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

/**
 * Translates a level through the active model's `thinkingLevelMap`.
 * Returns the value to send, or undefined when the model declares the level unsupported (`null`) —
 * sending it anyway would be dropped by the backend and read as "applied".
 */
export function mapThinkingLevel(
  level: string,
  map?: Record<string, string | null>,
): string | undefined {
  if (!map || !(level in map)) return level; // no map, or not listed → send as-is
  const mapped = map[level];
  // A value outside the set (`"none": "off"`) is a 400 on every turn — the backend validates the
  // field. Omitting it keeps the session alive; thinkingLevelMapWarning tells the user why.
  return mapped === null || !REASONING_EFFORTS.has(mapped) ? undefined : mapped;
}

const warnedMaps = new Set<string>();

/**
 * Names the entries of a model's `thinkingLevelMap` that cannot work: a key that is not one of
 * REI's levels never matches (a typo is silently ignored), and a value outside the set is never
 * sent (see mapThinkingLevel). Once per model id — the tuning is re-resolved every turn.
 */
export function thinkingLevelMapWarning(tuning: ModelTuning | undefined): string | undefined {
  const map = tuning?.thinkingLevelMap;
  if (!map || warnedMaps.has(tuning.id)) return undefined;
  const bad = Object.entries(map)
    .filter(([key, value]) => !REASONING_EFFORTS.has(key) || (value !== null && !REASONING_EFFORTS.has(value)))
    .map(([key, value]) => `"${key}": ${JSON.stringify(value)}`);
  if (bad.length === 0) return undefined;
  warnedMaps.add(tuning.id);
  return (
    `thinkingLevelMap for ${tuning.id} in rei.config.json has entries REI ignores: ${bad.join(", ")}. ` +
    `Keys and values must be one of ${[...REASONING_EFFORTS].join("|")} (or null for unsupported).`
  );
}

/**
 * Resolves the reasoning level to send, in precedence order:
 *   1. `/think <level>`                     — the most recent explicit instruction
 *   1b. the persona's `reasoningEffort`     — the job's need (a sales reply needs no thinking)
 *   2. the model's `reasoningEffort`        — rei.config.json, per model
 *   3. `REI_REASONING_EFFORT_<MODE>`        — the per-mode default
 *   4. the model's `thinking: "off"`        — the binary shortcut, meaning "none"
 * The winner is then translated through the model's `thinkingLevelMap`, which can rewrite it or
 * drop it when the model does not support that level.
 *
 * This is the OpenAI-standard knob LM Studio honors to cap/disable a reasoning model's
 * thinking phase ("none" disables it entirely). Lets you keep agent turns thinking while
 * making ask/planning snappy, without flipping LM Studio's global toggle. Returns
 * undefined when unset/invalid, so the request omits the field and the model uses its own
 * default. Models/backends that don't support the param simply ignore it.
 */
/** Set by `/think`, cleared by `/think off`. Module-level for the same reason setActiveModelTuning
 *  is: the call sites resolve per turn and don't carry the session. In-memory only — a restart
 *  falls back to the .env, which is the intent (a hot override shouldn't outlive the session). */
let thinkingOverride: string | undefined;

/** `/think <level>`; pass undefined to clear. Value is validated by the caller. */
export function setThinkingOverride(effort: string | undefined): void {
  thinkingOverride = effort;
}

export function getThinkingOverride(): string | undefined {
  return thinkingOverride;
}

/** The values the OpenAI-compatible `reasoning_effort` field accepts, for a UI to offer. */
export function reasoningEffortValues(): string[] {
  return [...REASONING_EFFORTS];
}

export function resolveReasoningEffort(mode?: string, personaEffort?: string): string | undefined {
  const levelMap = getActiveModelTuning()?.thinkingLevelMap;
  // A live `/think` beats everything: it is the most recent explicit instruction from the user.
  // The override stores the ABSTRACT level; translation happens here, so switching models switches
  // the translation with it.
  if (thinkingOverride) return mapThinkingLevel(thinkingOverride, levelMap);
  if (!mode) return undefined;

  // 1b. The persona's. Above the model's because it states what the JOB needs, and the same model
  //     serves the CLI's ask too: tuning the model for the public channel would change both.
  const persona = personaEffort?.trim().toLowerCase();
  if (persona && REASONING_EFFORTS.has(persona)) return mapThinkingLevel(persona, levelMap);

  // 2. The model's own default (rei.config.json). Beats the env for the same reason every other
  //    per-model value does (see resolveAgentSampling): the point of tuning a model is that it needs
  //    something different from the global default. A heavy reasoner wanting xhigh and a fast one
  //    wanting low can now coexist without editing .env on every model switch.
  const tuned = getActiveModelTuning()?.reasoningEffort?.trim().toLowerCase();
  if (tuned && REASONING_EFFORTS.has(tuned)) return mapThinkingLevel(tuned, levelMap);

  // 3. The per-mode env default.
  //    Defensive: tolerate a trailing inline comment (" #...") that a naive .env loader may
  //    have left in the value (e.g. the bash wrapper used to export `none   # note` verbatim,
  //    which failed the set check → reasoning silently stayed ON). reasoning_effort values
  //    never contain '#', so splitting on it is safe.
  const raw = process.env[`REI_REASONING_EFFORT_${mode.toUpperCase()}`]
    ?.split("#")[0]
    .trim()
    .toLowerCase();
  if (raw && REASONING_EFFORTS.has(raw)) return mapThinkingLevel(raw, levelMap);

  // 4. The binary `thinking` intent. "off" → reasoning_effort:none (the lever LM Studio honors);
  //    "on"/unset → the model's own default (undefined). The mlx_lm /no_think lever is a later
  //    phase; see docs/model-config-spec.md.
  const thinking = getActiveModelTuning()?.thinking;
  if (thinking === "off") return "none";
  return undefined;
}

/**
 * Whether to RE-SEND the model's prior `reasoning_content` to it on the later calls of the SAME turn
 * (the tool-calling loop). Never across turns: the stored history always drops it. Single source of
 * truth for the whole pipeline.
 *
 * DEFAULT ON (REI_PRESERVE_THINKING=false turns it off; `preserveThinking` per model in
 * rei.config.json wins over both). Measured: without it Qwen4 on Splash lost its plan every call and
 * never finished a hard task — 0/5 off, 5/5 on, and better or equal on two more tasks (bench,
 * 2026-12-19). It is also what the model's own chat template renders and what Pi does. The cost is
 * model-specific — an older local model echoed re-fed thoughts into repetition loops (2026-06-30) —
 * so a model like that gets `preserveThinking: false`, and the loop guard still stands behind it.
 */
export function preserveThinkingEnabled(): boolean {
  // The active model's tuning decides first — see ModelTuning.preserveThinking.
  const perModel = getActiveModelTuning()?.preserveThinking;
  if (typeof perModel === "boolean") return perModel;
  return process.env.REI_PRESERVE_THINKING !== "false";
}

function floatInRange(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = parseFloat(value ?? "");
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export interface AgentSampling {
  /** Undefined only when the server is left to pick (see sampling-source): then it is not sent. */
  temperature?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  /** From per-model tuning only (config-only, no env knob). Sent to the model when defined. top_k,
   *  min_p and repetition_penalty are non-OpenAI-standard extensions local runtimes accept;
   *  all are omitted unless configured, so an unset field is never invented. */
  topP?: number;
  topK?: number;
  minP?: number;
  repetitionPenalty?: number;
}

/**
 * Sampling parameters for the agent/tools path (the shared OpenAI-compatible
 * `completeChatWithTools`). Provider-agnostic — it serves Ollama, OpenRouter, LM Studio
 * and Groq, so it is NOT coupled to any provider's own env names.
 *
 * The tools path historically hardcoded `temperature: 0` (greedy). Greedy decoding is the
 * #1 cause of repetition loops on local models — REI's own non-tools chat path already
 * avoids it (mild temperature + repetition penalties). The agent is exactly where loops
 * bite, yet it was decoding greedily. Defaults here add a mild temperature + frequency /
 * presence penalties to break those loops at the source (complementing the degenerate-guard,
 * which only catches a loop AFTER it starts).
 *
 * Those defaults now apply only under REI_SAMPLING_DEFAULTS=rei: by default a knob nobody set is
 * left out, so the server applies the model's own published sampling (see config/sampling-source).
 *
 * Override per knob (the model's block in rei.config.json wins over these):
 *   REI_AGENT_TEMPERATURE         (REI default 0.3; set 0 for deterministic tool-calls, e.g. cloud)
 *   REI_AGENT_FREQUENCY_PENALTY   (REI default 0.3)
 *   REI_AGENT_PRESENCE_PENALTY    (REI default 0.3)
 */
export function resolveAgentSampling(leaveUnsetToServer = leavesSamplingToServer()): AgentSampling {
  // Per-model tuning (rei.config.json) wins over the global env knob for each parameter. With
  // neither, the server's own default (the model's) or, under REI_SAMPLING_DEFAULTS=rei, REI's 0.3.
  const t = getActiveModelTuning();
  const pick = (value: number | undefined, env: string | undefined): number | undefined => {
    if (value !== undefined) return clampFloat(value, 0, 2);
    if (leaveUnsetToServer) return configuredSampling(env);
    return floatInRange(env, 0.3, 0, 2);
  };
  return {
    temperature: pick(t?.temperature, process.env.REI_AGENT_TEMPERATURE),
    frequencyPenalty: pick(t?.frequencyPenalty, process.env.REI_AGENT_FREQUENCY_PENALTY),
    presencePenalty: pick(t?.presencePenalty, process.env.REI_AGENT_PRESENCE_PENALTY),
    topP: t?.topP,
    topK: t?.topK,
    minP: t?.minP,
    repetitionPenalty: t?.repetitionPenalty,
  };
}

/** Clamps a numeric config value into [min,max] (out-of-range → nearest bound). */
function clampFloat(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
