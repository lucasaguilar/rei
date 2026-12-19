import { describe, expect, it } from "vitest";
import { parseCliArgs } from "./run-cli.js";

describe("parseCliArgs: flags for unattended runs", () => {
  it("reads --role in both spellings, without leaking it into the prompt", () => {
    for (const flag of [["--role", "auditor"], ["--role=auditor"]]) {
      const parsed = parseCliArgs(["plan", ...flag, "review this"]);
      expect(parsed.role).toBe("auditor");
      expect(parsed.commandArgs).toEqual(["review this"]);
    }
  });

  it("keeps --no-input, which is the launcher's, out of the prompt", () => {
    expect(parseCliArgs(["ask", "--no-input", "hi"]).commandArgs).toEqual(["hi"]);
  });
});
