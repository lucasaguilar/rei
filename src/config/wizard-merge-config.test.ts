import { describe, it, expect } from "vitest";
// @ts-expect-error — plain JS script shipped standalone to ~/.rei/scripts, no .d.ts by design.
import { mergeReiConfig } from "../../scripts/launch-rei.js";

/** The block the wizard appends to rei.config.json — now seeded from the model's card when the
 *  wizard could read it, and from the family table when it could not. */
describe("mergeReiConfig with card sampling", () => {
  const card = { temperature: 1, topP: 0.95, topK: 20, source: "https://huggingface.co/Qwen/x" };

  it("uses each model's own card, and the family table for a model without one", () => {
    const cards = new Map([["unsloth/Qwen4-35B-A3B-GGUF", card]]);
    const { cfg, added } = mergeReiConfig(
      {},
      [
        { provider: "openai-compat", model: "unsloth/Qwen4-35B-A3B-GGUF" },
        { provider: "lmstudio", model: "some-random-7b" },
      ],
      "98304",
      cards,
    );
    expect(added).toBe(2);
    expect(cfg.providers["openai-compat"].models[0]).toMatchObject({ temperature: 1, topP: 0.95 });
    expect(cfg.providers.lmstudio.models[0]).toMatchObject({ temperature: 0.35 });
  });

  it("never rewrites a model that is already tuned, card or not", () => {
    const mine = { id: "unsloth/Qwen4-35B-A3B-GGUF", temperature: 0.2 };
    const { cfg, added } = mergeReiConfig(
      { providers: { "openai-compat": { models: [mine] } } },
      [{ provider: "openai-compat", model: "unsloth/Qwen4-35B-A3B-GGUF" }],
      undefined,
      new Map([["unsloth/Qwen4-35B-A3B-GGUF", card]]),
    );
    expect(added).toBe(0);
    expect(cfg.providers["openai-compat"].models).toEqual([mine]);
  });

  it("still works without cards — offline setup", () => {
    const { added } = mergeReiConfig({}, [{ provider: "ollama", model: "qwen3:8b" }]);
    expect(added).toBe(1);
  });
});
