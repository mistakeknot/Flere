import { randomUUID } from "node:crypto";
import type { Api, AuthEvent, AuthPrompt, AuthType, KnownProvider, Model } from "@earendil-works/pi-ai";
import { defaultModelPerProvider } from "../../core/model-resolver.ts";
import { CredentialSynchronizationError, type ModelRuntime } from "../../core/model-runtime.ts";

export type RpcAuthCommand =
	| { id?: string; type: "get_providers" | "get_auth_status" }
	| { id?: string; type: "auth_login"; runtimeId: string; provider: string; authType: AuthType }
	| { id?: string; type: "auth_response"; runtimeId: string; operationId: string; promptId: string; value: string }
	| { id?: string; type: "auth_cancel"; runtimeId: string; operationId: string }
	| { id?: string; type: "auth_logout"; runtimeId: string; provider: string };

export interface RpcAuthState {
	runtimeId: string;
	providers: {
		id: string;
		name: string;
		configured: boolean;
		source?: string;
		methods: { type: AuthType; name: string; interactive: boolean }[];
	}[];
	models: { provider: string; id: string; name: string }[];
	model?: { provider: string; id: string };
	operation?: {
		id: string;
		provider: string;
		status: "pending" | "connected" | "cancelled" | "expired" | "failed";
		expiresAt: number;
		events: AuthEvent[];
		errorCode?: string;
		prompt?: {
			id: string;
			type: AuthPrompt["type"];
			message: string;
			placeholder?: string;
			options?: readonly { id: string; label: string; description?: string }[];
		};
	};
}

export function isAuthCommand(type: string): boolean {
	return ["get_providers", "get_auth_status", "auth_login", "auth_response", "auth_cancel", "auth_logout"].includes(
		type,
	);
}

// Never serialize provider exceptions: they can contain tokens, callback URLs or response bodies.
export function authErrorCode(error: unknown): string {
	if (error instanceof CredentialSynchronizationError) return "catalog_error";
	if (
		error instanceof Error &&
		(/Credential store (read|modify|delete) failed/.test(error.message) ||
			["EACCES", "EPERM", "ENOSPC", "EROFS", "ELOCKED", "ENOENT"].includes(
				String((error as NodeJS.ErrnoException).code),
			) ||
			error instanceof SyntaxError)
	)
		return "storage_error";
	return "auth_failed";
}

/** Transient control-plane state. No auth interaction is a session message or extension UI request. */
export class RpcAuthController {
	readonly runtimeId = randomUUID();
	private runtime: ModelRuntime;
	private currentModel: () => Model<Api> | undefined;
	private selectModel: (model: Model<Api>) => Promise<void>;
	private emit: (event: { type: "auth_state"; data: RpcAuthState }) => void;
	private state: RpcAuthState;
	private abort?: AbortController;
	private timer?: ReturnType<typeof setTimeout>;
	private pending?: { id: string; resolve: (value: string) => void };
	private disposed = false;

	constructor(
		runtime: ModelRuntime,
		currentModel: () => Model<Api> | undefined,
		selectModel: (model: Model<Api>) => Promise<void>,
		emit: (event: { type: "auth_state"; data: RpcAuthState }) => void,
	) {
		this.runtime = runtime;
		this.currentModel = currentModel;
		this.selectModel = selectModel;
		this.emit = emit;
		this.state = { runtimeId: this.runtimeId, providers: [], models: [] };
	}

	snapshot(): RpcAuthState {
		return structuredClone(this.state);
	}

	private publish(): void {
		this.emit({ type: "auth_state", data: this.snapshot() });
	}

	private async catalog(): Promise<void> {
		const signal = AbortSignal.timeout(15_000);
		// Supplying a signal makes the shared best-effort store surface read failures.
		await this.runtime.listCredentials({ signal });
		const models = await this.runtime.getAvailable(undefined, { signal });
		this.state.providers = this.runtime.getProviders().map((provider) => {
			const status = this.runtime.getProviderAuthStatus(provider.id);
			return {
				id: provider.id,
				name: provider.name,
				configured: status.configured,
				source: status.source,
				methods: [
					...(provider.auth.oauth
						? [{ type: "oauth" as const, name: provider.auth.oauth.name, interactive: true }]
						: []),
					...(provider.auth.apiKey
						? [
								{
									type: "api_key" as const,
									name: provider.auth.apiKey.name,
									interactive: !!provider.auth.apiKey.login,
								},
							]
						: []),
				],
			};
		});
		this.state.models = models.map(({ provider, id, name }) => ({ provider, id, name }));
		const model = this.currentModel();
		this.state.model = model ? { provider: model.provider, id: model.id } : undefined;
	}

	private finish(status: "connected" | "cancelled" | "expired" | "failed", errorCode?: string): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.pending = undefined;
		if (this.state.operation) {
			this.state.operation.status = status;
			this.state.operation.prompt = undefined;
			this.state.operation.events = [];
			this.state.operation.errorCode = errorCode;
		}
		this.publish();
	}

	private prompt(prompt: AuthPrompt, signal: AbortSignal): Promise<string> {
		const effective = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
		effective.throwIfAborted();
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const cleanup = () => {
				effective.removeEventListener("abort", onAbort);
				if (this.pending?.id === id) this.pending = undefined;
				if (this.state.operation?.prompt?.id === id) this.state.operation.prompt = undefined;
				this.publish();
			};
			const onAbort = () => {
				cleanup();
				reject(new Error("Authentication prompt cancelled"));
			};
			effective.addEventListener("abort", onAbort, { once: true });
			this.pending = {
				id,
				resolve: (value) => {
					cleanup();
					resolve(value);
				},
			};
			if (this.state.operation) {
				const { signal: _signal, ...display } = prompt;
				this.state.operation.prompt = { ...display, id };
			}
			this.publish();
		});
	}

	private async login(provider: string, authType: AuthType, operationId: string, signal: AbortSignal): Promise<void> {
		try {
			await this.runtime.login(provider, authType, {
				signal,
				prompt: (prompt) => this.prompt(prompt, signal),
				notify: (event) => {
					if (signal.aborted || this.state.operation?.id !== operationId) return;
					this.state.operation.events = [
						...this.state.operation.events.filter((old) => old.type !== event.type),
						event,
					];
					this.publish();
				},
			});
			signal.throwIfAborted();
			await this.catalog();
			signal.throwIfAborted();
			const models = this.runtime.getAvailableSnapshot();
			const current = this.currentModel();
			if (!current || !models.some((m) => m.provider === current.provider && m.id === current.id)) {
				const candidates = models.filter((m) => m.provider === provider);
				const selected =
					candidates.find((m) => m.id === defaultModelPerProvider[provider as KnownProvider]) ?? candidates[0];
				if (selected) await this.selectModel(selected);
			}
			signal.throwIfAborted();
			const model = this.currentModel();
			this.state.model = model ? { provider: model.provider, id: model.id } : undefined;
			this.finish("connected");
		} catch (error) {
			if (this.state.operation?.id === operationId && !signal.aborted) this.finish("failed", authErrorCode(error));
		}
	}

	async handle(command: RpcAuthCommand): Promise<RpcAuthState> {
		if (this.disposed) throw new Error("Authentication runtime is stale");
		if (command.type === "get_providers") {
			await this.runtime.refresh({ allowNetwork: false, signal: AbortSignal.timeout(15_000) });
			await this.catalog();
			return this.snapshot();
		}
		if (command.type === "get_auth_status") return this.snapshot();
		if (!("runtimeId" in command) || command.runtimeId !== this.runtimeId)
			throw new Error("Authentication response is stale");
		if (command.type === "auth_response" || command.type === "auth_cancel") {
			const op = this.state.operation;
			if (!op || op.id !== command.operationId || op.status !== "pending" || op.expiresAt <= Date.now())
				throw new Error("Authentication response is stale");
			if (command.type === "auth_cancel") {
				this.abort?.abort();
				this.finish("cancelled");
			} else {
				if (
					!this.pending ||
					this.pending.id !== command.promptId ||
					typeof command.value !== "string" ||
					command.value.length > 16384
				)
					throw new Error("Authentication response is stale or invalid");
				const options = op.prompt?.options;
				if (options && !options.some((option) => option.id === command.value))
					throw new Error("Invalid authentication option");
				this.pending.resolve(command.value);
			}
			return this.snapshot();
		}
		if (this.state.operation?.status === "pending") throw new Error("Authentication already pending");
		const provider = this.runtime.getProvider(command.provider);
		if (!provider) throw new Error("Unknown provider");
		if (command.type === "auth_logout") {
			await this.runtime.logout(command.provider, { signal: AbortSignal.timeout(30_000) });
			await this.catalog();
			return this.snapshot();
		}
		const method =
			command.authType === "oauth"
				? provider.auth.oauth
				: command.authType === "api_key"
					? provider.auth.apiKey
					: undefined;
		if (!method?.login) throw new Error("Provider has no interactive login for this method");
		const id = randomUUID();
		this.abort = new AbortController();
		this.state.operation = {
			id,
			provider: command.provider,
			status: "pending",
			expiresAt: Date.now() + 600_000,
			events: [],
		};
		this.timer = setTimeout(() => {
			this.abort?.abort();
			this.finish("expired");
		}, 600_000);
		this.timer.unref();
		void this.login(command.provider, command.authType, id, this.abort.signal);
		return this.snapshot();
	}

	dispose(): void {
		this.disposed = true;
		this.abort?.abort();
		if (this.timer) clearTimeout(this.timer);
		this.state.operation = undefined;
		this.pending = undefined;
	}
}
