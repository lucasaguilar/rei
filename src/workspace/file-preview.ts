import * as fs from "fs/promises";

export const PREVIEW_MAX_CHARS_DEFAULT = 300;
export const PREVIEW_MAX_CHARS_AGENT = 800;
export const PREVIEW_MAX_CHARS_FULL = 6000;

function slimContent(text: string): string {
  return text
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\n/gm, "")
    .replace(/[ \t]+$/gm, "");
}

/**
 * The whole file when it fits in `maxChars`, otherwise null. For a file the task names, a cut head
 * is worse than nothing: it is presented as the file, the model reasons from it, and the part that
 * matters is usually past the cut. Null sends the model to read_files, which returns all of it.
 */
export async function readWholeFileIfFits(
  filePath: string,
  maxChars: number,
): Promise<string | null> {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return raw.length <= maxChars ? raw : null;
  } catch {
    return null;
  }
}

export async function readFilePreview(
  filePath: string,
  maxChars = PREVIEW_MAX_CHARS_DEFAULT,
  slim = false,
): Promise<string> {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    const content = slim ? slimContent(raw) : raw;
    if (content.length <= maxChars) return content;
    return content.slice(0, maxChars) + "\n... (truncated)";
  } catch {
    return "(file could not be read)";
  }
}
