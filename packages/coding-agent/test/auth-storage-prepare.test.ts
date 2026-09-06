import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { initializeAuthStorage } from "../src/cli/auth-storage-prepare.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
it("initializes only the shared file and resolves symlinked directories", () => {
	const dir = mkdtempSync(join(tmpdir(), "auth-prepare-"));
	dirs.push(dir);
	const path = join(dir, "agent", "auth.json");
	const first = initializeAuthStorage(path, "/unrelated-project");
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({});
	symlinkSync(join(dir, "agent"), join(dir, "alias"));
	expect(initializeAuthStorage(join(dir, "alias", "auth.json"), "/unrelated-project")).toEqual(first);
});
it("rejects storage under the project before creating any directories", () => {
	const dir = mkdtempSync(join(tmpdir(), "auth-prepare-"));
	dirs.push(dir);
	const path = join(dir, "agent", "auth.json");
	expect(() => initializeAuthStorage(path, dir)).toThrow("outside");
	expect(existsSync(join(dir, "agent"))).toBe(false);
});
