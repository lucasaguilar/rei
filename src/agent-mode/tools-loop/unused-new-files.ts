import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * The files this turn created that nothing in the workspace refers to — the probe scripts a model
 * leaves behind while it figures something out. Told to delete them, it still did not in 13 of 15
 * bench runs, so the turn names them instead of trusting the model to clean up.
 *
 * A heuristic, and it errs toward silence: a file counts as used when anything mentions it the way
 * code does — an import specifier or a quoted path. A test counts as used when the module it tests
 * exists. Outside a git repository it reports nothing, rather than walk an arbitrary tree.
 */
export function findUnusedNewFiles(workspacePath: string, createdFiles: string[]): string[] {
  if (!isGitWorkTree(workspacePath)) return [];
  const unused: string[] = [];
  for (const file of new Set(createdFiles)) {
    if (!fs.existsSync(path.join(workspacePath, file))) continue; // created, then deleted: fine
    const used = isTestFile(file) ? subjectExists(workspacePath, file) : isReferenced(workspacePath, file);
    if (!used) unused.push(file);
  }
  return unused;
}

function isGitWorkTree(cwd: string): boolean {
  const r = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf-8" });
  return r.status === 0 && r.stdout.trim() === "true";
}

/** `probe.test.ts` → `probe`; `mermaid-links.cases.test.ts` → `mermaid-links`. */
function stemOf(file: string): string {
  return path.basename(file).split(".")[0];
}

function isTestFile(file: string): boolean {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

/** A test is in use when a non-test sibling with its stem exists — the module it tests. */
function subjectExists(workspacePath: string, file: string): boolean {
  const dir = path.join(workspacePath, path.dirname(file));
  const stem = stemOf(file);
  return fs
    .readdirSync(dir)
    .some((name) => !isTestFile(name) && name.split(".")[0] === stem && fs.statSync(path.join(dir, name)).isFile());
}

/**
 * Mentioned as code mentions a file: the stem right after a quote or a slash, then optional
 * extensions, then a closing quote (`"./feature.js"`, `'scripts/probe.mjs'`). The bare word in
 * prose does not count, or a probe named `probe` would hide behind every sentence that says "probe".
 */
function isReferenced(workspacePath: string, file: string): boolean {
  const stem = stemOf(file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = `[/'"\`]${stem}(\\.[A-Za-z0-9]+)*['"\`]`;
  const r = spawnSync("git", ["grep", "-l", "-E", "--untracked", "-e", pattern], {
    cwd: workspacePath,
    encoding: "utf-8",
  });
  // git grep exits 1 for "no match"; anything else unexpected → assume used, never a false alarm.
  if (r.status !== 0) return r.status !== 1;
  const self = path.normalize(file);
  return r.stdout.split("\n").some((hit) => hit && path.normalize(hit) !== self);
}
