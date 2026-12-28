import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, relative, resolve, sep } from "node:path";
import type { ExternalDocumentPayload } from "./types.js";

const MAX_EXTERNAL_TOKENS = 500;
export const MAX_EXTERNAL_DOC_BYTES = 2 * 1024 * 1024;

const ALLOWED_EXTENSIONS = new Set([
	".ts", ".tsx", ".mts", ".cts",
	".js", ".jsx", ".mjs", ".cjs",
	".py", ".pyi",
	".java",
]);

const DENIED_BASENAME_PREFIXES = [".env", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"];
const DENIED_BASENAMES = new Set([".npmrc", ".netrc", ".pypirc", "credentials", "auth.json", "shadow", "passwd"]);

function canonicalDir(dir: string): string {
	try {
		return realpathSync(dir);
	} catch {
		return resolve(dir);
	}
}

function isInsideDir(target: string, dir: string): boolean {
	const rel = relative(dir, target);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
}

function hasAllowedExtension(absPath: string): boolean {
	const lower = absPath.toLowerCase();
	if (lower.endsWith(".d.ts") || lower.endsWith(".d.mts") || lower.endsWith(".d.cts")) return true;
	return ALLOWED_EXTENSIONS.has(extname(lower));
}

function isDeniedBasename(name: string): boolean {
	const lower = name.toLowerCase();
	if (DENIED_BASENAMES.has(lower)) return true;
	return DENIED_BASENAME_PREFIXES.some(prefix => lower === prefix || lower.startsWith(`${prefix}.`));
}

function formatDisplayPath(realPath: string): string {
	const normalized = realPath.replaceAll("\\", "/");
	const nmIdx = normalized.lastIndexOf("/node_modules/");
	if (nmIdx >= 0) return normalized.slice(nmIdx + 1);
	const libIdx = normalized.lastIndexOf("/lib/");
	if (libIdx >= 0 && /\/lib\/lib\.[^/]+\.d\.ts$/i.test(normalized)) {
		return normalized.slice(libIdx + 1);
	}
	const home = canonicalDir(homedir()).replaceAll("\\", "/");
	if (normalized.startsWith(`${home}/`)) {
		return `~/${normalized.slice(home.length + 1)}`;
	}
	return normalized;
}

interface TokenEntry {
	token: string;
	clientId: string;
	cwd: string;
	absPath: string;
	displayPath: string;
	name: string;
	lastUsed: number;
}

/**
 * Security-hardened read-only external document token registry.
 * Every token is strictly bound to `(clientId, canonicalCwd)` and validated against
 * a realpath denylist (credentials / Pi agent dir / DATA_DIR / SSH) + source extension allowlist.
 */
export class ExternalTokenStore {
	private byToken = new Map<string, TokenEntry>();
	private byKey = new Map<string, string>();
	private readonly deniedRoots: string[];

	constructor(dataDir?: string) {
		const home = canonicalDir(homedir());
		const roots = [
			resolve(home, ".pi"),
			resolve(home, ".lite-ide"),
			resolve(home, ".lite-ide-desktop"),
			resolve(home, ".ssh"),
			resolve(home, ".aws"),
			resolve(home, ".gnupg"),
			resolve(home, ".omp"),
		];
		if (dataDir) roots.push(canonicalDir(dataDir));
		this.deniedRoots = [...new Set(roots.map(canonicalDir))];
	}

	isAllowedExternalPath(absPath: string): string | null {
		let real: string;
		try {
			real = realpathSync(absPath);
		} catch {
			return null;
		}
		if (isDeniedBasename(basename(real))) return null;
		if (!hasAllowedExtension(real)) return null;
		for (const root of this.deniedRoots) {
			if (isInsideDir(real, root)) return null;
		}
		return real;
	}

	issue(clientId: string, cwd: string, absPath: string): { token: string; displayPath: string; name: string } | null {
		const real = this.isAllowedExternalPath(absPath);
		if (!real) return null;
		const canonicalCwd = canonicalDir(cwd);
		const compositeKey = `${clientId}\0${canonicalCwd}\0${real}`;
		const existingToken = this.byKey.get(compositeKey);
		if (existingToken) {
			const existing = this.byToken.get(existingToken);
			if (existing) {
				existing.lastUsed = Date.now();
				return { token: existing.token, displayPath: existing.displayPath, name: existing.name };
			}
		}

		if (this.byToken.size >= MAX_EXTERNAL_TOKENS) {
			let oldest: TokenEntry | null = null;
			for (const entry of this.byToken.values()) {
				if (!oldest || entry.lastUsed < oldest.lastUsed) oldest = entry;
			}
			if (oldest) this.deleteEntry(oldest);
		}

		const token = randomBytes(24).toString("hex");
		const entry: TokenEntry = {
			token,
			clientId,
			cwd: canonicalCwd,
			absPath: real,
			displayPath: formatDisplayPath(real),
			name: basename(real),
			lastUsed: Date.now(),
		};
		this.byToken.set(token, entry);
		this.byKey.set(compositeKey, token);
		return { token: entry.token, displayPath: entry.displayPath, name: entry.name };
	}

	resolveToken(clientId: string, cwd: string, token: string): TokenEntry | null {
		const entry = this.byToken.get(token);
		if (!entry) return null;
		if (entry.clientId !== clientId || entry.cwd !== canonicalDir(cwd)) return null;
		entry.lastUsed = Date.now();
		return entry;
	}

	async read(clientId: string, cwd: string, token: string): Promise<ExternalDocumentPayload | null> {
		const entry = this.resolveToken(clientId, cwd, token);
		if (!entry) return null;
		const real = this.isAllowedExternalPath(entry.absPath);
		if (!real) {
			this.deleteEntry(entry);
			return null;
		}
		try {
			const st = await stat(real);
			if (!st.isFile()) return null;
			const handle = await open(real, "r");
			try {
				const size = Math.min(st.size, MAX_EXTERNAL_DOC_BYTES);
				const buf = Buffer.alloc(size);
				const { bytesRead } = await handle.read(buf, 0, size, 0);
				return {
					ok: true,
					token: entry.token,
					name: entry.name,
					displayPath: entry.displayPath,
					text: buf.subarray(0, bytesRead).toString("utf8"),
					truncated: bytesRead < st.size,
					readOnly: true,
				};
			} finally {
				await handle.close();
			}
		} catch {
			return null;
		}
	}

	evictClient(clientId: string): void {
		for (const entry of [...this.byToken.values()]) {
			if (entry.clientId === clientId) this.deleteEntry(entry);
		}
	}

	evictWorkspace(clientId: string, cwd: string): void {
		const canonicalCwd = canonicalDir(cwd);
		for (const entry of [...this.byToken.values()]) {
			if (entry.clientId === clientId && entry.cwd === canonicalCwd) this.deleteEntry(entry);
		}
	}

	private deleteEntry(entry: TokenEntry): void {
		this.byToken.delete(entry.token);
		this.byKey.delete(`${entry.clientId}\0${entry.cwd}\0${entry.absPath}`);
	}
}
