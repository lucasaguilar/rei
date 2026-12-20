import { describe, it, expect } from "vitest";
// @ts-expect-error — plain JS script shipped standalone to ~/.rei/scripts, no .d.ts by design.
import { mergeReiConfig } from "../../scripts/launch-rei.js";

/** The block the wizard appends to rei.config.json: the window and the output cap, never sampling. */
describe("mergeReiConfig", () => {
  it("adds one block per untuned model, with the chosen window and no sampling", () => {
    const { cfg, added } = mergeReiConfig(
      {},
      [
        { provider: "openai-compat", model: "unsloth/Qwen4-35B-A3B-GGUF" },
        { provider: "lmstudio", model: "some-random-7b" },
      ],
      "98304",
    );
    expect(added).toBe(2);
    expect(cfg.providers["openai-compat"].models[0]).toEqual({
      id: "unsloth/Qwen4-35B-A3B-GGUF",
      contextWindow: 98304,
      maxTokens: 16384,
    });
    expect(cfg.providers.lmstudio.models[0]).not.toHaveProperty("temperature");
  });

  it("never rewrites a model that is already tuned", () => {
    const mine = { id: "unsloth/Qwen4-35B-A3B-GGUF", temperature: 0.2 };
    const { cfg, added } = mergeReiConfig(
      { providers: { "openai-compat": { models: [mine] } } },
      [{ provider: "openai-compat", model: "unsloth/Qwen4-35B-A3B-GGUF" }],
      undefined,
    );
    expect(added).toBe(0);
    expect(cfg.providers["openai-compat"].models).toEqual([mine]);
  });
});
