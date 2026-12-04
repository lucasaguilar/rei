/**
 * Reads a model's official sampling recipe from its Hugging Face card, for the setup wizard.
 *
 * The wizard used to propose REI's own guess (temp 0.35 …) for every model, so following the model
 * maker's recipe meant finding the card and editing rei.config.json by hand. `generation_config.json`
 * is the machine-readable part of the card: reading it is deterministic, no model interprets prose.
 * Quantized repos (GGUF, MLX) rarely carry one, so `cardData.base_model` is followed one hop to the
 * original — unsloth/Qwen4-35B-A3B-GGUF → Qwen/Qwen4-35B-A3B.
 *
 * Every failure (offline, 404, a server id that is not a repo) returns null: the wizard then falls
 * back to its family table, so setup never blocks on the network.
 */

const HF = 'https://huggingface.co';
const TIMEOUT_MS = 4000;

/** The Hugging Face repo an id names, or null. LM Studio short ids and Ollama tags are not repos;
 *  a runtime's quantization tag ("…@4bit") is not part of the repo name. */
export function hfRepoId(modelId) {
    const id = String(modelId || '').trim().replace(/@[^/]*$/, '');
    return /^[\w.-]+\/[\w.-]+$/.test(id) ? id : null;
}

async function getJson(url, fetchImpl) {
    try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        return res.ok ? await res.json() : null;
    } catch {
        return null;
    }
}

const inRange = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

/** Only the fields the card declares, and only valid ones: a value REI would clamp or the backend
 *  would reject is worse than leaving REI's default in place. */
function samplingFrom(gen) {
    // Greedy decoding declared: its temperature is a leftover, not a recipe to sample with.
    if (!gen || gen.do_sample === false) return null;
    const out = {};
    if (inRange(gen.temperature, 0, 2)) out.temperature = gen.temperature;
    if (inRange(gen.top_p, 0, 1) && gen.top_p > 0) out.topP = gen.top_p;
    if (Number.isInteger(gen.top_k) && gen.top_k > 0) out.topK = gen.top_k;
    return Object.keys(out).length > 0 ? out : null;
}

/** `{ temperature?, topP?, topK?, source }` from the card, or null when there is nothing to use. */
export async function fetchCardSampling(modelId, fetchImpl = fetch) {
    const repo = hfRepoId(modelId);
    if (!repo) return null;
    const info = await getJson(`${HF}/api/models/${repo}`, fetchImpl);
    const base = [info?.cardData?.base_model].flat().find(b => typeof b === 'string' && hfRepoId(b));
    for (const candidate of [base, repo].filter(Boolean)) {
        const source = `${HF}/${candidate}/resolve/main/generation_config.json`;
        const sampling = samplingFrom(await getJson(source, fetchImpl));
        if (sampling) return { ...sampling, source };
    }
    return null;
}
