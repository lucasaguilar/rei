/**
 * Who picks a sampling value nobody configured: the server, or REI.
 *
 * Splash and oMLX fill every field a request leaves out with the model's own published sampling
 * (Splash: the family's; oMLX: generation_config.json), so on them REI says nothing it was not told.
 * LM Studio, Ollama and the others keep REI's numbers: their server-side defaults are their own, not
 * the model's, and REI's mild temperature and penalties exist because greedy decoding looped there.
 *
 * Each provider declares its default; REI_SAMPLING_DEFAULTS=model|rei overrides it for all of them.
 * A configured value — the model's tuning in rei.config.json, then the env knob — is always sent.
 */
export function leavesSamplingToServer(providerDefault: boolean): boolean {
  const choice = process.env.REI_SAMPLING_DEFAULTS?.trim().toLowerCase();
  if (choice === "model") return true;
  if (choice === "rei") return false;
  return providerDefault;
}

/** A sampling knob the env sets, or undefined when it sets none (or an out-of-range value). */
export function configuredSampling(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : undefined;
}
