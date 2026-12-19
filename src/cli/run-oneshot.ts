import { chooseStartupPersona } from "../personas/persona-startup.js";
import { loadPersona } from "../personas/persona-loader.js";
import { listRoles, loadRole } from "../skills/role-loader.js";
import { Agent, type TurnOutcomeSummary } from "../core/agent.js";
import type { ChatSession, SessionMode } from "../chat/types.js";
import { stripThinkingBlock } from "../core/helpers/turn-message.helpers.js";

/**
 * One prompt, one turn — the non-interactive entry point.
 *
 * `rei plan` existed but did NOT exercise REI: planningSkill called `agent.run()`, which goes
 * straight to `provider.complete()` with no system prompt, no tools, no repo context and no skills.
 * It measured the bare model. This runs the real path (`streamTurn`), so the output is what the
 * interactive CLI would produce.
 *
 * stdout carries ONLY the final answer. The turn also emits tool statuses, the model's thinking, and
 * the narration it writes between tool calls ("Let me read X first…") — all useful live, all noise
 * in a captured result. A measured run showed 2.8k of 13.3k chars were narration and status; piped
 * to a file or diffed against another agent, that is pure contamination.
 *
 * The stream marks its chunks (\x10 thinking, \x11 text, unmarked status), and a status means a tool
 * ran — so text written BEFORE one is narration about work still to come, and only the block after
 * the last tool call is the answer.
 */
export interface OneShotOptions {
  /** Print timing/token metrics to stderr. */
  metrics?: boolean;
  /** Mirror thinking, statuses and narration to stderr instead of dropping them. */
  verbose?: boolean;
  /** --persona: who REI is for this one answer. */
  persona?: string;
  /** --role: the posture for this one answer (e.g. "diff-auditor"). */
  role?: string;
}

const THINKING = "\x10";
const TEXT = "\x11";

/** The turn's recorded answer: its last message, unless the turn never got to write one. */
/** Why the last turn is not a success, or undefined when nothing says it failed. */
function unsuccessfulReason(outcome: TurnOutcomeSummary | undefined): string | undefined {
  if (outcome?.turnLimitReached) {
    return "Stopped at the turn limit (REI_MAX_TURNS): the task may be unfinished.";
  }
  // With no edits nothing was checked, and the outcome reports that as verified:false too.
  if (outcome?.verified === false && (outcome.editCount ?? 0) > 0) {
    return "The applied changes do not pass the verify command.";
  }
  if (outcome?.failed) return "The turn failed.";
  return undefined;
}

function recordedAnswer(session: ChatSession): string {
  const last = session.messages.at(-1);
  if (last?.role !== "assistant" || last.tool_calls?.length) return "";
  return stripThinkingBlock(last.content).trim();
}

export async function runOneShot(
  agent: Agent,
  workspacePath: string,
  mode: SessionMode,
  prompt: string,
  options: OneShotOptions = {},
): Promise<void> {
  const session: ChatSession = { messages: [], mode };
  const refuse = (reason: string): void => {
    process.stderr.write(`${reason}\n`);
    process.exitCode = 1;
  };
  if (options.role) {
    // With a persona active the agent ignores the role, so the audit would not be one.
    if (options.persona) return refuse("--role and --persona can't be used together.");
    const role = loadRole(options.role, workspacePath);
    if (!role) {
      const names = listRoles(workspacePath).map((r) => r.name).join(", ") || "(none)";
      return refuse(`Unknown role "${options.role}". Available: ${names}.`);
    }
    // Unlike /role, the role's baseMode is not adopted: the subcommand already says what this run
    // may do, and `rei plan` must not start editing because of a line in a role file.
    session.activeRole = role.name;
  }
  // A one-shot is a new session: --persona, else REI_PERSONA. Unlike the interactive CLI there is
  // nobody to read a warning and fix it, so an invalid persona is an error, not plain REI.
  const chosen = chooseStartupPersona({
    flag: options.persona,
    envDefault: options.role ? undefined : process.env.REI_PERSONA, // a typed --role beats a default
    resumed: false,
  });
  if (chosen.name) {
    const loaded = loadPersona(chosen.name, workspacePath);
    if (!loaded.ok) return refuse(loaded.error);
    session.persona = loaded.persona.name;
  }
  const trace = (s: string): void => {
    if (options.verbose) process.stderr.write(s);
  };

  const start = Date.now();
  let firstToken: number | undefined;
  let answer = ""; // text since the last tool call — the final block wins
  let narration = 0;
  let statuses = 0;

  for await (const chunk of agent.streamTurn(session, prompt)) {
    if (firstToken === undefined) firstToken = Date.now();

    if (chunk.startsWith(THINKING)) {
      trace(chunk.slice(1));
      continue;
    }
    if (chunk.startsWith(TEXT)) {
      answer += chunk.slice(1);
      continue;
    }
    // Unmarked = a tool status: whatever text preceded it was narration about work still to come.
    statuses++;
    narration += answer.length;
    trace(answer + chunk);
    answer = "";
  }

  // Notices can also come AFTER the answer — a turn that applied edits ends with "applied" and the
  // diffs — and the rule above then discards the answer itself. The session still has it.
  const finalAnswer = answer.trim() || recordedAnswer(session);
  if (finalAnswer) {
    process.stdout.write(finalAnswer + "\n");
  } else {
    // A script checks the exit code, not the length of the file it redirected to.
    process.stderr.write("[REI] The turn ended with no answer.\n");
    process.exitCode = 1;
  }
  // The answer stays on stdout either way — it says what was done — but the exit code must not
  // call a half-finished or unverified run a success.
  const outcome = agent.getLastTurnOutcome();
  const problem = unsuccessfulReason(outcome);
  if (problem) {
    process.stderr.write(`[REI] ${problem}\n`);
    process.exitCode = 1;
  }
  // A cleanup to point at, not a failure: the task may be done and these only clutter the tree.
  if (outcome?.unusedNewFiles?.length) {
    process.stderr.write(
      `[REI] New file(s) nothing references — leftover probes? ${outcome.unusedNewFiles.join(", ")}\n`,
    );
  }

  if (!options.metrics) return;

  const total = (Date.now() - start) / 1000;
  const ttft = firstToken ? (firstToken - start) / 1000 : total;
  const usage = agent.getLastTurnUsage();
  const out = usage?.completionTokens;
  // The calls' own generation time when it was measured: the turn's clock also holds tool runs and
  // every later call's prefill. Otherwise the old whole-turn average, marked as such.
  const decode = usage?.decode;
  const speed =
    decode && decode.tokens > 0 && decode.ms > 0
      ? (decode.tokens / (decode.ms / 1000)).toFixed(1)
      : out && total > ttft
        ? `${(out / (total - ttft)).toFixed(1)}(avg)`
        : "n/a";

  process.stderr.write(
    `\n[metrics] mode=${mode} ttft=${ttft.toFixed(2)}s total=${total.toFixed(2)}s ` +
      `in=${usage?.promptTokens ?? "n/a"} out=${out ?? "n/a"} ` +
      `answer=${finalAnswer.length} narration=${narration} tools=${statuses} ` +
      `speed=${speed} tok/s\n`,
  );
}
