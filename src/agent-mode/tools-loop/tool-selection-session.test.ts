import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { setupToolSelection } from "./tool-selection.js";
import { searchMcpTools } from "../../tools/tool-retriever.js";
import type { McpRegistry } from "../../tools/mcp/mcp-registry.js";
import type { McpTool } from "../../tools/mcp/mcp-client.js";

/**
 * In search mode the MCP tools a turn opened with were re-picked from EACH user message, and what the
 * model loaded with search_tools was gone by the next one. Besides making the model search again,
 * that changed the `tools` array every turn — and chat templates render tools at the top of the
 * prompt, so a local backend re-read the whole conversation (0.73s vs 61s, prompt-prefix-stability).
 * The session now carries one set: seeded on its first turn, only ever grown by search_tools.
 */
const fakeLogger = new Proxy({}, { get: () => vi.fn() }) as never;
const base = { workspacePath: "/tmp/rei-toolsel-session-nonexistent", logger: fakeLogger };
const user = (content: string) => [{ role: "user" as const, content }];

const chrome = [
  "click", "close_page", "drag", "emulate", "evaluate_script", "fill", "fill_form", "handle_dialog",
  "hover", "list_pages", "navigate_page", "new_page", "press_key", "resize_page", "select_page",
  "take_screenshot", "take_snapshot", "upload_file", "wait_for", "list_console_messages",
  "list_network_requests", "get_network_request", "performance_start_trace", "performance_stop_trace",
  "lighthouse_audit", "type_text",
].map((n) => ({ name: `chrome-devtools/${n}`, description: n.replace(/_/g, " "), inputSchema: { type: "object" } }));
const gmail: McpTool[] = Array.from({ length: 10 }, (_, i) => ({
  name: `gmail/tool_${i}`,
  description: `gmail email messages ${i}`,
  inputSchema: { type: "object" },
}));
const registry = (tools: McpTool[]) => ({ getAvailableTools: () => tools }) as unknown as McpRegistry;
const mcpNames = (sel: ReturnType<typeof setupToolSelection>) =>
  sel.buildTools().map((t) => t.function.name).filter((n) => n.startsWith("mcp:"));

let savedRag: string | undefined;
beforeEach(() => {
  savedRag = process.env.REI_TOOL_RAG;
  delete process.env.REI_TOOL_RAG;
  vi.stubEnv("REI_CONTEXT_WINDOW", "4000"); // 36 tools overflow 10% of it → search mode
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (savedRag === undefined) delete process.env.REI_TOOL_RAG;
  else process.env.REI_TOOL_RAG = savedRag;
});

describe("session-carried MCP tool set", () => {
  it("keeps the same tools across turns whatever the next message asks", () => {
    const carried = new Set<string>();
    const mcpRegistry = registry([...chrome, ...gmail]);
    const first = setupToolSelection({ ...base, mcpRegistry, messagesForModel: user("read my gmail email"), carriedMcp: carried });
    expect(first.useToolSearch).toBe(true);
    const second = setupToolSelection({ ...base, mcpRegistry, messagesForModel: user("click the page button"), carriedMcp: carried });
    expect(mcpNames(second)).toEqual(mcpNames(first));
  });

  it("keeps what search_tools loaded for the next turn", () => {
    const carried = new Set<string>();
    const mcpRegistry = registry([...chrome, ...gmail]);
    const first = setupToolSelection({ ...base, mcpRegistry, messagesForModel: user("read my gmail email"), carriedMcp: carried });
    first.activeMcp.add("chrome-devtools/lighthouse_audit"); // what the search_tools handler does
    const second = setupToolSelection({ ...base, mcpRegistry, messagesForModel: user("thanks"), carriedMcp: carried });
    expect(mcpNames(second)).toContain("mcp:chrome-devtools/lighthouse_audit");
  });

  it("seeds a server's configured preload on the first turn", () => {
    const carried = new Set<string>();
    const tools = [...chrome.map((t) => (t.name.endsWith("/wait_for") ? { ...t, preload: true } : t)), ...gmail];
    const sel = setupToolSelection({ ...base, mcpRegistry: registry(tools), messagesForModel: user("read my gmail email"), carriedMcp: carried });
    expect(mcpNames(sel)).toContain("mcp:chrome-devtools/wait_for");
  });
});

describe("browser intent in the preload", () => {
  it("brings navigate_page and take_screenshot for a Spanish browser request", () => {
    const found = searchMcpTools("abrí google.com y sacale una captura", chrome, 8).map((t) => t.name);
    expect(found).toContain("chrome-devtools/navigate_page");
    expect(found).toContain("chrome-devtools/take_screenshot");
  });
});
