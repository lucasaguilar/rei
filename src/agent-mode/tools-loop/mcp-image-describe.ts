/**
 * Lets a text-only model "see" the images an MCP tool returns.
 *
 * The MCP layer saves each image and names it in the result (tools/mcp/tool-content.ts). A text
 * model still cannot look at a file, so "take a screenshot and tell me what's on the page" ended
 * with the model guessing. When a vision model is configured, or the active model itself can see, each image goes through the same
 * vision sidecar the OCR uses and its description joins the tool result — the pipeline stays
 * string-based, as the sidecar's design intends (vision-sidecar.ts).
 */
import { describeImage, resolveVisionConfig } from "../../tools/vision-sidecar.js";
import { savedImagesIn } from "../../tools/mcp/tool-content.js";

/** `result` with a description of every image it names that REI saved, or a note why there is none. */
export async function describeMcpImages(
  result: string,
  emitStatus: (msg: string) => void,
): Promise<string> {
  const images = savedImagesIn(result);
  if (images.length === 0 || process.env.REI_MCP_DESCRIBE_IMAGES === "false") return result;

  const config = await resolveVisionConfig();
  if (!config) {
    return (
      `${result}\n[No vision model is available (REI_VISION_MODEL), so the image was not described ` +
      `and you cannot see it. Prefer a text alternative the tool offers (e.g. a page snapshot).]`
    );
  }

  const parts = [result];
  for (const image of images) {
    emitStatus(`👁️  [REI] Describing image with ${config.model}…`);
    try {
      parts.push(`[What the image shows, described by the vision model ${config.model}:]\n${await describeImage(image, { config })}`);
    } catch (err) {
      // The tool DID run: its result stands, the description is a bonus that failed.
      parts.push(`[The image could not be described: ${err instanceof Error ? err.message : String(err)}]`);
    }
  }
  return parts.join("\n");
}
