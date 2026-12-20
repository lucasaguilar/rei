import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../tools/search-tool.js", () => ({
  searchWeb: vi.fn(async () => "RESULT-BODY"),
}));
vi.mock("../../tools/weather-tool.js", () => ({
  getWeather: vi.fn(async () => ({ temp: 18 })),
  formatWeatherOutput: vi.fn(() => "18°C clear"),
}));

import { setupToolSelection, surfaceToolNames } from "./tool-selection.js";
import { handleWebSearch, handleWeather } from "./builtin-handlers.js";
import { searchWeb } from "../../tools/search-tool.js";
import { getWeather } from "../../tools/weather-tool.js";
import type { ModelProvider } from "../../providers/model-provider.js";

/**
 * REI_WEB_TOOLS=false keeps the turn off the internet. On SWE-bench the agent searched the web for
 * the task's upstream fix ("swe-bench django__django-11848 gold patch") and the score measured
 * copying. Hiding the tools is not enough: a model can call a tool it remembers by name, so the
 * handlers refuse too.
 */
const fakeLogger = new Proxy({}, { get: () => vi.fn() }) as never;
const statusCtx = { logger: fakeLogger, emitStatus: () => {} };
const base = {
  messagesForModel: [{ role: "user" as const, content: "hi" }],
  workspacePath: "/tmp/rei-web-tools-off-nonexistent",
  logger: fakeLogger,
};

afterEach(() => {
  delete process.env.REI_WEB_TOOLS;
  vi.clearAllMocks();
});

describe("REI_WEB_TOOLS=false", () => {
  it("leaves web_search and weather out of the turn's tools", () => {
    process.env.REI_WEB_TOOLS = "false";
    const names = setupToolSelection(base).buildTools().map((t) => t.function.name);
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("weather");
    expect(names).toContain("run_command");
  });

  it("leaves them out of the surface a persona narrows against", () => {
    process.env.REI_WEB_TOOLS = "false";
    const names = surfaceToolNames("agent");
    expect(names).not.toContain("web_search");
    expect(names).not.toContain("weather");
  });

  it("refuses a web_search the model calls anyway, without searching", async () => {
    process.env.REI_WEB_TOOLS = "false";
    const out = await handleWebSearch("gold patch", { ...statusCtx, provider: {} as ModelProvider });
    expect(searchWeb).not.toHaveBeenCalled();
    expect(out).toContain("REI_WEB_TOOLS=false");
  });

  it("refuses a weather call the model makes anyway, without looking it up", async () => {
    process.env.REI_WEB_TOOLS = "false";
    const out = await handleWeather("Buenos Aires", statusCtx);
    expect(getWeather).not.toHaveBeenCalled();
    expect(out).toContain("REI_WEB_TOOLS=false");
  });

  it("keeps both tools by default", () => {
    const names = setupToolSelection(base).buildTools().map((t) => t.function.name);
    expect(names).toContain("web_search");
    expect(names).toContain("weather");
  });
});
