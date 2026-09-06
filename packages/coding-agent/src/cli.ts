#!/usr/bin/env node
import { prepareAuthStorage } from "./cli/auth-storage-prepare.ts";
/**
 * CLI entry point for the refactored coding agent.
 * Uses main.ts with AgentSession and new mode modules.
 *
 * Test with: npx tsx src/cli-new.ts [args...]
 */
import { APP_NAME } from "./config.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { main } from "./main.ts";
import { runRpcMode } from "./modes/rpc/rpc-mode.ts";
import { createWorkerRpcRuntime, parseWorkerRpcArgs, WORKER_RPC_OPTIONS } from "./worker-rpc.ts";

process.title = APP_NAME;
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = APP_NAME;
process.emitWarning = (() => {}) as typeof process.emitWarning;

// Configure undici's global dispatcher before provider SDKs issue requests.
// Runtime settings are applied once SettingsManager has loaded global/project settings.
configureHttpDispatcher();

const args = process.argv.slice(2);
if (
	(args.length === 1 || (args.length === 3 && args[1] === "--deny-project")) &&
	args[0] === "--auth-storage-prepare"
) {
	prepareAuthStorage(args[2]);
} else if (args[0] === "--worker-rpc") {
	void createWorkerRpcRuntime({ ...parseWorkerRpcArgs(args.slice(1)), cwd: process.cwd() })
		.then((runtime) => runRpcMode(runtime, WORKER_RPC_OPTIONS))
		.catch((error: unknown) => {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		});
} else {
	main(args);
}
