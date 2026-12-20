/**
 * Who picks a sampling value nobody configured: the server, or REI.
 *
 * Every server REI talks to fills a field the request leaves out with the model's own value:
 * Splash the family's sampling, oMLX generation_config.json, LM Studio the model.yaml, Ollama the
 * Modelfile, a cloud API its model's default. So by default REI says nothing it was not told.
 * REI_SAMPLING_DEFAULTS=rei brings back REI's own numbers — a mild temperature and 0.3 penalties
 * locally, a greedy 0 on the cloud chat path — for a model that loops on its published sampling.
 * A configured value — the model's tuning in rei.config.json, then the env knob — is always sent.
 */
export function leavesSamplingToServer(): boolean {
  return process.env.REI_SAMPLING_DEFAULTS?.trim().toLowerCase() !== "rei";
}

/** A sampling knob the env sets, or undefined when it sets none (or an out-of-range value). */
export function configuredSampling(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : undefined;
}

/** The cloud chat path's temperature field: none, or REI's old greedy 0 under REI_SAMPLING_DEFAULTS=rei. */
export function cloudChatTemperature(): { temperature?: number } {
  return leavesSamplingToServer() ? {} : { temperature: 0 };
}
