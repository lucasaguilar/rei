import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { formatReiEnv } from "./env-listing.js";
import { PROVIDER_ENV_PREFIX } from "../../providers/provider-factory.js";
import { SECRET_MASK } from "../../tools/secret-masking.js";

describe("formatReiEnv", () => {
  const savedAllow = process.env.REI_ALLOW_SENSITIVE_READS;
  beforeEach(() => {
    // The masking off-switch is read from process.env; a developer's shell must not turn it off here.
    delete process.env.REI_ALLOW_SENSITIVE_READS;
  });
  afterEach(() => {
    if (savedAllow === undefined) delete process.env.REI_ALLOW_SENSITIVE_READS;
    else process.env.REI_ALLOW_SENSITIVE_READS = savedAllow;
  });

  it("lists every REI variable and nothing unrelated (AC1)", () => {
    const out = formatReiEnv({
      REI_TDD_MODE: "true",
      MODEL_PROVIDER: "ollama",
      AGENT_MODEL_PROVIDER: "lmstudio",
      OLLAMA_MODEL: "qwen",
      OPENAI_COMPAT_BASE_URL: "http://localhost:8080/v1",
      PATH: "/usr/bin",
      HOME: "/Users/someone",
    });
    expect(out).toContain("REI_TDD_MODE=true");
    expect(out).toContain("MODEL_PROVIDER=ollama");
    expect(out).toContain("AGENT_MODEL_PROVIDER=lmstudio");
    expect(out).toContain("OLLAMA_MODEL=qwen");
    expect(out).toContain("OPENAI_COMPAT_BASE_URL=http://localhost:8080/v1");
    expect(out).not.toContain("PATH=");
    expect(out).not.toContain("HOME=");
  });

  it("groups REI, Provider selection, then providers, sorted inside each group (AC2)", () => {
    const out = formatReiEnv({
      OPENAI_COMPAT_MODEL: "m",
      OLLAMA_MODEL: "qwen",
      OLLAMA_A_FIRST: "1",
      MODEL_PROVIDER: "ollama",
      REI_TDD_MODE: "true",
    });
    const rei = out.indexOf("REI:");
    const selection = out.indexOf("Provider selection:");
    const ollama = out.indexOf("ollama (OLLAMA_*):");
    const compat = out.indexOf("openai-compat (OPENAI_COMPAT_*):");
    expect(rei).toBeGreaterThanOrEqual(0);
    expect(selection).toBeGreaterThan(rei);
    expect(ollama).toBeGreaterThan(selection);
    expect(compat).toBeGreaterThan(ollama);
    expect(out.indexOf("OLLAMA_A_FIRST=1")).toBeLessThan(out.indexOf("OLLAMA_MODEL=qwen"));
    // Providers with nothing set get no header.
    expect(out).not.toContain("groq (GROQ_*)");
  });

  it("masks secret values whole and shows the rest in full (AC3)", () => {
    const out = formatReiEnv({
      OPENROUTER_API_KEY: "sk-or-v1-abcdefghijklmnop",
      HF_TOKEN: "two words",
      OLLAMA_MODEL: "qwen3.8-27b",
    });
    expect(out).toContain(`OPENROUTER_API_KEY=${SECRET_MASK}`);
    expect(out).toContain(`HF_TOKEN=${SECRET_MASK}`);
    expect(out).not.toContain("abcdefghijklmnop");
    expect(out).not.toContain("two");
    expect(out).not.toContain("words");
    expect(out).toContain("OLLAMA_MODEL=qwen3.8-27b");
  });

  it("returns a clear message when no REI variable is set (AC4)", () => {
    expect(formatReiEnv({ PATH: "/bin" })).toBe("[REI] No REI environment variables are set.");
  });

  it("gives every provider in PROVIDER_ENV_PREFIX its own group (AC6)", () => {
    const env: NodeJS.ProcessEnv = {};
    for (const prefix of Object.values(PROVIDER_ENV_PREFIX)) env[`${prefix}_MODEL`] = "x";
    const out = formatReiEnv(env);
    for (const [name, prefix] of Object.entries(PROVIDER_ENV_PREFIX)) {
      expect(out).toContain(`${name} (${prefix}_*):`);
      expect(out).toContain(`${prefix}_MODEL=x`);
    }
  });

  it("matches a prefix only at a `_` boundary", () => {
    const out = formatReiEnv({ OLLAMAX: "1", OLLAMA_MODEL: "qwen" });
    expect(out).not.toContain("OLLAMAX");
    expect(out).toContain("OLLAMA_MODEL=qwen");
  });
});
