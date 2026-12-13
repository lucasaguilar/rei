# REI internals

How REI is built, for contributors and for anyone changing this codebase. Split out of `AGENTS.md`,
which is read at runtime by sub-agents and must stay short — see that file for the working rules.

---

## What is REI?

REI is a personal, local-first CLI agent you assemble yourself — here, its coding side operates directly on a
repository. It reads and reasons about the codebase using only the provided context, proposes and
**applies** changes, and runs the project's real compiler over them before the turn is allowed to
finish. (Once per turn by default; per edit under `REI_EDIT_MODE=sandbox` — see agent-loop.md.)

It targets **local models** (via LM Studio / Ollama) with optional cloud providers, and is built
around one core bet: **trust nothing the model says — check it against ground truth.**

---

## General behavior rules

- **No hallucination.** Never invent files, APIs, code, or behavior not present in the context.
- **Respect context boundaries.** If a file preview is truncated, acknowledge it; never reconstruct.
- **Act, don't narrate.** In agent mode, emit the tool call — a turn that *describes* an action
  without performing it accomplishes nothing.
- **Be direct and grounded.** Answer first, technical, repo-specific. State what's missing instead
  of guessing.

---

## Modes

REI has three modes (`SessionMode` in `src/chat/types.ts`):

- **ask** — answer questions about the repo. No unsolicited plans, no edits.
- **planning** — produce a structured implementation plan. No edits. Plans can be persisted and
  executed stage-by-stage via `/runplan stage N`.
- **agent** — execution mode: read, propose, and apply concrete edits, validated in a sandbox.

---

## Agent execution: one native path

Every mode runs the same native tool-calling engine — the XML path (a second driver that parsed
`<edit>` / `<create>` / `<request_files>` / `<call_tool>` out of the model's prose) was removed in
the native-path unification, along with `generator.ts`, the XML mode prompts, and finally the
response-scanning interception in `streamTurnInternal`.

- Driver: `generator-tools.ts` → `completeChatWithTools` → `openai-tool-caller.ts`.
- Prompts: `prompts/modes/agent-tools.md` + `prompts/formats/agent-format-tools.md`.
- The model emits structured `tool_calls`; REI executes them in a loop.

`AGENT_EDIT_FORMAT` still selects how edits are expressed — `sr` (search/replace, default) or
`wholefile` — but both travel as native tool calls; there is no XML prompt behind either.

> A model trained for tool-use (Qwen, ornith) follows this reliably. Chat-first models (e.g. Gemma)
> tend to narrate instead of emitting tool calls — prefer a tool-trained model for agent work.

---

## Agent tools (native path)

Defined in `src/contracts/tool-definitions.ts`:

- **read_files** — read file contents before editing (never guess exact code).
- **edit_file** — search-and-replace edit; `search` must match the file verbatim.
- **rewrite_file** — overwrite a file's full content (no `search` needed). Fallback when `edit_file`
  repeatedly fails to match. REI fills the `search` with the on-disk content, so the model can't miss.
- **create_file** — create a new file.
- **run_command** — shell, **exploration/verification only** (find, grep, `ng build`, tests). Writing
  files via shell (`sed -i`, `>` redirects, `python`) is discouraged by prompt; destructive
  recursive deletes (`rm -rf`) are blocked by the command-executor's security guard.
- **search_tools** — meta-tool (tool-RAG). When an MCP server exposes > 25 tools, REI hides them
  behind this and the model loads relevant ones on demand (keyword search, no embeddings).
- **use_skill** — meta-tool: load a reusable recipe on demand (see *Skills* below).
- **MCP tools** — appear as `mcp:server/tool` when MCP servers are connected (see `rei.config.json`,
  workspace or global `~/.rei`). Used the same as built-in tools.

---

## Skills & the spec-driven flow

Skills are reusable Markdown recipes loaded **on demand** — only the catalog (name + description)
rides in the prompt; the full body is injected when the model invokes `use_skill`. They load from
`prompts/skills/` (built-in), `$XDG_CONFIG_HOME/rei/skills/` (user-global, default
`~/.config/rei/skills/`) and `{workspace}/.rei/skills/`, each overriding the previous by name.

- **Two layouts** per directory: flat `<name>.md`, or `<name>/SKILL.md` (Claude Code / gentle-ai),
  where the directory names the skill when the frontmatter has no `name:`. Entries are resolved with
  `statSync` so symlinked skills load.
- **Not under `~/.rei`**: that is the install directory, and `install-rei-cli-local.sh`'s
  `rsync --delete` would wipe user skills there.
- **Frontmatter strings** accept quoted values and YAML block scalars (`>` / `|`) — not full YAML.

- **Mode-scoped** via `modes:` frontmatter (default `[agent]`). `skillsForMode()` filters: the native
  agent path exposes agent-mode skills in the tool schema; ask/planning inject the mode's catalog into
  the prompt (`buildSkillCatalogText`) and the model invokes via `<call_tool name="use_skill">`.
- A skill is loaded only through `use_skill` (`meta-handlers.ts`). The XML path used to also accept
  a call by the skill's own name; that path is gone, and on the native path such a call comes back as
  `Unknown tool`, which tells the model to retry through `use_skill`.

**Spec-driven loop** (planning skills): `write-spec` (Goal / In scope / **Out of scope** / Acceptance
criteria — the scope-creep guard) → `micro-task-decomposition` (smallest atomic stages, each with
`Satisfies: AC-N` and a `Verify:` command; resolves spec Open Questions under `## Assumptions` rather
than silently) → `/runplan stage N` executes each → sandbox + verify. **SOURCE** of `/runplan` is the
latest planning-mode plan in the session (fallback `.rei/current-plan-content.md`); plans/specs can be
archived via `/saveplan`/`/savespec`. There is intentionally **no progress checklist** — the agent
executes holistically, so "done" is the code + the verify command.

---

## Validation — the core strength

Every edit is validated **before** it touches the real filesystem:

1. **Sandbox:** edits are applied to a temp copy of the workspace (`node_modules` symlinked).
2. **Verify command:** the project-type-aware compiler runs against the sandbox
   (`src/workspace/project-type.ts`). E.g. **Angular → `npx ngc -p tsconfig.app.json --noEmit`**
   (ngc, not bare tsc — tsc is blind to Angular template errors); plain TS → `tsc --noEmit`.
   Override with `REI_SANDBOX_VERIFY_COMMAND`.
3. **In-loop (tools path):** each batch of edits is validated; failures are fed back to the model.
4. **Search-mismatch escalation:** after 2 consecutive `search` mismatches REI injects the file's
   exact content; after 4 it instructs the model to use `rewrite_file`.
5. **Final verify:** when the model finishes, the full combined edit set is verified once more; on
   failure the model gets up to `MAX_VERIFY_RETRIES` self-correction attempts.
6. **Honest `verified` flag:** `ExecutionResult.verified` reflects the real final-verify result, not
   an optimistic heuristic. `verified: true` means *"what was applied compiles"* — NOT *"the task is
   complete"* (a model can apply a partial, compiling change and stop).

---

## Context & token budget

Unified in `src/config/model-runtime.ts` (single source of truth):

- **`REI_CONTEXT_WINDOW`** — REI's trimming budget (input + output). `0` = no trimming. Should match
  the model's loaded context in LM Studio (≥ 30000 recommended for agent work that reads files —
  smaller windows truncate mid-turn).
- **`REI_MAX_OUTPUT_TOKENS`** — output cap, sent on both the non-tools and tools paths. ~8192.
- **`REI_MAX_TURNS`** — max agent-loop iterations per turn.

Trimming + the MCP-tools-overflow warning only activate when `REI_CONTEXT_WINDOW > 0`.

---

## Prompt assembly

`src/prompts/prompt-builder.ts` composes the system prompt (NOT this file):

```
shared/base  +  shared/response-rules  +  modes/<mode>  +  formats/<mode>-format
```

Agent mode always uses the `-tools` pair; there is no second path to choose between.
Per-workspace conventions are injected from `{workspace}/.rei/rules.md` (`loadLocalRules`) — the
only stack rules REI sends. A hardcoded Angular ruleset used to be injected from REI's own source
for any workspace detected as Angular; it was removed (see prompt-builder.ts) and now ships as an
installable template (`/rules install angular`) that lands in the repo instead.

### Adding a new mode
1. Add the value to `SessionMode` in `src/chat/types.ts`.
2. Create `prompts/modes/<mode>.md` and `prompts/formats/<mode>-format.md`.
3. Wire any special injection in `src/prompts/prompt-builder.ts`.

See `docs/prompt-architecture.md` for the full pipeline.

---

## Agent status reporting (CLI)

REI reports live lifecycle state to external hosts (currently [Herdr](https://herdr.dev) and [Orca](https://github.com/stablyai/orca)) purely at the CLI boundary so core turn, command, and session modules stay unaware of any host. It is **CLI-only** — server channels (web, WhatsApp) do not report status.

- **Contract (`src/cli/agent-status/agent-status-sink.ts`):** `AgentStatusSink` exposes `enabled`, `reportState(state, opts?)`, `syncSession(spec)`, and `release()`, with optional launch metadata passed via `AgentStatusContext`. The three states are `idle`, `working`, and `blocked`. Calls are fire-and-forget: sinks must never throw or block REI (`AgentStatusBridge` catches sink errors and swallows rejections). `release()` is only invoked once the sink has been claimed by at least one `reportState()` call (fast one-shots that exit before the 50 ms debounce skip both `working` and `release()`), and must remain idempotent.
- **Hook points (`src/cli/agent-status/agent-status-bridge.ts`):**
  - `src/cli/run-chat.ts` builds `AgentStatusBridge` over `defaultAgentStatusSinks(ctx)` and hooks `onReady`, `trackSubmit` (50 ms debounce so instant slash commands don't flicker), `wrapElicit` (reports `blocked` immediately while waiting on user input), `onUserQuit`, and `onExit`.
  - `src/cli/run-cli.ts` wraps `ask` / `plan` / `agent` with `withAgentStatusOneShot` over `defaultAgentStatusSinks()` (50 ms delayed `working`, `SIGINT` + `finally` `release()` if claimed).
- **The exit rule:**

  ```
  /exit or Ctrl+C  → onUserQuit → onExit → release()        (destination forgets REI)
  PTY hangup       → stdin close → onExit → no release      (Herdr keeps resume_argv,
                                                             relaunches `rei chat --session <id>`)
  ```

- **Herdr specifics (`src/cli/herdr/herdr-reporter.ts`):** `HerdrReporter` implements `AgentStatusSink` and activates only when `HERDR_ENV=1` and `HERDR_PANE_ID`, `HERDR_BIN_PATH`, `HERDR_SOCKET_PATH` are all set. It spawns `herdr` via `execFile` (no shell, 2 s timeout, monotonic `--seq`, latest-wins coalescing). `buildReiResumeArgv` builds the `rei chat --session ...` argv for Herdr restart recovery using the `rei` binary on `PATH` — dev invocations (`node dist/...`, `npm run dev`) and inline env vars (`REI_X=1 rei chat`) are not reproduced on restore.
- **Orca specifics (`src/cli/orca/orca-reporter.ts`):** `OrcaReporter` implements `AgentStatusSink` and is **opt-in**: it activates only when `REI_ORCA_STATUS=1` and the pane exposes `ORCA_PANE_KEY` plus a hook port and token. Port and token are read from the `ORCA_AGENT_HOOK_ENDPOINT` file first, because the PTY's inherited env goes stale after Orca restarts. It POSTs a JSON envelope to Orca's loopback hook server (latest-wins, one post in flight, 2 s timeout); `release()` leaves the pane idle. It first uses Orca's generic `/hook/custom` route (proposed in stablyai/orca#67298) with `custom_agent_id: "rei"` and Claude-compatible events (`working` → `UserPromptSubmit`, `blocked` → `PermissionRequest`, `idle` → `Stop`), so the pane is labelled "rei". Orca builds without that route answer `404`; REI then switches for the rest of the process to `/hook/opencode` (`SessionBusy` / `PermissionRequest` / `SessionIdle`), where **the pane is labelled "OpenCode"**. Only a 404 triggers the switch, because a network error says nothing about the Orca build. The opt-in stays until an Orca release ships `/hook/custom`.
- **Adding a sink:** implement `AgentStatusSink`, gate `enabled` on the sink's own environment/config, and register it in `defaultAgentStatusSinks()` (`src/cli/agent-status/default-sinks.ts`).

---

## Recommended setup for local models

- **Agent model:** a tool-trained model (e.g. `qwen/qwen3.6-35b-a3b` MoE — fast/cool, or `qwen3.6-27b`).
- **LM Studio:** load the agent model with **≥ 30000 context** and **full GPU offload**; enable
  *Only Keep Last JIT Loaded Model* so per-mode model swaps don't blow memory.
- **`.env`:** `REI_CONTEXT_WINDOW` matching the loaded window, `REI_MAX_OUTPUT_TOKENS=8192`.
- Avoid heavily-quantized / chat-first models for the agent path — they narrate instead of calling
  tools and hallucinate completed actions.
