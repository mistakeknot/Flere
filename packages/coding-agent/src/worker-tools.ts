import { constants, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "./core/extensions/types.ts";

const schema = Type.Object({
	path: Type.Optional(Type.String()),
	pattern: Type.Optional(Type.String()),
	offset: Type.Optional(Type.Number()),
	limit: Type.Optional(Type.Number()),
	ignoreCase: Type.Optional(Type.Boolean()),
	literal: Type.Optional(Type.Boolean()),
});
const protectedNames = new Set([
	".ssh",
	".aws",
	".azure",
	".gcloud",
	".config",
	".codex",
	".claude",
	".pi",
	".flere",
	".beads",
	".git",
	"auth.json",
	".env",
	".netrc",
	".npmrc",
	".git-credentials",
]);

/** Application-level read policy. No shell, external search process, or ambient config. */
export function createWorkerTools(root: string): ToolDefinition<typeof schema>[] {
	root = realpathSync(root);
	const admitted = async (input: string): Promise<string> => {
		if (input.split(/[\\/]/).includes("..")) throw new Error("Worker root policy rejects traversal");
		const candidate = resolve(root, input);
		for (const path of [candidate, await realpath(candidate)]) {
			const rel = relative(root, path);
			if (
				rel === ".." ||
				rel.startsWith(`..${sep}`) ||
				isAbsolute(rel) ||
				rel.split(sep).some((part) => protectedNames.has(part) || part.startsWith(".env."))
			)
				throw new Error("Worker root policy rejects path outside admitted roots or protected directory");
		}
		return realpath(candidate);
	};
	const readText = async (path: string): Promise<string> => {
		const canonical = await admitted(path);
		const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
		try {
			const stat = await handle.stat();
			const current = await lstat(await admitted(canonical));
			if (stat.dev !== current.dev || stat.ino !== current.ino)
				throw new Error("Worker root policy detected a replaced file");
			if (!stat.isFile() || stat.size > 8 * 1024 * 1024)
				throw new Error("Worker read requires a regular file at most 8 MiB");
			return await handle.readFile("utf8");
		} finally {
			await handle.close();
		}
	};
	return ["read", "grep", "find", "ls"].map((name) => ({
		name,
		label: name,
		parameters: schema,
		description: `${name} within the admitted project root. Protected credential/session directories and symlink escapes are excluded. Results are limited to 2000 lines and 50 KiB.`,
		async execute(_id, args, signal) {
			signal?.throwIfAborted();
			const start = await admitted(args.path ?? ".");
			let lines: string[] = [];
			if (name === "read") {
				if (!args.path) throw new Error("read requires path");
				lines = (await readText(start)).split("\n").slice(Math.max(0, (args.offset ?? 1) - 1));
			} else {
				if (name !== "ls" && !args.pattern) throw new Error(`${name} requires pattern`);
				const expression =
					name === "grep"
						? new RegExp(
								args.literal ? args.pattern!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : args.pattern!,
								args.ignoreCase ? "i" : "",
							)
						: undefined;
				let visited = 0;
				const walk = async (path: string): Promise<void> => {
					signal?.throwIfAborted();
					if (++visited > 10000 || lines.length >= Math.min(2000, args.limit ?? 2000)) return;
					let canonical: string;
					try {
						canonical = await admitted(path);
					} catch {
						return;
					}
					const stat = await lstat(path);
					if (stat.isSymbolicLink()) return;
					const display = relative(start, canonical) || relative(root, canonical);
					if (stat.isDirectory()) {
						for (const entry of await readdir(canonical)) {
							const child = join(canonical, entry);
							try {
								await admitted(child);
							} catch {
								continue;
							}
							if (name === "ls") lines.push(entry);
							else await walk(child);
						}
					} else if (stat.isFile()) {
						if (name === "find" && matchesGlob(display, args.pattern!)) lines.push(display);
						if (expression && stat.size <= 8 * 1024 * 1024) {
							const text = await readText(canonical);
							if (!text.includes("\0"))
								text.split("\n").forEach((line, i) => {
									if (expression.test(line)) lines.push(`${display}:${i + 1}:${line}`);
								});
						}
					}
				};
				await walk(start);
			}
			const limit = Math.max(0, Math.min(2000, args.limit ?? 2000));
			return {
				content: [
					{
						type: "text",
						text:
							lines
								.slice(0, limit)
								.join("\n")
								.slice(0, 50 * 1024) || "(no results)",
					},
				],
				details: { enforcement: "application-level-canonical-root", truncated: lines.length > limit },
			};
		},
	}));
}
