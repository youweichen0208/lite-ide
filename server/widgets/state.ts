import { MAX_WIDGET_STATE_BYTES, type JsonObject, type JsonValue, type WidgetStateOp } from "./types.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function isObject(value: JsonValue | unknown): value is JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

export function assertJsonValue(value: unknown, path = "state"): asserts value is JsonValue {
	const seen = new Set<object>();
	const visit = (item: unknown, depth: number): void => {
		if (depth > 64) throw new Error(`${path} is nested too deeply`);
		if (item === null || typeof item === "string" || typeof item === "boolean") return;
		if (typeof item === "number") {
			if (!Number.isFinite(item)) throw new Error(`${path} contains a non-finite number`);
			return;
		}
		if (typeof item !== "object" || !item) throw new Error(`${path} must contain JSON values only`);
		if (seen.has(item)) throw new Error(`${path} contains a cycle`);
		seen.add(item);
		if (Array.isArray(item)) {
			for (const child of item) visit(child, depth + 1);
		} else {
			if (!isObject(item)) throw new Error(`${path} must contain plain objects only`);
			for (const [key, child] of Object.entries(item)) {
				if (FORBIDDEN_KEYS.has(key)) throw new Error(`${path} contains an unsafe key`);
				visit(child, depth + 1);
			}
		}
		seen.delete(item);
	};
	visit(value, 0);
}

export function jsonByteLength(value: JsonValue): number {
	return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function assertWidgetState(value: unknown): asserts value is JsonObject {
	assertJsonValue(value);
	if (!isObject(value)) throw new Error("Widget state must be a JSON object");
	if (jsonByteLength(value) > MAX_WIDGET_STATE_BYTES) throw new Error("Widget state exceeds 1 MiB");
}

export function assertWidgetPath(path: unknown, allowRoot = false): asserts path is string[] {
	if (!Array.isArray(path) || path.length > 64 || (!allowRoot && path.length === 0)) throw new Error("Invalid widget state path");
	for (const key of path) {
		if (typeof key !== "string" || !key || FORBIDDEN_KEYS.has(key)) throw new Error("Unsafe widget state path");
	}
}

export function assertWidgetStateOps(ops: unknown): asserts ops is WidgetStateOp[] {
	if (!Array.isArray(ops) || ops.length > 1000) throw new Error("Widget state ops must be an array of at most 1000 entries");
	for (const op of ops) {
		if (!isObject(op) || (op.op !== "set" && op.op !== "delete")) throw new Error("Invalid widget state operation");
		assertWidgetPath(op.path, op.op === "set");
		if (op.op === "set") assertJsonValue(op.value);
	}
}

function clone<T extends JsonValue>(value: T): T {
	return structuredClone(value);
}

export function applyWidgetStateOps(state: JsonObject, ops: WidgetStateOp[]): JsonObject {
	assertWidgetState(state);
	assertWidgetStateOps(ops);
	let next = clone(state);
	for (const op of ops) {
		if (op.path.length === 0) {
			if (op.op !== "set") throw new Error("Cannot delete the widget state root");
			assertWidgetState(op.value);
			next = clone(op.value);
			continue;
		}
		let parent: JsonObject = next;
		for (const key of op.path.slice(0, -1)) {
			const child = parent[key];
			if (!isObject(child)) throw new Error(`Widget state path does not exist: ${op.path.join(".")}`);
			parent = child;
		}
		const key = op.path.at(-1)!;
		if (op.op === "delete") {
			if (!Object.hasOwn(parent, key)) throw new Error(`Widget state path does not exist: ${op.path.join(".")}`);
			delete parent[key];
		} else {
			parent[key] = clone(op.value);
		}
	}
	assertWidgetState(next);
	return next;
}

export function diffWidgetState(before: JsonObject, after: JsonObject): WidgetStateOp[] {
	assertWidgetState(before);
	assertWidgetState(after);
	const ops: WidgetStateOp[] = [];
	const walk = (left: JsonValue, right: JsonValue, path: string[]) => {
		if (Object.is(left, right)) return;
		if (isObject(left) && isObject(right)) {
			for (const key of Object.keys(left)) {
				if (!Object.hasOwn(right, key)) ops.push({ op: "delete", path: [...path, key] });
			}
			for (const key of Object.keys(right)) {
				if (!Object.hasOwn(left, key)) ops.push({ op: "set", path: [...path, key], value: clone(right[key]) });
				else walk(left[key], right[key], [...path, key]);
			}
			return;
		}
		if (JSON.stringify(left) !== JSON.stringify(right)) ops.push({ op: "set", path, value: clone(right) });
	};
	walk(before, after, []);
	return ops;
}
