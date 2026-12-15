import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * An image an MCP tool returns is saved by the MCP layer (tool-content.ts); a text model still cannot
 * look at it. When a vision model is configured, the tool result now carries what it shows — via the
 * same vision sidecar the OCR uses — so "take a screenshot and tell me what's on the page" works on a
 * text-only model too. Without one, the model is told it cannot see the image, rather than left to
 * guess from "Took a screenshot".
 */
const vision = vi.hoisted(() => ({
  config: { baseUrl: "http://x/v1", apiKey: "k", model: "qwen-vl" } as unknown,
  describeImage: vi.fn(async () => "A login form with an email field and a blue Sign in button."),
}));
vi.mock("../../tools/vision-sidecar.js", () => ({
  resolveVisionConfig: async () => vision.config,
  describeImage: vision.describeImage,
}));

const { dispatchToolCalls } = await import("./dispatch-tool-calls.js");
const { createVirtualFileTree } = await import("./virtual-file-tree.js");
const { renderToolContent } = await import("../../tools/mcp/tool-content.js");
type DispatchContext = import("./dispatch-tool-calls.js").DispatchContext;
type McpTool = import("../../tools/mcp/mcp-client.js").McpTool;
type ToolCall = import("../../providers/model-provider.js").ToolCall;

const fakeLogger = new Proxy({}, { get: () => vi.fn() }) as never;
const SHOT: McpTool = {
  name: "chrome-devtools/take_screenshot",
  description: "screenshot",
  annotations: { readOnlyHint: true },
};
const call = (id = "c1"): ToolCall => ({
  id,
  type: "function",
  function: { name: `mcp:${SHOT.name}`, arguments: "{}" },
});

let ws: string;
let ctx: DispatchContext;
let serverReply: () => string;
beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), "rei-mcp-image-"));
  const tree = createVirtualFileTree(ws);
  vision.config = { baseUrl: "http://x/v1", apiKey: "k", model: "qwen-vl" };
  vision.describeImage.mockClear();
  // What the MCP client hands back for a screenshot: the text plus the line naming the saved PNG.
  serverReply = () =>
    renderToolContent({
      content: [
        { type: "text", text: "Took a screenshot." },
        { type: "image", data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" },
      ],
    });
  ctx = {
    workspacePath: ws,
    logger: fakeLogger,
    emitStatus: () => {},
    provider: {} as never,
    mcpRegistry: { dispatch: vi.fn(async () => serverReply()) } as never,
    toRel: tree.toRel,
    currentContent: tree.currentContent,
    virtualFiles: tree.virtualFiles,
    allMcpTools: [SHOT],
    activeMcp: new Set([SHOT.name]),
    skills: [],
    resolveTarget: tree.resolveTarget,
    createdFiles: [],
    commandHistory: new Map<string, number>(),
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(ws, { recursive: true, force: true });
});

describe("images returned by MCP tools", () => {
  it("adds what the vision model sees to the tool result", async () => {
    const { toolResultsMap } = await dispatchToolCalls([call()], ctx);
    const result = toolResultsMap.get("c1") ?? "";
    expect(result).toContain("Took a screenshot.");
    expect(result).toContain("blue Sign in button");
    expect(vision.describeImage).toHaveBeenCalledOnce();
  });

  it("tells the model it cannot see the image when no vision model is configured", async () => {
    vision.config = null;
    const { toolResultsMap } = await dispatchToolCalls([call()], ctx);
    expect(toolResultsMap.get("c1")).toMatch(/no vision model/i);
    expect(vision.describeImage).not.toHaveBeenCalled();
  });

  it("describes only images REI saved, never a path the server merely names", async () => {
    serverReply = () => "[image image/png, 3 KB — saved to /etc/hosts]";
    await dispatchToolCalls([call()], ctx);
    expect(vision.describeImage).not.toHaveBeenCalled();
  });

  it("can be turned off with REI_MCP_DESCRIBE_IMAGES=false", async () => {
    vi.stubEnv("REI_MCP_DESCRIBE_IMAGES", "false");
    const { toolResultsMap } = await dispatchToolCalls([call()], ctx);
    expect(vision.describeImage).not.toHaveBeenCalled();
    expect(toolResultsMap.get("c1")).toContain("saved to");
  });

  it("keeps the result when the vision call fails, and says so", async () => {
    vision.describeImage.mockRejectedValueOnce(new Error("vision timeout"));
    const { toolResultsMap } = await dispatchToolCalls([call()], ctx);
    expect(toolResultsMap.get("c1")).toContain("Took a screenshot.");
    expect(toolResultsMap.get("c1")).toMatch(/could not be described.*vision timeout/);
  });
});

describe("saved image paths", () => {
  it("are found even when the temp dir has spaces", async () => {
    const spaced = fs.mkdtempSync(path.join(os.tmpdir(), "Ana María "));
    vi.stubEnv("TMPDIR", spaced); // os.tmpdir() reads it on every call
    vi.resetModules(); // a fresh module has no image dir yet, so it creates one under TMPDIR
    const fresh = await import("../../tools/mcp/tool-content.js");
    const text = fresh.renderToolContent({ content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] });
    expect(fresh.savedImagesIn(text)).toHaveLength(1);
    expect(fresh.savedImagesIn(text)[0]).toContain("Ana María");
    fs.rmSync(spaced, { recursive: true, force: true });
  });
});
