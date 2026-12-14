import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "./agent.js";
import { MockProvider } from "../providers/mock-provider.js";
import { estimateToolsTokens } from "../context/context-budget.js";
import type { ChatMessage, ChatSession } from "../chat/types.js";
import type { ToolDefinition, ChatCompletionWithTools } from "../providers/model-provider.js";
import type { McpTool } from "../tools/mcp/mcp-client.js";

/**
 * The context budget and the gauge charge the turn for its `tools` array. They used to price a
 * DIFFERENT array from the one sent: every MCP tool the registry lists, in agent mode only. With
 * tool-search on (more than 25 MCP tools) the request carries ~8 of them, so REI over-charged and
 * trimmed useful context; in ask/planning the same MCP tools are sent and REI charged nothing.
 */
class Recording extends MockProvider {
  sent: ToolDefinition[] = [];
  async completeChatWithTools(
    _messages: ChatMessage[],
    tools: ToolDefinition[],
    _options?: unknown,
  ): Promise<ChatCompletionWithTools> {
    this.sent = tools;
    return { content: "Listo.", toolCalls: [], finishReason: "stop" };
  }
}

// 40 tools with a heavy schema each: past MAX_UNFILTERED, so only a handful are actually sent.
const BIG_SCHEMA = {
  type: "object",
  properties: Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(120) }]),
  ),
};
const mcpTools: McpTool[] = Array.from({ length: 40 }, (_, i) => ({
  name: `browser/tool_${i}`,
  description: `Browser tool number ${i}`,
  inputSchema: BIG_SCHEMA,
}));

let ws: string;
const savedEnv = { ...process.env };
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "rei-tools-budget-"));
  writeFileSync(join(ws, "a.ts"), "export const a = 1;\n");
  process.env.MODEL_PROVIDER = "mock";
  process.env.REI_SKIP_RAG = "1";
  process.env.REI_ON_DEMAND_FILE_CONTEXT = "1";
});
afterAll(() => {
  rmSync(ws, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

async function turn(mode: "agent" | "ask"): Promise<{ agent: Agent; sent: ToolDefinition[] }> {
  const provider = new Recording();
  const agent = new Agent(provider as never, ws);
  vi.spyOn(agent.mcpRegistry, "getAvailableTools").mockReturnValue(mcpTools);
  const session = { messages: [], mode, createdAt: Date.now() } as unknown as ChatSession;
  for await (const _ of agent.streamTurn(session, "open the page")) void _;
  return { agent, sent: provider.sent };
}

describe("tools token budget", () => {
  it("charges an agent turn for the tools it sends, not every tool the registry lists", async () => {
    const { agent, sent } = await turn("agent");
    expect(sent.length).toBeGreaterThan(0);
    const charged = agent.estimateActiveToolsTokens("agent");
    expect(charged).toBe(estimateToolsTokens(sent));
  });

  it("charges an ask turn for the MCP tools it sends, instead of nothing", async () => {
    const { agent, sent } = await turn("ask");
    expect(sent.some((t) => t.function.name.startsWith("mcp:"))).toBe(true);
    const charged = agent.estimateActiveToolsTokens("ask");
    expect(charged).toBe(estimateToolsTokens(sent));
  });
});
