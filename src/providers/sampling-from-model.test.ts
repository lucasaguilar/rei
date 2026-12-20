import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenAiCompatProvider } from "./openai-compat-provider.js";
import { OmlxProvider } from "./omlx-provider.js";
import { LmStudioProvider } from "./lm-studio-provider.js";
import { MtplxProvider } from "./mtplx-provider.js";
import { OllamaProvider } from "./ollama-provider.js";
import { GroqProvider } from "./groq-provider.js";
import { GeminiProvider } from "./gemini-provider.js";
import { HuggingFaceProvider } from "./huggingface-provider.js";
import { OpenRouterProvider } from "./openrouter-provider.js";
import type { ModelProvider } from "./model-provider.js";
import { setActiveModelTuning } from "../config/model-tuning.js";

/**
 * Every server REI talks to fills a sampling field the request leaves out with the model's own
 * value: Splash the family's, oMLX generation_config.json, LM Studio the model.yaml, Ollama the
 * Modelfile, a cloud API its model's default. REI used to send its own numbers anyway — 0.3 with
 * 0.3 penalties on the tools path, 0.6/0.7 on the local chat path, a greedy 0 on the cloud chat
 * path — so the model's published sampling never applied anywhere but Splash and oMLX. Now REI
 * sends only what someone configured; REI_SAMPLING_DEFAULTS=rei brings its old numbers back.
 */
const SAMPLING_ENV = [
  "REI_SAMPLING_DEFAULTS",
  "REI_AGENT_TEMPERATURE",
  "REI_AGENT_FREQUENCY_PENALTY",
  "REI_AGENT_PRESENCE_PENALTY",
  ...["OPENAI_COMPAT", "OMLX", "LLM_STUDIO", "MTPLX", "OLLAMA"].flatMap((p) => [
    `${p}_TEMPERATURE`,
    `${p}_FREQUENCY_PENALTY`,
    `${p}_PRESENCE_PENALTY`,
  ]),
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

const local = { baseUrl: "http://x/v1", apiKey: "k", model: "m" };
const cloud = { apiKey: "k", model: "m" };
// The body is all these tests look at; a provider that cannot parse the stub's reply still sent it.
const capture = async (call: () => Promise<unknown>) => {
  await call().catch(() => undefined);
  return sent;
};
const chat = (p: ModelProvider) => capture(() => p.completeChat([{ role: "user", content: "hi" }]));
const tools = (p: ModelProvider) =>
  capture(() => p.completeChatWithTools!([{ role: "user", content: "hi" }], []));
/** Where each wire format carries sampling: top level, Ollama's `options`, Gemini's generationConfig. */
const sampling = (body: Record<string, unknown>) => {
  const holder = (body.options ?? body.generationConfig ?? body) as Record<string, unknown>;
  return Object.fromEntries(SAMPLING_KEYS.filter((k) => k in holder).map((k) => [k, holder[k]]));
};

const PROVIDERS: ReadonlyArray<readonly [string, () => ModelProvider]> = [
  ["openai-compat", () => new OpenAiCompatProvider(local)],
  ["omlx", () => new OmlxProvider(local)],
  ["lmstudio", () => new LmStudioProvider(local)],
  ["mtplx", () => new MtplxProvider(local)],
  ["ollama", () => new OllamaProvider({ baseUrl: "http://x", model: "m" })],
  ["groq", () => new GroqProvider(cloud)],
  ["gemini", () => new GeminiProvider(cloud)],
  ["huggingface", () => new HuggingFaceProvider(cloud)],
  ["openrouter", () => new OpenRouterProvider(cloud)],
];

describe("with nothing configured, REI leaves sampling to the model", () => {
  for (const [name, make] of PROVIDERS) {
    it(`${name}: sends no sampling on the chat or the tools path`, async () => {
      expect(sampling(await chat(make()))).toEqual({});
      expect(sampling(await tools(make()))).toEqual({});
    });
  }
});

describe("what someone configured is still sent", () => {
  it("the env knob", async () => {
    vi.stubEnv("LLM_STUDIO_TEMPERATURE", "0.5");
    vi.stubEnv("OLLAMA_TEMPERATURE", "0.6");
    vi.stubEnv("REI_AGENT_TEMPERATURE", "0.4");
    expect(sampling(await chat(new LmStudioProvider(local)))).toEqual({ temperature: 0.5 });
    expect(sampling(await chat(new OllamaProvider({ baseUrl: "http://x", model: "m" })))).toEqual({
      temperature: 0.6,
    });
    expect(sampling(await tools(new GroqProvider(cloud)))).toEqual({ temperature: 0.4 });
  });

  it("the model's tuning in rei.config.json", async () => {
    setActiveModelTuning({ id: "m", temperature: 1, presencePenalty: 0.2 });
    const want = { temperature: 1, presence_penalty: 0.2 };
    expect(sampling(await chat(new LmStudioProvider(local)))).toEqual(want);
    expect(sampling(await tools(new LmStudioProvider(local)))).toEqual(want);
    expect(sampling(await chat(new OllamaProvider({ baseUrl: "http://x", model: "m" })))).toEqual(want);
  });
});

describe("REI_SAMPLING_DEFAULTS=rei brings REI's old numbers back", () => {
  beforeEach(() => vi.stubEnv("REI_SAMPLING_DEFAULTS", "rei"));

  it("local servers: the anti-loop temperature and penalties", async () => {
    expect((await chat(new LmStudioProvider(local))).temperature).toBe(0.6);
    expect((await chat(new OpenAiCompatProvider(local))).temperature).toBe(0.7);
    expect(sampling(await chat(new OllamaProvider({ baseUrl: "http://x", model: "m" })))).toEqual({
      temperature: 0.6,
      frequency_penalty: 0.3,
      presence_penalty: 0.3,
    });
    expect(sampling(await tools(new LmStudioProvider(local)))).toEqual({
      temperature: 0.3,
      frequency_penalty: 0.3,
      presence_penalty: 0.3,
    });
  });

  it("cloud APIs: the greedy chat temperature", async () => {
    expect(sampling(await chat(new GroqProvider(cloud)))).toEqual({ temperature: 0 });
    expect(sampling(await chat(new GeminiProvider(cloud)))).toEqual({ temperature: 0 });
  });
});
