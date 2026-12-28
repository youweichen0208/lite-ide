import type { ServerMessage } from "../../server/protocol.js";

export type FileContentMessage = Extract<ServerMessage, { type: "file_content" }>;
export type FileResultMessage = Extract<ServerMessage, { type: "file_result" }>;
export type FileBusMessage = FileContentMessage | FileResultMessage;

const MAX_CACHE_ENTRIES = 48;
const MAX_CACHE_CHARS = 16 * 1024 * 1024;
const MAX_SINGLE_TEXT_CHARS = 2 * 1024 * 1024;
const MAX_SINGLE_BINARY_CHARS = 256 * 1024;

interface CacheEntry {
	content: FileContentMessage;
	chars: number;
	updatedAt: number;
}

const cache = new Map<string, CacheEntry>();
let totalChars = 0;

function cacheKey(cwd: string, path: string): string {
	return `${cwd}\0${path}`;
}

export function getCachedFile(cwd: string, path: string): FileContentMessage | null {
	const key = cacheKey(cwd, path);
	const entry = cache.get(key);
	if (!entry) return null;
	// Refresh LRU order.
	cache.delete(key);
	cache.set(key, entry);
	return entry.content;
}

export function setCachedFile(content: FileContentMessage): void {
	if (!content.cwd || !content.path) return;
	if (content.kind === "image" || content.kind === "video" || content.kind === "sqlite") return;
	const chars = content.text.length;
	if (content.binary ? chars > MAX_SINGLE_BINARY_CHARS : chars > MAX_SINGLE_TEXT_CHARS) return;

	const key = cacheKey(content.cwd, content.path);
	const existing = cache.get(key);
	if (existing) {
		totalChars -= existing.chars;
		cache.delete(key);
	}
	cache.set(key, { content, chars, updatedAt: Date.now() });
	totalChars += chars;

	while (cache.size > MAX_CACHE_ENTRIES || totalChars > MAX_CACHE_CHARS) {
		const oldestKey = cache.keys().next().value;
		if (oldestKey === undefined) break;
		const oldest = cache.get(oldestKey);
		cache.delete(oldestKey);
		if (oldest) totalChars -= oldest.chars;
	}
}

export function invalidateCachedFile(cwd: string, path: string): void {
	const key = cacheKey(cwd, path);
	const existing = cache.get(key);
	if (!existing) return;
	totalChars -= existing.chars;
	cache.delete(key);
}

export function clearFileCache(cwd?: string): void {
	if (!cwd) {
		cache.clear();
		totalChars = 0;
		return;
	}
	const prefix = `${cwd}\0`;
	for (const [key, entry] of cache.entries()) {
		if (key.startsWith(prefix)) {
			totalChars -= entry.chars;
			cache.delete(key);
		}
	}
}

export function getFileCacheStats(): { entries: number; chars: number } {
	return { entries: cache.size, chars: totalChars };
}

// Per-request direct pub/sub bus so concurrent `read_file` / `write_file` replies
// are never lost when React batches multiple WebSocket messages into one frame.
const busListeners = new Set<(msg: FileBusMessage) => void>();

export function subscribeFileMessages(listener: (msg: FileBusMessage) => void): () => void {
	busListeners.add(listener);
	return () => {
		busListeners.delete(listener);
	};
}

export function publishFileMessage(msg: FileBusMessage): void {
	if (msg.type === "file_content") {
		setCachedFile(msg);
	}
	for (const listener of busListeners) {
		listener(msg);
	}
}
