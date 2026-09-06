import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { VERSION } from "./config.ts";
import { AgentSessionRuntime } from "./core/agent-session-runtime.ts";
import { AuthStorage } from "./core/auth-storage.ts";
import { createExtensionRuntime } from "./core/extensions/loader.ts";
import { ModelRuntime } from "./core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "./core/models-store.ts";
import type { ResourceLoader } from "./core/resource-loader.ts";
import { createAgentSession } from "./core/sdk.ts";
import { SessionManager } from "./core/session-manager.ts";
import { SettingsManager } from "./core/settings-manager.ts";
import { createWorkerTools } from "./worker-tools.ts";

export interface WorkerRpcOptions {
	cwd: string;
	provider: string;
	model: string;
	profileDir: string;
	sessionId: string;
	sessionDir: string;
}

export const WORKER_RPC_OPTIONS = { worker: true } as const;

export function parseWorkerRpcArgs(args: string[]): Omit<WorkerRpcOptions, "cwd"> {
	const flags = new Map<string, string>();
	const names = ["provider", "model", "profile-dir", "session-id", "session-dir"];
	for (let i = 0; i < args.length; i += 2) {
		const name = args[i].replace(/^--/, "");
		if (!args[i].startsWith("--") || !names.includes(name)) throw new Error(`Unknown worker flag: ${args[i]}`);
		if (flags.has(name)) throw new Error(`Duplicate worker flag: ${args[i]}`);
		const value = args[i + 1];
		if (!value || value.startsWith("--")) throw new Error(`Value required: ${args[i]}`);
		flags.set(name, value);
	}
	for (const name of names) if (!flags.has(name)) throw new Error(`Worker --${name} is required`);
	for (const name of ["profile-dir", "session-dir"]) {
		if (!isAbsolute(flags.get(name)!)) throw new Error(`Worker --${name} must be absolute`);
	}
	const sessionId = flags.get("session-id")!;
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) {
		throw new Error("Worker session ID must be a UUID");
	}
	return {
		provider: flags.get("provider")!,
		model: flags.get("model")!,
		profileDir: flags.get("profile-dir")!,
		sessionDir: flags.get("session-dir")!,
		sessionId,
	};
}

export async function createWorkerRpcRuntime(options: WorkerRpcOptions): Promise<AgentSessionRuntime> {
	parseWorkerRpcArgs([
		"--provider",
		options.provider,
		"--model",
		options.model,
		"--profile-dir",
		options.profileDir,
		"--session-id",
		options.sessionId,
		"--session-dir",
		options.sessionDir,
	]);
	const cwd = realpathSync(options.cwd);
	const profileDir = realpathSync(options.profileDir);
	// Resolve the parent before reserving the fresh session directory. Credential
	// and native session files must be outside the root admitted to model tools.
	const sessionDir = join(realpathSync(resolve(options.sessionDir, "..")), options.sessionDir.split(sep).at(-1)!);
	for (const excluded of [profileDir, sessionDir]) {
		const rel = relative(cwd, excluded);
		if (!rel || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
			throw new Error("Worker profile and session directories must be outside the admitted root");
		}
	}
	const authText = readFileSync(join(profileDir, "auth.json"), "utf8");
	const auth = JSON.parse(authText) as Record<string, { type?: string; key?: unknown }>;
	const credential = auth[options.provider];
	if (
		credential?.type !== "api_key" ||
		typeof credential.key !== "string" ||
		!credential.key.trim() ||
		/^[!$]/.test(credential.key)
	) {
		throw new Error("Worker requires a literal API key in its explicit profile");
	}
	const modelsText = readFileSync(join(profileDir, "models.json"), "utf8");
	const config = JSON.parse(modelsText) as { providers?: Record<string, { models?: Array<{ id?: string }> }> };
	if (!config.providers?.[options.provider]?.models?.some((model) => model.id === options.model)) {
		throw new Error("Worker model must be explicitly listed in its profile");
	}
	// Model configuration can normally resolve shell/environment-backed values.
	// This fixed profile accepts literal configuration only, including headers.
	const rejectDynamic = (value: unknown): void => {
		if (typeof value === "string" && /^[!$]/.test(value))
			throw new Error("Worker profile must contain literal values");
		if (value && typeof value === "object") for (const child of Object.values(value)) rejectDynamic(child);
	};
	rejectDynamic(config);
	const modelRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({ [options.provider]: { type: "api_key", key: credential.key } }),
		modelsPath: join(profileDir, "models.json"),
		modelsStore: new InMemoryCodingAgentModelsStore(),
		allowModelNetwork: false,
	});
	const model = modelRuntime.getModel(options.provider, options.model);
	if (!model || modelRuntime.getError())
		throw new Error(`Invalid explicit worker model: ${modelRuntime.getError() ?? options.model}`);
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: false, provider: { maxRetries: 0 } },
		enableSkillCommands: false,
		enableInstallTelemetry: false,
		enableAnalytics: false,
	});
	const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
	const resourceLoader: ResourceLoader = {
		getExtensions: () => extensions,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () =>
			"Inspect only the admitted project using read, grep, find, and ls. These tools enforce application-level canonical-root restrictions; this is not an operating-system sandbox.",
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {
			throw new Error("Fixed worker cannot extend resources");
		},
		reload: async () => {},
	};
	// mkdir is the atomic freshness reservation. Reusing even an empty directory
	// could replay a prompt whose acknowledgement was lost.
	try {
		mkdirSync(sessionDir, { mode: 0o700 });
	} catch {
		throw new Error("Worker session directory must be fresh and not already exist");
	}
	const sessionManager = SessionManager.create(cwd, sessionDir, { id: options.sessionId });
	const services = { cwd, agentDir: profileDir, modelRuntime, settingsManager, resourceLoader, diagnostics: [] };
	const { session } = await createAgentSession({
		...services,
		sessionManager,
		model,
		tools: ["read", "grep", "find", "ls"],
		customTools: createWorkerTools(cwd),
	});
	const runtime = new AgentSessionRuntime(session, services, async () => {
		throw new Error("Fixed worker cannot replace its session");
	});
	workerIdentities.set(runtime, {
		profileDir,
		profileSha256: createHash("sha256").update(modelsText).digest("hex"),
		canonicalRoots: [cwd],
		executable: realpathSync(process.argv[1]),
		executableSha256: createHash("sha256").update(readFileSync(process.argv[1])).digest("hex"),
		runtimeVersion: VERSION,
		processExecutable: realpathSync(process.execPath),
		sessionDir,
	});
	return runtime;
}

export const workerIdentities = new WeakMap<
	AgentSessionRuntime,
	{
		profileDir: string;
		profileSha256: string;
		canonicalRoots: string[];
		executable: string;
		executableSha256: string;
		runtimeVersion: string;
		processExecutable: string;
		sessionDir: string;
	}
>();
