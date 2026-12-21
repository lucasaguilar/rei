import type { ChatMessage } from "../../chat/types.js";
import type { ToolDefinition } from "../../providers/model-provider.js";
import type { McpRegistry } from "../../tools/mcp/mcp-registry.js";
import type { AgentLogger } from "../../core/logger.js";
import {
  toolsForMode,
  WEB_SEARCH_TOOL,
  WEATHER_TOOL,
  ASK_USER_TOOL,
  DELEGATE_TOOL,
  mcpToolsToDefinitions,
} from "../../contracts/tool-definitions.js";
import type { SkillMode } from "../../skills/skill-loader.js";
import { subAgentsEnabled, webToolsEnabled } from "../../config/model-runtime.js";
import {
  searchMcpTools,
  buildSearchToolsDef,
  shouldSearchTools,
  PRELOAD_K,
} from "../../tools/tool-retriever.js";
import { getContextWindow } from "../../config/model-runtime.js";
import {
  loadSkills,
  buildUseSkillTool,
  skillsForMode,
  type Skill,
} from "../../skills/skill-loader.js";
import { estimateToolsTokens } from "../../context/context-budget.js";

/** First user message text, scanned from the back. Used to seed tool-search. */
function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages[i].content;
  }
  return "";
}

export interface ToolSelection {
  /** Rebuilds the tool array for the current turn (newly-searched MCP tools become callable). */
  buildTools: () => ToolDefinition[];
  /** MCP tool names currently exposed to the model. MUTABLE — search_tools adds to it. */
  activeMcp: Set<string>;
  /** Every MCP tool the registry offers (the search pool). */
  allMcpTools: ReturnType<McpRegistry["getAvailableTools"]>;
  /** True when many MCP tools are present and tool-search (RAG) mode is active. */
  useToolSearch: boolean;
  /** Agent-scoped skills catalog (the use_skill handler resolves bodies from this). */
  skills: Skill[];
}

/**
 * Sets up tool selection for an agent turn (extracted from executeAgentTurnWithTools — Phase 2).
 *
 * With large MCP servers (e.g. Google Workspace ~60-90 tools) sending every schema overflows
 * local context. When there are many tools, expose only a best-effort pre-load + a `search_tools`
 * meta-tool, letting the model load more on demand (model-driven, no embeddings). Small sets are
 * sent in full. Skills ride as a `use_skill` catalog (name+description only). Returns `buildTools`
 * plus the mutable `activeMcp` set so the loop's search_tools handler can grow it by reference.
 */
/** The built-in internet tools, unless REI_WEB_TOOLS=false keeps the turn offline. */
function webTools(): ToolDefinition[] {
  return webToolsEnabled() ? [WEB_SEARCH_TOOL, WEATHER_TOOL] : [];
}

/**
 * Every tool name a turn in `mode` can be offered on the CLI/server surface — what a persona's
 * `tools` is narrowed AGAINST (docs/persona-spec.md). The same sources buildTools draws from.
 */
export function surfaceToolNames(mode: SkillMode, mcpRegistry?: McpRegistry): string[] {
  const mcp = mcpRegistry ? mcpToolsToDefinitions(mcpRegistry.getAvailableTools()) : [];
  return [...toolsForMode(mode), ...webTools(), ASK_USER_TOOL, ...mcp].map(
    (t) => t.function.name,
  );
}

export function setupToolSelection(params: {
  mcpRegistry?: McpRegistry;
  messagesForModel: ChatMessage[];
  userQuery?: string;
  workspacePath: string;
  logger: AgentLogger;
  /** Mode whose tool-permission profile gates the built-in tools. Defaults to "agent". */
  mode?: SkillMode;
  /** Expose the `delegate` tool. False inside a sub-agent (depth-1 guard: no nesting). Default true. */
  allowSubAgents?: boolean;
  /** When set, the ONLY tools offered — applied last, over everything below (MCP, skills, …). */
  allowedTools?: readonly string[];
  /** When set, the ONLY skills in the use_skill catalog, whatever their own `modes:` say. */
  skillNames?: readonly string[];
  /** The session's MCP tool set in search mode: seeded on its first turn, grown by search_tools,
   *  and kept as-is after that (see the comment where it is used). Mutated by reference. */
  carriedMcp?: Set<string>;
}): ToolSelection {
  const {
    mcpRegistry,
    messagesForModel,
    userQuery,
    workspacePath,
    logger,
    mode = "agent",
    allowSubAgents = true,
  } = params;

  // With an allow-list (a persona, a channel) the MCP set is narrowed at the SOURCE, before the
  // tool-search decision: preloads are not spent on tools that would be filtered out afterwards, a
  // persona allowing 10 MCP tools gets all 10 instead of search mode, and search_tools can only ever
  // find allowed ones — it cannot widen what the turn may use.
  const allowed = params.allowedTools;
  const registryTools = mcpRegistry ? mcpRegistry.getAvailableTools() : [];
  const allMcpTools = allowed
    ? registryTools.filter((t) => allowed.includes(`mcp:${t.name}`))
    : registryTools;
  const query = userQuery ?? lastUserText(messagesForModel);
  const useToolSearch = shouldSearchTools(allMcpTools, getContextWindow());
  const searchToolsDef = useToolSearch ? buildSearchToolsDef(allMcpTools) : undefined;

  // Names of MCP tools currently exposed to the model (grows as it searches).
  //
  // In search mode the set belongs to the SESSION: re-picking it from each message changed the tools
  // array every turn, and chat templates render tools at the top of the prompt — so a local backend
  // re-read the whole conversation (0.73s vs 61s, see prompt-prefix-stability.test.ts), and the model
  // had to search again for what it had loaded a message earlier. Seeded once, then only grown.
  const seed = () => [
    ...allMcpTools.filter((t) => t.preload).map((t) => t.name),
    ...searchMcpTools(query, allMcpTools, PRELOAD_K).map((t) => t.name),
  ];
  const carried = useToolSearch ? params.carriedMcp : undefined;
  if (carried && carried.size === 0) seed().forEach((n) => carried.add(n));
  const activeMcp =
    carried ?? new Set<string>(useToolSearch ? seed() : allMcpTools.map((t) => t.name));
  if (useToolSearch) {
    logger.logInfo("[tools] tool-search mode", {
      total: allMcpTools.length,
      preloaded: [...activeMcp],
    });
  }

  // Skills: reusable task recipes loaded on demand. Only the catalog (name + description) rides in
  // the `use_skill` tool; the full body is injected only when the model invokes it. Scoped to the
  // active mode (ask/planning/agent each surface a different skill set).
  // A persona names its skills: the session's mode no more applies to them than to its tools.
  const skills = params.skillNames
    ? loadSkills(workspacePath).filter((s) => params.skillNames!.includes(s.name))
    : skillsForMode(loadSkills(workspacePath), mode);
  const useSkillTool = buildUseSkillTool(skills);

  // The built-in capability set for this mode (agent → full incl. edits; ask/planning → read-only).
  // With an allow-list the full set is the base instead: the list says exactly what the turn may use
  // (a persona declares its tools; the mode is the coding agent's profile, not the persona's), and
  // writes are still gated where they execute (write-scope). A channel's list is read-only anyway.
  const baseTools = allowed ? toolsForMode("agent") : toolsForMode(mode);

  // The tools array is rebuilt each turn so newly-searched tools become callable.
  const buildTools = (): ToolDefinition[] => {
    const mcp = mcpToolsToDefinitions(allMcpTools.filter((t) => activeMcp.has(t.name)));
    // Expose the built-in web_search + weather tools on the native path too (explicit-trigger
    // only) — otherwise a "search the web" request had no REI tool to call.
    const tools = [...baseTools, ...webTools(), ASK_USER_TOOL, ...mcp];
    // `delegate` only at the orchestrator level (allowSubAgents=depth 0) AND when opt-in enabled.
    if (allowSubAgents && subAgentsEnabled()) tools.push(DELEGATE_TOOL);
    if (searchToolsDef) tools.push(searchToolsDef);
    if (useSkillTool) tools.push(useSkillTool);
    // search_tools rides along when search mode is on: allMcpTools is already narrowed above.
    return allowed
      ? tools.filter(
          (t) => allowed.includes(t.function.name) || t === searchToolsDef,
        )
      : tools;
  };

  return { buildTools, activeMcp, allMcpTools, useToolSearch, skills };
}

// Selection logs "tool-search mode" for the turn itself; pricing the same selection must not log twice.
const silentLogger = new Proxy({}, { get: () => () => {} }) as AgentLogger;

/**
 * Tokens of the `tools` array a turn OPENS with: the same selection setupToolSelection makes, priced
 * as sent. The context budget used to price every MCP tool the registry lists, in agent mode only —
 * so with tool-search on it charged ~4x what was sent and trimmed useful context, while ask/planning
 * sent the same MCP tools and were charged nothing. Tools that search_tools adds mid-turn are not
 * known yet here; they are a few, and the overflow retry covers the rest.
 */
export function estimateTurnToolsTokens(
  params: Omit<Parameters<typeof setupToolSelection>[0], "logger">,
): number {
  return estimateToolsTokens(setupToolSelection({ ...params, logger: silentLogger }).buildTools());
}
