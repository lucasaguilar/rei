import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * A per-process scratch directory for experiments: reproduction scripts, throwaway builds, test
 * projects. Commands may `cd` into it and the agent may write there, while the rest of the disk
 * outside the workspace stays closed.
 *
 * Why: run_command refuses `cd /tmp` ("outside the workspace"), so the model built its
 * reproductions INSIDE the repository. On SWE-bench that left 500 KB of build output and _repro*.py
 * in one Sphinx task and 1 MB in another, mixed experiments with the real change, and Pi — free to
 * use /tmp — solved 5 more Sphinx tasks with the same model.
 *
 * It exists only once announced (ensureScratchDir, called when the agent's prompt is built): a
 * directory the model was never told about is not one it should be able to reach. REI_SCRATCH_DIR=off
 * turns it off. It is removed when the process exits.
 */

const PREFIX = "rei-scratch-";
let scratchDir: string | undefined;

function enabled(): boolean {
  return process.env.REI_SCRATCH_DIR !== "off";
}

/** Creates the scratch directory on first use and returns it; undefined when turned off. */
export function ensureScratchDir(): string | undefined {
  if (!enabled()) return undefined;
  if (!scratchDir) {
    scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
    process.once("exit", removeScratchDir);
  }
  return scratchDir;
}

/** The scratch directory if this process has announced one, for the sandbox's allowed roots. */
export function currentScratchDir(): string | undefined {
  return enabled() ? scratchDir : undefined;
}

/** The system-prompt section that tells the model where to experiment. Empty when turned off. */
export function scratchDirPromptSection(): string {
  const dir = ensureScratchDir();
  if (!dir) return "";
  return (
    `\n\n## Scratch directory\n` +
    `For experiments — reproduction scripts, throwaway builds, sample projects — use \`${dir}\`. ` +
    `You can \`cd\` into it and create files there; it is deleted when the session ends. ` +
    `Keep the workspace for the change itself: files left there become part of your diff.`
  );
}

function removeScratchDir(): void {
  // Only ever a directory this process created under the temp dir: never follow a changed value.
  if (scratchDir && path.basename(scratchDir).startsWith(PREFIX) && path.dirname(scratchDir) === os.tmpdir()) {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
}

/** Tests only: forget (and remove) this process's scratch directory. */
export function resetScratchDirForTests(): void {
  removeScratchDir();
  scratchDir = undefined;
}
