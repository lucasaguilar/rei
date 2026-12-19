import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatProvider } from "./openai-compat-provider.js";
import { OmlxProvider } from "./omlx-provider.js";
import { LmStudioProvider } from "./lm-studio-provider.js";
import type { OpenAiCompatibleProvider } from "./openai-compatible-provider.js";
import { setActiveModelTuning } from "../config/model-tuning.js";

/**
 * Splash and oMLX fill every sampling field a request leaves out with the model's own published
 * values (Splash: the family's sampling; oMLX: generation_config.json). REI used to send its own
 * numbers anyway — 0.7 on the chat path, 0.3 with 0.3 penalties on the tools path — so the model's
 * defaults never applied. On those backends an unset field is now left out; what someone configured
 * is still sent.
 */
const SAMPLING_ENV = [
  "REI_SAMPLING_DEFAULTS",
  "REI_AGENT_TEMPERATURE",
  "REI_AGENT_FREQUENCY_PENALTY",
  "REI_AGENT_PRESENCE_PENALTY",
  "OPENAI_COMPAT_TEMPERATURE",
  "OPENAI_COMPAT_FREQUENCY_PENALTY",
  "OPENAI_COMPAT_PRESENCE_PENALTY",
  "OMLX_TEMPERATURE",
  "LLM_STUDIO_TEMPERATURE",
  "LLM_STUDIO_FREQUENCY_PENALTY",
  "LLM_STUDIO_PRESENCE_PENALTY",
];
const SAMPLING_KEYS = ["temperature", "frequency_penalty", "presence_penalty"];
const realFetch = globalThis.fetch;

let sent: Record<string, unknown>;
beforeEach(() => {
  for (const k of SAMPLING_ENV) vi.stubEnv(k, undefined);
  sent = {};
  globalThis.fetch = vi.fn(async (_url: unknown, init: { body: string }) => {
    sent = JSON.parse(init.body);
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
  setActiveModelTuning(undefined);
});

const args = { baseUrl: "http://x/v1", apiKey: "k", model: "m" };
const chat = async (p: OpenAiCompatibleProvider) => {
  await p.completeChat([{ role: "user", content: "hi" }]);
  return sent;
};
const tools = async (p: OpenAiCompatibleProvider) => {
  await p.completeChatWithTools([{ role: "user", content: "hi" }], []);
  return sent;
};
const sampling = (body: Record<string, unknown>) =>
  Object.fromEntries(SAMPLING_KEYS.filter((k) => k in body).map((k) => [k, body[k]]));

describe("a backend that applies the model's own sampling (openai-compat, omlx)", () => {
  for (const [name, make] of [
    ["openai-compat", () => new OpenAiCompatProvider(args)],
    ["omlx", () => new OmlxProvider(args)],
  ] as const) {
    it(`${name}: sends no sampling nobody configured, on the chat and the tools path`, async () => {
      expect(sampling(await chat(make()))).toEqual({});
      expect(sampling(await tools(make()))).toEqual({});
    });
  }

  it("still sends what the env configures", async () => {
    vi.stubEnv("OPENAI_COMPAT_TEMPERATURE", "0.5");
    vi.stubEnv("REI_AGENT_TEMPERATURE", "0.4");
    expect(sampling(await chat(new OpenAiCompatProvider(args)))).toEqual({ temperature: 0.5 });
    expect(sampling(await tools(new OpenAiCompatProvider(args)))).toEqual({ temperature: 0.4 });
  });

  it("still sends what the model's tuning configures", async () => {
    setActiveModelTuning({ id: "m", temperature: 1, presencePenalty: 0.2 });
    const want = { temperature: 1, presence_penalty: 0.2 };
    expect(sampling(await chat(new OpenAiCompatProvider(args)))).toEqual(want);
    expect(sampling(await tools(new OpenAiCompatProvider(args)))).toEqual(want);
  });

  it("goes back to REI's numbers with REI_SAMPLING_DEFAULTS=rei", async () => {
    vi.stubEnv("REI_SAMPLING_DEFAULTS", "rei");
    expect((await chat(new OpenAiCompatProvider(args))).temperature).toBe(0.7);
    expect((await tools(new OpenAiCompatProvider(args))).temperature).toBe(0.3);
  });
});

describe("a backend whose own defaults are not the model's (lmstudio)", () => {
  it("keeps sending REI's numbers", async () => {
    expect((await chat(new LmStudioProvider(args))).temperature).toBe(0.6);
    expect(sampling(await tools(new LmStudioProvider(args)))).toEqual({
      temperature: 0.3,
      frequency_penalty: 0.3,
      presence_penalty: 0.3,
    });
  });

  it("leaves them to the server with REI_SAMPLING_DEFAULTS=model", async () => {
    vi.stubEnv("REI_SAMPLING_DEFAULTS", "model");
    expect(sampling(await chat(new LmStudioProvider(args)))).toEqual({});
    expect(sampling(await tools(new LmStudioProvider(args)))).toEqual({});
  });
});
