import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "./agent.js";
import { MockProvider } from "../providers/mock-provider.js";
import type { ChatMessage, ChatSession } from "../chat/types.js";
import type { ToolDefinition, ChatCompletionWithTools } from "../providers/model-provider.js";
import type { McpTool } from "../tools/mcp/mcp-client.js";
import type { ElicitFn } from "../chat/elicitation.js";

/**
 * "always" has to outlive the turn it was given in: the browser session that asked at every step
 * spans many user messages. The answer lives with the SESSION — a second conversation on the same
 * Agent (the WhatsApp channel serves many) is asked again.
 */
class CallsTheToolOnce extends MockProvider {
  async completeChatWithTools(messages: ChatMessage[], _tools: ToolDefinition[]): Promise<ChatCompletionWithTools> {
    if (messages[messages.length - 1].role === "tool") return { content: "Listo.", toolCalls: [], finishReason: "stop" };
    return {
      content: "",
      finishReason: "tool_calls",
      toolCalls: [{ id: `c${messages.length}`, type: "function", function: { name: "mcp:browser__evaluate_script", arguments: "{}" } }],
    };
  }
}

const EVAL: McpTool = { name: "browser/evaluate_script", description: "run js", annotations: { readOnlyHint: false } };

let ws: string;
const savedEnv = { ...process.env };
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "rei-gate-always-"));
  writeFileSync(join(ws, "a.ts"), "export const a = 1;\n");
  process.env.MODEL_PROVIDER = "mock";
  process.env.REI_SKIP_RAG = "1";
  process.env.REI_ON_DEMAND_FILE_CONTEXT = "1";
  delete process.env.REI_CONFIRM_MCP;
});
afterAll(() => {
  rmSync(ws, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

async function run(agent: Agent, session: ChatSession, elicit: ElicitFn) {
  for await (const _ of agent.streamTurn(session, "check the page", { elicit })) void _;
}

describe("MCP gate 'always' across turns", () => {
  it("asks once per session, and again in another session", async () => {
    const agent = new Agent(new CallsTheToolOnce() as never, ws);
    vi.spyOn(agent.mcpRegistry, "getAvailableTools").mockReturnValue([EVAL]);
    const dispatch = vi.spyOn(agent.mcpRegistry, "dispatch").mockResolvedValue("ok");
    const elicit = vi.fn<ElicitFn>(async (e) => ({ id: e.id, value: "always" }));

    const first = { messages: [], mode: "agent", createdAt: Date.now() } as unknown as ChatSession;
    await run(agent, first, elicit);
    await run(agent, first, elicit);
    expect(elicit).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledTimes(2);

    const second = { messages: [], mode: "agent", createdAt: Date.now() } as unknown as ChatSession;
    await run(agent, second, elicit);
    expect(elicit).toHaveBeenCalledTimes(2);
  });
});
