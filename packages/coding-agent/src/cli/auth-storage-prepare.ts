import { isAbsolute, relative, sep } from "node:path";
import { getAuthPath } from "../config.ts";
import { FileAuthStorageBackend, resolvedAuthPath } from "../core/auth-storage.ts";

export function initializeAuthStorage(path: string, project?: string): { authPath: string; lockPath: string } {
	const authPath = resolvedAuthPath(path);
	if (project) {
		const rel = relative(resolvedAuthPath(project), authPath);
		if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
			throw new Error("Credential storage must be outside the project");
	}
	new FileAuthStorageBackend(authPath).withLock((current) => {
		const parsed: unknown = JSON.parse(current ?? "{}");
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid store");
		return { result: undefined };
	});
	return { authPath, lockPath: `${authPath}.lock` };
}

/** Trusted host preflight. Only paths and a fixed error code leave this process. */
export function prepareAuthStorage(project?: string): void {
	try {
		process.stdout.write(`${JSON.stringify(initializeAuthStorage(getAuthPath(), project))}\n`);
	} catch {
		process.stdout.write(`${JSON.stringify({ errorCode: "storage_error" })}\n`);
		process.exitCode = 1;
	}
}
