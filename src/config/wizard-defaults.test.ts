import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";

/**
 * The block the setup wizard writes into rei.config.json for a freshly selected local model.
 * It carries only what REI cannot learn from the server: the window the user chose, the output
 * cap, and — for a family whose template knows fewer reasoning levels than REI — the level map.
 * Sampling is left out on purpose: every server applies the model's own published sampling to a
 * field the request leaves out, and a per-model value written here would override it for good.
 * The user adds sampling to the block only when a model needs it.
 *
 * Loaded from the wizard's real source: it's plain JS that ships standalone to ~/.rei/scripts and
 * can't be imported, but it must not drift unnoticed.
 */
type Tuning = {
  id: string;
  contextWindow?: number;
  maxTokens: number;
  thinkingLevelMap?: Record<string, string | null>;
} & Record<string, unknown>;

function loadWizard(): { defaultTuning: (id: string, chosenWindow?: string) => Tuning; probed: Map<string, number> } {
  const src = readFileSync(
    fileURLToPath(new URL("../../scripts/launch-rei.js", import.meta.url)),
    "utf8",
  );
  const pieces = ["const PROBED_CONTEXT = new Map();", "const DEFAULT_LOCAL_CONTEXT = 65536;"];
  const fn = src.match(/function defaultTuning[\s\S]*?\n}/)?.[0];
  if (!fn) throw new Error("defaultTuning not found — did launch-rei.js get refactored?");
  for (const p of pieces) {
    if (!src.includes(p)) throw new Error(`wizard no longer declares: ${p}`);
  }
  const out = new Function(`${pieces.join("\n")}\n${fn}\nreturn { defaultTuning, probed: PROBED_CONTEXT };`)();
  return out as ReturnType<typeof loadWizard>;
}

const SAMPLING = ["temperature", "topP", "topK", "minP", "presencePenalty", "frequencyPenalty", "repetitionPenalty"];

describe("wizard defaults", () => {
  const { defaultTuning, probed } = loadWizard();

  it("writes no sampling for any family: the model's own applies", () => {
    for (const id of ["some-random-7b", "qwen3.8-27b", "Swift-Qwen4-35B-A3B", "deepseek-r1-14b", "gemma-4-31b"]) {
      const t = defaultTuning(id);
      for (const key of SAMPLING) expect(key in t, `${id}: ${key}`).toBe(false);
    }
  });

  it("writes only the window, the output cap and, when it matters, the level map", () => {
    expect(Object.keys(defaultTuning("some-random-7b", "98304")).sort()).toEqual(["contextWindow", "id", "maxTokens"]);
    expect(Object.keys(defaultTuning("qwen3.8-27b", "98304")).sort()).toEqual([
      "contextWindow",
      "id",
      "maxTokens",
      "thinkingLevelMap",
    ]);
  });

  it("qwen3.8 gets a thinkingLevelMap onto the only levels its template knows", () => {
    const map = defaultTuning("incoai/qwen3.8-27b-splash-reasoning").thinkingLevelMap;
    expect(map).toMatchObject({ minimal: "low", high: "xhigh" });
  });

  it("no thinkingLevelMap for other qwen generations (their range is not the same)", () => {
    expect(defaultTuning("mlx-community/qwen3.6-35b-a3b").thinkingLevelMap).toBeUndefined();
    expect(defaultTuning("qwen3-8b").thinkingLevelMap).toBeUndefined();
  });

  it("the window chosen in the wizard is the one written — a per-model value beats REI_CONTEXT_WINDOW", () => {
    expect(defaultTuning("some-random-7b", "98304").contextWindow).toBe(98304);
  });

  it("choosing 0 (no trimming) writes no contextWindow, so it cannot override that choice", () => {
    expect("contextWindow" in defaultTuning("some-random-7b", "0")).toBe(false);
  });

  it("a chosen window larger than what the server loaded is capped to the loaded one", () => {
    probed.set("tiny-model-2b", 8192);
    expect(defaultTuning("tiny-model-2b", "131072").contextWindow).toBe(8192);
    expect(defaultTuning("tiny-model-2b", "4096").contextWindow).toBe(4096);
    probed.clear();
  });

  it("the default context is no longer 32768", () => {
    expect(defaultTuning("some-random-7b").contextWindow).toBe(65536);
  });

  it("the server-reported context wins when it published one", () => {
    probed.set("mtplx-qwen38-27b-optimized-speed", 65536);
    probed.set("tiny-model-2b", 8192);
    expect(defaultTuning("tiny-model-2b").contextWindow).toBe(8192);
    expect(defaultTuning("mtplx-qwen38-27b-optimized-speed").contextWindow).toBe(65536);
    probed.clear();
  });

  it("the id is preserved exactly as the server reports it", () => {
    expect(defaultTuning("orcarouter/Qwen3.8-27B-MLX@4bit").id).toBe("orcarouter/Qwen3.8-27B-MLX@4bit");
  });
});
