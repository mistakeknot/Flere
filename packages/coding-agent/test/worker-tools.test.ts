import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createWorkerTools } from "../src/worker-tools.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
test("read, search, and listing reject traversal, symlink escapes and protected credentials", async () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-roots-"));
	dirs.push(dir);
	const root = join(dir, "project");
	mkdirSync(root);
	mkdirSync(join(root, ".ssh"));
	writeFileSync(join(root, "visible.txt"), "needle public");
	writeFileSync(join(dir, "secret"), "needle SECRET");
	writeFileSync(join(root, ".env"), "needle SECRET");
	writeFileSync(join(root, ".ssh", "key"), "needle SECRET");
	symlinkSync(join(dir, "secret"), join(root, "escaped"));
	symlinkSync(dir, join(root, "escape-dir"));
	for (const tool of createWorkerTools(root)) {
		for (const path of ["../secret", join(dir, "secret"), "escaped", "escape-dir/secret", ".env", ".ssh/key"]) {
			await expect(
				tool.execute("id", { path, pattern: "needle" }, undefined, undefined, undefined!),
			).rejects.toThrow(/root policy/);
		}
		const result = await tool.execute(
			"id",
			{
				path: tool.name === "read" ? "visible.txt" : ".",
				pattern: tool.name === "find" ? "**/*" : "needle",
			},
			undefined,
			undefined,
			undefined!,
		);
		expect(JSON.stringify(result)).not.toContain("SECRET");
		expect(JSON.stringify(result)).not.toContain(".env");
	}
});

test("list never exposes names of outside symlink targets", async () => {
	const dir = mkdtempSync(join(tmpdir(), "worker-ls-"));
	dirs.push(dir);
	const root = join(dir, "project");
	mkdirSync(root);
	symlinkSync(dir, join(root, "escape"));
	const tool = createWorkerTools(root).find((item) => item.name === "ls")!;
	const result = await tool.execute("id", { path: "." }, undefined, undefined, undefined!);
	expect(JSON.stringify(result)).not.toContain("escape");
});
