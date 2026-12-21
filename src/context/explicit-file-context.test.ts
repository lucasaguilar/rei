import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTurnContext } from "./context-builder.js";
import { buildTurnUserMessage } from "../core/helpers/turn-message.helpers.js";

/**
 * A file the task names is attached to the first message so the model need not read it. That only
 * helps when the model gets the file. On SWE-bench, a Sphinx issue linked `sphinx/domains/cpp.py`
 * (7,000+ lines) and REI attached its first 6,000 characters — the license header and a grammar
 * docstring — presented as "the relevant file". Pi attaches nothing and solved the task.
 */
let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "rei-explicit-ctx-"));
  mkdirSync(join(ws, "pkg"), { recursive: true });
  writeFileSync(join(ws, "pkg", "small.py"), "def small():\n    return 1\n");
  writeFileSync(join(ws, "pkg", "big.py"), "x = 1\n".repeat(5000));
  for (const d of ["doc/a", "doc/b", "tests/roots/x"]) {
    mkdirSync(join(ws, d), { recursive: true });
    writeFileSync(join(ws, d, "index.rst"), "Index\n");
    writeFileSync(join(ws, d, "conf.py"), "project = 'x'\n");
  }
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const build = (userInput: string) =>
  buildTurnContext({ workspacePath: ws, userInput, mode: "agent" });

describe("files named in the task", () => {
  it("attaches a named file that fits, whole", async () => {
    const ctx = await build("Fix the bug in pkg/small.py");
    const file = ctx.relevantFiles.find((f) => f.path.endsWith("small.py"));
    expect(file?.preview).toBe("def small():\n    return 1\n");
  });

  it("does not attach the head of a named file too big to fit", async () => {
    const ctx = await build("Fix the bug in pkg/big.py");
    expect(ctx.relevantFiles.find((f) => f.path.endsWith("big.py"))).toBeUndefined();
  });

  it("does not mention the retired <request_files> tag", async () => {
    const ctx = await build("Fix the bug in pkg/small.py");
    const message = buildTurnUserMessage({ userInput: "Fix the bug in pkg/small.py", context: ctx });
    expect(message).toContain("pkg/small.py");
    expect(message).not.toContain("request_files");
  });

  // Sphinx issues say "index.rst" or "conf.py"; every file of that name in the repo got attached.
  it("attaches nothing for a bare name that several files share", async () => {
    const ctx = await build("The toctree in index.rst breaks when conf.py sets language");
    expect(ctx.relevantFiles.map((f) => f.path)).toEqual([]);
  });

  it("attaches the one file a path names, not others that end the same way", async () => {
    const ctx = await build("Fix doc/a/index.rst");
    expect(ctx.relevantFiles.map((f) => f.path)).toEqual(["doc/a/index.rst"]);
  });

  it("resolves a repository URL to the file it names", async () => {
    const ctx = await build("See https://github.com/org/repo/blob/main/pkg/small.py#L2");
    expect(ctx.relevantFiles.map((f) => f.path)).toEqual(["pkg/small.py"]);
  });
});
