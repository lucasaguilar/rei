import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureScratchDir, currentScratchDir, scratchDirPromptSection, resetScratchDirForTests } from "./scratch-dir.js";
import { getAllowedDirs } from "./sandbox-config.js";
import { executeCommand } from "./command-executor.js";
import { isWriteAllowed, writeScopeForMode } from "../agent-mode/tools-loop/write-scope.js";

/**
 * A session's scratch directory. On SWE-bench, `cd /tmp` was refused ("outside the workspace"), so
 * the model built its reproductions inside the repository — 500 KB of build output and _repro*.py
 * in one Sphinx task, 1 MB in another — and Pi, free to use /tmp, solved 5 more Sphinx tasks. The
 * scratch directory gives experiments a place of their own without opening the rest of the disk.
 */
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "rei-sdir-ws-"));

afterEach(() => {
  resetScratchDirForTests();
  delete process.env.REI_SCRATCH_DIR;
});

describe("scratch directory", () => {
  it("is created under the system temp dir, once per process", () => {
    const dir = ensureScratchDir()!;
    expect(dir.startsWith(path.join(os.tmpdir(), "rei-scratch-"))).toBe(true);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(ensureScratchDir()).toBe(dir);
  });

  it("is not allowed before the session announces it", () => {
    expect(currentScratchDir()).toBeUndefined();
    expect(getAllowedDirs(workspace).some((d) => d.includes("rei-scratch-"))).toBe(false);
  });

  it("lets commands cd into it once announced", async () => {
    const dir = ensureScratchDir()!;
    const result = await executeCommand(`cd ${dir} && pwd`, workspace);
    expect(result.stderr).not.toContain("outside the workspace");
    expect(result.success).toBe(true);
  });

  it("lets the agent create files in it", () => {
    const dir = ensureScratchDir()!;
    expect(isWriteAllowed(path.join(dir, "repro.py"), workspace, writeScopeForMode("agent"))).toBe(true);
  });

  it("still refuses the rest of the temp dir", async () => {
    ensureScratchDir();
    const result = await executeCommand(`cd ${os.tmpdir()} && pwd`, workspace);
    expect(result.stderr).toContain("outside the workspace");
  });

  it("is announced in the agent's prompt with its path", () => {
    const dir = ensureScratchDir()!;
    expect(scratchDirPromptSection()).toContain(dir);
  });

  it("REI_SCRATCH_DIR=off turns it off", () => {
    process.env.REI_SCRATCH_DIR = "off";
    expect(ensureScratchDir()).toBeUndefined();
    expect(scratchDirPromptSection()).toBe("");
    expect(getAllowedDirs(workspace).some((d) => d.includes("rei-scratch-"))).toBe(false);
  });
});
