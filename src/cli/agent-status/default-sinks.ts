import { isVerboseOutput } from "../../config/output-verbosity.js";
import { createHerdrReporter, type HerdrResumeContext } from "../herdr/herdr-reporter.js";
import type { AgentStatusSink } from "./agent-status-sink.js";

/** The only list of CLI agent-status destinations. */
export function defaultAgentStatusSinks(ctx: HerdrResumeContext = {}): AgentStatusSink[] {
  return [
    createHerdrReporter({
      resumeContext: {
        ...ctx,
        launchCwd: ctx.launchCwd ?? process.cwd(),
        verbose: ctx.verbose ?? isVerboseOutput(),
      },
    }),
  ];
}
