import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preserveThinkingEnabled } from "./model-runtime.js";
import { setActiveModelTuning } from "./model-tuning.js";

/**
 * Whether the model gets its own earlier reasoning back within a turn is a property of the MODEL:
 * one older model echoed it into repetition loops, while Qwen4 on Splash only solved a hard task with
 * it (0/5 without, 5/5 with — bench, 2026-12-19). So rei.config.json decides per model, over the env.
 */
describe("preserveThinkingEnabled", () => {
  beforeEach(() => vi.stubEnv("REI_PRESERVE_THINKING", undefined));
  afterEach(() => {
    vi.unstubAllEnvs();
    setActiveModelTuning(undefined);
  });

  it("is on by default: within a turn, the model keeps its own plan", () => {
    vi.stubEnv("REI_PRESERVE_THINKING", undefined);
    expect(preserveThinkingEnabled()).toBe(true);
  });

  it("is off when REI_PRESERVE_THINKING=false", () => {
    vi.stubEnv("REI_PRESERVE_THINKING", "false");
    expect(preserveThinkingEnabled()).toBe(false);
  });

  it("follows REI_PRESERVE_THINKING when the model does not say", () => {
    vi.stubEnv("REI_PRESERVE_THINKING", "true");
    setActiveModelTuning({ id: "some-model" });
    expect(preserveThinkingEnabled()).toBe(true);
  });

  it("is on for a model whose tuning asks for it, whatever the env says", () => {
    setActiveModelTuning({ id: "qwen4", preserveThinking: true });
    expect(preserveThinkingEnabled()).toBe(true);
  });

  it("is off for a model whose tuning refuses it, even with the env on", () => {
    vi.stubEnv("REI_PRESERVE_THINKING", "true");
    setActiveModelTuning({ id: "echo-prone", preserveThinking: false });
    expect(preserveThinkingEnabled()).toBe(false);
  });
});
