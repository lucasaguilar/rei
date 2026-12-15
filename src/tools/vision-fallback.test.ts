import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describeAttachedImages } from "./vision-sidecar.js";

/**
 * With no vision model set, an attached screenshot was skipped even when the session's own model
 * could see — and only the user was told, so the model spent turns trying to open a PNG by itself.
 * Now the active model is used when its backend SAYS it accepts images. Not on a guess: some servers
 * silently drop the image for a text-only model, which then invents a description.
 */
let ws: string;
let image: string;
/** Bodies POSTed to chat/completions, with the URL they went to. */
let visionCalls: Array<{ url: string; model: string }>;
let catalog: (url: string) => unknown;
let visionReply: () => Response;

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-vision-fallback-"));
  image = path.join(ws, "shot.png");
  fs.writeFileSync(image, "png-bytes");
  visionCalls = [];
  catalog = () => ({ data: [] });
  visionReply = () => Response.json({ choices: [{ message: { content: "A settings panel." } }] });
  for (const key of Object.keys(process.env)) {
    if (/_MODEL(_|$)|_BASE_URL$|_API_KEY$|MODEL_PROVIDER$/.test(key)) vi.stubEnv(key, "");
  }
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/chat/completions")) {
      visionCalls.push({ url, model: JSON.parse(String(init?.body)).model });
      return visionReply();
    }
    return Response.json(catalog(url));
  }));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(ws, { recursive: true, force: true });
});

const attach = (mode?: "ask" | "planning" | "agent") =>
  describeAttachedImages(`${image} what is this?`, ws, undefined, mode);

/** Each test names its own server, so no answer remembered from another test can leak in. */
function useOmlx(host: string, model: string, modelType: string): void {
  vi.stubEnv("MODEL_PROVIDER", "omlx");
  vi.stubEnv("OMLX_BASE_URL", `http://${host}/v1`);
  vi.stubEnv("OMLX_MODEL", model);
  catalog = () => ({ data: [{ id: model, model_type: modelType }] });
}

describe("attached image with no vision model configured", () => {
  it("is described by the active model when oMLX reports it as a vlm", async () => {
    useOmlx("omlx-a", "qwen-vlm", "vlm");
    const result = await attach();
    expect(visionCalls).toEqual([{ url: "http://omlx-a/v1/chat/completions", model: "qwen-vlm" }]);
    expect(result?.augmentedPrompt).toContain("A settings panel.");
  });

  it("uses the model of the current mode", async () => {
    useOmlx("omlx-b", "base", "vlm");
    vi.stubEnv("OMLX_MODEL_AGENT", "agent-vlm");
    catalog = () => ({ data: [{ id: "base", model_type: "vlm" }, { id: "agent-vlm", model_type: "vlm" }] });
    await attach("agent");
    expect(visionCalls[0]?.model).toBe("agent-vlm");
  });

  it("reads LM Studio's native catalog, which is the one that carries the type", async () => {
    vi.stubEnv("MODEL_PROVIDER", "lmstudio");
    vi.stubEnv("LLM_STUDIO_BASE_URL", "http://lms-a/v1");
    vi.stubEnv("LLM_STUDIO_MODEL", "m");
    catalog = (url) => ({ data: [url === "http://lms-a/api/v0/models" ? { id: "m", type: "llm" } : { id: "m" }] });
    const result = await attach();
    expect(visionCalls).toEqual([]);
    expect(result?.augmentedPrompt).toMatch(/cannot see/i);
  });

  it("reads OpenRouter's input modalities and posts to OpenRouter", async () => {
    vi.stubEnv("MODEL_PROVIDER", "openrouter");
    vi.stubEnv("OPENROUTER_MODEL", "x/sees");
    catalog = () => ({ data: [{ id: "x/sees", architecture: { input_modalities: ["text", "image"] } }] });
    await attach();
    expect(visionCalls).toEqual([{ url: "https://openrouter.ai/api/v1/chat/completions", model: "x/sees" }]);
  });

  it("never sends the image to a text-only model, and tells the model it cannot see it", async () => {
    useOmlx("omlx-c", "coder", "llm");
    const result = await attach();
    expect(visionCalls).toEqual([]);
    expect(result?.images).toEqual([]);
    expect(result?.augmentedPrompt).toContain("what is this?");
    expect(result?.augmentedPrompt).toMatch(/cannot see/i);
    expect(result?.augmentedPrompt).not.toMatch(/faithful transcription/i);
  });

  it("does not guess when the backend cannot be asked", async () => {
    useOmlx("omlx-d", "mystery", "vlm");
    catalog = () => { throw new Error("ECONNREFUSED"); };
    const result = await attach();
    expect(visionCalls).toEqual([]);
    expect(result?.augmentedPrompt).toMatch(/cannot see/i);
  });
});

describe("attached image with a vision model configured", () => {
  it("keeps the configured model over the active one", async () => {
    useOmlx("omlx-e", "qwen-vlm", "vlm");
    vi.stubEnv("OMLX_MODEL_VISION", "small-vl");
    await attach();
    expect(visionCalls[0]?.model).toBe("small-vl");
  });

  it("tells the model when the vision call failed", async () => {
    useOmlx("omlx-f", "qwen-vlm", "vlm");
    visionReply = () => new Response("bad image", { status: 400 });
    const result = await attach();
    expect(result?.augmentedPrompt).toMatch(/cannot see/i);
    expect(result?.augmentedPrompt).toContain("400");
  });
});
