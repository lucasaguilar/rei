import { describe, it, expect, vi } from "vitest";
// @ts-expect-error — plain JS script shipped standalone to ~/.rei/scripts, no .d.ts by design.
import { hfRepoId, fetchCardSampling } from "../../scripts/model-card.js";

/**
 * The wizard used to propose REI's own sampling (temp 0.35 …) for every local model, so following
 * the model maker's recipe meant finding the card and editing rei.config.json by hand. The card's
 * `generation_config.json` is machine-readable: read it, don't guess. Real chain this was built on:
 * unsloth/Qwen4-35B-A3B-GGUF → base_model Qwen/Qwen4-35B-A3B → temperature 1.0, top_p 0.95, top_k 20.
 */
type Routes = Record<string, unknown>;

/** A fetch that answers JSON for the URLs in `routes` and 404 for anything else. */
function fakeFetch(routes: Routes) {
  return vi.fn(async (url: string) => {
    const body = routes[url];
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(JSON.stringify(body), { status: 200 });
  });
}

const api = (repo: string) => `https://huggingface.co/api/models/${repo}`;
const gen = (repo: string) => `https://huggingface.co/${repo}/resolve/main/generation_config.json`;
const QWEN_GEN = { do_sample: true, temperature: 1.0, top_k: 20, top_p: 0.95, eos_token_id: [1] };

describe("hfRepoId", () => {
  it("keeps an org/name id as the repo", () => {
    expect(hfRepoId("unsloth/Qwen4-35B-A3B-GGUF")).toBe("unsloth/Qwen4-35B-A3B-GGUF");
  });

  it("drops the runtime's quantization tag", () => {
    expect(hfRepoId("orcarouter/qwen3.8-27b-mlx@4bit")).toBe("orcarouter/qwen3.8-27b-mlx");
  });

  it("returns null for ids that cannot be a Hugging Face repo", () => {
    expect(hfRepoId("qwen3.8-27b-splash")).toBeNull(); // LM Studio short id
    expect(hfRepoId("qwen3:8b")).toBeNull(); // Ollama tag
    expect(hfRepoId("a/b/c")).toBeNull();
  });
});

describe("fetchCardSampling", () => {
  it("follows base_model from a quantized repo to the original card", async () => {
    const fetchImpl = fakeFetch({
      [api("unsloth/Qwen4-35B-A3B-GGUF")]: { cardData: { base_model: ["Qwen/Qwen4-35B-A3B"] } },
      [gen("Qwen/Qwen4-35B-A3B")]: QWEN_GEN,
    });
    expect(await fetchCardSampling("unsloth/Qwen4-35B-A3B-GGUF", fetchImpl)).toEqual({
      temperature: 1,
      topP: 0.95,
      topK: 20,
      source: gen("Qwen/Qwen4-35B-A3B"),
    });
  });

  it("accepts base_model as a plain string", async () => {
    const fetchImpl = fakeFetch({
      [api("mlx-community/Qwen4-4bit")]: { cardData: { base_model: "Qwen/Qwen4-35B-A3B" } },
      [gen("Qwen/Qwen4-35B-A3B")]: QWEN_GEN,
    });
    expect((await fetchCardSampling("mlx-community/Qwen4-4bit", fetchImpl))?.temperature).toBe(1);
  });

  it("falls back to the repo's own generation_config when the base has none", async () => {
    const fetchImpl = fakeFetch({
      [api("org/model")]: { cardData: { base_model: "other/base" } },
      [gen("org/model")]: { temperature: 0.6, top_p: 0.9 },
    });
    expect(await fetchCardSampling("org/model", fetchImpl)).toEqual({
      temperature: 0.6,
      topP: 0.9,
      source: gen("org/model"),
    });
  });

  it("returns null when the card declares no sampling at all", async () => {
    const fetchImpl = fakeFetch({ [api("org/model")]: {}, [gen("org/model")]: { eos_token_id: 2 } });
    expect(await fetchCardSampling("org/model", fetchImpl)).toBeNull();
  });

  it("returns null when the card asks for greedy decoding — its temperature is not a recipe", async () => {
    const fetchImpl = fakeFetch({
      [api("org/model")]: {},
      [gen("org/model")]: { do_sample: false, temperature: 0.6 },
    });
    expect(await fetchCardSampling("org/model", fetchImpl)).toBeNull();
  });

  it("drops out-of-range values instead of writing them", async () => {
    const fetchImpl = fakeFetch({
      [api("org/model")]: {},
      [gen("org/model")]: { temperature: 7, top_p: 0.8, top_k: -1 },
    });
    expect(await fetchCardSampling("org/model", fetchImpl)).toEqual({
      topP: 0.8,
      source: gen("org/model"),
    });
  });

  it("returns null offline, without throwing", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await fetchCardSampling("org/model", fetchImpl)).toBeNull();
  });

  it("does not touch the network for an id that is not a repo", async () => {
    const fetchImpl = fakeFetch({});
    expect(await fetchCardSampling("qwen3:8b", fetchImpl)).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  // A network that drops packets (firewall, hotel portal) makes every lookup wait out its timeout:
  // up to 3 per model, one model after another. The first network failure ends the lookups.
  it("stops looking once the network has failed, for every later model", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const lookup = { offline: false };
    expect(await fetchCardSampling("org/one", fetchImpl, lookup)).toBeNull();
    expect(lookup.offline).toBe(true);
    const callsAfterFirst = fetchImpl.mock.calls.length;
    expect(await fetchCardSampling("org/two", fetchImpl, lookup)).toBeNull();
    expect(fetchImpl.mock.calls.length).toBe(callsAfterFirst);
  });

  it("a 404 is not a network failure — later models are still looked up", async () => {
    const lookup = { offline: false };
    expect(await fetchCardSampling("org/missing", fakeFetch({}), lookup)).toBeNull();
    expect(lookup.offline).toBe(false);
  });
});
