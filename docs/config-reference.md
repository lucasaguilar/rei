# REI configuration reference

Every REI env var, how it's resolved, and its scope. Source for the `/doctor` `CONFIG_SPEC`
(`docs/config-doctor-spec.md`). Config lives in a per-workspace `.env` (loaded by
`src/load-env.ts`; the workspace `.env` overrides the install's `~/.rei/.env`).

## Mental model — three groups

1. **Agnostic (`REI_*`)** — apply to any provider.
2. **Per-provider (`<PREFIX>_*`)** — apply only when that provider is active.
   `PREFIX ∈ {LLM_STUDIO, MTPLX, OLLAMA, GEMINI, GROQ, HF, OPENROUTER}`.
3. **Routing** — `MODEL_PROVIDER` (primary), `AGENT_MODEL_PROVIDER` (agent override).

## ⚠️ Precedence — read this before setting anything

Three layers, and the **first one that defines a key wins**:

```
1. rei.config.json      per-model tuning        ← beats everything below
2. <workspace>/.rei/.env   the project
3. <install>/.env       the machine (credentials and endpoints only)
```

This order is the single most common source of "I set it and nothing happened". A value in
`rei.config.json` silently overrides the same setting in every `.env`, so `REI_CONTEXT_WINDOW=65536`
does nothing while the model's entry says `contextWindow: 100352`. When a setting appears not to
apply, **check `rei.config.json` first.**

## Per-model tuning — `rei.config.json`

Sampling, context and thinking belong to the MODEL, not to the installation: Ornith wants a low
temperature, a 27B reasoner wants ~1.0, and a context window that suits one is wrong for the other.
They live in `rei.config.json` at the workspace root, keyed by model id:

```json
{
  "providers": {
    "lmstudio": {
      "models": [
        {
          "id": "ornith-1.5-35b-a3b-mlx",
          "contextWindow": 65536,
          "maxTokens": 16384,
          "temperature": 0.6,
          "topP": 0.95,
          "topK": 20,
          "minP": 0.02,
          "presencePenalty": 0.0,
          "frequencyPenalty": 0.0,
          "reasoningEffort": "medium"
        }
      ]
    }
  }
}
```

| Field | What | Note |
|---|---|---|
| `contextWindow` | REI's trimming budget | **must match the context the model is LOADED with** in LM Studio / Ollama |
| `maxTokens` | output cap **and** the reserve subtracted from the input budget | one value, two jobs — see below |
| `temperature`, `topP`, `topK`, `minP` | sampling | `min_p` and `top_k` are non-standard extensions; local runtimes accept them, strict cloud endpoints may not |
| `presencePenalty`, `frequencyPenalty`, `repetitionPenalty` | anti-repetition | pinned at `0` they silently cancel the `REI_AGENT_*_PENALTY` values from `.env` |
| `reasoningEffort` | thinking budget | `none` / `low` / `medium` / `high` / `xhigh`, if the model honours it |
| `thinkingLevelMap` | maps REI's levels to what the model accepts | for models that reject a level outright |
| `preserveThinking` | give the model its earlier reasoning back within a turn; beats `REI_PRESERVE_THINKING` | `true` for models that lose their plan without it (Qwen4); `false` for ones that echo it into loops |

The model id is matched with the org prefix stripped, so one entry covers `qwen/x`, `orcarouter/x`
and a bare `x`.

**`maxTokens` is subtracted from the input budget**, not added to the window:
`usable input = contextWindow − maxTokens`. Raising it to leave room for a long answer takes that
room away from the prompt.

**`contextWindow` must match the loaded context.** Larger than what the backend loaded and REI sends
more than fits; smaller and the extra KV cache is reserved and never used — which, on a machine with
limited memory, is what produces `[metal::malloc] Resource limit exceeded`.

## How files reach the model — on demand, by default

REI does **not** push a map of your repository into every turn. The model discovers what it needs
with `list_files`, `grep_code` and `read_files`, and REI injects only what it asked for.

This is the default for **all three modes**, with nothing to configure. It matters most on a large
repository, where a proactive skeleton map runs to hundreds of thousands of tokens — most of them
never read, all of them paid for on every turn, and on a local model they crowd out the thing you
actually asked about.

| Var | What | Default |
|---|---|---|
| `REI_ON_DEMAND_FILE_CONTEXT_<MODE>` | per mode: `ASK`, `PLANNING`, `AGENT` | on-demand (`1`) |
| `REI_ON_DEMAND_FILE_CONTEXT` | all modes at once, when no per-mode value is set | on-demand (`1`) |

Set a mode to `0` to opt it back into the proactive map. Worth trying only with a large context
window and a small repository; on anything else the tools win.

This is also why **RAG is off by default** (`REI_ENABLE_RAG`): the two solve the same problem, and
`grep_code` needs no index, no embeddings and no re-indexing when the code changes.

## Sampling: the model's own unless someone sets it

REI sends no sampling field nobody configured, on every provider and on both paths. Each server
fills what is left out with the model's own published values: Splash the family's, oMLX
`generation_config.json`, LM Studio the model's `model.yaml`, Ollama the Modelfile, a cloud API its
model's default. A value someone set is sent, in this order:

| Order | Where | Reaches |
|---|---|---|
| 1 | the model's block in `rei.config.json` (`temperature`, `topP`, `topK`, `minP`, penalties) | chat and agent |
| 2 | `REI_AGENT_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY` | agent (tools) path |
| 2 | `<PREFIX>_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY / _REPEAT_PENALTY` | chat / ask path |

Two gotchas:

- A `rei.config.json` entry that sets a field **overrides both env columns** for it.
- Setting only `<PREFIX>_TEMPERATURE` does not change agent tool-calling — that path reads
  `REI_AGENT_TEMPERATURE`.

| Var | What | Default |
|---|---|---|
| `REI_SAMPLING_DEFAULTS` | `rei`: fill every unset field with REI's anti-loop numbers again — agent 0.3 with 0.3 penalties, local chat 0.6–0.7 (oMLX/openai-compat 0.7, penalties 0), cloud chat greedy 0. For a model that loops on its published sampling. | unset (the model's) |

## Budget (agnostic, overrides provider)

| Var | What | Default |
|---|---|---|
| `REI_CONTEXT_WINDOW` | context window used for trimming | local = **0 → must set** 🔴 |
| `REI_MAX_OUTPUT_TOKENS` | generation cap | see `model-runtime.ts` |
| `REI_RESPONSE_RESERVE` | tokens reserved for the reply | — |
| `<PREFIX>_CONTEXT_WINDOW` | per-provider window (cloud) | 128000 (cloud) |

Precedence: `REI_CONTEXT_WINDOW` > `<PREFIX>_CONTEXT_WINDOW` > runtime default (local 0).

## Where configuration comes from

Two files, and they are not peers:

| File | Scope | What belongs in it |
|---|---|---|
| `<install>/.env` | the machine | API keys, `*_BASE_URL`, request timeouts, `MODEL_PROVIDER` |
| `<workspace>/.rei/.env` | the project | model per mode, sampling, context, every `REI_*` behaviour flag |

Only machine-scoped keys cross from the install: `*_API_KEY`, `*_TOKEN`, `*_SECRET`,
`*_CLIENT_ID`, `*_BASE_URL`, `*_REQUEST_TIMEOUT_MS`, `MODEL_PROVIDER`, `AGENT_MODEL_PROVIDER`,
`ALLOWED_WORKSPACES`. Everything else must come from the workspace or not at all — otherwise opening
REI in a fresh folder inherits another project's model, sampling and context window, with nothing on
screen to account for them. A real shell variable beats both files.

A legacy `<workspace>/.env` is still read (between the two), so existing projects keep working.
`REI_INHERIT_ALL_ENV=true` restores the old wholesale inheritance.

## Routing & model

`MODEL_PROVIDER` · `AGENT_MODEL_PROVIDER` · `<PREFIX>_BASE_URL` · `<PREFIX>_API_KEY` ·
`<PREFIX>_REQUEST_TIMEOUT_MS`.

> **Credential names are not uniform.** Every provider takes `<PREFIX>_API_KEY` **except Hugging
> Face, which reads `HF_TOKEN`** — its own convention, and the name its hub issues. `HF_API_KEY` is
> not read at all, so setting it looks correct and authenticates nothing.

### Request timeouts

One per provider, all in milliseconds. Local and remote defaults differ on purpose: a 27B on your
own machine can spend minutes on a single reply, while a cloud call that has not answered in two
minutes has failed.

| Var | Default | Why that number |
|---|---|---|
**Prefix note:** the LM Studio variables are `LMSTUDIO_*`, matching `MODEL_PROVIDER=lmstudio` as
every other provider does. The older `LLM_STUDIO_*` spelling is still read and takes precedence
when both are set, so an existing `.env` keeps working — the alias is applied once, in
`load-env.ts`, rather than at each of the seventeen read sites.

| `LMSTUDIO_REQUEST_TIMEOUT_MS` | 600000 (10 min) | local inference — a long think is not a hang |
| `MTPLX_REQUEST_TIMEOUT_MS` | 600000 (10 min) | idem |
| `OLLAMA_REQUEST_TIMEOUT_MS` | 300000 (5 min) | local, but usually smaller models |
| `GEMINI_REQUEST_TIMEOUT_MS` | 120000 (2 min) | remote |
| `GROQ_REQUEST_TIMEOUT_MS` | 120000 (2 min) | remote |
| `HF_REQUEST_TIMEOUT_MS` | 120000 (2 min) | remote |
| `OPENROUTER_REQUEST_TIMEOUT_MS` | 120000 (2 min) | remote |

Raise the local ones before blaming the model if a big local reply dies mid-stream. These are
machine-scoped, so they belong in `<install>/.env`.

**One model per mode.** Each mode has an optional override; all fall back to `<PREFIX>_MODEL`,
so setting none keeps a single model for everything:

| Var | Mode | Typically |
|---|---|---|
| `<PREFIX>_MODEL` | fallback for all three | — |
| `<PREFIX>_MODEL_ASK` | ask | interactive — favours a fast model |
| `<PREFIX>_MODEL_PLANNING` | planning | favours the strongest reasoner |
| `<PREFIX>_MODEL_AGENT` | agent | favours a reliable tool-caller |

An empty or whitespace value counts as unset and falls back, so the wizard can write every key
without a blank model name ever reaching the backend.

`AGENT_MODEL_PROVIDER` additionally lets agent mode run on a *different provider*; ask and planning
always use `MODEL_PROVIDER`, so their overrides are read off that provider's prefix.

(`OLLAMA_MODEL_ASK` / `OLLAMA_MODEL_PLANNING` were deprecated while Ollama was the only provider
with per-mode overrides. Every provider has them now, so they are live again — an existing `.env`
carrying them will start taking effect.)

## Agent behavior (agnostic)

| Var | What | Default |
|---|---|---|
| `REI_DEFAULT_MODE` | mode a FRESH session starts in (`ask` \| `planning` \| `agent`) | `agent` |
| `REI_PERSONA` | persona a NEW CLI or one-shot session starts as (e.g. `daily`). A resumed session keeps its own; `--persona` and `/persona` override it. Invalid: the CLI warns and starts as plain REI, a one-shot exits with an error. See persona-spec.md | none (plain REI) |


| Var | What | Default |
|---|---|---|
| `REI_MAX_TURNS` | agent loop turn cap | 150 |
| `REI_EDIT_MODE` | `direct` vs `sandbox` | direct |
| `REI_TDD_MODE` | append `&& npm test` to final verify | false |
| `REI_PRESERVE_THINKING` | re-feed the model's reasoning within a turn (`false` for a model that echoes it into loops; per model: `preserveThinking`) | true |
| `REI_ON_DEMAND_FILE_CONTEXT[_ASK/_PLANNING/_AGENT]` | on-demand file context per mode | ask/plan=1, agent=0 |
| `REI_REASONING_EFFORT_[ASK/PLANNING/AGENT]` | thinking cap (none/low/medium/high) | model default |
| `REI_INVESTIGATE_BEFORE_PRODUCE` | produce-or-bail nudge threshold: at `n` consecutive investigate-only turns (reads/commands/searches that changed nothing) REI injects a "stop investigating, produce now" nudge, and at `n+4` it abandons the turn with what was gathered. **Disabled by default (`0`)** — it counts read-only/MCP calls as "investigate-only" and can prematurely cut legitimately read-heavy work (reading a Jira task over MCP, exploring a large repo). Set e.g. `8` to re-enable | `0` (off) |
| `AGENT_EDIT_FORMAT` | edit format | — |
| CLI `--session <name>` / `-s` | open/create a named session (parallel agents on one repo) | new auto-id |
| CLI `--continue` / `-c` | resume the most recent session | — |
| CLI `--force` | steal a session lock held by another/stale instance | — |
| CLI `--version` | version plus the build's commit and date (`rei 0.1.0 (ed95a6a, 2026-09-19 12:40)`); `+dirty` marks a build made with uncommitted edits. Stamped by scripts/write-build-info.js on every build — the answer to "which build is this machine running?" | — |
| `REI_SCRATCH_DIR` | `off` removes the agent's scratch directory. By default each session gets one under the system temp dir (`rei-scratch-*`), announced in the prompt: commands may `cd` into it and the agent may write there, so reproduction scripts and throwaway builds stay out of the repository. It is deleted when the session ends | on |
| `REI_WEB_TOOLS` | `false` removes the internet tools (`web_search`, `weather`) from every turn, and refuses them if the model calls one by name. For work that must stay offline, such as a benchmark: with them, the agent can look up a public task's upstream fix | `true` |
| `REI_SUBAGENT_ENABLED` | expose the `delegate` tool (isolated-context sub-agents) — opt-in | `false` |
| `REI_SUBAGENT_MODEL` | worker model for `delegate` sub-agents (e.g. a fast reliable executor like ornith) | same as agent model |
| `REI_RUNPLAN_DELEGATE` | `/runplan` executes each stage in an isolated sub-agent (report stages excepted) | `true` |
| `REI_ALLOW_SENSITIVE_READS` | let `read_files` serve credential files (.env, .pem, .key, .netrc…) — and, with them, turn OFF the masking of secret-looking values in command output. One switch for "I meant to look at this" | `false` |
| `REI_VERBOSE` | full command output and full diffs (the reasoning has its own switch below) | `false` |
| `REI_SHOW_REASONING` | the model's thinking as a live paragraph above the status row; `false` counts it instead (one line per block). `REI_VERBOSE` streams it in full | `true` |
| `REI_THINKING_LINES` | rows that paragraph may use (1–12, and never more than a sixth of the terminal) | `4` |
| `REI_LOOP_GUARD` | `off` disables the repetition guard that cuts a runaway generation. On by default; a cut is followed by ONE clean retry (the looping text is dropped, never re-fed) before REI gives up on the turn. Turn it off if it ever stops a legitimately repetitive answer (a long plan with parallel sections is the shape at risk) | `on` |
| `REI_THEME` | colours for REI's chrome: `default`, `matrix`, `amber` or `green` (the Hercules phosphors: 24-bit colour when `COLORTERM`/the terminal supports it, 256 colours otherwise). `/theme` switches mid-session. Diffs, syntax highlighting, warnings and errors are never themed | `default` |
| `REI_TERMINAL_COLORS` | `off` stops `amber`/`green` from setting the terminal window's own text, background and cursor colours (OSC 10/11/12) while REI runs. They are restored on exit either way; turn this off for a terminal that mishandles the sequences | `on` |
| `REI_HYPERLINKS` | `on`/`off` to force or disable clickable file links in tables | auto-detected |
| `REI_MERMAID_LINKS` | the "open diagram" line under each ```` ```mermaid ```` block: `local` writes an HTML viewer to the temp dir, drawn by the mermaid copy REI ships (offline, the diagram never leaves the machine); `live` links mermaid.live instead (the diagram rides in the URL fragment, so it lands in browser history); `off` shows no line | `local` |

## Execution / tools (agnostic)

| Var | What | Default |
|---|---|---|
| `REI_COMMAND_TIMEOUT_MS` | run_command timeout | 180000 |
| `REI_MAX_COMMAND_OUTPUT` | command output cap | 24000 |
| `REI_ALLOWED_DIRS` | extra dirs outside the workspace, for `rm`, shell redirects, `save_tool_output` **and the file-writing tools**. Without it REI writes only inside the workspace it was opened in, in every mode | — |
| `REI_ALLOWED_COMMANDS` | extra allowed commands | — |
| `REI_SANDBOX_VERIFY_COMMAND` | override verify command | auto by project |
| `REI_CHANGED_FILES` | internal: set by REI for the final verify (files changed vs HEAD, one per line); do not set it yourself | set by REI |
| `REI_CONFIRM_DESTRUCTIVE` | confirm before destructive commands (rm / git reset --hard / clean / checkout --) — interactive CLI only | `true` |
| `REI_CONFIRM_GIT_MUTANT` | confirm before state-mutating git commands (commit / push / merge / rebase) — interactive CLI only | `true` |
| `REI_CONFIRM_MCP` | confirm before MCP tool calls that may change data (server annotations first, verb in the tool name otherwise); without a frontend the call is refused. In the CLI, answering `a` (always) runs the call and stops asking for that tool until the session ends. To trust one server instead of turning the gate off, list its tools in that server's `autoApprove` in `rei.config.json` (`["*"]` = all of them). A server's `preload` (same format) names tools offered from a session's first turn when REI is in `search_tools` mode; in that mode a session keeps the tools it opened with and adds what the model searches, so the tools array stays stable between turns and a local backend keeps its prompt cache | `true` |
| `REI_READ_MAX_LINES` | page size for `read_files`, in lines | 1200 |
| `REI_TOOL_OUTPUT_MAX_INLINE` | tool output kept inline before it spills to disk, in chars — **`0` = nothing travels inline** (everything spills to disk and the model sees only the receipt) | 8% of the context window, clamped to 2000–16000 (16000 when the window is unknown) |
| `REI_TOOL_OUTPUT_PREVIEW` | chars of a spilled output the model still sees as a preview (`0` = receipt only) | 2000 |
| `REI_TOOL_OUTPUT_DIR` | where spilled tool outputs are written | a temp dir, cleaned by the OS |
| `REI_PROMPT_TRACE` | log how much of each prompt is a byte-exact prefix of the previous one (`1` = on) — diagnoses lost KV-cache reuse | off |

**Spilled tool output.** Any tool result over `REI_TOOL_OUTPUT_MAX_INLINE` is written to disk and
replaced, in the model's context, by a receipt naming the file, an id, and exactly how many
lines/chars were omitted. The model gets the rest with `read_files(path)` or copies it elsewhere
with `save_tool_output(id, dest)` — the runtime moves those bytes, so nothing is truncated on the
way. This is the main defence against a single build log eating a local model's window, and it
matters more than it looks: results stay in the turn's history and are re-sent on every remaining
model call, so an unspilled result costs its size once *per step*.

**Why the budget is a share of the window, not a constant.** Spilling only pays when the model does
NOT fetch the file back. Measured over 95 real spills in this repo's own sessions, it fetched it back
**66% of the time** — 91% for outputs in the 8–16k band. When that happens the spill has saved
nothing and cost an extra turn, and the history ends up holding the receipt, the preview AND the full
output, as two near-identical blocks a few messages apart. A history shaped like that is repetitive
input, and repetitive input is what feeds a repetition loop (see `REI_LOOP_GUARD`). So the budget is
now 8% of the context window: below it an output travels once, above it the spill still protects the
window. Raise `REI_TOOL_OUTPUT_MAX_INLINE` explicitly to override the computed value.

The spill goes to a temp directory because nothing references those files after the process exits —
in the project they became a directory that grew forever with no code to clean it. Point
`REI_TOOL_OUTPUT_DIR` at something inside the workspace if you want them kept for a post-mortem,
and prune it yourself.
| MCP | `MCP_TOOL_TIMEOUT_MS`, `MCP_TOOL_MAX_TIMEOUT_MS` | — |

## OCR / vision (agnostic)

`REI_VISION_MODEL` · `REI_VISION_BASE_URL` · `REI_VISION_API_KEY` · `REI_VISION_MAX_TOKENS` ·
`REI_VISION_FREQUENCY_PENALTY` · `REI_VISION_TIMEOUT_MS` · `REI_OCR_ROTATE` ·
`REI_OCR_MAX_INITIAL_TIMEOUTS` · `REI_OCR_PAGE_PAUSE_MS` · `REI_OCR_SAVE` · `REI_OCR_OUT_DIR` ·
`REI_OCR_INLINE_MAX_CHARS`.

With no vision model set, REI uses the active model when its backend reports that it reads images
(oMLX, LM Studio, OpenRouter). Otherwise the image is skipped and the model is told it cannot see it.

## RAG / embeddings · doc · server · misc

`REI_ENABLE_RAG` (opt-in — the semantic vector index is **OFF by default**: building it on repo
entry is heavy (embeds every file + pulls `sharp`) and it's unused in on-demand file-context
modes; set `=1` only for proactive agent that wants semantic file selection. Legacy
`REI_SKIP_RAG` still forces it OFF and takes precedence). The flat repo map is generated
regardless; a manual `/index` still builds it on demand. ·
`REI_LOG_MAX_MB` (size at which `.rei/logs/agent-flow.jsonl` is moved aside to `agent-flow.1.jsonl`; two older files are kept, so the logs take at most about three times this. Command output is stored as its first and last 2 KB. Default `20`; `0` = never rotate) ·
`REI_EMBEDDER_PROVIDER/_MODEL/_BASE_URL/_API_KEY` · `REI_TOOL_RAG` (`false` = always send every MCP tool, never `search_tools`) · `REI_MCP_DESCRIBE_IMAGES` (an image an MCP tool returns — e.g. a screenshot — is saved to a temp file and named in the result; with a vision model configured (`REI_VISION_MODEL`) its description is added too. `false` = save and name it only; default on) · `REI_MCP_TOOLS_MAX_PCT` (share of the model's context window, in percent, the MCP tool schemas may take before REI switches to `search_tools`; default `10`. With an unknown window it falls back to more than 25 tools) · `REI_DOC_VERIFY` ·
`REI_WORKSPACE_PATH` · `ALLOWED_WORKSPACES` · `REI_SERVER_PORT` ·
`REI_SERVER_HOST` (interface the HTTP server binds; default `127.0.0.1` — loopback, because the
server executes commands and writes files in the workspace. Any other value requires
`REI_SERVER_TOKEN` or startup refuses) · `REI_SERVER_TOKEN` (shared secret; when set, every request
needs `Authorization: Bearer <token>`. Unset = no check, which is the default for a loopback-only
server) · `REI_SERVER_ORIGIN` (the browser origins allowed to call the
server — one, or a comma-separated list. **Empty means none**: a request carrying an `Origin` header
is refused with 403 whether or not a token is set, because loopback is no defence against a page the
user happens to visit — it can POST to 127.0.0.1 and drive an agent that runs commands. Ordinary
clients (curl, Cline, Continue, an extension's node process) send no Origin and are unaffected; a
browser-based client needs its origin listed here. A request whose `Host` is not a loopback name
while the server is bound to loopback is refused too — that is DNS rebinding. `*` waives the origin
check. `GET /healthz` is exempt from ALL of it: it is the liveness probe a
PaaS calls without headers, and it answers `{"status":"ok"}` and nothing else. `PORT` is honoured as
a fallback for `REI_SERVER_PORT`, which is what Render/Fly/Heroku inject) · `REI_TELEMETRY_DISABLED` ·
`COMPACTOR_MODEL` (which model writes the summary — **leave it empty** to reuse the model already
loaded, which costs no swap and keeps its cached prefix; a name from another backend gives a 404 and
the compaction is skipped) · `<PROVIDER>_MODEL_COMPACTOR` and `<PROVIDER>_MODEL_VISION` (the same
two roles, declared per backend: they win over `COMPACTOR_MODEL` / `REI_VISION_MODEL` when that
provider is the active one, so switching `MODEL_PROVIDER` no longer leaves them naming a model the
new backend has never heard of. Prefixes as in `<PROVIDER>_MODEL`; they follow `MODEL_PROVIDER`,
never `AGENT_MODEL_PROVIDER`. The vision ENDPOINT follows the active provider too when
`REI_VISION_BASE_URL` is unset — otherwise the model came from one backend and the request
went to another) · `COMPACTOR_PROVIDER` (writes the summary on ANOTHER backend — e.g. the session on
`openai-compat` and a small model on `lmstudio`. The model is then read from THAT provider's
`<PROVIDER>_MODEL_COMPACTOR`, else `COMPACTOR_MODEL`, else that provider's `<PROVIDER>_MODEL`; never
the session's model, which the other server does not have. Its endpoint is that provider's own
`<PROVIDER>_BASE_URL`. If it fails, the session's provider and loaded model write the summary; an
unknown name is ignored with a warning. Unset, or naming the active provider, changes nothing) ·
`COMPACTOR_TIMEOUT_MS` (overrides the timeout; by default it SCALES
with the history — ~30s plus one second per 150 tokens, capped at 15 min — because prefilling a big
history is the slow part and a flat value killed exactly the compactions that were needed) ·
Laminar telemetry `LMNR_*`.

## WhatsApp Cloud API (server)

The WhatsApp channel (`src/server/whatsapp-webhook.ts`) exposes `GET`/`POST /webhooks/whatsapp`.
It authenticates with Meta's HMAC signature, not `REI_SERVER_TOKEN`, so the route bypasses the
bearer check but is gated by its own signature. All three are machine-scoped secrets — set them in
`render.yaml` with `sync: false`, never in git.

| Var | What | Default |
|---|---|---|
| `WHATSAPP_VERIFY_TOKEN` | random string Meta checks on the `GET` verification handshake (`hub.verify_token`) | — (unset = handshake always 403) |
| `WHATSAPP_APP_SECRET` | the Meta app secret; the `POST` body is HMAC-SHA256'd with it and checked against `X-Hub-Signature-256` | — (unset = every POST is 401) |
| `WHATSAPP_ALLOWED_NUMBERS` | who is served: `*` = everyone (a public, corporate number), or a comma-separated list of senders as Meta delivers them (Argentine mobiles WITH the 9: `5493410000000`). **Empty serves nobody** — a deploy that forgot the variable is not open to the world | empty (nobody) |
| `WHATSAPP_ACCESS_TOKEN` | Meta **permanent** access token — authenticates outbound sends via the Graph API | — (unset = replies are logged but not sent) |
| `WHATSAPP_PHONE_NUMBER_ID` | the business phone number id (from Meta → WhatsApp → API Setup) — the Graph API endpoint | — (unset = replies are logged but not sent) |
| `REI_WHATSAPP_LOG_BODY` | `true` adds the first 80 chars of each incoming message to the `[whatsapp]` log line. Off by default because hosted logs are kept by the platform; numbers are always masked to their last 4 digits | `false` (length only) |
| `REI_WHATSAPP_KNOWLEDGE_DIR` | directory (relative to the workspace) a WhatsApp turn may read — the catalog/FAQ a support or sales assistant answers from. `read_files`, `list_files` and `grep_code` are confined to it, and `.rei/` (every customer's session) is never readable either way | the workspace |
| `REI_WHATSAPP_MAX_CONCURRENT` | turns running at once across ALL senders; the rest queue in arrival order. Each turn holds a model call — on a local backend, the GPU | `4` |
| `REI_WHATSAPP_RATE_PER_MIN` | turns one sender may start per minute. Past it, messages are ignored and the sender is told once per minute — a flood from one number must not become a flood of provider tokens | `10` |

## Web widget channel (server)

The site's chat widget talks to REI directly: `POST /channels/web/message` with
`{ session_id, content, name? }` → `{ reply, status }`, or `POST /channels/web/stream` with the same
body → the reply as Server-Sent Events (`{ conversation_id, status }`, then `{ chunk }`…, then
`[DONE]`). On the stream, a rate limit or a failed turn arrives as text with status 200: the widget
resends a failed stream over `/message`, which would run the turn twice. Same core and policy as WhatsApp (one session
per visitor, `ask` mode, read-only tools confined to `REI_WHATSAPP_KNOWLEDGE_DIR`), replicated to
`REI_BACKEND_URL` when set. The route is public by nature — a page in a visitor's browser cannot hold a
secret — so it is gated by a public site key, the site's origins, a validated session id and rate limits.

| Variable | What it does | Default |
|---|---|---|
| `REI_WEB_SITE_KEY` | the site's **public** key (it names the site; it is not a password). The widget sends it as `Authorization: Bearer <key>` or `X-Rei-Site-Key`. **Unset = the route does not exist** | — (channel off) |
| `REI_WEB_ALLOWED_ORIGINS` | comma-separated origins allowed to embed the widget (`https://shop.example,https://www.shop.example`). A browser request from any other origin is 403; requests without an `Origin` (curl, servers) still need the site key | empty (no browser origin) |
| `REI_WEB_RATE_PER_MIN` | messages one visitor session may send per minute; past it, `429` with a "too fast" reply | `10` |
| `REI_WEB_RATE_PER_MIN_IP` | messages per minute per client address, across sessions — a script can mint a session id per message, not an address | `30` |
| `REI_TRUST_PROXY` | `true` behind a reverse proxy (Render): rate limits use the last `X-Forwarded-For` entry, the address the proxy saw. Leave unset when clients connect directly, or anyone could pick their own address | unset |

## MTPLX — `chat_template_kwargs`

MTPLX forwards `chat_template_kwargs` to the chat template, which is the **only** way to set the
reasoning level on a Qwen3.8 there: thinking is a template variable, not an engine parameter
(verified — `enable_thinking:false` produced `reasoning_tokens=0`). REI sends them by default.

| Var | What | Default |
|---|---|---|
| `MTPLX_TEMPLATE_KWARGS` | set to `false` to stop forwarding them, if the server's behaviour changes | forwarded |
| `OMLX_TEMPLATE_KWARGS` | same switch for oMLX, which forwards them (measured: `enable_thinking:false` → zero reasoning) | forwarded |
| `OPENAI_COMPAT_TEMPLATE_KWARGS` | set to `true` only when you KNOW the endpoint forwards them — LM Studio answered a fatal backend error and went down | not forwarded |

### oMLX and the generic OpenAI-compatible provider

`omlx` (`OMLX_BASE_URL`, `OMLX_API_KEY`, `OMLX_MODEL`, default `http://127.0.0.1:8000/v1`) exists as
its own provider rather than `lmstudio` pointed elsewhere, because the two endpoints differ in what
they accept: oMLX forwards `chat_template_kwargs`, LM Studio crashes on them. oMLX also answers 401
without a key, even on localhost.

`openai-compat` (`OPENAI_COMPAT_BASE_URL`, `_API_KEY`, `_MODEL`) covers every other OpenAI-compatible
server — vLLM, SGLang, llama.cpp, LiteLLM. Capabilities are declared, never probed.

## Provider-specific sampling/budget cheat-sheet

| Provider | Sampling (chat) | Budget |
|---|---|---|
| LM Studio | `LMSTUDIO_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY / _REPEAT_PENALTY` | `LMSTUDIO_MAX_TOKENS` |
| MTPLX | `MTPLX_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY / _REPEAT_PENALTY` | — |
| oMLX | `OMLX_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY`, `OMLX_REQUEST_TIMEOUT_MS` | — |
| OpenAI-compatible (generic) | `OPENAI_COMPAT_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY`, `OPENAI_COMPAT_REQUEST_TIMEOUT_MS` | — |
| Ollama | `OLLAMA_TEMPERATURE / _FREQUENCY_PENALTY / _PRESENCE_PENALTY / _REPEAT_PENALTY` | `OLLAMA_NUM_CTX`, `OLLAMA_NUM_PREDICT`, `OLLAMA_NUM_THREAD`, `OLLAMA_KEEP_ALIVE` |
| HF | — | `HF_MAX_TOKENS` |
| OpenRouter | — | `OPENROUTER_CONTEXT_WINDOW` |
