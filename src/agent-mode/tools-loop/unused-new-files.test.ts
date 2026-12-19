import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findUnusedNewFiles } from "./unused-new-files.js";

/**
 * A local model solving a hard task leaves probe scripts behind (13 of 15 bench runs did, even when
 * the prompt told it to delete them), so the end of the turn names the new files nothing uses.
 */
let ws: string;
const write = (rel: string, body = "") => {
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), body);
};

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-unused-"));
  spawnSync("git", ["init", "-q"], { cwd: ws });
  write("src/app.ts", 'import { util } from "./util.js";\n');
  write("src/util.ts", "export const util = 1;\n");
  write("README.md", "uses the probe word in prose: probe\n");
});
afterEach(() => fs.rmSync(ws, { recursive: true, force: true }));

describe("findUnusedNewFiles", () => {
  it("flags a new script nothing references", () => {
    write("tmp-mermaid-probe.mjs", "console.log(1)\n");
    expect(findUnusedNewFiles(ws, ["tmp-mermaid-probe.mjs"])).toEqual(["tmp-mermaid-probe.mjs"]);
  });

  it("keeps a new module another file imports", () => {
    write("src/feature.ts", "export const f = 1;\n");
    write("src/app2.ts", 'import { f } from "./feature.js";\n');
    expect(findUnusedNewFiles(ws, ["src/feature.ts", "src/app2.ts"])).toEqual(["src/app2.ts"]);
  });

  it("keeps a test whose subject exists, flags one testing nothing", () => {
    write("src/feature.ts", "export const f = 1;\n");
    write("src/feature.test.ts", 'import { f } from "./feature.js";\n');
    write("src/probe.test.ts", "it('x', () => {});\n");
    expect(findUnusedNewFiles(ws, ["src/feature.ts", "src/feature.test.ts", "src/probe.test.ts"])).toEqual([
      "src/probe.test.ts",
    ]);
  });

  it("does not count a word in prose as a reference", () => {
    write("probe.mjs", "1\n");
    expect(findUnusedNewFiles(ws, ["probe.mjs"])).toEqual(["probe.mjs"]);
  });

  it("ignores files that are gone, and repeats", () => {
    write("a.mjs", "1\n");
    expect(findUnusedNewFiles(ws, ["gone.mjs", "a.mjs", "a.mjs"])).toEqual(["a.mjs"]);
  });

  it("reports nothing outside a git repository, where it cannot search cheaply", () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), "rei-unused-plain-"));
    fs.writeFileSync(path.join(plain, "x.mjs"), "1\n");
    expect(findUnusedNewFiles(plain, ["x.mjs"])).toEqual([]);
    fs.rmSync(plain, { recursive: true, force: true });
  });
});
