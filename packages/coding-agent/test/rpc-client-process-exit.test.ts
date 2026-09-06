import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { RpcClient } from "../src/modes/rpc/rpc-client.ts";

const tempDirs: string[] = [];
const clients: RpcClient[] = [];

function writeChildScript(contents: string): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-rpc-client-exit-"));
	tempDirs.push(dir);
	const path = join(dir, "child.mjs");
	writeFileSync(path, contents);
	return path;
}

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.stop()));
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("RpcClient child process failures", () => {
	test("rejects an in-flight request when the child process exits", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
process.stdin.once("data", () => {
	process.exit(43);
});
process.stdin.resume();
`),
		});
		clients.push(client);

		await client.start();

		await expect(client.getCommands()).rejects.toThrow(/Agent process exited \(code=43 signal=null\)/);
	});

	test("rejects idle waiters and event collectors with the child exit cause", async () => {
		const client = new RpcClient({
			cliPath: writeChildScript(`
process.stdin.once("data", () => process.exit(43));
process.stdin.resume();
`),
		});
		clients.push(client);
		await client.start();

		const waiting = Promise.all([
			expect(client.waitForIdle(250)).rejects.toThrow("Agent process exited (code=43 signal=null)"),
			expect(client.collectEvents(250)).rejects.toThrow("Agent process exited (code=43 signal=null)"),
			expect(client.getCommands()).rejects.toThrow("Agent process exited (code=43 signal=null)"),
		]);
		await waiting;
		await expect(client.waitForIdle(50)).rejects.toThrow("Agent process exited (code=43 signal=null)");
		await expect(client.collectEvents(50)).rejects.toThrow("Agent process exited (code=43 signal=null)");
	});

	test("rejects event waiters when the client stops and can restart cleanly", async () => {
		const client = new RpcClient({ cliPath: writeChildScript("process.stdin.resume();") });
		clients.push(client);
		await client.start();
		const waiting = Promise.all([
			expect(client.waitForIdle(250)).rejects.toThrow("Client stopped"),
			expect(client.collectEvents(250)).rejects.toThrow("Client stopped"),
		]);
		await client.stop();
		await waiting;
		await client.start();
		const restarted = expect(client.collectEvents(250)).rejects.toThrow("Client stopped");
		await client.stop();
		await restarted;
	});

	test("rejects event waiters before the process starts", async () => {
		const client = new RpcClient();
		await expect(client.waitForIdle(50)).rejects.toThrow("Client not started");
		await expect(client.collectEvents(50)).rejects.toThrow("Client not started");
	});
});
