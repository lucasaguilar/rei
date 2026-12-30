import { TurnStatus } from "../../core/models/agent.types.js";
import { SessionMode } from "../../chat/types.js";
import { renderLogo } from "../theme/logo.js";
import { visibleLength } from "../helpers/terminal.helpers.js";
import { wrapInput } from "../ui/input-wrap.js";
import { code, paint, RESET } from "../theme/palette.js";

export const getWelcomeMessage = (mode: SessionMode): string => {
  return `${renderLogo()}
REI — A local-first agent you assemble yourself

Mode: ${mode}
Commands:
  /mode ask
  /mode planning
  /mode agent
  /exit

Ready.`;
};

export function getHelpText(): string {
  return (
    "Commands:\n" +
    COMMANDS.map(
      (cmd) =>
        `  ${cmd.command.padEnd(16)}- ${cmd.description}` +
        (cmd.requiresArgs ? " <args>" : ""),
    ).join("\n") +
    // Not a slash command, so COMMANDS cannot list it — and a shortcut nobody can find is not one.
    "\n\nShell:\n" +
    `  ${"!<command>".padEnd(16)}- Run it in your shell, in the workspace. The model never sees it`
  );
}

/**
 * The prompts are padded to ONE common width (11 columns: emoji, space, mode padded to 5, " » ").
 *
 * The renderer indents wrapped input rows by the prompt's width so the text reads as one block. With
 * prompts of 9, 10 and 11 columns that indent changed with the mode, and the whole input block
 * shifted sideways on every /mode — which reads as a rendering glitch, not as a mode change.
 */
export const MODE_PROMPTS: Record<SessionMode, string> = {
  ask: "🚀 ask   » ",
  planning: "🎯 plan  » ",
  agent: "🧠 agent » ",
};

/**
 * What a wrapped input row shows where the prompt would be: a dim ⋮ sitting under the prompt's »,
 * so a long prompt reads as one input continuing rather than as a stray indented paragraph.
 *
 * It is exactly as wide as the prompt it continues, and that is load-bearing, not tidiness. The
 * renderer indents continuation rows by the prompt width and places the terminal cursor at
 * `promptLen + col`; a gutter of any other width would put the text in one column and the cursor
 * in another.
 */
export function continuationPrompt(promptWidth: number): string {
  // Below two columns there is no room for the marker and its trailing space — pad and move on.
  if (promptWidth < 2) return " ".repeat(Math.max(0, promptWidth));
  return `${" ".repeat(promptWidth - 2)}${paint("muted", "⋮")} `;
}

/** What each phase is called on the status line. Lowercase and short: it sits under a wall of tool
 *  lines and should read as a state, not as an announcement. */
export const THINKING_TEXT: Record<TurnStatus, string> = {
  building_context: "reading the repo",
  fetching_external_knowledge: "searching the docs",
  calling_model: "thinking",
  producing_response: "writing",
  compacting_memory: "compacting memory",
  memory_compacted: "compacted memory",
  indexing_repository: "indexing the repo",
  checking_hardware: "checking hardware",
};

/** Braille dots: smooth at the 100ms tick and one column wide, unlike the |/-\\ cycle it replaces,
 *  which visibly jerked and changed the line's width on every frame. */
export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * The status line: a spinner, what REI is doing, and how long it has been doing it.
 *
 * The elapsed count is the point. A local model can think for thirty seconds with nothing on
 * screen, and a frozen label is indistinguishable from a hung process — the seconds ticking up are
 * what say "still working" rather than "stuck".
 */
export function formatStatusLine(
  frame: string,
  label: string,
  elapsedMs: number,
): string {
  const secs = Math.floor(elapsedMs / 1000);
  const elapsed =
    secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`;
  return `${paint("accent", frame)} ${paint("dim", label)} ${paint("dim", "·")} ${paint("dim", elapsed)}`;
}
/** How much of the reasoning the rolling tail keeps. Enough to refill the whole block after a
 *  resize, not so much that a long think is carried around forever. */
export const THINKING_TAIL_MAX = 1600;

/** Rows the thinking block occupies by default. Four is a paragraph — enough to follow an argument
 *  — while leaving the conversation above it on screen. `REI_THINKING_LINES` overrides it. */
export const DEFAULT_THINKING_LINES = 4;

/** Collapses a reasoning fragment into rolling-line material: one line, no runs of whitespace. */
export function appendThinkingTail(tail: string | undefined, fragment: string): string {
  return `${tail ?? ""}${fragment}`.replace(/\s+/g, " ").slice(-THINKING_TAIL_MAX);
}

/** How many rows the block may use: `REI_THINKING_LINES`, clamped to something a terminal can host. */
export function resolveThinkingLines(): number {
  const raw = Number(process.env.REI_THINKING_LINES);
  if (!Number.isFinite(raw)) return DEFAULT_THINKING_LINES;
  return Math.max(1, Math.min(12, Math.floor(raw)));
}

/**
 * The reasoning as a paragraph: the LAST `maxLines` wrapped rows of the tail, each behind a dim
 * gutter so the block reads as one region and never as REI's answer.
 *
 * The end is what is kept, because that is where the model currently is — the block scrolls under
 * a fixed frame instead of growing. Returns [] when there is nothing to show, and never more rows
 * than `maxLines`: the height of the drawn block has to be predictable, since clearUI erases
 * exactly as many rows as the last draw wrote.
 */
export function formatThinkingBlock(
  tail: string | undefined,
  cols: number,
  maxLines: number,
): string[] {
  if (!tail || maxLines < 1) return [];
  const gutter = `${paint("muted", "│")} `;
  const width = cols - visibleLength(gutter);
  if (width < 20) return []; // a terminal this narrow needs its rows for the prompt
  const rows = wrapInput(tail, width).slice(-maxLines);
  return rows.map(
    (r) => `${gutter}${paint("thinking", tail.slice(r.start, r.end).trimEnd())}`,
  );
}

export const SHORTCUT_HINT_TEXT =
  "Shortcuts: Up/Down history | / commands | @ files | Tab complete | Esc clear/close | Ctrl+R search";

/** Built per draw, not once at import: the active theme can change mid-session (`/theme`). */
export function shortcutHint(): string {
  return paint("muted", SHORTCUT_HINT_TEXT);
}

/**
 * What tab-completion should actually type: the invocable part of an entry, without its usage hint.
 *
 * A COMMANDS entry doubles as its own help line — `/runplan [stage <num>]` — so inserting it verbatim
 * left the placeholder in the input for the user to delete by hand every time. Everything from the
 * first `[` or `<` is documentation, not something to type.
 *
 * Entries that take an argument get a trailing space so the cursor is ready for it; the rest are
 * inserted as-is and can be submitted straight away.
 */
export function commandInsertText(command: string): string {
  const invocable = command.replace(/\s+[[<].*$/, "").trim();
  return invocable === command.trim() ? invocable : `${invocable} `;
}

export const COMMANDS: Array<{
  command: string;
  description: string;
  requiresArgs?: boolean;
}> = [
  { command: "/exit", description: "end the session" },
  { command: "/clear", description: "clear conversation history" },
  { command: "/attach", description: "send the last !command's output with your next message" },
  { command: "/detach", description: "don't send the attached !command output after all" },
  { command: "/help", description: "show available commands" },
  { command: "/version", description: "show REI version" },
  { command: "/env", description: "show REI's environment variables" },
  { command: "/mode ask", description: "switch to ask mode" },
  { command: "/mode planning", description: "switch to planning mode" },
  { command: "/mode agent", description: "switch to agent mode" },
  { command: "/runplan [stage <num>]", description: "execute planning-mode plan (optionally by stage)" },
  { command: "/saveplan <name>", description: "save the full plan to disk as .rei/plans/<name>.md" },
  { command: "/savereview <name>", description: "save the auditor's review as .rei/plans/<name>.review.md" },
  { command: "/loadplan <name>", description: "load a plan from disk and update active checklist" },
  { command: "/spec <task>", description: "SDD step 1 — write the spec for a task (forces the write-spec recipe)" },
  { command: "/decompose", description: "SDD step 2 — turn the current spec into a traceable plan" },
  { command: "/active", description: "show the active spec/plan (also: /active clear [spec|plan] to unset)" },
  { command: "/trace", description: "SDD check — cross the active spec's criteria against the plan's Satisfies: lines, both ways" },
  { command: "/verbose [on|off]", description: "show or hide full command output and diffs" },
  { command: "/reasoning [on|off]", description: "the model's thinking as a live paragraph, or just count it (on by default)" },
  { command: "/theme [name]", description: "repaint REI's chrome (default | matrix | amber | green)" },
  { command: "/rules [install <stack>]", description: "this repo's coding rules, and what they cost per turn" },
  { command: "/savespec <name>", description: "save the write-spec spec to disk as .rei/specs/<name>.md" },
  { command: "/think [level]", description: "set the reasoning level for this session (none|minimal|low|medium|high|xhigh)" },
  { command: "/loadspec <name>", description: "load a spec from disk into the session for decomposition" },
  { command: "/ask-document [file] <question>", description: "grounded Q&A over a document (uses the active doc if no file given)" },
  { command: "/read-document <file> [pp.N-M]", description: "print a literal page-range slice of a large document" },
  { command: "/docs", description: "list workspace documents and show which is active" },
  { command: "/doc use <file>", description: "set the active document for /ask-document" },
  { command: "/doc clear", description: "deactivate the current document" },
  { command: "/tdd", description: "toggle TDD mode (run tests in sandbox)" },
  { command: "/index", description: "regenerate repository skeleton map" },
  { command: "/reloadprompts", description: "reload the prompt files from disk" },
  { command: "/tree", description: "list session turns; /tree prune <n> excludes a detour from context, /tree keep <n> restores it" },
  { command: "/role", description: "activate a role posture (e.g. /role auditor); /role off to clear" },
  { command: "/roles", description: "list roles and both ways to invoke each (in-session or isolated)" },
  { command: "/roles new <name>", description: "scaffold a new role in .rei/roles/<name>.md" },
  { command: "/persona", description: "list personas — who REI can be instead of a coding agent" },
  { command: "/persona <name|off>", description: "become that persona for this session, or back to plain REI" },
  { command: "/mcp", description: "list MCP servers; /mcp on|off <name> to toggle one live (or all)" },
  { command: "/session", description: "show basic session info (use /session info for full details)" },
  { command: "/session info", description: "show full session info with token usage and repo summary" },
  { command: "/session list", description: "list archived sessions" },
  { command: "/session save-as <name>", description: "name the CURRENT session and keep working in it" },
  { command: "/session archive [name]", description: "archive current session as <name>" },
  { command: "/session new [name]", description: "start new, archive current as <name>" },
  { command: "/session load <id>", description: "load an archived session by ID" },
  { command: "/compact", description: "manually compact conversation memory" },
  { command: "/provider", description: "show or switch the active LLM provider" },
  { command: "/model", description: "show or switch the active LLM model" },
  { command: "/paste-image", description: "analyze an image from the clipboard (macOS/Windows/Linux)" },
];

// NOTE: Global regex to match and strip standard ANSI console escape sequences
export const ANSI_REGEX = /\x1B\[[0-?]*[ -/]*[@-~]/g;
