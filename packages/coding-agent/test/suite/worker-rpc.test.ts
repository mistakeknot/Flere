import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { AgentSessionRuntime } from "../../src/core/agent-session-runtime.ts";
import { runRpcMode } from "../../src/modes/rpc/rpc-mode.ts";
import { createWorkerRpcRuntime, parseWorkerRpcArgs, WORKER_RPC_OPTIONS } from "../../src/worker-rpc.ts";
import { createHarness, type Harness } from "./harness.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
}));
vi.mock("../../src/core/output-guard.ts", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => rpcIo.outputLines.push(line),
}));
vi.mock("../../src/modes/rpc/jsonl.ts", () => ({
	attachJsonlLineReader: (_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {
			rpcIo.lineHandler = undefined;
		};
	},
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

let harness: Harness | undefined;
let runtime: AgentSessionRuntime | undefined;
let listenerCleanup: (() => void) | undefined;

async function fixture() {
	harness = await createHarness();
	const cwd = join(harness.tempDir, "project");
	const profileDir = join(harness.tempDir, "profile");
	const sessionDir = join(harness.tempDir, "session");
	mkdirSync(cwd);
	mkdirSync(profileDir);
	const model = harness.getModel();
	writeFileSync(
		join(profileDir, "auth.json"),
		JSON.stringify({ [model.provider]: { type: "api_key", key: "profile-key" } }),
	);
	writeFileSync(
		join(profileDir, "models.json"),
		JSON.stringify({
			providers: {
				[model.provider]: {
					api: model.api,
					baseUrl: model.baseUrl,
					models: [{ ...model, headers: undefined }],
				},
			},
		}),
	);
	return { cwd, profileDir, sessionDir, provider: model.provider, model: model.id, sessionId: randomUUID() };
}

function output(): Array<Record<string, unknown>> {
	return rpcIo.outputLines
		.flatMap((line) => line.trim().split("\n"))
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function startRpc(host: AgentSessionRuntime) {
	const events = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
	const previous = new Map(events.map((event) => [event, process.listeners(event)]));
	const previousEnd = process.stdin.listeners("end");
	listenerCleanup = () => {
		for (const event of events)
			for (const listener of process.listeners(event)) {
				if (!previous.get(event)?.includes(listener)) process.off(event, listener as (...args: unknown[]) => void);
			}
		for (const listener of process.stdin.listeners("end")) {
			if (!previousEnd.includes(listener)) process.stdin.off("end", listener as (...args: unknown[]) => void);
		}
	};
	void runRpcMode(host, WORKER_RPC_OPTIONS);
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
}

async function command(value: Record<string, unknown>) {
	rpcIo.lineHandler?.(JSON.stringify(value));
	await vi.waitFor(() => expect(output().some((item) => item.type === "response" && item.id === value.id)).toBe(true));
	return output().find((item) => item.type === "response" && item.id === value.id)!;
}

afterEach(async () => {
	listenerCleanup?.();
	listenerCleanup = undefined;
	await runtime?.dispose();
	runtime = undefined;
	harness?.cleanup();
	harness = undefined;
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("fixed worker RPC", () => {
	test("rejects malformed command shapes without losing the session", async () => {
		runtime = await createWorkerRpcRuntime(await fixture());
		await startRpc(runtime);
		for (const malformed of [null, [], 1, "prompt", {}, { type: 1 }, { type: "get_state", id: 12 }]) {
			const before = output().length;
			rpcIo.lineHandler?.(JSON.stringify(malformed));
			await vi.waitFor(() => expect(output().length).toBeGreaterThan(before));
			expect(output().at(-1)).toMatchObject({ success: false, command: "parse" });
		}
		expect(await command({ id: "still-alive", type: "get_state" })).toMatchObject({ success: true });
	});
	test("requires all identity/profile arguments and rejects duplicate or unknown flags", () => {
		const args = [
			"--provider",
			"p",
			"--model",
			"m/x",
			"--profile-dir",
			"/profile",
			"--session-id",
			randomUUID(),
			"--session-dir",
			"/session",
		];
		expect(parseWorkerRpcArgs(args)).toMatchObject({
			provider: "p",
			model: "m/x",
			profileDir: "/profile",
			sessionDir: "/session",
		});
		expect(() => parseWorkerRpcArgs([])).toThrow(/required/);
		expect(() => parseWorkerRpcArgs([...args, "--provider", "other"])).toThrow(/Duplicate/);
		expect(() => parseWorkerRpcArgs([...args, "--tools", "bash"])).toThrow(/Unknown/);
		expect(() => parseWorkerRpcArgs(args.map((arg) => (arg === "/profile" ? "relative" : arg)))).toThrow(/absolute/);
		expect(() => parseWorkerRpcArgs(args.map((arg) => (arg === args[7] ? "not-a-uuid" : arg)))).toThrow(
			/session.*UUID/i,
		);
	});

	test("creates a fresh actual SDK session without loading or mutating project/ambient resources", async () => {
		const options = await fixture();
		const piDir = join(options.cwd, ".pi");
		mkdirSync(join(piDir, "commands"), { recursive: true });
		mkdirSync(join(piDir, "extensions"));
		const marker = join(options.cwd, "extension-ran");
		writeFileSync(
			join(piDir, "extensions", "ambient.ts"),
			`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran"); export default () => {};`,
		);
		writeFileSync(
			join(piDir, "settings.json"),
			JSON.stringify({
				defaultTools: ["bash"],
				compaction: { enabled: true },
				retry: { enabled: true },
				packages: ["npm:must-not-install"],
			}),
		);
		writeFileSync(join(options.cwd, "AGENTS.md"), "AMBIENT_CONTEXT_MUST_NOT_LOAD");
		writeFileSync(join(options.profileDir, "settings.json"), "invalid settings must never be parsed");
		vi.stubEnv("FLERE_CODING_AGENT_DIR", piDir);
		const before = readdirSync(piDir);
		runtime = await createWorkerRpcRuntime(options);
		expect(runtime.session.sessionId).toBe(options.sessionId);
		expect(runtime.session.getActiveToolNames().sort()).toEqual(["find", "grep", "ls", "read"]);
		expect(runtime.services.settingsManager.getRetryEnabled()).toBe(false);
		expect(runtime.services.settingsManager.getProviderRetrySettings().maxRetries).toBe(0);
		expect(runtime.services.settingsManager.getCompactionEnabled()).toBe(false);
		expect(runtime.services.resourceLoader.getExtensions().extensions).toEqual([]);
		expect(runtime.services.resourceLoader.getAgentsFiles().agentsFiles).toEqual([]);
		expect(runtime.session.agent.state.systemPrompt).not.toContain("AMBIENT_CONTEXT_MUST_NOT_LOAD");
		expect(readdirSync(piDir)).toEqual(before);
		expect(existsSync(marker)).toBe(false);
		expect(existsSync(join(options.profileDir, "models-store.json"))).toBe(false);
		await expect(createWorkerRpcRuntime(options)).rejects.toThrow(/fresh|empty|already/i);
	});

	test("requires literal profile credentials and an exact profile model before creating artifacts", async () => {
		const options = await fixture();
		vi.stubEnv("OPENAI_API_KEY", "ambient-must-not-be-used");
		for (const credential of [
			undefined,
			{ type: "oauth", access: "token", refresh: "token", expires: Date.now() + 1e8 },
			{ type: "api_key", key: "$OPENAI_API_KEY" },
			{ type: "api_key", key: "!touch should-not-execute" },
		]) {
			writeFileSync(join(options.profileDir, "auth.json"), JSON.stringify({ [options.provider]: credential }));
			await expect(createWorkerRpcRuntime(options)).rejects.toThrow(/literal.*api.key|api.key.*literal/i);
			expect(existsSync(options.sessionDir)).toBe(false);
		}
		writeFileSync(
			join(options.profileDir, "auth.json"),
			JSON.stringify({ [options.provider]: { type: "api_key", key: "profile-key" } }),
		);
		await expect(createWorkerRpcRuntime({ ...options, model: "unlisted" })).rejects.toThrow(/explicit|listed|model/i);
		expect(existsSync(options.sessionDir)).toBe(false);
	});

	test("reports capabilities, rejects mutation commands and extra prompt inputs, and allows only one prompt", async () => {
		const options = await fixture();
		runtime = await createWorkerRpcRuntime(options);
		await startRpc(runtime);
		const state = await command({ id: "state", type: "get_state" });
		expect(state).toMatchObject({
			success: true,
			data: {
				sessionId: options.sessionId,
				worker: {
					profile: "read-only-v1",
					activeTools: ["read", "grep", "find", "ls"],
					singlePrompt: true,
					autoRetryEnabled: false,
					providerMaxRetries: 0,
					sandboxEffective: "tool-policy-read-only",
				},
			},
		});
		for (const type of [
			"bash",
			"set_model",
			"new_session",
			"switch_session",
			"export_html",
			"steer",
			"follow_up",
			"compact",
			"extension_ui_response",
		]) {
			expect(await command({ id: type, type })).toMatchObject({ success: false, errorCode: "worker_policy" });
		}
		expect(await command({ id: "retry", type: "set_auto_retry", enabled: true })).toMatchObject({
			success: false,
			errorCode: "worker_policy",
		});
		expect(await command({ id: "compaction", type: "set_auto_compaction", enabled: true })).toMatchObject({
			success: false,
			errorCode: "worker_policy",
		});
		expect(await command({ id: "no-retry", type: "set_auto_retry", enabled: false })).toMatchObject({
			success: true,
		});
		expect(await command({ id: "no-compaction", type: "set_auto_compaction", enabled: false })).toMatchObject({
			success: true,
		});
		expect(await command({ id: "images", type: "prompt", message: "x", images: [] })).toMatchObject({
			success: false,
			errorCode: "worker_policy",
		});
		harness!.setResponses([fauxAssistantMessage("done")]);
		expect(await command({ id: "prompt", type: "prompt", message: "inspect" })).toMatchObject({ success: true });
		expect(await command({ id: "repeat", type: "prompt", message: "again" })).toMatchObject({
			success: false,
			errorCode: "prompt_already_submitted",
		});
		await runtime.session.waitForIdle();
		expect(harness!.faux.state.callCount).toBe(1);
		expect(await command({ id: "commands", type: "get_commands" })).toMatchObject({ data: { commands: [] } });
	});

	test("executes read through the real faux model, blocks write/edit/bash, and persists native terminal results", async () => {
		const options = await fixture();
		const target = join(options.cwd, "evidence.txt");
		writeFileSync(target, "original");
		runtime = await createWorkerRpcRuntime(options);
		await startRpc(runtime);
		harness!.setResponses([
			(context, streamOptions) => {
				expect(context.tools?.map((tool) => tool.name).sort()).toEqual(["find", "grep", "ls", "read"]);
				expect(streamOptions?.apiKey).toBe("profile-key");
				expect(streamOptions?.maxRetries).toBe(0);
				return fauxAssistantMessage(
					[
						fauxToolCall("read", { path: "evidence.txt" }),
						fauxToolCall("write", { path: "evidence.txt", content: "bad" }),
						fauxToolCall("edit", { path: "evidence.txt", oldText: "original", newText: "bad" }),
						fauxToolCall("bash", { command: "touch forbidden" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Reviewed evidence."),
		]);
		await command({ id: "prompt", type: "prompt", message: "inspect evidence" });
		await vi.waitFor(() => expect(output().some((item) => item.type === "agent_settled")).toBe(true));
		expect(readFileSync(target, "utf8")).toBe("original");
		expect(existsSync(join(options.cwd, "forbidden"))).toBe(false);
		const results = runtime.session.messages.filter((message) => message.role === "toolResult");
		expect(results.map((result) => ({ name: result.toolName, isError: result.isError }))).toEqual([
			{ name: "read", isError: false },
			{ name: "write", isError: true },
			{ name: "edit", isError: true },
			{ name: "bash", isError: true },
		]);
		expect(await command({ id: "entries", type: "get_entries" })).toMatchObject({
			success: true,
			data: {
				leafId: expect.any(String),
				entries: expect.arrayContaining([
					expect.objectContaining({ message: expect.objectContaining({ role: "assistant", stopReason: "stop" }) }),
				]),
			},
		});
		expect(readFileSync(runtime.session.sessionFile!, "utf8")).toContain("Reviewed evidence.");
	});

	test("retains model failure as an error result with no automatic retry", async () => {
		const options = await fixture();
		runtime = await createWorkerRpcRuntime(options);
		await startRpc(runtime);
		harness!.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" }),
			fauxAssistantMessage("must not retry"),
		]);
		await command({ id: "prompt", type: "prompt", message: "inspect" });
		await vi.waitFor(() => expect(output().some((item) => item.type === "agent_settled")).toBe(true));
		expect(harness!.faux.state.callCount).toBe(1);
		expect(runtime.session.messages).toContainEqual(
			expect.objectContaining({ role: "assistant", stopReason: "error", errorMessage: "overloaded_error" }),
		);
		expect(output().some((item) => item.type === "auto_retry_start")).toBe(false);
	});
});
