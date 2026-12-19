import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The `rei` command is a bash launcher that each installer writes out from a heredoc. It decides
 * between running REI and opening the setup wizard, and a wizard inside a script or a cron job is a
 * process waiting for an answer nobody will give.
 *
 * Both installers carry their own copy, so every case runs against both. spawnSync gives the
 * launcher a pipe for stdin, which is exactly the situation of a script.
 */
const REPO = path.resolve(import.meta.dirname, "../..");

let home: string;
let project: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "rei-launcher-"));
  project = path.join(home, "project");
  fs.mkdirSync(path.join(project, ".rei"), { recursive: true });
  fs.mkdirSync(path.join(home, ".rei/scripts"), { recursive: true });
  fs.mkdirSync(path.join(home, ".rei/bin"), { recursive: true });
  // Stand-ins that report how they were called. PREFLIGHT decides whether the preflight passes.
  fs.writeFileSync(
    path.join(home, ".rei/scripts/launch-rei.js"),
    `if (process.argv.includes("--preflight")) {
       console.error("PREFLIGHT " + process.argv.slice(2).join(" "));
       process.exit(process.env.PREFLIGHT === "fail" ? 1 : 0);
     }
     console.log("WIZARD");`,
  );
  fs.writeFileSync(
    path.join(home, ".rei/bin/rei.js"),
    `console.log("REI " + JSON.stringify(process.argv.slice(2)) + " model=" + process.env.SOME_MODEL);`,
  );
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const configure = () => fs.writeFileSync(path.join(project, ".rei/.env"), "SOME_MODEL=mine\n");

describe.each(["install-rei-cli.sh", "install-rei-cli-local.sh"])("the launcher in %s", (installer) => {
  function launch(args: string[], opts: { cwd?: string; preflight?: "fail" } = {}) {
    const source = fs.readFileSync(path.join(REPO, installer), "utf8");
    const body = source.match(/cat > "\$BIN_DIR\/rei" << 'EOF'\n([\s\S]*?)\nEOF\n/)?.[1];
    if (!body) throw new Error(`no launcher heredoc in ${installer}`);
    const file = path.join(home, "rei");
    fs.writeFileSync(file, body);
    return spawnSync("bash", [file, ...args], {
      cwd: opts.cwd ?? project,
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, PREFLIGHT: opts.preflight ?? "ok" },
      timeout: 15_000,
    });
  }

  it("runs a one-shot when the project is configured", () => {
    configure();
    const r = launch(["ask", "hi"]);
    expect(r.stdout).toContain('REI ["ask","hi"] model=mine');
    expect(r.status).toBe(0);
  });

  it("fails instead of opening the wizard when there is no configuration", () => {
    const r = launch(["ask", "hi"]);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/no configuration/i);
    expect(r.status).toBe(1);
  });

  it("fails instead of opening the wizard when the preflight fails, and forbids it to prompt", () => {
    configure();
    const r = launch(["ask", "hi"], { preflight: "fail" });
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("--no-input");
    expect(r.status).toBe(1);
  });

  it.each([[["--workspace", "PROJECT"]], [["--workspace=PROJECT"]]])(
    "finds the subcommand after %j, and reads that project's configuration",
    (flag) => {
      configure();
      const args = [...flag.map((f) => f.replace("PROJECT", project)), "ask", "hi"];
      const r = launch(args, { cwd: home });
      expect(r.stdout).toContain(`REI ${JSON.stringify(args)} model=mine`);
    },
  );

  it("does not take a flag's value for the subcommand", () => {
    configure();
    expect(launch(["--session", "ask"]).stdout).toContain('REI ["chat","--session","ask"]');
  });
});
