import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setupToolSelection } from "./tool-selection.js";
import type { McpRegistry } from "../../tools/mcp/mcp-registry.js";
import type { McpTool } from "../../tools/mcp/mcp-client.js";

/**
 * Whether a turn gets every MCP tool or the search_tools path used to hinge on a COUNT (> 25 tools),
 * the same for a 32k local model and a 200k cloud one. 25 tools can weigh 5k tokens or 30k:
 * chrome-devtools alone is 37 tools / ~8.5k tokens. The decision is now the tools' share of the
 * model's window, with the count kept only when the window is unknown.
 */
const fakeLogger = new Proxy({}, { get: () => vi.fn() }) as never;
const base = {
  messagesForModel: [{ role: "user" as const, content: "open the page" }],
  workspacePath: "/tmp/rei-toolsel-window-nonexistent",
  logger: fakeLogger,
};

function registry(tools: McpTool[]): McpRegistry {
  return { getAvailableTools: () => tools } as unknown as McpRegistry;
}

function tools(server: string, n: number, schemaChars: number): McpTool[] {
  const schema = {
    type: "object",
    properties: { input: { type: "string", description: "x".repeat(schemaChars) } },
  };
  return Array.from({ length: n }, (_, i) => ({
    name: `${server}/tool_${i}`,
    description: `${server} tool ${i}`,
    inputSchema: schema,
  }));
}

const ENV_KEYS = ["REI_CONTEXT_WINDOW", "OLLAMA_NUM_CTX", "MODEL_PROVIDER", "AGENT_MODEL_PROVIDER", "REI_MCP_TOOLS_MAX_PCT", "REI_TOOL_RAG"];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.MODEL_PROVIDER = "mock"; // no cloud default window
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const mcpNames = (sel: ReturnType<typeof setupToolSelection>) =>
  sel.buildTools().map((t) => t.function.name).filter((n) => n.startsWith("mcp:"));

describe("tool-search decision by the model's window", () => {
  it("sends every tool when many small ones fit a large window", () => {
    process.env.REI_CONTEXT_WINDOW = "200000";
    const sel = setupToolSelection({ ...base, mcpRegistry: registry(tools("browser", 40, 20)) });
    expect(sel.useToolSearch).toBe(false);
    expect(mcpNames(sel)).toHaveLength(40);
  });

  it("switches to search when a few heavy tools take too much of a small window", () => {
    process.env.REI_CONTEXT_WINDOW = "32000";
    // 10 tools x ~1.2k tokens each: well past 10% of 32k, though far under 25 tools.
    const sel = setupToolSelection({ ...base, mcpRegistry: registry(tools("docs", 10, 4800)) });
    expect(sel.useToolSearch).toBe(true);
  });

  it("lets REI_MCP_TOOLS_MAX_PCT widen the share", () => {
    process.env.REI_CONTEXT_WINDOW = "32000";
    process.env.REI_MCP_TOOLS_MAX_PCT = "60";
    const sel = setupToolSelection({ ...base, mcpRegistry: registry(tools("docs", 10, 4800)) });
    expect(sel.useToolSearch).toBe(false);
  });

  it("falls back to the tool count when the window is unknown", () => {
    expect(setupToolSelection({ ...base, mcpRegistry: registry(tools("a", 40, 20)) }).useToolSearch).toBe(true);
    expect(setupToolSelection({ ...base, mcpRegistry: registry(tools("a", 10, 4800)) }).useToolSearch).toBe(false);
  });

  it("never searches with REI_TOOL_RAG=false", () => {
    process.env.REI_CONTEXT_WINDOW = "32000";
    process.env.REI_TOOL_RAG = "false";
    expect(setupToolSelection({ ...base, mcpRegistry: registry(tools("docs", 10, 4800)) }).useToolSearch).toBe(false);
  });
});

describe("search_tools catalog", () => {
  it("names every connected server and its tools, so the model knows what exists", () => {
    const sel = setupToolSelection({
      ...base,
      mcpRegistry: registry([...tools("chrome-devtools", 30, 20), ...tools("github", 5, 20)]),
    });
    expect(sel.useToolSearch).toBe(true);
    const search = sel.buildTools().find((t) => t.function.name === "search_tools");
    const desc = search?.function.description ?? "";
    expect(desc).toMatch(/chrome-devtools \(30 tools\)/);
    expect(desc).toMatch(/github \(5 tools\)/);
    expect(desc).toContain("tool_29");
  });
});

describe("search_tools by a catalog name", () => {
  it("puts the exact tool first, ahead of tools that only share a word with it", async () => {
    const { searchMcpTools } = await import("../../tools/tool-retriever.js");
    const page = (name: string, description: string): McpTool => ({ name: `chrome-devtools/${name}`, description });
    const pool = [
      page("close_page", "Closes the page by its page id. Page page page."),
      page("new_page", "Opens a new page in the browser and selects the page."),
      page("select_page", "Selects a page as the page context for page calls."),
      page("navigate_page", "Go to a URL."),
    ];
    expect(searchMcpTools("navigate_page", pool, 3)[0].name).toBe("chrome-devtools/navigate_page");
  });
});
