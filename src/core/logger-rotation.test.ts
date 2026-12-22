import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLogger } from "./logger.js";

/**
 * `.rei/logs/agent-flow.jsonl` reached 750 MB in seven months on one workspace, and 739 MB of it was
 * COMMAND_EXECUTED: every command's stdout and stderr stored whole (218 KB per entry on average,
 * some over 1 MB). The model already got that output, capped; the log kept a second, uncapped copy.
 * Everything else together was 10 MB. So: cap what a command entry stores, then rotate by size as
 * the safety net for whatever else grows.
 */
let ws: string;
const logDir = () => join(ws, ".rei", "logs");
const logFile = (name = "agent-flow.jsonl") => join(logDir(), name);
const entries = () =>
  readFileSync(logFile(), "utf-8").trim().split("\n").map((l) => JSON.parse(l));

beforeEach(() => { ws = mkdtempSync(join(tmpdir(), "rei-log-")); });
afterEach(() => {
  rmSync(ws, { recursive: true, force: true });
  delete process.env.REI_LOG_MAX_MB;
});

describe("a command entry stores a bounded excerpt of the output", () => {
  it("keeps the head and the tail of a 1 MB output, and its real size", () => {
    const stdout = "HEAD-MARK\n" + "x".repeat(1_000_000) + "\nTAIL-MARK";
    new AgentLogger(ws).logCommandExecution("python3 big.py", { stdout, stderr: "", exitCode: 0, success: true });
    const line = readFileSync(logFile(), "utf-8");
    expect(line.length).toBeLessThan(10_000);
    const e = entries()[0];
    expect(e.data.command).toBe("python3 big.py");
    expect(e.data.exitCode).toBe(0);
    expect(e.data.stdout).toContain("HEAD-MARK");
    expect(e.data.stdout).toContain("TAIL-MARK");
    expect(e.data.stdout).toMatch(/omitted/);
    expect(e.data.stdoutChars).toBe(stdout.length);
  });

  it("caps stderr the same way: the error is usually at the end", () => {
    const stderr = "y".repeat(500_000) + "\nTraceback: ValueError at the end";
    new AgentLogger(ws).logCommandExecution("pytest", { stdout: "", stderr, exitCode: 1, success: false });
    expect(entries()[0].data.stderr).toContain("ValueError at the end");
    expect(readFileSync(logFile(), "utf-8").length).toBeLessThan(10_000);
  });

  it("stores a short output unchanged", () => {
    new AgentLogger(ws).logCommandExecution("ls", { stdout: "a\nb\n", stderr: "", exitCode: 0, success: true });
    expect(entries()[0].data.stdout).toBe("a\nb\n");
  });
});

describe("the log rotates by size", () => {
  const fill = (logger: AgentLogger, n: number) => {
    for (let i = 0; i < n; i++) logger.logInfo(`entry ${i} ` + "z".repeat(200));
  };

  it("moves the full file aside once it passes the limit", () => {
    process.env.REI_LOG_MAX_MB = "0.01"; // ~10 KB
    fill(new AgentLogger(ws), 100); // ~25 KB
    expect(existsSync(logFile("agent-flow.1.jsonl"))).toBe(true);
    expect(statSync(logFile()).size).toBeLessThanOrEqual(0.01 * 1024 * 1024);
  });

  it("keeps two older files at most", () => {
    process.env.REI_LOG_MAX_MB = "0.01";
    fill(new AgentLogger(ws), 400); // ~100 KB: many rotations
    expect(readdirSync(logDir()).filter((f) => f.startsWith("agent-flow")).sort()).toEqual([
      "agent-flow.1.jsonl",
      "agent-flow.2.jsonl",
      "agent-flow.jsonl",
    ]);
  });

  it("loses no entry of the current file when it rotates", () => {
    process.env.REI_LOG_MAX_MB = "0.01";
    const logger = new AgentLogger(ws);
    fill(logger, 60);
    logger.logInfo("the last one");
    const last = entries().pop();
    expect(last.data.message ?? JSON.stringify(last.data)).toContain("the last one");
  });

  it("a second logger on the same workspace sees the size the first one left", () => {
    // Every REI session builds its own logger; counting from zero, each would let the file grow
    // past the limit by a full limit's worth before rotating.
    process.env.REI_LOG_MAX_MB = "0.01";
    fill(new AgentLogger(ws), 35); // ~9 KB, below the limit
    fill(new AgentLogger(ws), 10);
    expect(existsSync(logFile("agent-flow.1.jsonl"))).toBe(true);
  });

  it("REI_LOG_MAX_MB=0 turns rotation off", () => {
    process.env.REI_LOG_MAX_MB = "0";
    fill(new AgentLogger(ws), 100);
    expect(existsSync(logFile("agent-flow.1.jsonl"))).toBe(false);
  });
});
