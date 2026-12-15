/**
 * Can the session's own model read images? Asked of its backend, never guessed.
 *
 * Used when no vision model is configured: most current local models are multimodal, so skipping the
 * image was wasteful. But a server may silently drop an image sent to a text-only model, and the
 * model then describes something it never saw — so only a catalog that SAYS "image" counts.
 *
 * @module rei/tools/vision-fallback
 */
import type { SessionMode } from "../chat/types.js";
import {
  resolveEndpointForActiveProvider,
  resolveModelForMode,
} from "../providers/provider-factory.js";
import { normalizeProviderName } from "../providers/provider-names.js";

export interface ActiveModelVision {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** undefined = the backend did not say (unreachable, or its catalog has no such field). */
  seesImages: boolean | undefined;
}

/** A catalog row, in the three dialects that state the capability. */
interface CatalogModel {
  id?: string;
  /** LM Studio's native API. */
  type?: string;
  /** oMLX. */
  model_type?: string;
  /** OpenRouter. */
  architecture?: { input_modalities?: string[] };
}

const CATALOG_TIMEOUT_MS = 3_000;

/** Where each provider lives when its <PROVIDER>_BASE_URL is unset. Others need the variable. */
const DEFAULT_BASE_URL: Record<string, string> = {
  lmstudio: "http://localhost:1234/v1",
  omlx: "http://127.0.0.1:8000/v1",
  openrouter: "https://openrouter.ai/api/v1",
};

/** Definite answers only: a server that was down a moment ago deserves to be asked again. */
const known = new Map<string, boolean>();

function readCapability(entry: CatalogModel | undefined): boolean | undefined {
  const modalities = entry?.architecture?.input_modalities;
  if (modalities) return modalities.includes("image");
  const kind = entry?.model_type ?? entry?.type;
  if (kind === "vlm") return true;
  if (kind === "llm") return false;
  return undefined;
}

async function askBackend(
  provider: string,
  baseUrl: string,
  apiKey: string,
  model: string,
): Promise<boolean | undefined> {
  const key = `${baseUrl} ${model}`;
  const remembered = known.get(key);
  if (remembered !== undefined) return remembered;

  // LM Studio's OpenAI-compatible /v1/models lists bare ids; the type is only in its native API.
  const url =
    provider === "lmstudio"
      ? `${baseUrl.replace(/\/v1$/, "")}/api/v0/models`
      : `${baseUrl}/models`;
  try {
    const res = await fetch(url, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    if (!res.ok) return undefined;
    const { data } = (await res.json()) as { data?: CatalogModel[] };
    const sees = readCapability(data?.find((m) => m.id === model));
    if (sees !== undefined) known.set(key, sees);
    return sees;
  } catch {
    return undefined;
  }
}

/** The active model and whether it reads images; null when there is no model or address to ask. */
export async function probeActiveModelVision(mode: SessionMode): Promise<ActiveModelVision | null> {
  const provider = normalizeProviderName(process.env.MODEL_PROVIDER ?? "lmstudio");
  // Helper roles follow MODEL_PROVIDER, never AGENT_MODEL_PROVIDER (see resolveModelForRole). With a
  // dedicated agent backend its model does not exist on this one, so the shared model is the one to use.
  const agentBackend = normalizeProviderName(process.env.AGENT_MODEL_PROVIDER || provider);
  const model = resolveModelForMode(agentBackend === provider ? mode : "ask");
  const endpoint = resolveEndpointForActiveProvider();
  const baseUrl = (endpoint.baseUrl ?? DEFAULT_BASE_URL[provider])?.replace(/\/+$/, "");
  if (!model || !baseUrl) return null;

  const apiKey = endpoint.apiKey ?? "";
  return { baseUrl, apiKey, model, seesImages: await askBackend(provider, baseUrl, apiKey, model) };
}
