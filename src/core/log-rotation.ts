import * as fs from "fs";

/**
 * Size bounds for `.rei/logs/agent-flow.jsonl`, an analysis log that nothing reads back at runtime.
 *
 * One workspace reached 750 MB in seven months; 739 MB of it was command output stored whole. The
 * excerpt is the fix, rotation the safety net for whatever grows next.
 */

/** Characters kept from EACH end of a command's stdout/stderr. The end holds the error. */
const EXCERPT_CHARS = 2048;

/** Head and tail of `text`, with how much was cut between them. Short text is returned as is. */
export function excerpt(text: string): string {
  if (typeof text !== "string" || text.length <= EXCERPT_CHARS * 2 + 64) return text;
  const omitted = text.length - EXCERPT_CHARS * 2;
  return (
    text.slice(0, EXCERPT_CHARS) +
    `\n[… ${omitted} chars omitted from the log …]\n` +
    text.slice(-EXCERPT_CHARS)
  );
}

/** Older files kept beside the live one: agent-flow.1.jsonl, agent-flow.2.jsonl. */
const KEEP = 2;

/** REI_LOG_MAX_MB, default 20; 0 turns rotation off. */
export function maxLogBytes(): number {
  const raw = process.env.REI_LOG_MAX_MB;
  const mb = raw === undefined || raw.trim() === "" ? 20 : Number(raw);
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1024 * 1024) : 0;
}

const rotated = (file: string, n: number) => file.replace(/\.jsonl$/, `.${n}.jsonl`);

/**
 * Rotates `file` when appending `incomingBytes` would take it past the limit.
 *
 * It asks the file system for the size rather than counting in memory: every REI session in the
 * workspace has its own logger, and a counter that starts at zero lets each one grow the file by a
 * full limit before it rotates. Two sessions rotating at the same moment can lose one segment; for a
 * best-effort analysis log that beats a lock.
 */
export function rotateIfNeeded(file: string, incomingBytes: number): void {
  const max = maxLogBytes();
  if (max === 0) return;
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return; // no file yet
  }
  if (size === 0 || size + incomingBytes <= max) return;
  try {
    fs.rmSync(rotated(file, KEEP), { force: true });
    for (let n = KEEP - 1; n >= 1; n--) {
      if (fs.existsSync(rotated(file, n))) fs.renameSync(rotated(file, n), rotated(file, n + 1));
    }
    fs.renameSync(file, rotated(file, 1));
  } catch {
    // Best effort, like the log itself: a failed rotation must never stop the agent.
  }
}
