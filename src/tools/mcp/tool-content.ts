/**
 * Turns an MCP tool result into the text the model reads — EVERY part of it, not just `text`.
 *
 * Only `type: "text"` parts used to survive. chrome-devtools' take_screenshot answers with one line
 * of text plus the PNG, so the model got "Took a screenshot of the current page's viewport." and
 * the picture was dropped without a trace. Now an image is saved to disk and named by its path
 * (the agent layer may then describe it with the vision model), and anything REI cannot show is
 * still NAMED, so the model knows it was there.
 *
 * Images go to the OS temp dir, one directory per process, like spilled tool outputs
 * (tool-output-store.ts): nothing references them once the process ends, and the OS cleans it.
 *
 * @module rei/tools/mcp/tool-content
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type Part = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; blob?: string; mimeType?: string };
};

export interface McpCallResultLike {
  content?: Part[];
  structuredContent?: unknown;
}

let imageDir: string | undefined;
let imageCount = 0;
/** Paths this process saved — the only ones the agent layer will hand to the vision model. */
const savedImages = new Set<string>();

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

function saveImage(data: string, mimeType: string): string {
  imageDir ??= fs.mkdtempSync(path.join(os.tmpdir(), "rei-mcp-images-"));
  const file = path.join(imageDir, `${++imageCount}.${EXT[mimeType] ?? "bin"}`);
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  savedImages.add(file);
  return file;
}

/** The line that names a saved image; IMAGE_LINE below parses it back, so the two stay together. */
function imageLine(file: string, mimeType: string): string {
  const kb = Math.max(1, Math.round(fs.statSync(file).size / 1024));
  return `[image ${mimeType}, ${kb} KB — saved to ${file}]`;
}

// Lazy up to the closing bracket, not \S+: a temp dir can contain spaces (C:\Users\Ana María\…).
const IMAGE_LINE = /\[image [^\],]+, \d+ KB — saved to (.+?)\]/g;

/** Images saved by THIS process that `text` names. A path the server merely mentions is ignored. */
export function savedImagesIn(text: string): string[] {
  return [...text.matchAll(IMAGE_LINE)].map((m) => m[1]).filter((p) => savedImages.has(p));
}

function renderPart(part: Part): string {
  switch (part.type) {
    case "text":
      return part.text ?? "";
    case "image":
      if (!part.data) return "[image with no data]";
      return imageLine(saveImage(part.data, part.mimeType ?? "image/png"), part.mimeType ?? "image/png");
    case "resource": {
      const r = part.resource ?? {};
      if (r.text !== undefined) return r.text;
      return `[binary resource ${r.uri ?? ""} (${r.mimeType ?? "unknown type"}) — not shown]`;
    }
    case "resource_link":
      return `[resource link: ${part.name ? `${part.name} ` : ""}${part.uri ?? ""}]`;
    case "audio":
      return `[audio ${part.mimeType ?? ""} — REI cannot play audio; not shown]`;
    default:
      return `[${part.type} content — not shown]`;
  }
}

/**
 * The whole result as text, parts joined by newlines. `structuredContent` is used only when the
 * server sent no text at all: the spec asks servers to mirror it as text, and most do.
 */
export function renderToolContent(result: McpCallResultLike): string {
  const text = (result.content ?? []).map(renderPart).filter(Boolean).join("\n");
  if (text || result.structuredContent === undefined) return text;
  return JSON.stringify(result.structuredContent, null, 2);
}
