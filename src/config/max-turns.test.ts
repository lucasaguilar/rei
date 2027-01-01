import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { getMaxTurns } from "./model-runtime.js";

/**
 * The turn cap is a safety net against a loop that never ends, not a budget for the task. At 12, a
 * normal coding task ran out: on SWE-bench the same model under Pi (which has no cap) needed a
 * median of 30 turns, and REI's failed tasks a median of 44. The clean 50-task rei-bench run
 * (2026-12-22) used 150, so that is the measured value. Runaway loops are stopped by their own guards
 * (no-produce, blocked-repeat, cyclic-repetition), so the cap can sit well above a real task.
 */
afterEach(() => {
  delete process.env.REI_MAX_TURNS;
});

describe("getMaxTurns", () => {
  it("defaults to 150", () => {
    delete process.env.REI_MAX_TURNS;
    expect(getMaxTurns()).toBe(150);
  });

  it("still honours REI_MAX_TURNS", () => {
    process.env.REI_MAX_TURNS = "29";
    expect(getMaxTurns()).toBe(29);
  });

  it("is not pinned by .env.example", () => {
    // An uncommented value there becomes everyone's cap the moment they copy the file.
    const example = readFileSync(new URL("../../.env.example", import.meta.url), "utf8");
    expect(example).not.toMatch(/^REI_MAX_TURNS=/m);
  });
});
