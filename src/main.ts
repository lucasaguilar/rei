import "./load-env.js"; // MUST be first: loads workspace .env with override (see load-env.ts)
import { initTelemetry } from "./telemetry/init.js";
import { runCli } from "./cli/run-cli.js";

await initTelemetry();

const args = process.argv.slice(2);
await runCli(args);

// Ensure clean exit — prevents dangling handles (MCP, chokidar watcher) from keeping Node alive.
// A failure already recorded in process.exitCode must survive: a literal 0 here overwrote it, so a
// one-shot that refused to run told the calling script it had succeeded.
process.exit(process.exitCode ?? 0);
