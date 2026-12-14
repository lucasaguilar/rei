/**
 * Tool selection for the agent tools path — keeps the function-calling `tools`
 * array small when many MCP servers are connected (a full Google Workspace server
 * adds ~60-90 tools / ~15-30k tokens, which overflows local context).
 *
 * Strategy (model-driven, no embeddings):
 *  - Expose built-in agent tools + a lightweight `search_tools` meta-tool + a small
 *    best-effort pre-load of likely-relevant MCP tools.
 *  - The model calls `search_tools("gmail email")` to load more on demand. The model
 *    understands intent (incl. cross-lingual: "correos" → gmail) far better than a
 *    small local embedder, so a simple lexical keyword search over tool names +
 *    descriptions is enough — and avoids embedding 150 tools every connect.
 */
import type { McpTool } from "./mcp/mcp-client.js";
import type { ToolDefinition } from "../providers/model-provider.js";
import { mcpToolsToDefinitions } from "../contracts/tool-definitions.js";
import { estimateToolsTokens } from "../context/context-budget.js";

/** Only when the model's window is unknown: above this many MCP tools, search instead of sending all. */
export const MAX_UNFILTERED = 25;
/** Share of the model's window (percent) the MCP tool schemas may take before search mode. */
const DEFAULT_MAX_WINDOW_PCT = 10;
/** Names listed per server in the search_tools catalog; a 90-tool server still costs a few hundred tokens. */
const MAX_CATALOG_NAMES = 60;
/** Best-effort tools pre-loaded into the array before the model searches. */
export const PRELOAD_K = 8;
/** Tools returned per `search_tools` call. */
export const SEARCH_K = 10;
/** Cap per MCP server so one big server (e.g. Spotify) can't crowd out the rest. */
const MAX_PER_SERVER = 6;

/**
 * Bilingual intent → service keywords, so a query like "correos" lexically lifts
 * Gmail tools even when the user's wording doesn't contain the English service name.
 */
const INTENT_KEYWORDS: Array<{ triggers: RegExp; services: string[] }> = [
  { triggers: /\b(correo|correos|email|emails|mail|gmail|mensaje|bandeja|inbox)\b/i, services: ["gmail", "mail", "message"] },
  { triggers: /\b(m[uú]sica|canci[oó]n|tema|spotify|playlist|reproduc|escuch|álbum|album|artista)\b/i, services: ["spotify"] },
  { triggers: /\b(archivo|archivos|documento|carpeta|drive|file|folder)\b/i, services: ["drive", "doc", "file"] },
  { triggers: /\b(calendario|evento|eventos|agenda|reuni[oó]n|calendar|meeting)\b/i, services: ["calendar", "event"] },
  { triggers: /\b(hoja|planilla|spreadsheet|sheet|excel)\b/i, services: ["sheet", "spreadsheet"] },
  { triggers: /\b(contacto|contactos|contact)\b/i, services: ["contact"] },
  { triggers: /\b(chat|espacio|space)\b/i, services: ["chat", "space"] },
  // Names, not words like "page": every chrome-devtools tool ends in _page, and the per-server cap
  // would then fill with close_page/resize_page before navigate_page and take_screenshot.
  {
    triggers: /\b(navegador|navega\w*|p[aá]gina|web|browser|captura|pantallazo|screenshot|abr[ií]\w*|open|url|sitio|site|chrome)\b/i,
    services: ["navigate_page", "new_page", "list_pages", "take_screenshot", "take_snapshot"],
  },
];

function intentServices(query: string): string[] {
  const set = new Set<string>();
  for (const { triggers, services } of INTENT_KEYWORDS) {
    if (triggers.test(query)) services.forEach((s) => set.add(s));
  }
  return [...set];
}

function serverOf(name: string): string {
  const i = name.indexOf("/");
  return i === -1 ? name : name.slice(0, i);
}

function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/**
 * Lexically scores `tools` against `query` (token overlap + bilingual intent boost)
 * and returns the top `limit`, capped per server so one big server can't dominate.
 */
export function searchMcpTools(query: string, tools: McpTool[], limit: number): McpTool[] {
  if (tools.length === 0) return [];
  const qTokens = new Set(tokenize(query));
  const queryText = query.toLowerCase();
  const services = intentServices(query);

  const scored = tools
    .map((t) => {
      const hay = `${t.name} ${t.description ?? ""}`.toLowerCase();
      const tTokens = tokenize(hay);
      let overlap = 0;
      for (const tok of tTokens) if (qTokens.has(tok)) overlap++;
      // Intent boost dominates token overlap so the right service surfaces first.
      const intentBoost = services.some((s) => hay.includes(s)) ? 10 : 0;
      // The catalog in search_tools shows bare names, so the model searches by them: an exact name
      // must win over tools that merely share a word with it (navigate_page vs every *_page).
      const nameHit = queryText.includes(t.name.slice(t.name.indexOf("/") + 1).toLowerCase()) ? 100 : 0;
      return { tool: t, score: nameHit + intentBoost + overlap };
    })
    .sort((a, b) => b.score - a.score);

  const perServer = new Map<string, number>();
  const out: McpTool[] = [];
  for (const { tool } of scored) {
    if (out.length >= limit) break;
    const srv = serverOf(tool.name);
    const count = perServer.get(srv) ?? 0;
    if (count >= MAX_PER_SERVER) continue;
    perServer.set(srv, count + 1);
    out.push(tool);
  }
  return out;
}

/**
 * Whether the turn gets the search_tools path instead of every MCP schema. Decided by the schemas'
 * share of the model's window, not by a count: 25 tools can be 5k tokens or 30k, and a 200k cloud
 * model can take what a 32k local one cannot. The count stays only for an unknown window (0).
 */
export function shouldSearchTools(tools: McpTool[], contextWindow: number): boolean {
  if (tools.length === 0 || process.env.REI_TOOL_RAG === "false") return false;
  if (contextWindow <= 0) return tools.length > MAX_UNFILTERED;
  const pct = Number(process.env.REI_MCP_TOOLS_MAX_PCT);
  const share = Number.isFinite(pct) && pct > 0 ? pct : DEFAULT_MAX_WINDOW_PCT;
  return estimateToolsTokens(mcpToolsToDefinitions(tools)) > (contextWindow * share) / 100;
}

/** One line per connected server with its tool names — what exists, at a fraction of the schemas. */
function serverCatalog(tools: McpTool[]): string {
  const byServer = new Map<string, string[]>();
  for (const t of tools) {
    const names = byServer.get(serverOf(t.name)) ?? [];
    names.push(t.name.slice(t.name.indexOf("/") + 1));
    byServer.set(serverOf(t.name), names);
  }
  return [...byServer]
    .map(([server, names]) => {
      const shown = names.slice(0, MAX_CATALOG_NAMES).join(", ");
      const more = names.length > MAX_CATALOG_NAMES ? `, …and ${names.length - MAX_CATALOG_NAMES} more` : "";
      return `- ${server} (${names.length} tools): ${shown}${more}`;
    })
    .join("\n");
}

/**
 * The `search_tools` meta-tool, offered when the MCP schemas are too big to send upfront. It carries
 * the catalog of connected servers: without it the model only knew the generic examples below, so a
 * browser server the preload missed was invisible — nothing told the model there was one to search.
 */
export function buildSearchToolsDef(tools: McpTool[]): ToolDefinition {
  return {
    type: "function",
    function: {
      name: "search_tools",
      description:
        "Search for additional MCP tools to use (e.g. for email, calendar, files, music). " +
        "Many tools are not loaded upfront to save context. Call this with keywords describing " +
        "what you want to do (e.g. \"gmail read emails\", \"create calendar event\") or with a tool " +
        "name from the list below to load the matching tools — they become callable right after. " +
        "Always search BEFORE concluding a tool is unavailable.\n" +
        "Connected MCP servers and all their tools (any not already in your tool list must be " +
        "loaded with search_tools before calling it):\n" +
        serverCatalog(tools),
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keywords describing the capability you need (English works best, e.g. 'gmail search messages').",
          },
        },
        required: ["query"],
      },
    },
  };
}
