import { isVerboseOutput } from "../../config/output-verbosity.js";
import { createHerdrReporter } from "../herdr/herdr-reporter.js";
import { createOrcaReporter } from "../orca/orca-reporter.js";
import type { AgentStatusContext, AgentStatusSink } from "./agent-status-sink.js";

/** The only list of CLI agent-status destinations. */
export function defaultAgentStatusSinks(ctx?: AgentStatusContext): AgentStatusSink[] {
  const resumeContext = ctx
    ? {
        ...ctx,
        launchCwd: ctx.launchCwd ?? process.cwd(),
        verbose: ctx.verbose ?? isVerboseOutput(),
      }
    : undefined;
  return [createHerdrReporter({ resumeContext }), createOrcaReporter()];
}
