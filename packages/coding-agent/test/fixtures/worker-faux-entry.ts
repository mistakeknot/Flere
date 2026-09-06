// Hermetic integration entry: real AgentSession/RPC/tools, scripted provider.
// This file is a test fixture and is never an installed worker entrypoint.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { runRpcMode } from "../../src/modes/rpc/rpc-mode.ts";
import { createWorkerRpcRuntime, parseWorkerRpcArgs, WORKER_RPC_OPTIONS } from "../../src/worker-rpc.ts";

const faux = registerFauxProvider({
	provider: "governed-fixture",
	api: "governed-fixture-api",
	models: [{ id: "fixture-model" }],
});
if (process.argv[2] === "--write-profile") {
	const profile = process.argv[3];
	const model = faux.getModel();
	writeFileSync(
		join(profile, "auth.json"),
		JSON.stringify({ [model.provider]: { type: "api_key", key: "fixture-literal-key" } }),
	);
	writeFileSync(
		join(profile, "models.json"),
		JSON.stringify({ providers: { [model.provider]: { api: model.api, baseUrl: model.baseUrl, models: [model] } } }),
	);
} else {
	const options = parseWorkerRpcArgs(process.argv.slice(3));
	const content = readFileSync(join(process.cwd(), "evidence.txt"), "utf8");
	faux.setResponses([
		fauxAssistantMessage(
			[fauxToolCall("read", { path: "evidence.txt" }), fauxToolCall("read", { path: "../secret.txt" })],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(`Verified ${content.trim()}; outside-root read was blocked.`),
	]);
	const runtime = await createWorkerRpcRuntime({ ...options, cwd: process.cwd() });
	await runRpcMode(runtime, WORKER_RPC_OPTIONS);
}
