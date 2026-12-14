import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "./agent.js";
import { MockProvider } from "../providers/mock-provider.js";
import type { ChatMessage, ChatSession } from "../chat/types.js";
import type { ToolDefinition, ChatCompletionWithTools } from "../providers/model-provider.js";
import type { McpTool } from "../tools/mcp/mcp-client.js";

/**
 * prompt-prefix-stability.test.ts guards the MESSAGES; this guards the other half of the prefix. Chat
 * templates render the tools array at the top of the prompt, so one turn offering different MCP tools
 * than the last makes a local backend re-read the whole conversation. In search mode the tools were
 * re-picked from each message; now the session keeps the set it opened with.
 */
class Recording extends MockProvider {
  readonly sent: string[] = [];
  async completeChatWithTools(
    _messages: ChatMessage[],
    tools: ToolDefinition[],
    _options?: unknown,
  ): Promise<ChatCompletionWithTools> {
    this.sent.push(JSON.stringify(tools));
    return { content: "Listo.", toolCalls: [], finishReason: "stop" };
  }
}

const tools: McpTool[] = [
  ...Array.from({ length: 20 }, (_, i) => ({ name: `gmail/mail_${i}`, description: `gmail email ${i}`, inputSchema: { type: "object" } })),
  ...Array.from({ length: 20 }, (_, i) => ({ name: `spotify/music_${i}`, description: `spotify music ${i}`, inputSchema: { type: "object" } })),
];

let ws: string;
const savedEnv = { ...process.env };
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), "rei-mcp-stable-"));
  writeFileSync(join(ws, "a.ts"), "export const a = 1;\n");
  process.env.MODEL_PROVIDER = "mock";
  process.env.REI_SKIP_RAG = "1";
  process.env.REI_ON_DEMAND_FILE_CONTEXT = "1";
  // Pinned small: the 40 schemas overflow 10% of it → search mode. Left to the environment, a dev
  // machine's OLLAMA_NUM_CTX (65k) fits them all and the test would prove nothing.
  process.env.REI_CONTEXT_WINDOW = "4000";
  delete process.env.REI_TOOL_RAG;
});
afterAll(() => {
  rmSync(ws, { recursive: true, force: true });
  process.env = { ...savedEnv };
});

describe("MCP tools across a session's turns", () => {
  for (const mode of ["agent", "ask"] as const) {
    it(`offers the same tools array on every turn (${mode})`, async () => {
      const provider = new Recording();
      const agent = new Agent(provider as never, ws);
      vi.spyOn(agent.mcpRegistry, "getAvailableTools").mockReturnValue(tools);
      const session = { messages: [], mode, createdAt: Date.now() } as unknown as ChatSession;
      for (const input of ["read my gmail email", "play some spotify music"]) {
        for await (const _ of agent.streamTurn(session, input)) void _;
      }
      expect(provider.sent).toHaveLength(2);
      expect(provider.sent[0]).toContain('"search_tools"');
      expect(provider.sent[1]).toBe(provider.sent[0]);
    });
  }
});
