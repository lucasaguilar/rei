import { describe, it, expect } from "vitest";
import { toApiMessage } from "./openai-tool-caller.js";

// Real incident (Unsloth Studio → llama-server with an mmproj loaded): the agent ran
// `curl …/props`, whose JSON carries the server's `media_marker`. Sent back as a tool result, the
// server read that string as an image slot with no image attached and answered every later request
// of the task with 400 "Failed to tokenize prompt".
const MARKER = "<__media_7MchYNAQOH77nPU70DGHokeHwDAy2qhT__>";

describe("llama.cpp media marker never reaches the wire", () => {
  it("neutralises the marker inside a tool result", () => {
    const wire = toApiMessage({
      role: "tool",
      content: `{"media_marker":"${MARKER}","endpoint_slots":true}`,
      tool_call_id: "c1",
      name: "run_command",
    });
    expect(wire.content).not.toContain(MARKER);
    expect(wire.content).toContain('"endpoint_slots":true');
  });

  it("neutralises it in user and assistant text too (pasted output, an echoed answer)", () => {
    for (const role of ["user", "assistant"] as const) {
      const wire = toApiMessage({ role, content: `props said ${MARKER} ok` });
      expect(wire.content).not.toContain(MARKER);
    }
  });

  it("leaves ordinary text byte-identical", () => {
    const content = "<__init__> and <media> and __media_ are not markers";
    expect(toApiMessage({ role: "user", content }).content).toBe(content);
  });
});
