export const SNAPSHOT_LIMIT = 512 * 1024;
export const snapshotBytes = (text: string) => new TextEncoder().encode(text).byteLength;
export const snapshotTooLarge = (text: string) => text.length > SNAPSHOT_LIMIT || (text.length * 3 > SNAPSHOT_LIMIT && snapshotBytes(text) > SNAPSHOT_LIMIT);

export interface CurrentFileContext {
	oversize?: boolean;
	id: string;
	cwd: string;
	path: string;
	name: string;
	dirty: boolean;
}
export type ReadCurrentFile = (openId: string) => unknown | null;
export type SaveCurrentFile = (openId: string, next: () => void) => boolean;
