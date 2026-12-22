import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { AgentSREdit } from "../contracts/agent-interaction.types.js";

const execFileAsync = promisify(execFile);

/**
 * The environment variable the changed-files syntax checks read (see changed-files-check.ts).
 *
 * The final verify runs in a /tmp copy of the workspace that leaves `.git` out, so the check cannot
 * ask git there: it fell back to the first 20 files it found, which in any real repo are not the
 * ones the agent touched. REI asks git in the REAL workspace instead and hands over the list.
 *
 * Exposing the real `.git` to the copy (GIT_DIR/GIT_WORK_TREE) was the shorter road and the wrong
 * one: the verify can run the project's tests (REI_TDD_MODE), and a test that creates its own repo
 * would have written into the user's.
 */
export const CHANGED_FILES_ENV = "REI_CHANGED_FILES";

/**
 * Workspace-relative files changed against HEAD, plus untracked ones git does not ignore, plus the
 * files of `edits` (sandbox mode keeps them in memory, so git cannot see them yet). Null when the
 * workspace is not in a git repo with a commit: the check then falls back on its own.
 */
export async function listChangedFiles(
  workspacePath: string,
  edits: AgentSREdit[],
): Promise<string[] | null> {
  const git = async (...args: string[]) =>
    (await execFileAsync("git", args, { cwd: workspacePath, maxBuffer: 16 * 1024 * 1024 })).stdout
      .split("\0")
      .filter((f) => f.length > 0);
  try {
    const [changed, untracked] = await Promise.all([
      git("diff", "--name-only", "--relative", "-z", "HEAD"),
      git("ls-files", "--others", "--exclude-standard", "-z"),
    ]);
    return [...new Set([...changed, ...untracked, ...edits.map((e) => e.file)])];
  } catch {
    return null;
  }
}

/** The env to run the verify with: the list when there is one, nothing otherwise. */
export async function changedFilesEnv(
  workspacePath: string,
  edits: AgentSREdit[],
): Promise<Record<string, string>> {
  const files = await listChangedFiles(workspacePath, edits);
  return files === null ? {} : { [CHANGED_FILES_ENV]: files.join("\n") };
}
