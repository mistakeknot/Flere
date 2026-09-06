import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

const tempDirs: string[] = [];
const clients: RpcClient[] = [];

async function startClient(): Promise<RpcClient> {
	const dir = mkdtempSync(join(tmpdir(), "flere-rpc-responses-"));
	tempDirs.push(dir);
	const cliPath = join(dir, "child.mjs");
	writeFileSync(
		cliPath,
		`
import { createInterface } from "node:readline";
let lateAcknowledgement;
createInterface({ input: process.stdin }).on("line", (line) => {
	const command = JSON.parse(line);
	if (command.message === "silent") return;
	if (command.message === "late") {
		lateAcknowledgement = { type: "response", id: command.id, command: command.type, success: true };
		return;
	}
	if (lateAcknowledgement) {
		process.stdout.write(JSON.stringify(lateAcknowledgement) + "\\n");
		lateAcknowledgement = undefined;
	}
	const success = command.type === "prompt" && command.message === "settle";
	process.stdout.write(JSON.stringify({
		type: "response", id: command.id, command: command.type,
		success, ...(success ? {} : { error: "rejected " + command.type }),
	}) + "\\n");
	if (success) {
		process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
	}
});
`,
	);
	const client = new RpcClient({ cliPath });
	clients.push(client);
	await client.start();
	return client;
}

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(clients.splice(0).map((client) => client.stop()));
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

const commands: Array<{ command: string; run: (client: RpcClient) => Promise<unknown> }> = [
	{ command: "prompt", run: (client) => client.prompt("reject") },
	{ command: "steer", run: (client) => client.steer("reject") },
	{ command: "follow_up", run: (client) => client.followUp("reject") },
	{ command: "abort", run: (client) => client.abort() },
	{ command: "set_thinking_level", run: (client) => client.setThinkingLevel("high") },
	{ command: "set_steering_mode", run: (client) => client.setSteeringMode("all") },
	{ command: "set_follow_up_mode", run: (client) => client.setFollowUpMode("all") },
	{ command: "set_auto_compaction", run: (client) => client.setAutoCompaction(false) },
	{ command: "set_auto_retry", run: (client) => client.setAutoRetry(false) },
	{ command: "abort_retry", run: (client) => client.abortRetry() },
	{ command: "abort_bash", run: (client) => client.abortBash() },
	{ command: "set_session_name", run: (client) => client.setSessionName("test") },
	{ command: "get_state", run: (client) => client.getState() },
];

describe("RpcClient response failures", () => {
	test.each(commands)("rejects a failed $command response", async ({ command, run }) => {
		const client = await startClient();
		await expect(run(client)).rejects.toThrow(`rejected ${command}`);
	});

	test("promptAndWait rejects the acknowledgement and cleans up its event collector", async () => {
		const client = await startClient();
		await expect(client.promptAndWait("reject", undefined, 100)).rejects.toThrow("rejected prompt");
		await expect(client.promptAndWait("settle", undefined, 100)).resolves.toEqual([{ type: "agent_settled" }]);
		// Let the rejected prompt's collection deadline elapse to catch an orphaned rejection.
		await new Promise((resolve) => setTimeout(resolve, 150));
	});

	test("delivers settlement to concurrent waiters, collectors and persistent listeners", async () => {
		const client = await startClient();
		const observed: string[] = [];
		const waiting = Promise.all([client.waitForIdle(250), client.collectEvents(250), client.collectEvents(250)]);
		client.onEvent((event) => observed.push(event.type));
		await client.prompt("settle");
		await expect(waiting).resolves.toEqual([undefined, [{ type: "agent_settled" }], [{ type: "agent_settled" }]]);
		expect(observed).toEqual(["agent_settled"]);
	});

	test("cleans up the acknowledgement deadline when event collection times out first", async () => {
		const client = await startClient();
		vi.useFakeTimers();
		const result = expect(client.promptAndWait("silent", undefined, 20)).rejects.toThrow("Timeout collecting events");
		await vi.advanceTimersByTimeAsync(20);
		await result;
		expect(vi.getTimerCount()).toBe(0);
	});

	test("does not expose a late acknowledgement as an agent event after local cancellation", async () => {
		const client = await startClient();
		const observed: string[] = [];
		client.onEvent((event) => observed.push(event.type));
		vi.useFakeTimers();
		const result = expect(client.promptAndWait("late", undefined, 20)).rejects.toThrow("Timeout collecting events");
		await vi.advanceTimersByTimeAsync(20);
		await result;
		vi.useRealTimers();
		await expect(client.getState()).rejects.toThrow("rejected get_state");
		expect(observed).toEqual([]);
	});
});
