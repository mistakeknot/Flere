import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { RpcAuthController } from "../src/modes/rpc/rpc-auth.ts";

const controllers: RpcAuthController[] = [];
afterEach(() => {
	for (const controller of controllers.splice(0)) controller.dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function setup() {
	const credentials = AuthStorage.inMemory();
	const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
	const provider = runtime.getProvider("openai-codex")!;
	runtime.registerNativeProvider({
		...provider,
		auth: {
			oauth: {
				...provider.auth.oauth!,
				login: async (interaction) => {
					interaction.notify({ type: "auth_url", url: "https://example.test/?state=private-code" });
					const access = await interaction.prompt({ type: "secret", message: "Enter credential" });
					return { type: "oauth", access, refresh: "private-refresh", expires: Date.now() + 3600000 };
				},
			},
		},
	});
	let selected: Model<Api> | undefined;
	const controller = new RpcAuthController(
		runtime,
		() => selected,
		async (model) => {
			selected = model;
		},
		() => {},
	);
	controllers.push(controller);
	await controller.handle({ type: "get_providers" });
	return { controller, runtime, credentials, selected: () => selected };
}

describe("RPC provider authentication", () => {
	it("keeps a valid selected model with existing credentials and logs out through the shared store", async () => {
		const { controller, credentials, runtime, selected } = await setup();
		await credentials.modify("openai-codex", async () => ({
			type: "oauth",
			access: "existing",
			refresh: "refresh",
			expires: Date.now() + 3600000,
		}));
		await controller.handle({ type: "get_providers" });
		expect(controller.snapshot().providers.find((p) => p.id === "openai-codex")?.configured).toBe(true);
		const chosen = runtime.getModels("openai-codex").find((m) => m.id !== "gpt-5.5")!;
		let current = chosen;
		const retained = new RpcAuthController(
			runtime,
			() => current,
			async (m) => {
				current = m;
			},
			() => {},
		);
		controllers.push(retained);
		await retained.handle({
			type: "auth_login",
			runtimeId: retained.runtimeId,
			provider: "openai-codex",
			authType: "oauth",
		});
		await expect.poll(() => retained.snapshot().operation?.prompt).toBeDefined();
		const op = retained.snapshot().operation!;
		await retained.handle({
			type: "auth_response",
			runtimeId: retained.runtimeId,
			operationId: op.id,
			promptId: op.prompt!.id,
			value: "updated",
		});
		await expect.poll(() => retained.snapshot().operation?.status).toBe("connected");
		expect(current).toBe(chosen);
		expect(selected()).toBeUndefined();
		await retained.handle({ type: "auth_logout", runtimeId: retained.runtimeId, provider: "openai-codex" });
		expect(await credentials.read("openai-codex")).toBeUndefined();
	});
	it("expires operations and ignores callbacks and responses after expiry", async () => {
		const { controller } = await setup();
		vi.useFakeTimers();
		await controller.handle({
			type: "auth_login",
			runtimeId: controller.runtimeId,
			provider: "openai-codex",
			authType: "oauth",
		});
		await vi.advanceTimersByTimeAsync(0);
		const op = controller.snapshot().operation!;
		expect(op.prompt).toBeDefined();
		await vi.advanceTimersByTimeAsync(600001);
		expect(controller.snapshot().operation?.status).toBe("expired");
		await expect(
			controller.handle({
				type: "auth_response",
				runtimeId: controller.runtimeId,
				operationId: op.id,
				promptId: op.prompt!.id,
				value: "late",
			}),
		).rejects.toThrow("stale");
		expect(JSON.stringify(controller.snapshot())).not.toContain("private-code");
	});
	it("reports a storage failure separately without returning a provider exception", async () => {
		const { controller, runtime } = await setup();
		vi.spyOn(runtime, "login").mockRejectedValue(
			new Error("Credential store modify failed for openai-codex: PRIVATE-SECRET"),
		);
		await controller.handle({
			type: "auth_login",
			runtimeId: controller.runtimeId,
			provider: "openai-codex",
			authType: "oauth",
		});
		await expect.poll(() => controller.snapshot().operation?.status).toBe("failed");
		expect(controller.snapshot().operation?.errorCode).toBe("storage_error");
		expect(JSON.stringify(controller.snapshot())).not.toContain("PRIVATE-SECRET");
	});
	it("discovers Pi OAuth, key and ambient methods without credentials", async () => {
		const { controller } = await setup();
		const state = controller.snapshot();
		expect(state.providers.find((p) => p.id === "openai-codex")?.methods).toContainEqual(
			expect.objectContaining({ type: "oauth", interactive: true }),
		);
		expect(state.providers.find((p) => p.id === "anthropic")?.methods.map((m) => m.type)).toEqual([
			"oauth",
			"api_key",
		]);
		expect(state.providers.find((p) => p.id === "amazon-bedrock")?.methods).toContainEqual(
			expect.objectContaining({ type: "api_key" }),
		);
		expect(JSON.stringify(state)).not.toContain("private-refresh");
	});
	it("connects through the shared store, selects Pi default and erases transient instructions", async () => {
		const { controller, credentials, selected } = await setup();
		await controller.handle({
			type: "auth_login",
			runtimeId: controller.runtimeId,
			provider: "openai-codex",
			authType: "oauth",
		});
		await expect.poll(() => controller.snapshot().operation?.prompt).toBeDefined();
		const op = controller.snapshot().operation!;
		await controller.handle({
			type: "auth_response",
			runtimeId: controller.runtimeId,
			operationId: op.id,
			promptId: op.prompt!.id,
			value: "private-access",
		});
		await expect.poll(() => controller.snapshot().operation?.status).toBe("connected");
		expect((await credentials.read("openai-codex"))?.type).toBe("oauth");
		expect(selected()?.provider).toBe("openai-codex");
		expect(JSON.stringify(controller.snapshot())).not.toMatch(/private-access|private-code|private-refresh/);
	});
	it("reconnects to the same pending prompt and rejects wrong runtime, stale and cancelled responses", async () => {
		const { controller } = await setup();
		await controller.handle({
			type: "auth_login",
			runtimeId: controller.runtimeId,
			provider: "openai-codex",
			authType: "oauth",
		});
		await expect.poll(() => controller.snapshot().operation?.prompt).toBeDefined();
		const op = controller.snapshot().operation!;
		expect((await controller.handle({ type: "get_auth_status" })).operation?.prompt?.id).toBe(op.prompt!.id);
		const response = {
			type: "auth_response" as const,
			runtimeId: "old",
			operationId: op.id,
			promptId: op.prompt!.id,
			value: "secret",
		};
		await expect(controller.handle(response)).rejects.toThrow("stale");
		await controller.handle({ type: "auth_cancel", runtimeId: controller.runtimeId, operationId: op.id });
		await expect(controller.handle({ ...response, runtimeId: controller.runtimeId })).rejects.toThrow("stale");
		expect(controller.snapshot().operation?.prompt).toBeUndefined();
		expect(controller.snapshot().operation?.events).toEqual([]);
	});
	it("returns snapshots that cannot mutate a pending operation", async () => {
		const { controller } = await setup();
		await controller.handle({
			type: "auth_login",
			runtimeId: controller.runtimeId,
			provider: "openai-codex",
			authType: "oauth",
		});
		await expect.poll(() => controller.snapshot().operation?.prompt).toBeDefined();
		controller.snapshot().operation!.prompt!.id = "changed";
		expect(controller.snapshot().operation!.prompt!.id).not.toBe("changed");
	});
});
