import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectProjectType } from "./project-type.js";
import { executeCommand } from "../tools/command-executor.js";
import { applyVirtualBatch } from "../tools/compile-check-factory.js";

/**
 * The syntax-check verify of Python, PHP and plain JavaScript was a command the agent could not run.
 *
 * REI prints the verify command into the system prompt and tells the model to run it with
 * run_command. Python's was `python3 -m py_compile $(find … | head -20)` and JavaScript's piped into
 * `xargs` — but run_command has no shell: it refuses `$(…)`, and xargs is kept off the allow-list on
 * purpose (it runs arbitrary sub-commands). Following REI's own instruction produced an error.
 *
 * It was also checking the wrong files. The first 20 files `find` happens to list are almost never
 * the ones the agent edited: in Django that is 20 untouched files out of thousands, so the check
 * passed whatever the agent broke. It now checks the files git reports as changed or new.
 */
let ws: string;
beforeEach(() => { ws = mkdtempSync(join(tmpdir(), "rei-changed-")); });
afterEach(() => rmSync(ws, { recursive: true, force: true }));

const write = (rel: string, body: string) => {
  mkdirSync(join(ws, rel, ".."), { recursive: true });
  writeFileSync(join(ws, rel), body);
};
const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], {
    cwd: ws,
    stdio: "ignore",
  });
const commitAll = () => { git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base"); };
const verify = () => executeCommand(detectProjectType(ws).verifyCommand, ws);

describe("Python's verify runs through run_command", () => {
  beforeEach(() => write("requirements.txt", "flask\n"));

  it("is accepted by run_command, and passes a clean repo", async () => {
    write("app.py", "def fine():\n    return 1\n");
    commitAll();
    const r = await verify();
    expect(r.stderr).not.toContain("not available");
    expect(r.exitCode).toBe(0);
  }, 30_000);

  it("fails when a file the agent changed does not parse, and names it", async () => {
    write("app.py", "def fine():\n    return 1\n");
    commitAll();
    write("app.py", "def broken(:\n");
    const r = await verify();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("app.py");
  }, 30_000);

  it("fails on a NEW file that does not parse", async () => {
    write("app.py", "def fine():\n    return 1\n");
    commitAll();
    write("pkg/new_mod.py", "class X(\n");
    const r = await verify();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("new_mod.py");
  }, 30_000);

  it("ignores a broken file the agent did not touch", async () => {
    // Repos ship deliberately invalid fixtures (parser tests). Verifying the whole tree would keep
    // verify red forever over files the agent never touched, the trap mypy-on-everything set.
    write("tests/bad_fixture.py", "def nope(:\n");
    write("app.py", "def fine():\n    return 1\n");
    commitAll();
    write("app.py", "def fine():\n    return 2\n");
    const r = await verify();
    expect(r.exitCode).toBe(0);
  }, 30_000);

  it("still checks files outside git", async () => {
    write("app.py", "def broken(:\n");
    const r = await verify();
    expect(r.exitCode).not.toBe(0);
  }, 30_000);

  it("the final verify (a real shell) runs the same command and fails on the changed file", async () => {
    write("app.py", "def fine():\n    return 1\n");
    commitAll();
    write("app.py", "def broken(:\n");
    const r = await applyVirtualBatch(ws, []);
    expect(r.verifyRan).toBe(true);
    expect(r.success).toBe(false);
  }, 60_000);
});

describe("REI_CHANGED_FILES is REI's to set, never inherited by the model's commands", () => {
  // The script trusts the list over git. Left in the user's shell (or leaked from a parent REI), it
  // would reach every run_command and narrow the model's own verify to whatever it names: an empty
  // value turned "the file you just broke" into "ok: 0 changed files".
  afterEach(() => { delete process.env.REI_CHANGED_FILES; });

  it("a value in REI's own environment does not reach run_command", async () => {
    write("requirements.txt", "flask\n");
    write("app.py", "def fine():\n    return 1\n");
    commitAll();
    write("app.py", "def broken(:\n");
    process.env.REI_CHANGED_FILES = "";
    const r = await verify();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("app.py");
  }, 30_000);

  it("nor the final verify when REI has no list of its own (no git)", async () => {
    write("requirements.txt", "flask\n");
    write("app.py", "def broken(:\n");
    process.env.REI_CHANGED_FILES = "";
    const r = await applyVirtualBatch(ws, []);
    expect(r.success).toBe(false);
  }, 60_000);

  it("nor a pipeline's stages", async () => {
    process.env.REI_CHANGED_FILES = "leaked";
    const r = await executeCommand(`python3 -c "import os; print(os.environ.get('REI_CHANGED_FILES'))" | cat`, ws);
    expect(r.stdout.trim()).toBe("None");
  }, 30_000);
});

describe("the final verify checks the changed files, though it runs in a copy without .git", () => {
  // The final verify runs in a /tmp copy of the workspace that leaves .git out. Without git the
  // script fell back to the first 20 files it found, so in any repo bigger than that the file the
  // agent broke was not among them and the verify that decides "verified" passed. REI now works out
  // the changed files in the real workspace and hands them to the script.
  beforeEach(() => {
    write("requirements.txt", "flask\n");
    for (let i = 0; i < 25; i++) write(`a${String(i).padStart(2, "0")}.py`, "x = 1\n");
    write("z_target.py", "def fine():\n    return 1\n");
    commitAll();
  });

  it("direct mode: fails on a broken file the agent wrote to disk, past the first 20", async () => {
    write("z_target.py", "def broken(:\n");
    const r = await applyVirtualBatch(ws, []);
    expect(r.verifyRan).toBe(true);
    expect(r.success).toBe(false);
    expect(r.verifyStdout + r.verifyStderr).toContain("z_target.py");
  }, 60_000);

  it("direct mode: fails on a broken NEW file", async () => {
    write("zz_new.py", "class X(\n");
    const r = await applyVirtualBatch(ws, []);
    expect(r.success).toBe(false);
  }, 60_000);

  it("sandbox mode: fails on a broken edit that exists only in memory", async () => {
    const r = await applyVirtualBatch(ws, [
      { file: "z_target.py", search: "def fine():\n    return 1\n", replace: "def broken(:\n" },
    ]);
    expect(r.success).toBe(false);
    expect(r.verifyStdout + r.verifyStderr).toContain("z_target.py");
  }, 60_000);

  it("passes when the changed file is fine, with untouched broken fixtures in the repo", async () => {
    write("a00.py", "def nope(:\n");
    git("add", "-A");
    git("commit", "-qm", "fixture");
    write("z_target.py", "def fine():\n    return 2\n");
    const r = await applyVirtualBatch(ws, []);
    expect(r.success).toBe(true);
  }, 60_000);
});

describe("without git, the fallback checks the project's own files", () => {
  // No repo, or a repo with no commit yet (the usual state while an agent writes a new project):
  // the check falls back to walking the tree. It walked EVERYTHING and kept the first 20 files, so
  // with the code in a sub-folder a virtualenv's library files could fill the 20 instead of the
  // agent's, and one old library file with outdated syntax turned verify red over code nobody wrote.
  beforeEach(() => write("requirements.txt", "flask\n"));

  it("skips a virtualenv and build output, and checks the project's file", async () => {
    for (let i = 0; i < 25; i++) write(`.venv/lib/site-packages/m${i}.py`, "x = 1\n");
    write(".venv/pyvenv.cfg", "home = /usr/bin\n");
    write("build/lib/old.py", "print 'py2'\n");
    write("src/app.py", "def broken(:\n");
    const r = await verify();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout).toContain("app.py");
    expect(r.stdout).not.toContain("site-packages");
  }, 30_000);

  it("is not turned red by a library file", async () => {
    write(".venv/pyvenv.cfg", "home = /usr/bin\n");
    write(".venv/lib/site-packages/legacy.py", "print 'py2'\n");
    write("myenv/pyvenv.cfg", "home = /usr/bin\n");
    write("myenv/lib/old.py", "exec 'x'\n");
    write("app.py", "def fine():\n    return 1\n");
    expect((await verify()).exitCode).toBe(0);
  }, 30_000);

  it("a repo with no commit yet counts as having no git", async () => {
    git("init", "-q");
    write("app.py", "def broken(:\n");
    expect((await verify()).exitCode).not.toBe(0);
  }, 30_000);

  it("JavaScript skips build output and still finds the project's file", async () => {
    write("package.json", JSON.stringify({ name: "x" }));
    for (let i = 0; i < 60; i++) write(`build/chunk${i}.js`, "function (\n");
    write("coverage/lcov.js", "function (\n");
    write("src/index.js", "module.exports = 1;\n");
    expect((await verify()).exitCode).toBe(0);
    write("src/index.js", "function (\n");
    expect((await verify()).exitCode).not.toBe(0);
  }, 30_000);
});

describe("plain JavaScript's verify runs through run_command", () => {
  beforeEach(() => write("package.json", JSON.stringify({ name: "x" })));

  it("fails when a changed .js file does not parse, and passes once fixed", async () => {
    write("index.js", "module.exports = 1;\n");
    commitAll();
    write("index.js", "function (\n");
    const bad = await verify();
    expect(bad.stderr).not.toContain("not in the allow-list");
    expect(bad.exitCode).not.toBe(0);
    write("index.js", "module.exports = 2;\n");
    expect((await verify()).exitCode).toBe(0);
  }, 30_000);
});

// Runs wherever PHP is installed (CI images, PHP developers' machines) and is skipped where it is not.
// The script was otherwise only checked for its shape, and a broken PHP script would have shipped.
const hasPhp = spawnSync("php", ["-v"]).status === 0;

describe.skipIf(!hasPhp)("PHP's verify, run for real", () => {
  beforeEach(() => write("composer.json", "{}"));

  it("fails when a changed file does not parse, and names it", async () => {
    write("src/app.php", "<?php echo 1;\n");
    commitAll();
    write("src/app.php", "<?php function (\n");
    const r = await verify();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("app.php");
  }, 30_000);

  it("ignores a broken file the agent did not touch", async () => {
    write("tests/fixtures/bad.php", "<?php function (\n");
    write("src/app.php", "<?php echo 1;\n");
    commitAll();
    write("src/app.php", "<?php echo 2;\n");
    expect((await verify()).exitCode).toBe(0);
  }, 30_000);

  it("without git, skips vendor and checks the project's file", async () => {
    for (let i = 0; i < 25; i++) write(`vendor/lib/m${i}.php`, "<?php function (\n");
    write("src/app.php", "<?php echo 1;\n");
    expect((await verify()).exitCode).toBe(0);
    write("src/app.php", "<?php function (\n");
    expect((await verify()).exitCode).not.toBe(0);
  }, 30_000);
});

describe("PHP's verify is a command run_command accepts", () => {
  // No PHP toolchain on the test machines: what can be checked here is the shape.
  it("uses no command substitution and no xargs", () => {
    write("composer.json", "{}");
    const cmd = detectProjectType(ws).verifyCommand;
    expect(cmd).toContain("php");
    expect(cmd).not.toMatch(/\$\(|`|\bxargs\b/);
  });
});
