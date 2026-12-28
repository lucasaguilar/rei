/**
 * @fileoverview The text `/env` prints: every REI variable that is set, grouped, secrets masked.
 *
 * Pure (takes the env as an argument) so tests never depend on the developer's shell.
 *
 * @module rei/chat/commands/env-listing
 */

import { PROVIDER_ENV_PREFIX } from "../../providers/provider-factory.js";
import { maskSecrets, SECRET_MASK } from "../../tools/secret-masking.js";

const REI_GROUP = "REI";
const SELECTION_GROUP = "Provider selection";
const SELECTION_KEYS = new Set(["MODEL_PROVIDER", "AGENT_MODEL_PROVIDER"]);

const providerLabel = (name: string, prefix: string): string => `${name} (${prefix}_*)`;

/** The group a key belongs to, or undefined when it is not one of REI's variables. */
function groupOf(key: string): string | undefined {
  if (key.startsWith("REI_")) return REI_GROUP;
  if (SELECTION_KEYS.has(key)) return SELECTION_GROUP;
  for (const [name, prefix] of Object.entries(PROVIDER_ENV_PREFIX)) {
    // The `_` boundary keeps a prefix from claiming keys that only share its first letters
    // (OLLAMAX is not an Ollama variable).
    if (key === prefix || key.startsWith(`${prefix}_`)) return providerLabel(name, prefix);
  }
  return undefined;
}

/**
 * `KEY=value`, with the WHOLE value replaced when maskSecrets touches the line at all.
 *
 * maskSecrets' named-secret pattern stops at whitespace, so `HF_TOKEN=two words` would come back
 * as `HF_TOKEN=***REI-MASKED*** words` — a partial leak. Any change means "this is a secret".
 */
function formatLine(key: string, value: string): string {
  const line = `${key}=${value}`;
  return maskSecrets(line) === line ? line : `${key}=${SECRET_MASK}`;
}

export function formatReiEnv(env: NodeJS.ProcessEnv): string {
  const order = [
    REI_GROUP,
    SELECTION_GROUP,
    ...Object.entries(PROVIDER_ENV_PREFIX).map(([name, prefix]) => providerLabel(name, prefix)),
  ];
  const groups = new Map<string, string[]>(order.map((g) => [g, []]));

  for (const key of Object.keys(env)) {
    const group = groupOf(key);
    if (group) groups.get(group)?.push(key);
  }

  const sections = order
    .filter((g) => (groups.get(g)?.length ?? 0) > 0)
    .map((g) => {
      const keys = (groups.get(g) ?? []).sort((a, b) => a.localeCompare(b));
      const lines = keys.map((k) => `  ${formatLine(k, env[k] ?? "")}`);
      return `${g}:\n${lines.join("\n")}`;
    });

  if (sections.length === 0) return "[REI] No REI environment variables are set.";
  return `[REI] Environment variables:\n\n${sections.join("\n\n")}`;
}
