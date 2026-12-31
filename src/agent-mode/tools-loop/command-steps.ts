/**
 * Splits a shell command into its steps, so the confirm gates judge what each step RUNS instead of
 * searching the whole string: `echo "now git merge x"` merges nothing.
 *
 * Not a shell parser. A wrong split could hide a dangerous step, so anything it cannot read with
 * certainty returns null and the caller falls back to examining the whole string.
 */

export interface CommandStep {
  text: string;
  /** The operator that follows the step (`&&`, `||`, `;`, `|`, `|&`, `&`, newline); "" on the last. */
  op: string;
}

/** Command/process substitution, heredocs, ANSI-C quotes and comments: each can run text, or hold
 *  quotes that are not quotes. */
const UNSURE_UNQUOTED = /^(`|\$\(|\$'|<<|[<>]\()/;

export function splitCommand(cmd: string): CommandStep[] | null {
  const steps: CommandStep[] = [];
  let text = "";
  let quote = "";
  const end = (op: string) => {
    if (text.trim()) steps.push({ text: text.trim(), op });
    text = "";
  };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "\\" && quote !== "'") {
      text += cmd.slice(i, i + 2);
      i++;
      continue;
    }
    if (quote) {
      if (quote === '"' && /^(`|\$\()/.test(cmd.slice(i, i + 2))) return null;
      if (c === quote) quote = "";
      text += c;
      continue;
    }
    if (UNSURE_UNQUOTED.test(cmd.slice(i, i + 2))) return null;
    if (c === "#" && (i === 0 || /[\s;&|(]/.test(cmd[i - 1]))) return null;
    if (c === "'" || c === '"') quote = c;

    const op = /^(&&|\|\||\|&|[;&|\n])/.exec(cmd.slice(i, i + 2))?.[0];
    // `2>&1`, `&> file` and `>| file` are redirections, not separators.
    const redirection =
      (op === "&" && (/[<>]/.test(cmd[i - 1] ?? "") || cmd[i + 1] === ">")) ||
      (op === "|" && cmd[i - 1] === ">");
    if (op && !redirection) {
      end(op);
      i += op.length - 1;
      continue;
    }
    text += c;
  }
  if (quote) return null;
  end("");
  return steps;
}

const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/gs;
/** Programs whose arguments are only ever text. */
const PRINTS = /^(echo|printf)(\s|$)/;
const TAKES_TEXT = /^([ef]?grep|rg|git\s+(-C\s+\S+\s+)?(commit|log|grep|tag))\s/;
/** Pipe targets that cannot execute what they read, unlike `sh` or `xargs`. */
const FILTER = /^(cat|head|tail|[ef]?grep|rg|wc|sort|uniq|cut|tr)(\s|$)/;
const HARMLESS_REDIRECT = /\d?>&\d|(\d|&)?>>?\s*\/dev\/null(?=\s|$)/g;

/**
 * The part of a step the gates should examine: arguments that are plain text are blanked out. Kept
 * whole when that text could still be executed: piped to something other than a filter, or written
 * to a file a later step may run.
 */
export function examinedText(steps: CommandStep[], index: number): string {
  const { text } = steps[index];
  const prints = PRINTS.test(text);
  if (!prints && !TAKES_TEXT.test(text)) return text;

  for (let i = index; steps[i].op.startsWith("|") && steps[i].op !== "||"; i++) {
    if (!steps[i + 1] || !FILTER.test(steps[i + 1].text)) return text;
  }
  // Escaped quotes would throw off the blanking below.
  if (/\\['"]/.test(text)) return text;
  const blanked = text.replace(QUOTED, "''");
  if (blanked.replace(HARMLESS_REDIRECT, "").includes(">")) return text;
  return prints ? text.split(/\s/, 1)[0] : blanked;
}

/** One step per line, `→` on the risky ones. Nothing is dropped: this is what the user approves. */
export function formatSteps(steps: CommandStep[], isRisky: (index: number) => boolean): string {
  return steps
    .map((s, i) => `${isRisky(i) ? "  → " : "    "}${s.text} ${s.op.trim()}`.trimEnd())
    .join("\n");
}
