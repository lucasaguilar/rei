import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, execSync } from 'child_process';
import { select, text, password, confirm, note, intro, isCancel, cancel, spinner } from '@clack/prompts';
import { fileURLToPath, pathToFileURL } from 'url';
import dotenv from 'dotenv';
import { fetchCardSampling } from './model-card.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });

// Mirrors PREFIX_ALIASES in src/load-env.ts — this script is shipped standalone and never imports
// that module. Without it the preflight read only LLM_STUDIO_*, so a project written with the
// documented LMSTUDIO_* failed with "no LLM_STUDIO_MODEL set" and a LMSTUDIO_BASE_URL on another
// machine was silently replaced by localhost. The new spelling feeds the old, never overwrites it.
for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('LMSTUDIO_') || value === undefined) continue;
    const legacy = `LLM_STUDIO_${key.slice('LMSTUDIO_'.length)}`;
    if (process.env[legacy] === undefined) process.env[legacy] = value;
}

let PROJECTS = [];
let PROVIDERS = [];
const CUSTOM = '[ enter custom model... ]';

// ─── Provider taxonomy & onboarding metadata ────────────────────────────────
// Cloud providers authenticate with an API key; local providers expose an
// OpenAI-compatible endpoint we can probe for models (the probe IS the validation).
const CLOUD_PROVIDERS = ['openrouter', 'gemini', 'groq', 'huggingface'];
const LOCAL_PROVIDERS = ['ollama', 'lmstudio', 'mtplx', 'omlx', 'openai-compat'];

/**
 * The providers the menu offers, in the order it offers them: local first, because that is what REI
 * is for and the order is itself the recommendation.
 *
 * Derived from the taxonomy. The menu used to be `Object.keys(PROVIDER_MODELS)` — read from a
 * launcher config file the wizard created for you — so a file documented as "your paths and models"
 * silently decided which backends existed: a typo added one that could not work, and a provider left
 * out of it could not be chosen at all. A fresh install listed seven of the ten, so a new user
 * holding a Groq key could not select Groq. That file is gone; this is the source now.
 *
 * `mock` is deliberately absent: it is a valid name (scriptable, used by the tests) but not something
 * to put in front of someone setting up their first session.
 */
export function menuProviders() {
    return [...LOCAL_PROVIDERS, ...CLOUD_PROVIDERS];
}

/** Every provider name REI actually understands. `mock` is real (scriptable, used by the tests) and
 *  belongs here so listing it is not an error. */
const KNOWN_PROVIDER_NAMES = [...CLOUD_PROVIDERS, ...LOCAL_PROVIDERS, 'mock'];

/** Levenshtein distance, iterative and small — enough to tell a typo from a different word. */
function editDistance(a, b) {
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = prev[0];
        prev[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            const next = Math.min(prev[j] + 1, prev[j - 1] + 1, diagonal + cost);
            diagonal = prev[j];
            prev[j] = next;
        }
    }
    return prev[b.length];
}

/** The known provider `name` is probably a typo of, or undefined when it resembles none.
 *  Two edits at most: `llmstudio`→`lmstudio` is one, and anything further apart is a different word,
 *  where "did you mean X?" would send the reader somewhere wrong. */
export function suggestProvider(name) {
    const candidate = String(name || '').trim().toLowerCase();
    if (!candidate) return undefined;
    let best;
    let bestDistance = Infinity;
    for (const known of KNOWN_PROVIDER_NAMES) {
        const d = editDistance(candidate, known);
        if (d < bestDistance) { bestDistance = d; best = known; }
    }
    return bestDistance > 0 && bestDistance <= 2 ? best : undefined;
}

// Env var that holds each cloud provider's API key (HF uses HF_TOKEN, not HF_API_KEY).
const API_KEY_VAR = {
    openrouter: 'OPENROUTER_API_KEY',
    gemini: 'GEMINI_API_KEY',
    groq: 'GROQ_API_KEY',
    huggingface: 'HF_TOKEN',
};
const API_KEY_URL = {
    openrouter: 'https://openrouter.ai/keys',
    gemini: 'https://aistudio.google.com/app/apikey',
    groq: 'https://console.groq.com/keys',
    huggingface: 'https://huggingface.co/settings/tokens',
};

// Default endpoint prefilled when configuring a local provider (host + port).
const LOCAL_DEFAULT_URL = {
    ollama: 'http://127.0.0.1:11434',
    lmstudio: 'http://127.0.0.1:1234/v1',
    mtplx: 'http://127.0.0.1:8000/v1',
    omlx: 'http://127.0.0.1:8000/v1',
    'openai-compat': 'http://127.0.0.1:8000/v1',
};
// Concrete "how to get it running" hint shown when a local server can't be reached.
const LOCAL_HINT = {
    ollama: 'Ollama: install from https://ollama.com, then `ollama serve` and `ollama pull <model>`.',
    lmstudio: 'LM Studio: open the app → Developer tab → Start Server (default http://localhost:1234).',
    mtplx: 'MTPLX: start the server (e.g. :8000) — set the URL + API key when prompted above.',
    omlx: 'oMLX: open the app (or `omlx serve`) — it answers 401 without a key, so set OMLX_API_KEY too.',
    'openai-compat': 'Any OpenAI-compatible server (vLLM, SGLang, llama.cpp, LiteLLM): give the URL and, if it needs one, the key.',
};

// Curated last-resort model lists — used ONLY when the live server/list is unreachable.
// Kept minimal (they age fast); [custom] always lets the user type anything else.
const KNOWN_MODELS = {
    ollama: ['qwen3.8:27b-mlx', 'qwen3.6:35b-a3b-coding-nvfp4', 'llama3.2'],
    lmstudio: ['ornith-1.5-35b-a3b-mlx', 'qwen/qwen3.6-27b', 'qwen/qwen3-vl-4b'],
    mtplx: ['mtplx-qwen38-27b-optimized-speed'],
    omlx: ['Qwen3.8-27B-MLX-4bit', 'Ornith-1.5-35B-A3B-MLX-4bit', 'gemma-4-26B-A4B-it-QAT-MLX-4bit'],
    'openai-compat': [],
    openrouter: ['qwen/qwen3.6-plus', 'deepseek/deepseek-r1', 'openai/gpt-4o-mini', 'auto'],
    gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
    huggingface: ['Qwen/Qwen2.5-Coder-32B-Instruct'],
};

// A value is a "placeholder" (as-if-unset) if empty or matches the .env.example stubs
// the bash wrapper already filters (your_..._here / placeholder).
const isPlaceholder = (v) => !v || /_here$|^your_|placeholder/i.test(String(v).trim());

/** Curated names to offer when no live list exists: a cloud provider (never probed) or a local server
 *  that could not be reached. The live probe beats it whenever there is one. */
function knownFallback(provider) {
    return KNOWN_MODELS[provider] ?? [];
}

/** Accepts "host:port", "http://host:port", with or without a trailing /v1. Normalizes to a
 *  scheme-qualified base WITHOUT a trailing /v1 (callers append /v1/models). */
function normalizeEndpoint(input) {
    let url = String(input || '').trim();
    if (!url) return '';
    if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
    return url.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/** The BASE_URL form each provider's runtime client expects to be STORED (env var).
 *  ollama stores the ROOT (its client appends `/v1` itself); lmstudio/mtplx clients append
 *  `/chat/completions` directly to the base, so their BASE_URL must END in `/v1`. `normalized` is a
 *  scheme-qualified base WITHOUT `/v1` (as produced by normalizeEndpoint). */
function providerBaseUrl(provider, normalized) {
    return provider === 'ollama' ? normalized : `${normalized}/v1`;
}

/** Probes an OpenAI-compatible /v1/models endpoint. Returns { models, reachable, status, error? }.
 *  `reachable:false` distinguishes "server down / bad URL" from "auth failed" (status 401/403). */
/** model id (lowercased) → context length the server reported during the probe, when it exposes one.
 *  Populated by probeModels and read by defaultTuning, so a fresh config starts with the REAL window
 *  instead of a guess. Module-level because the wizard is one short-lived run. */
const PROBED_CONTEXT = new Map();

/** Fallback window when the server doesn't publish one. 32768 was too tight: REI sends the agent's
 *  context untrimmed, and a cramped window is what broke tool-calling before (it looked like a bad
 *  quantization until the window turned out to be the cause). Every local model REI targets today
 *  handles 64k. It must NOT exceed what the server actually loaded — the note at Step 7 says so. */
const DEFAULT_LOCAL_CONTEXT = 65536;

const PROBE_TIMEOUT_MS = 4000;

/** Hints keyed by the socket error Node's fetch puts in `err.cause.code`. */
const PROBE_ERROR_HINTS = {
    ECONNREFUSED: 'connection refused — server not running, or wrong port',
    EHOSTUNREACH: 'host unreachable — on macOS, allow your terminal under System Settings → Privacy & Security → Local Network (curl is exempt, Node is not)',
    ENETUNREACH: 'network unreachable — check the IP and that both machines share a network',
    ENOTFOUND: 'unknown hostname — check the spelling, or use the IP',
    ETIMEDOUT: 'connection timed out — a firewall may be dropping the traffic',
};

/** Turns a probe failure into the reason the user needs. The probe used to swallow it in a bare
 *  `catch {}`, so a stopped server, a macOS Local Network block and a slow reply all read as the
 *  same "Could not reach" — and a user whose curl worked had nothing to go on. */
function describeProbeError(err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return `timed out after ${PROBE_TIMEOUT_MS / 1000}s — the server accepted nothing in time`;
    }
    const code = err?.cause?.code ?? err?.code;
    if (code) {
        const detail = PROBE_ERROR_HINTS[code] ?? err?.cause?.message ?? err?.message ?? '';
        return `${code}: ${detail}`;
    }
    // "fetch failed" says nothing; the cause ("bad port", "invalid URL") is the useful part.
    return err?.cause?.message || err?.message || String(err);
}

async function probeModels(baseUrl, apiKey) {
    const base = normalizeEndpoint(baseUrl);
    if (!base) return { models: [], reachable: false, status: 0, error: 'no endpoint given' };
    try {
        const res = await fetch(`${base}/v1/models`, {
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
            signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (!res.ok) return { models: [], reachable: true, status: res.status };
        const data = await res.json();
        const models = (data.data || []).map(m => {
            // Some servers (MTPLX, vLLM) publish the loaded context length here; LM Studio and
            // Ollama do not. When it's there it beats any guess — it's what's ACTUALLY loaded.
            const ctx = Number(m.context_length ?? m.max_context_length ?? m.max_model_len);
            if (m.id && Number.isFinite(ctx) && ctx > 0) {
                PROBED_CONTEXT.set(String(m.id).trim().toLowerCase(), ctx);
            }
            return m.id;
        }).filter(Boolean);
        return { models, reachable: true, status: 200 };
    } catch (err) {
        return { models: [], reachable: false, status: 0, error: describeProbeError(err) };
    }
}

/** Upserts KEY=value into dotenv-style text. Replaces an existing ACTIVE line (all occurrences, so
 *  stale duplicates can't linger) or appends. Idempotent: re-running with the same values is a no-op.
 *  Uses a replacement FUNCTION so a `$` in the value is never interpreted as a regex backreference
 *  (critical — API keys / tokens can contain `$`). Commented `# KEY=` lines are left untouched. */
function upsertEnvLine(content, key, value) {
    const line = `${key}=${value}`;
    if (!new RegExp(`^${key}=.*$`, 'm').test(content)) {
        return `${content}${content && !content.endsWith('\n') ? '\n' : ''}${line}\n`;
    }
    // Replace the first active occurrence in place; drop any later duplicates so no stale value lingers.
    let done = false;
    return content.replace(new RegExp(`^${key}=.*(\\r?\\n|$)`, 'mg'), (_m, nl) => {
        if (done) return '';
        done = true;
        return line + (nl || '\n');
    });
}

/** Applies every envVars entry to dotenv text (skips undefined). Non-destructive: any line the
 *  wizard didn't set — other vars, comments, blank lines — is preserved exactly. */
function applyEnvVars(content, envVars) {
    let out = content;
    for (const [key, value] of Object.entries(envVars)) {
        if (value === undefined) continue;
        out = upsertEnvLine(out, key, value);
    }
    return out;
}

/** Writes/updates a single key in the GLOBAL ~/.rei/.env (secrets + machine-level endpoints
 *  live here so they're reused across every workspace; the wrapper loads it before the repo .env). */
function writeGlobalEnv(key, value) {
    const dir = path.join(os.homedir(), '.rei');
    const file = path.join(dir, '.env');
    try {
        fs.mkdirSync(dir, { recursive: true });
        const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        fs.writeFileSync(file, upsertEnvLine(content, key, value).trimEnd() + '\n', 'utf8');
        return true;
    } catch (err) {
        console.error(`⚠️  Could not save ${key} to ~/.rei/.env:`, err.message);
        return false;
    }
}

/**
 * Persists an env var to ALL the places that matter, so a wizard change actually takes effect:
 *   1. process.env      — live for this run (probes, preflight, the spawned session).
 *   2. envVars          — written to the PROJECT .env at Step 7. THIS is the file that WINS
 *                         (load-env.ts loads the workspace .env with override:true), so without
 *                         it a new endpoint/key is silently shadowed by the project's old value.
 *   3. ~/.rei/.env      — global fallback reused by fresh workspaces that have no project value.
 */
function persistEnv(envVars, key, value) {
    process.env[key] = value;
    if (envVars) envVars[key] = value;
    writeGlobalEnv(key, value);
}

/**
 * Resolves the workspace list and the provider menu.
 *
 * It used to CREATE `scripts/launch-rei.config.js` on first run — copying the example, or writing a
 * stub when that was missing — and then read `PROJECTS` and `PROVIDER_MODELS` out of it. Nobody asked
 * for that file, and it cost two bugs: a typo in a provider key added a menu option that could not
 * work (`llmstudio` for `lmstudio`, which silently skipped the endpoint probe), and a provider left
 * out of the file could not be chosen at all — a fresh install offered seven of the ten.
 *
 * Neither field was needed. The workspace list already includes the cwd, and the curated model names
 * live in KNOWN_MODELS, compiled in.
 */
async function loadConfiguration() {
    // A user who edited one deserves to know it stopped mattering. Silently ignoring it is the one
    // outcome worse than reading it.
    const staleConfig = path.join(__dirname, 'launch-rei.config.js');
    if (fs.existsSync(staleConfig)) {
        console.warn(
            `ℹ️  ${staleConfig} is no longer read — the provider menu comes from REI itself and the\n` +
            `   workspace is the directory you run \`rei\` in. You can delete the file.`,
        );
    }

    const cwd = process.cwd();
    if (!PROJECTS.includes(cwd)) {
        PROJECTS.unshift(cwd);
    }

    const envWorkspace = process.env.REI_WORKSPACE_PATH;
    if (envWorkspace && !PROJECTS.includes(envWorkspace)) {
        PROJECTS.unshift(envWorkspace);
    }

    PROVIDERS = menuProviders();
}

const OLLAMA_PERF_VARS = [
    'OLLAMA_FLASH_ATTENTION',
    'OLLAMA_KV_CACHE_TYPE',
    'OLLAMA_KEEP_ALIVE',
    'OLLAMA_NUM_THREADS',
    // Unified budget (replaces OLLAMA_NUM_CTX / OLLAMA_NUM_PREDICT in the summary).
    'REI_CONTEXT_WINDOW',
    'REI_MAX_OUTPUT_TOKENS',
];

// ─── Persisted last-selection ─────────────────────────────────────────────────

const CONFIG_FILE = path.join(ROOT, '.rei', 'last-config.json');

function loadLast() {
    try {
        return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    } catch {
        return {};
    }
}

function saveLast(data) {
    try {
        fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(data, null, 2));
    } catch {
        // Non-fatal
    }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Builds a display summary of Ollama performance env vars.
 * Shows which are set (from system env or wizard) and which aren't.
 */
function buildOllamaSummary(envVars) {
    return OLLAMA_PERF_VARS.map(key => {
        const wizardVal = envVars[key];
        const sysVal    = process.env[key];
        if (wizardVal) {
            const note = sysVal && sysVal !== wizardVal ? `  (sys: ${sysVal})` : '';
            return `✓  ${key.padEnd(24)} ${wizardVal}${note}`;
        }
        if (sysVal) return `✓  ${key.padEnd(24)} ${sysVal}`;
        return         `✗  ${key.padEnd(24)} not set`;
    }).join('\n');
}

function getEnvPrefix(provider) {
    if (provider === 'lmstudio') return 'LLM_STUDIO';
    if (provider === 'huggingface') return 'HF';
    if (provider === 'mtplx') return 'MTPLX';
    // A provider name is a menu label; an env prefix is an identifier. `openai-compat` toUpperCase'd
    // to OPENAI-COMPAT, and the wizard would have written OPENAI-COMPAT_BASE_URL — a variable no
    // shell exports and REI never reads. Keep the two spellings from drifting.
    return provider.toUpperCase().replace(/-/g, '_');
}

/** Decorates a provider option so the user sees, at a glance, what each choice needs. */
function providerLabel(p) {
    if (CLOUD_PROVIDERS.includes(p)) {
        const hasKey = !isPlaceholder(process.env[API_KEY_VAR[p]]);
        return `${p}  ${hasKey ? '✓ key set' : '☁ cloud · needs API key'}`;
    }
    if (LOCAL_PROVIDERS.includes(p)) return `${p}  ⌂ local server`;
    return p;
}

async function pickProvider(message, initialValue) {
    const provider = await select({
        message,
        options: PROVIDERS.map(p => ({ value: p, label: providerLabel(p) })),
        initialValue,
    });
    if (isCancel(provider)) { cancel('Cancelled'); process.exit(0); }
    return provider;
}

/**
 * LOCAL endpoint-first setup: ask URL + API key, probe /v1/models, and treat a successful
 * listing AS the validation. Persists <PREFIX>_BASE_URL + key to the global ~/.rei/.env so every
 * workspace reuses this machine's backend. Returns { models } (live if reached, else []).
 * Retries on connection/auth failure; the caller falls back to known models + custom.
 */
async function configureLocalEndpoint(provider, envVars) {
    const prefix = getEnvPrefix(provider);
    let url = process.env[`${prefix}_BASE_URL`] || LOCAL_DEFAULT_URL[provider] || '';
    let key = process.env[`${prefix}_API_KEY`] || '';

    while (true) {
        const urlIn = await text({
            message: `${provider} endpoint (host:port or full URL):`,
            initialValue: url,
            validate: v => v.trim().length === 0 ? 'Endpoint cannot be empty' : undefined,
        });
        if (isCancel(urlIn)) { cancel('Cancelled'); process.exit(0); }
        url = normalizeEndpoint(urlIn);

        const keyIn = await password({ message: `${provider} API key (blank if the server needs none):` });
        if (isCancel(keyIn)) { cancel('Cancelled'); process.exit(0); }
        key = (keyIn || '').trim();

        const r = await probeModels(url, key);
        // Store in the form the runtime client expects (with /v1 for mtplx/lmstudio), NOT the
        // probe form. Storing the bare host caused the provider to POST to /chat/completions → 404.
        const storedUrl = providerBaseUrl(provider, url);
        if (r.reachable && r.status === 200 && r.models.length > 0) {
            note(`✓ Connected — ${r.models.length} model(s) found at ${url}`, `${provider} ready`);
            // Write to the PROJECT .env (wins) + global (reused). Without the project write the
            // new endpoint is shadowed by the project's existing value → wizard change has no effect.
            persistEnv(envVars, `${prefix}_BASE_URL`, storedUrl);
            if (key) persistEnv(envVars, `${prefix}_API_KEY`, key);
            return { models: r.models };
        }

        const reason = !r.reachable
            ? `Could not reach ${url} — ${r.error}.`
            : r.status === 401 || r.status === 403
                ? `Auth failed (HTTP ${r.status}) — the API key looks wrong.`
                : `Server responded (HTTP ${r.status}) but listed no models.`;
        const retry = await confirm({ message: `${reason}\nRetry with a different URL/key?`, initialValue: true });
        if (isCancel(retry)) { cancel('Cancelled'); process.exit(0); }
        if (!retry) {
            note(LOCAL_HINT[provider] ?? '', 'Tip');
            // Still save what was entered (project + global) so a later manual fix has a starting point.
            if (url) persistEnv(envVars, `${prefix}_BASE_URL`, storedUrl);
            if (key) persistEnv(envVars, `${prefix}_API_KEY`, key);
            return { models: [] };
        }
    }
}

/** CLOUD: ensure the provider's API key exists (prompt masked, save to project .env + global). */
async function ensureCloudApiKey(provider, envVars) {
    if (!CLOUD_PROVIDERS.includes(provider)) return;
    const keyVar = API_KEY_VAR[provider];
    if (!isPlaceholder(process.env[keyVar])) return; // already have a real key
    const entered = await password({ message: `${keyVar} for ${provider} (get one at ${API_KEY_URL[provider]}):` });
    if (isCancel(entered)) { cancel('Cancelled'); process.exit(0); }
    const val = (entered || '').trim();
    if (!val) {
        note(`⚠️  No key entered — ${provider} calls will fail until you set ${keyVar}`, 'Missing API key');
        return;
    }
    persistEnv(envVars, keyVar, val);
    note(`Saved ${keyVar} to this project's .env (+ ~/.rei/.env for other workspaces).`, 'API key saved');
}

/**
 * Model picker. For local providers pass `preFetched` (the live list from configureLocalEndpoint)
 * to avoid re-probing. Falls back to curated known models + a free-text custom entry.
 */
async function pickModel(provider, message, initialModel, preFetched) {
    const live = Array.isArray(preFetched) ? preFetched : [];
    const baseList = live.length ? live : knownFallback(provider);
    if (!live.length && LOCAL_PROVIDERS.includes(provider)) {
        note(`Showing known models — you can also type one.\n${LOCAL_HINT[provider] ?? ''}`, `${provider} (not connected)`);
    }
    const choices = [...baseList, CUSTOM];
    const choice = await select({
        message,
        options: choices.map(m => ({ value: m, label: m })),
        initialValue: choices.includes(initialModel) ? initialModel : choices[0],
    });
    if (isCancel(choice)) { cancel('Cancelled'); process.exit(0); }
    if (choice !== CUSTOM) return choice;

    const custom = await text({
        message: 'Enter model name:',
        validate: v => v.trim().length === 0 ? 'Model name cannot be empty' : undefined,
    });
    if (isCancel(custom)) { cancel('Cancelled'); process.exit(0); }
    return custom.trim();
}

/** Family-aware default sampling for a local model — a sane starting point the user can calibrate.
 *  When the wizard could read the model's card (`card`, see scripts/model-card.js), its
 *  temperature/topP/topK replace the family values below; everything else still comes from here.
 *
 *  Calibrated for AGENT CODING, not chat: this block feeds resolveAgentSampling() (the tools path
 *  only — chat/ask read <PREFIX>_TEMPERATURE), and a per-model value always wins over the global
 *  REI_AGENT_* env. So these are the values a fresh setup actually runs with.
 *
 *  - temperature 0.35 (was 0.6, the Qwen CHAT recipe): lower = more deterministic tool calls and
 *    fewer repetition loops. 0.6 is for prose; coding wants the model to commit, not improvise.
 *  - frequencyPenalty 0.5 (was 0.3, the bare anti-loop floor): the lever that breaks loops at the
 *    source on local models. 0.3 is safe; 0.5 is the coding-calibrated starting point.
 *  - Anti-loop stays ON: writing 0.0 penalties would OVERRIDE resolveAgentSampling()'s global
 *    protection back off, because a per-model value always wins (src/config/model-runtime.ts).
 *    No repetition_penalty on top: stacking the multiplicative penalty with presence/frequency
 *    tends to degrade the output. */
function defaultTuning(modelId, chosenWindow, card) {
    const n = modelId.trim().toLowerCase();
    // The card's own recipe (scripts/model-card.js) beats the family guess below, but only for the
    // fields it declares: generation_config.json says nothing about penalties, so the anti-loop
    // values stay. `source` is for the preview, not the block.
    const fromCard = {};
    for (const key of ['temperature', 'topP', 'topK']) if (card?.[key] !== undefined) fromCard[key] = card[key];
    const finish = (tuning) => Object.assign(tuning, fromCard);
    // The window picked at the context step must reach the block: a per-model contextWindow BEATS
    // REI_CONTEXT_WINDOW at runtime (getContextWindow), so writing the fallback here silently
    // replaced the user's 96k with 64k. `0` means "no trimming" — any number written would undo it,
    // so the key is left out. A choice above what the server reported loading is capped to it.
    const probed = PROBED_CONTEXT.get(n);
    const chosen = chosenWindow === undefined ? NaN : Number(chosenWindow);
    const base = { id: modelId };
    if (chosen === 0) { /* no trimming: omit contextWindow */ }
    else if (chosen > 0) base.contextWindow = probed ? Math.min(chosen, probed) : chosen;
    else base.contextWindow = probed || DEFAULT_LOCAL_CONTEXT;
    Object.assign(base, {
        maxTokens: 16384,
        temperature: 0.35, topP: 0.9, topK: 40,
        presencePenalty: 0.3, frequencyPenalty: 0.5, minP: 0.02,
    });
    // Qwen publishes its own sampling recipe (temp 0.6 / topP 0.95 / topK 20, presence_penalty up
    // to 2 against quantized loops). Keep its nucleus (topP/topK) but not the chat temperature nor a
    // high presence penalty: code has to repeat identifiers, and presence taxes every token already
    // seen. frequencyPenalty 0.5 is the anti-loop lever for coding.
    if (n.includes('qwen')) {
        const qwen = { ...base, temperature: 0.35, topP: 0.95, topK: 20 };
        // Qwen3.8's template only knows low/medium/xhigh; `high` or `minimal` are dropped silently
        // by the backend, so the wizard's own reasoning-level choice would do nothing. Proposed, not
        // imposed — the user sees and confirms this block. Other Qwen generations (3.6, the 8B
        // "qwen3-8b") have their own range, so they get no map.
        if (/qwen3\.8/.test(n)) {
            qwen.thinkingLevelMap = {
                none: 'none', minimal: 'low', low: 'low', medium: 'medium', high: 'xhigh', xhigh: 'xhigh',
            };
        }
        return finish(qwen);
    }
    if (n.includes('deepseek'))return finish({ ...base, temperature: 0.35, topP: 0.95, topK: 40 });
    if (n.includes('gemma'))   return finish({ ...base, temperature: 0.4, topP: 0.95, topK: 64 });
    return finish(base);
}

/** Mirror of `normalize()` in src/config/model-tuning.ts — lowercase, drop the org prefix
 *  ("orcarouter/…") and a trailing "-thinking". This script is plain JS that ships standalone
 *  (~/.rei/scripts), so it cannot import the TS source; parity is pinned by a test instead
 *  (src/config/wizard-matching-parity.test.ts). Change one side and that test fails. */
function normalizeModelId(modelId) {
    return String(modelId || '').toLowerCase().replace(/^.*\//, '').replace(/-thinking$/, '');
}

/** Same predicate `matchModel()` uses at runtime: exact full id first, then normalized. The two
 *  MUST agree — when the wizard's check was stricter (exact only), selecting a model the server
 *  reports with an org prefix ("orcarouter/qwen3.8-27b-mlx@4bit") did not recognize a hand-tuned
 *  entry stored under the short id, so it appended a DUPLICATE with default sampling. That duplicate
 *  then won at runtime (matchModel tries the exact id first), silently reverting the user's tuning. */
function isModelTuned(models, model) {
    const target = String(model || '').trim().toLowerCase();
    if (models.some(m => String(m.id || '').trim().toLowerCase() === target)) return true;
    const norm = normalizeModelId(target);
    if (!norm) return false;
    return models.some(m => {
        const id = normalizeModelId(m.id);
        return id.length > 0 && id === norm;
    });
}

/**
 * Pure merge: returns { cfg, added } where cfg has a default-tuning block for each (provider, model)
 * pair not already tuned. Preserves every existing entry AND every other top-level key (mcpServers, …)
 * — nothing is dropped or reordered destructively. Idempotent: re-running with already-tuned models
 * yields added === 0 and a structurally-equal cfg.
 */
function mergeReiConfig(cfg, pairs, chosenWindow, cards = new Map()) {
    const next = { ...cfg, providers: { ...(cfg.providers || {}) } };
    let added = 0;
    for (const { provider, model } of pairs) {
        const existing = next.providers[provider] || {};
        const models = Array.isArray(existing.models) ? existing.models.slice() : [];
        if (!isModelTuned(models, model)) { models.push(defaultTuning(model, chosenWindow, cards.get(model))); added++; }
        next.providers[provider] = { ...existing, models };
    }
    return { cfg: next, added };
}

/**
 * Offers a tuning block in rei.config.json for each selected LOCAL model that doesn't have one.
 *
 * ASKS before writing, and shows the exact JSON first. This file is hand-tuned — sampling values are
 * calibrated per model against real loop/quality behavior — so silently appending to it is the wrong
 * default: the user cannot review what changed, and a generated block sitting next to a curated one
 * is indistinguishable. Declining still prints the block so it can be pasted and edited by hand.
 *
 * Non-destructive either way (see mergeReiConfig): existing entries are never modified or reordered,
 * and a model already covered is skipped, so re-running over a configured repo asks nothing at all.
 */
async function ensureReiConfig(projectPath, localModels, chosenWindow) {
    const pairs = localModels.filter(m => m && m.model && LOCAL_PROVIDERS.includes(m.provider));
    if (pairs.length === 0) return;

    const file = path.join(projectPath, 'rei.config.json');
    let cfg = {};
    if (fs.existsSync(file)) {
        try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch { note('rei.config.json exists but is not valid JSON — leaving it untouched.', 'Skipped tuning'); return; }
    }

    // What's missing, decided with the SAME rule matchModel uses at runtime (see isModelTuned).
    const missing = pairs.filter(({ provider, model }) => {
        const models = cfg.providers?.[provider]?.models;
        return !isModelTuned(Array.isArray(models) ? models : [], model);
    });
    const covered = pairs.length - missing.length;
    if (missing.length === 0) {
        if (covered > 0) note(`All ${covered} selected model(s) already tuned — nothing to change.`, 'rei.config.json');
        return;
    }

    // One lookup per model, before the preview, so what is shown is exactly what gets written.
    const cards = new Map();
    const lookup = { offline: false };
    const searching = spinner();
    searching.start('Looking up model cards on Hugging Face');
    for (const { model } of missing) {
        const card = await fetchCardSampling(model, fetch, lookup);
        if (card) cards.set(model, card);
    }
    searching.stop(lookup.offline
        ? 'Hugging Face not reachable — using REI defaults'
        : `Model cards found: ${cards.size} of ${missing.length}`);
    const preview = missing.map(({ provider, model }) => {
        const source = cards.get(model)?.source;
        const from = source ? `sampling from the model card: ${source}` : 'sampling: REI defaults (no model card found)';
        return `providers.${provider}.models[] +=  (${from})\n` +
            JSON.stringify(defaultTuning(model, chosenWindow, cards.get(model)), null, 2);
    }).join('\n\n');
    note(
        `${preview}\n\n` +
        `Context is the window you chose (capped to what the server reported), else ${DEFAULT_LOCAL_CONTEXT}. Your model must be\n` +
        `LOADED with at least that window. Sampling is a starting point — tune it in the file.`,
        `Proposed tuning for ${missing.length} model(s)`,
    );
    const ok = await confirm({
        message: `Add ${missing.length} tuning block(s) to ${file}?`,
        initialValue: true,
    });
    if (isCancel(ok) || !ok) {
        note('Nothing written. Copy the block above into rei.config.json when you want it.', 'Skipped');
        return;
    }

    const { cfg: merged, added } = mergeReiConfig(cfg, missing, chosenWindow, cards);
    if (added > 0) {
        try {
            fs.writeFileSync(file, JSON.stringify(merged, null, 2) + '\n', 'utf8');
            note(`Added tuning for ${added} model(s) → ${file}`, 'rei.config.json');
        } catch (err) {
            console.error('⚠️  Could not write rei.config.json:', err.message);
        }
    }
}

/**
 * Fast startup gate (invoked as `launch-rei.js --preflight`). Decides whether the ALREADY-resolved
 * env (global ~/.rei/.env + repo .env) can actually run here — the file's mere existence is not
 * enough. Checks provider + model + (cloud: API key | local: server reachable). If only a cloud key
 * is missing it prompts for JUST that key (saved to ~/.rei/.env) and passes. Returns { ok, reason }.
 * ok → wrapper launches chat/server; not ok → wrapper drops into the full wizard.
 */
async function runPreflight() {
    const provider = process.env.MODEL_PROVIDER;
    if (!provider) return { ok: false, reason: 'no MODEL_PROVIDER set' };
    if (provider === 'mock') return { ok: true };
    if (!CLOUD_PROVIDERS.includes(provider) && !LOCAL_PROVIDERS.includes(provider)) {
        return { ok: false, reason: `unknown MODEL_PROVIDER "${provider}"` };
    }

    const prefix = getEnvPrefix(provider);
    const model = process.env[`${prefix}_MODEL`] || process.env[`${prefix}_MODEL_AGENT`];
    if (!model) return { ok: false, reason: `no ${prefix}_MODEL set for provider "${provider}"` };

    // Cloud: the only hard requirement is a real API key. Prompt for just that if missing — unless
    // the launcher says nobody is there to answer.
    if (CLOUD_PROVIDERS.includes(provider)) {
        const keyVar = API_KEY_VAR[provider];
        if (isPlaceholder(process.env[keyVar]) && !process.argv.includes('--no-input')) {
            note(`${provider} needs an API key to run.`, 'One more thing');
            await ensureCloudApiKey(provider);
        }
        return isPlaceholder(process.env[keyVar])
            ? { ok: false, reason: `missing ${keyVar}` }
            : { ok: true };
    }

    // Local: probe the endpoint (the reachability check the user asked for).
    if (provider === 'ollama' && !process.env.OLLAMA_BASE_URL) {
        const r = await probeModels(LOCAL_DEFAULT_URL.ollama, undefined);
        if (r.reachable) return { ok: true };
        try { execSync('ollama list', { timeout: 3000, stdio: 'ignore' }); return { ok: true }; }
        catch { return { ok: false, reason: 'Ollama server not reachable (start it with `ollama serve`)' }; }
    }
    const baseUrl = process.env[`${prefix}_BASE_URL`] || LOCAL_DEFAULT_URL[provider];
    const r = await probeModels(baseUrl, process.env[`${prefix}_API_KEY`]);
    if (r.reachable && r.status === 200) return { ok: true };
    return {
        ok: false,
        reason: r.reachable
            ? `${provider} server at ${baseUrl} returned HTTP ${r.status}`
            : `cannot reach ${provider} server at ${baseUrl} — ${r.error}`,
    };
}

/** Runs the credential/endpoint setup for a provider; returns its live model list ([] for cloud).
 *  Writes the resolved endpoint/key into `envVars` (→ project .env) so the wizard's choice wins. */
async function prepareProvider(provider, envVars) {
    if (CLOUD_PROVIDERS.includes(provider)) { await ensureCloudApiKey(provider, envVars); return { models: [] }; }
    if (LOCAL_PROVIDERS.includes(provider)) return configureLocalEndpoint(provider, envVars);
    // `mock` needs no setup. Anything else reaching here is a name REI does not know — it can only
    // arrive from a saved last-config or an env var now that the menu is validated, and it must say
    // so: an empty model list looked exactly like a server with nothing loaded.
    if (provider !== 'mock') {
        const suggestion = suggestProvider(provider);
        note(
            `'${provider}' is not a provider REI knows${suggestion ? ` — did you mean '${suggestion}'?` : ''}.\n` +
            `Nothing was configured for it, so no models can be listed.\n` +
            `Supported: ${KNOWN_PROVIDER_NAMES.join(', ')}.`,
            'Unknown provider',
        );
    }
    return { models: [] };
}

// ─── Main ─────────────────────────────────────────────────────────────────────

/**
 * Local-provider runtime budget. Cloud models have large fixed windows and rarely need REI's
 * overrides, so these prompts are skipped for them entirely.
 *
 * Each sub-step follows the same contract: if the variable is ALREADY set in the environment it is
 * carried through untouched — the wizard must never overwrite a deliberate choice — otherwise it
 * asks. Returns { envVars, config } patches for the caller to merge.
 */
async function configureLocalRuntime(last) {
    const patches = [
        await askContextWindow(last),
        await askOnDemandFileContext(last),
        await askReasoningEffort(last),
    ];
    return {
        envVars: Object.assign({}, ...patches.map(p => p.envVars)),
        config: Object.assign({}, ...patches.map(p => p.config)),
    };
}

/**
 * Windows offered as presets, largest first so the list reads as a ceiling coming down.
 *
 * It used to stop at 61440, which meant a machine that can hold 100k had no way to say so — the
 * author's own tuned setup was unreachable from the wizard whose job is to produce it. Anything the
 * presets do not cover goes through the custom entry; `0` is a separate choice, not a size.
 */
export const CONTEXT_WINDOW_PRESETS = ['131072', '98304', '61440', '32768', '16384', '8192'];

/** Smallest window a turn can actually run in: below this the system prompt alone does not fit, so a
 *  value under it is a typo rather than a choice. */
const MIN_CONTEXT_WINDOW = 1024;
/** Above this it is always a typo — no local backend serves it, and REI would size its budget to a
 *  window the server cannot honour. */
const MAX_CONTEXT_WINDOW = 4_000_000;

/** Validates a hand-typed window. Returns `{ ok: true, value }` or `{ ok: false, error }` — the error
 *  is what the prompt shows, so it says what to type instead of just refusing. */
export function parseContextWindow(input) {
    const raw = String(input ?? '').trim();
    if (!/^\d+$/.test(raw)) return { ok: false, error: 'Enter a whole number of tokens (e.g. 100000).' };
    const n = Number(raw);
    if (n < MIN_CONTEXT_WINDOW) {
        return { ok: false, error: `Too small — ${MIN_CONTEXT_WINDOW} is the minimum a turn fits in.` };
    }
    if (n > MAX_CONTEXT_WINDOW) {
        return { ok: false, error: 'That is larger than any backend serves — check the number.' };
    }
    return { ok: true, value: String(n) };
}

/** "131072 (128k)" — the round number is what people think in; the exact one is what gets written. */
function labelForWindow(v) {
    const k = Number(v) / 1024;
    return Number.isInteger(k) ? `${v} (${k}k)` : v;
}

/** REI's history-trimming budget. Writes the provider-agnostic REI_* name that
 *  src/config/model-runtime.ts resolves — it takes precedence over OLLAMA_NUM_CTX /
 *  LLM_STUDIO_MAX_TOKENS, so writing anything else would be silently shadowed. */
async function askContextWindow(last) {
    const envVars = {};
    const config = {};
    // Context window (REI's history-trimming assumption). Single prompt; '0' = no trimming.
    // (Output cap isn't asked here — the per-model maxTokens in rei.config.json already covers it.)
    if (process.env.REI_CONTEXT_WINDOW !== undefined) {
        // Already set — carry through so the wizard never overwrites a deliberate choice.
        envVars.REI_CONTEXT_WINDOW = process.env.REI_CONTEXT_WINDOW;
    } else {
        const CUSTOM_CTX = '[ enter a custom size... ]';
        const options = [
            ...CONTEXT_WINDOW_PRESETS.map(v => ({ value: v, label: labelForWindow(v) })),
            { value: CUSTOM_CTX, label: CUSTOM_CTX },
            { value: '0', label: '0 (no trimming — the model manages its own)' },
        ];
        let ctxValue = await select({
            message: 'REI_CONTEXT_WINDOW (history-trimming budget; 0 = model manages its own):',
            options,
            // 61440 (60 × 1024) stays the proposal: it fits the machines most people start on, and
            // a budget larger than the window the server LOADED is the one mistake here that hurts.
            initialValue: options.some(o => o.value === last.ctxWindow) ? last.ctxWindow : '61440',
        });
        if (isCancel(ctxValue)) { cancel('Cancelled'); process.exit(0); }
        if (ctxValue === CUSTOM_CTX) {
            const typed = await text({
                message: 'Context window in tokens (must not exceed what your model is LOADED with):',
                placeholder: '100000',
                validate: v => {
                    const r = parseContextWindow(v);
                    return r.ok ? undefined : r.error;
                },
            });
            if (isCancel(typed)) { cancel('Cancelled'); process.exit(0); }
            ctxValue = parseContextWindow(typed).value;
        }
        envVars.REI_CONTEXT_WINDOW = ctxValue;
        Object.assign(config, { ctxWindow: ctxValue });
    }
    return { envVars, config };
}

/** On-demand file context: ask/planning are always light, so the real toggle is AGENT.
 *  Recommended ON for local/small windows — tools discover code instead of proactive dumps. */
async function askOnDemandFileContext(last) {
    const envVars = {};
    const config = {};
    // On-demand file context: ask/planning are always light; the real toggle is AGENT.
    // Recommended ON for local/small windows (tools discover code instead of proactive dumps).
    if (process.env.REI_ON_DEMAND_FILE_CONTEXT_AGENT !== undefined) {
        envVars.REI_ON_DEMAND_FILE_CONTEXT_ASK = process.env.REI_ON_DEMAND_FILE_CONTEXT_ASK ?? '1';
        envVars.REI_ON_DEMAND_FILE_CONTEXT_PLANNING = process.env.REI_ON_DEMAND_FILE_CONTEXT_PLANNING ?? '1';
        envVars.REI_ON_DEMAND_FILE_CONTEXT_AGENT = process.env.REI_ON_DEMAND_FILE_CONTEXT_AGENT;
    } else {
        const onDemandAll = await confirm({
            message: 'On-demand file context for ALL modes incl. agent? (recommended for local/small windows)',
            initialValue: last.onDemandAll ?? true,
        });
        if (isCancel(onDemandAll)) { cancel('Cancelled'); process.exit(0); }
        envVars.REI_ON_DEMAND_FILE_CONTEXT_ASK = '1';
        envVars.REI_ON_DEMAND_FILE_CONTEXT_PLANNING = '1';
        envVars.REI_ON_DEMAND_FILE_CONTEXT_AGENT = onDemandAll ? '1' : '0';
        Object.assign(config, { onDemandAll });
    }
    return { envVars, config };
}

/** Reasoning effort per mode. Local models think by default, so ask/planning over-think (slow)
 *  unless capped. Whether the backend honors the param is model-dependent; unsupported ones
 *  ignore it. */
/** The levels REI accepts. `null` means: write nothing, and let the model use its own default. */
const REASON_LEVELS = [null, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/**
 * A profile's levels per mode, or null to leave every mode unset.
 *
 * Separate from the prompt so it can be tested, and so adding a profile does not mean touching the
 * question. `custom` returns null too: its levels come from the per-mode prompts, not from here.
 */
function reasoningProfileLevels(profile) {
    switch (profile) {
        case 'balanced': return { ASK: 'none', PLANNING: 'none', AGENT: 'medium' };
        case 'minimal':  return { ASK: 'none', PLANNING: 'none', AGENT: 'none' };
        default:         return null; // 'full' and 'custom'
    }
}

async function askReasoningEffort(last) {
    const envVars = {};
    const config = {};
    // Reasoning effort per mode — local models think by default, so ask/planning over-think
    // (slow) unless capped. This is the OpenAI-standard knob LM Studio honors ("none" disables
    // thinking). One prompt selects a profile; unsupported backends ignore the param.
    const REASON_MODES = ['ASK', 'PLANNING', 'AGENT'];
    const reasoningAlreadySet = REASON_MODES.some(m => process.env[`REI_REASONING_EFFORT_${m}`] !== undefined);
    if (reasoningAlreadySet) {
        for (const m of REASON_MODES) {
            const v = process.env[`REI_REASONING_EFFORT_${m}`];
            if (v !== undefined) envVars[`REI_REASONING_EFFORT_${m}`] = v;
        }
    } else {
        const profile = await select({
            message: 'Reasoning effort (thinking) per mode:',
            options: [
                { value: 'balanced', label: 'Balanced — ask/planning fast (none), agent reasons (medium)' },
                { value: 'minimal',  label: 'Minimal — none everywhere (fastest, least deliberate)' },
                { value: 'full',     label: 'Full — let the model decide (thinks in all modes)' },
                { value: 'custom',   label: 'Custom — set each mode yourself' },
            ],
            initialValue: last.reasoningProfile ?? 'balanced',
        });
        if (isCancel(profile)) { cancel('Cancelled'); process.exit(0); }

        // 'full' leaves every mode unset so the request omits the field (the model's own default).
        let effort = reasoningProfileLevels(profile);

        // The presets cover the two shapes most setups want, and no more: a combination as ordinary
        // as none/low/low was unreachable, which turned the wizard into something to answer and then
        // correct by hand in .env.
        if (profile === 'custom') {
            effort = {};
            const previous = last.reasoningEffort ?? {};
            for (const mode of REASON_MODES) {
                const level = await select({
                    message: `Thinking in ${mode.toLowerCase()} mode:`,
                    options: REASON_LEVELS.map((v) => ({
                        value: v ?? 'default',
                        label: v === null
                            ? "the model's own default (writes nothing)"
                            : v === 'none' ? 'none — no thinking at all' : v,
                    })),
                    initialValue: previous[mode] ?? (mode === 'AGENT' ? 'medium' : 'none'),
                });
                if (isCancel(level)) { cancel('Cancelled'); process.exit(0); }
                if (level !== 'default') effort[mode] = level;
            }
        }

        if (effort) for (const [m, v] of Object.entries(effort)) envVars[`REI_REASONING_EFFORT_${m}`] = v;
        Object.assign(config, { reasoningProfile: profile });
        // Remembered so a re-run pre-fills what was chosen, not the preset's defaults.
        if (profile === 'custom') Object.assign(config, { reasoningEffort: effort });
    }
    return { envVars, config };
}

/**
 * Model selection, single-provider branch: one provider serves ask, planning and agent, with an
 * optional heavier model for agent alone.
 *
 * Returns its own contributions instead of mutating shared state, so the caller can see exactly what
 * this branch decides: `envVars` (written to the project .env), `config` (remembered for the next
 * run's defaults) and `selectedModels` (the (provider, model) pairs that seed rei.config.json tuning).
 */
async function configureSingleProvider(last) {
    const envVars = {};
    const config = {};
    const selectedModels = [];

    const provider = await pickProvider('Provider:', last.provider);
    // Cloud → prompt API key; local → prompt endpoint + key and probe for models.
    const { models: liveModels } = await prepareProvider(provider, envVars);
    const model = await pickModel(provider, 'Model:', last.provider === provider ? last.model : undefined, liveModels);
    selectedModels.push({ provider, model });

    Object.assign(config, { provider, model });
    envVars.MODEL_PROVIDER = provider;
    const prefix = getEnvPrefix(provider);
    envVars[`${prefix}_MODEL`] = model;
    // Explicitly clear AGENT_MODEL_PROVIDER to prevent .env bleed-through in single provider mode
    envVars.AGENT_MODEL_PROVIDER = '';

    // <PREFIX>_MODEL (set above) is the fallback for every mode. Optionally give each mode its own
    // model on the same provider — the modes want different things: ask is interactive and wants a
    // fast model, planning wants the strongest reasoner, agent wants a reliable tool-caller.
    const perMode = await confirm({
        message: 'Pick a different model per mode (ask / planning / agent)?',
        initialValue: last.singlePerMode ?? false,
    });
    if (isCancel(perMode)) { cancel('Cancelled'); process.exit(0); }

    if (perMode) {
        note(
            'ask      — interactive, favours a fast model\n' +
            'planning — favours the strongest reasoner\n' +
            'agent    — favours a reliable tool-caller\n\n' +
            'Keep the model selected above for any mode you do not want to change.',
            'Per-mode models',
        );
        // Same provider → endpoint already configured; reuse the live list (no re-probe).
        const perModeModels = {};
        for (const mode of MODES) {
            perModeModels[mode] = await pickModel(
                provider,
                `Model for ${mode}:`,
                last.singleModeModels?.[mode] ?? model,
                liveModels,
            );
            envVars[`${prefix}${MODE_SUFFIX[mode]}`] = perModeModels[mode];
            selectedModels.push({ provider, model: perModeModels[mode] });
        }
        Object.assign(config, { singlePerMode: true, singleModeModels: perModeModels });
    } else {
        // No per-mode split: write the SAME model to every suffix (never an empty string — an empty
        // <PREFIX>_MODEL_<MODE> would be sent as a blank model name → 400). This also overwrites
        // stale values already in the .env, which is how a mode silently kept an old model.
        for (const mode of MODES) envVars[`${prefix}${MODE_SUFFIX[mode]}`] = model;
        Object.assign(config, { singlePerMode: false, singleModeModels: undefined });
    }

    return { envVars, config, selectedModels };
}

/** The session modes, and the env suffix each one's model override uses. Mirrors
 *  MODE_ENV_SUFFIX in src/providers/provider-factory.ts — keep the two in step. */
const MODES = ['ask', 'planning', 'agent'];
const MODE_SUFFIX = { ask: '_MODEL_ASK', planning: '_MODEL_PLANNING', agent: '_MODEL_AGENT' };

/**
 * Model selection, multi-provider branch: one provider for ask + planning, another for agent — the
 * "fast local model to explore, heavier model to execute" split.
 *
 * Same contract as configureSingleProvider: returns { envVars, config, selectedModels }.
 */
async function configureMultiProvider(last) {
    const envVars = {};
    const config = {};
    const selectedModels = [];

    note('Step 1 of 2: provider for ask and planning modes.', 'Multi-provider setup');
    const askProvider = await pickProvider('Provider (ask + planning):', last.askProvider);
    const { models: askLive } = await prepareProvider(askProvider, envVars);
    const askModel = await pickModel(askProvider, 'Model (ask):', last.askProvider === askProvider ? last.askModel : undefined, askLive);
    selectedModels.push({ provider: askProvider, model: askModel });

    // ask and planning share a provider here, but not necessarily a model: ask is interactive and
    // favours a fast model, planning favours the strongest reasoner. Default to the ask model so
    // pressing through leaves them identical.
    const planningModel = await pickModel(askProvider, 'Model (planning):', last.planningModel ?? askModel, askLive);
    if (planningModel !== askModel) selectedModels.push({ provider: askProvider, model: planningModel });

    note('Step 2 of 2: provider for agent mode.', 'Multi-provider setup');
    const agentProvider = await pickProvider('Provider (agent):', last.agentProvider);
    // Reuse the ask probe if it's the same provider; otherwise set the agent provider up too.
    const { models: agentLive } = agentProvider === askProvider ? { models: askLive } : await prepareProvider(agentProvider, envVars);
    const agentModel = await pickModel(agentProvider, 'Model (agent):', last.agentProvider === agentProvider ? last.agentModel : undefined, agentLive);
    selectedModels.push({ provider: agentProvider, model: agentModel });

    Object.assign(config, { askProvider, askModel, planningModel, agentProvider, agentModel });
    envVars.MODEL_PROVIDER = askProvider;

    const askPrefix = getEnvPrefix(askProvider);
    const agentPrefix = getEnvPrefix(agentProvider);

    // Each mode gets its own override so none can inherit another's model. <askPrefix>_MODEL stays
    // the shared fallback for anything that reads it directly.
    envVars[`${askPrefix}_MODEL`]              = askModel;
    envVars[`${askPrefix}_MODEL_ASK`]          = askModel;
    envVars[`${askPrefix}_MODEL_PLANNING`]     = planningModel;
    envVars.AGENT_MODEL_PROVIDER               = agentProvider;
    envVars[`${agentPrefix}_MODEL_AGENT`]      = agentModel;

    return { envVars, config, selectedModels };
}

/**
 * Writes the wizard's answers into the project's `.env`. An existing file is UPDATED key-by-key
 * (applyEnvVars), never overwritten, so variables the user added by hand survive; a missing one
 * starts from the fully-commented `.env.example` so they get a documented file rather than five
 * bare lines.
 *
 * Never throws: a failed write is reported and the launch still proceeds with the env this process
 * already holds. Returns the path written, or null if it could not be written.
 *
 * Exported for tests — importing this module does not run the wizard (see the guard at the bottom).
 */
/**
 * Makes `<ws>/.rei/` ignore itself, so the API keys written into it cannot be committed by a
 * `git add -A` in a project that never heard of REI. A nested `.gitignore` holding `*` is
 * self-contained — git applies it from that directory down, and the user's own ignore file is left
 * untouched, which is not ours to edit.
 *
 * Never overwrites an existing one: someone may have narrowed it on purpose. Best-effort, because
 * failing to write it must not cost the user the configuration the wizard just collected.
 */
function ignoreReiDirectory(reiDir) {
    const ignorePath = path.join(reiDir, '.gitignore');
    try {
        if (fs.existsSync(ignorePath)) return;
        fs.writeFileSync(
            ignorePath,
            '# Written by REI: this directory holds API keys and session state.\n*\n',
            'utf8',
        );
    } catch {
        /* best effort — the .env still gets written */
    }
}

export function writeProjectEnv(projectPath, envVars) {
    try {
        // Canonical location: <ws>/.rei/.env — grouped with REI's other per-project state. It is
        // kept out of git by the `.gitignore` written below, NOT by the host project's own ignore
        // file: assuming `.rei/` was already ignored is how an API key ends up in a commit.
        const reiDir = path.join(projectPath, '.rei');
        const envFilePath = path.join(reiDir, '.env');
        const legacyEnvPath = path.join(projectPath, '.env');
        let envContent = '';
        if (fs.existsSync(envFilePath)) {
            envContent = fs.readFileSync(envFilePath, 'utf8');
        } else if (fs.existsSync(legacyEnvPath)) {
            // Migrating: seed from the old file so nothing configured by hand is lost. The old one
            // is left in place — deleting a file holding API keys is the user's call, not ours.
            envContent = fs.readFileSync(legacyEnvPath, 'utf8');
        } else {
            const exampleEnvPath = path.join(ROOT, '.env.example');
            if (fs.existsSync(exampleEnvPath)) {
                envContent = fs.readFileSync(exampleEnvPath, 'utf8');
            }
        }
        fs.mkdirSync(reiDir, { recursive: true });
        ignoreReiDirectory(reiDir);
        envContent = applyEnvVars(envContent, envVars);
        fs.writeFileSync(envFilePath, envContent.trim() + '\n', 'utf8');
        console.log(`📝 Persisted complete configuration template to: ${envFilePath}`);
        return envFilePath;
    } catch (err) {
        console.error('⚠️ Could not save configuration to .env:', err.message);
        return null;
    }
}

/** Persists everything the wizard decided: the last-selection cache (pre-fills the next run) plus
 *  the project's `.env`. */
function persistConfiguration(projectPath, envVars, config) {
    saveLast(config);
    return writeProjectEnv(projectPath, envVars);
}

/**
 * Spawns the configured REI build and hands it the terminal (stdio: inherit) — this is the last
 * thing the wizard does.
 *
 * Runs the COMPILED build (dist), not tsx/src: faster startup (no per-launch TypeScript
 * transpilation) and consistent with the plain `rei` command. Requires `npm run build` (the
 * installer does this). Devs editing source can switch back to `npm run dev -- ...` /
 * `npm run server:dev`.
 */
function launchRei({ launchMode, project, projectPath, envVars, usesOllama }) {
    // Show the Ollama env summary so the user knows what's active before the screen is handed over.
    if (usesOllama) {
        note(buildOllamaSummary(envVars), 'Ollama environment');
    }

    const isServer  = launchMode === 'server';
    const modeLabel = isServer ? 'server' : 'cli';
    // NOT the module-level providerLabel() helper — this is the ask/agent pair for the banner.
    const providerSummary = envVars.AGENT_MODEL_PROVIDER
        ? `${envVars.MODEL_PROVIDER} (ask/plan) + ${envVars.AGENT_MODEL_PROVIDER} (agent)`
        : envVars.MODEL_PROVIDER;

    console.log(`\nLaunching REI [${modeLabel}] [${providerSummary}] → ${project}\n`);

    const projectArg = projectPath.includes(' ') ? `"${projectPath}"` : projectPath;
    const cmd = isServer
        ? 'node dist/server.js'
        : `node dist/main.js --workspace ${projectArg} chat`;

    const child = spawn(cmd, {
        cwd: ROOT,
        env: { ...process.env, ...envVars },
        stdio: 'inherit',
        shell: true,
    });

    child.on('error', err => { console.error(`Failed to launch REI: ${err.message}`); process.exit(1); });
    child.on('close', code => { if (code !== 0) console.log(`REI exited with code ${code}`); });
}

async function main() {
    const last = loadLast();
    const initialWorkspace = process.cwd();

    intro('REI Launcher');

    note(
        'REI needs one model provider:\n' +
        '  ☁ Cloud (openrouter/gemini/groq/huggingface) — asks for an API key, works instantly.\n' +
        '  ⌂ Local (ollama/lmstudio/mtplx) — free & private; you give the endpoint and we list its models.',
        'Choose your path',
    );

    // ── Step 1: workspace ──────────────────────────────────────────────────
    let project;
    while (true) {
        const selected = await select({
            message: 'Workspace:',
            options: PROJECTS.map(p => ({ value: p, label: p })),
            initialValue: initialWorkspace,
        });
        if (isCancel(selected)) { cancel('Cancelled'); process.exit(0); }

        const resolved = path.isAbsolute(selected) ? selected : path.resolve(ROOT, selected);
        if (fs.existsSync(resolved)) { project = selected; break; }
        console.log(`\n❌ Path does not exist: ${resolved}\nPlease select a valid workspace.\n`);
    }

    const projectPath = path.isAbsolute(project) ? project : path.resolve(ROOT, project);

    // ── Step 2: launch mode ────────────────────────────────────────────────
    const launchMode = await select({
        message: 'Launch mode:',
        options: [
            { value: 'cli',    label: 'Terminal CLI  (rei chat)' },
            { value: 'server', label: 'Server         (HTTP + IDE integration)' },
        ],
        initialValue: last.launchMode ?? 'cli',
    });
    if (isCancel(launchMode)) { cancel('Cancelled'); process.exit(0); }

    // Server mode binds its own HTTP port (separate from the model endpoint). Ask for it here so
    // the setup is complete for server launches too; harmless/unused for the CLI.
    let serverPort;
    if (launchMode === 'server') {
        const portIn = await text({
            message: 'REI_SERVER_PORT (HTTP port for the REI server):',
            initialValue: process.env.REI_SERVER_PORT || last.serverPort || '3000',
            validate: v => (/^\d+$/.test(v.trim()) && +v > 0 && +v < 65536) ? undefined : 'Enter a port between 1 and 65535',
        });
        if (isCancel(portIn)) { cancel('Cancelled'); process.exit(0); }
        serverPort = portIn.trim();
    }

    // ── Step 3: provider setup ─────────────────────────────────────────────
    const providerSetup = await select({
        message: 'Provider setup:',
        options: [
            { value: 'single', label: 'Single provider  (all modes use the same provider)' },
            { value: 'multi',  label: 'Multi-provider   (separate model for agent mode)' },
        ],
        initialValue: last.providerSetup ?? 'single',
    });
    if (isCancel(providerSetup)) { cancel('Cancelled'); process.exit(0); }

    // ── Step 4: model selection ────────────────────────────────────────────
    const picked = providerSetup === 'single'
        ? await configureSingleProvider(last)
        : await configureMultiProvider(last);
    const { envVars, selectedModels } = picked;
    const config = { project, launchMode, providerSetup, ...picked.config };

    // ── Step 5: Context & token budget (unified) ───────────────────────────
    const usesOllama = envVars.MODEL_PROVIDER === 'ollama' || envVars.AGENT_MODEL_PROVIDER === 'ollama';
    const usesLocal =
        LOCAL_PROVIDERS.includes(envVars.MODEL_PROVIDER) ||
        LOCAL_PROVIDERS.includes(envVars.AGENT_MODEL_PROVIDER);

    if (usesLocal) {
        const local = await configureLocalRuntime(last);
        Object.assign(envVars, local.envVars);
        Object.assign(config, local.config);
    }

    // ── Step 5b: agent behavior & telemetry (all providers) ────────────────
    // REI_MAX_TURNS — propose a higher cap than the built-in default (12 is too low for real
    // agent work). Carried through if already set in the env.
    if (process.env.REI_MAX_TURNS !== undefined) {
        envVars.REI_MAX_TURNS = process.env.REI_MAX_TURNS;
    } else {
        const turns = await text({
            message: 'REI_MAX_TURNS (agent tool-loop iterations per turn):',
            initialValue: last.maxTurns ?? '50',
            validate: v => (/^\d+$/.test(v.trim()) && +v > 0) ? undefined : 'Enter a positive integer',
        });
        if (isCancel(turns)) { cancel('Cancelled'); process.exit(0); }
        envVars.REI_MAX_TURNS = turns.trim();
        Object.assign(config, { maxTurns: turns.trim() });
    }

    // Telemetry (Laminar/LMNR) — proposed OFF unless you run a collector.
    if (process.env.REI_TELEMETRY_DISABLED !== undefined) {
        envVars.REI_TELEMETRY_DISABLED = process.env.REI_TELEMETRY_DISABLED;
    } else {
        const disableTel = await confirm({
            message: 'Disable telemetry (Laminar/LMNR)? (recommended unless you run a collector)',
            initialValue: last.telemetryDisabled ?? true,
        });
        if (isCancel(disableTel)) { cancel('Cancelled'); process.exit(0); }
        envVars.REI_TELEMETRY_DISABLED = disableTel ? 'true' : 'false';
        Object.assign(config, { telemetryDisabled: disableTel });
    }

    // ── Step 6: server env ─────────────────────────────────────────────────
    // Always set workspace path vars — used by server; harmless for CLI.
    envVars.REI_WORKSPACE_PATH  = projectPath;
    envVars.ALLOWED_WORKSPACES  = projectPath;
    if (serverPort) {
        envVars.REI_SERVER_PORT = serverPort;
        Object.assign(config, { serverPort });
    }

    // Seed rei.config.json with default tuning for any LOCAL model chosen (non-destructive).
    await ensureReiConfig(projectPath, selectedModels, envVars.REI_CONTEXT_WINDOW);

    // ── Step 7: save + launch ──────────────────────────────────────────────
    persistConfiguration(projectPath, envVars, config);
    launchRei({ launchMode, project, projectPath, envVars, usesOllama });
}

async function start() {
    // Preflight mode: called by the `rei` wrapper to decide chat/server vs wizard. Exits WITHOUT
    // running the interactive wizard. May prompt for a single missing cloud API key.
    if (process.argv.includes('--preflight')) {
        const { ok, reason } = await runPreflight();
        if (!ok) console.error(`⚠️  REI not configured to run here: ${reason}`);
        process.exit(ok ? 0 : 1);
    }
    await loadConfiguration();
    await main();
}

// Pure, side-effect-free helpers exported for unit tests (idempotency / non-destructive merges).
export { upsertEnvLine, applyEnvVars, mergeReiConfig, normalizeEndpoint, defaultTuning, describeProbeError };

// Only auto-run when executed directly (as the wrapper does), not when imported by a test.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    start();
}