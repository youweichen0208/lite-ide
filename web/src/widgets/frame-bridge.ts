export function sanitizeWidgetDownloadName(input: string): string {
	const cleaned = input.replace(/[\\/]/g, "-").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim();
	return (cleaned || "widget-download").slice(0, 200);
}

export function widgetFrameDocument(html: string, widgetId: string, frameId: string): string {
	const ids = JSON.stringify({ widgetId, frameId });
	return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob: https:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><script>(${widgetFrameRuntime})(${ids});</script>${html}`;
}

function widgetFrameRuntime(ids: { widgetId: string; frameId: string }): void {
	const parent = window.parent;
	const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
	const stateWatchers = new Set<(state: Record<string, unknown>, info: { pending: boolean }) => void>();
	const presenceWatchers = new Set<(people: unknown[]) => void>();
	let state: Record<string, unknown> = {};
	let revision = 0;
	let presence: unknown[] = [];
	let sequence = 0;
	const clone = <T,>(value: T): T => structuredClone(value);
	const post = (type: string, payload: Record<string, unknown> = {}) => parent.postMessage({ channel: "lite-widget", widgetId: ids.widgetId, frameId: ids.frameId, type, ...payload }, "*");
	const request = <T,>(type: string, payload: Record<string, unknown> = {}): Promise<T> => new Promise((resolve, reject) => {
		const requestId = `${Date.now().toString(36)}-${++sequence}`;
		pending.set(requestId, { resolve: resolve as (value: unknown) => void, reject });
		post(type, { requestId, ...payload });
	});
	const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
	const diff = (before: unknown, after: unknown, path: string[], ops: unknown[]) => {
		if (Object.is(before, after)) return;
		if (plain(before) && plain(after)) {
			for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) ops.push({ op: "delete", path: [...path, key] });
			for (const key of Object.keys(after)) {
				if (!Object.hasOwn(before, key)) ops.push({ op: "set", path: [...path, key], value: clone(after[key]) });
				else diff(before[key], after[key], [...path, key], ops);
			}
			return;
		}
		if (JSON.stringify(before) !== JSON.stringify(after)) ops.push({ op: "set", path, value: clone(after) });
	};
	const report = (value: unknown) => post("frame_error", { message: value instanceof Error ? value.stack || value.message : String(value) });
	window.addEventListener("error", event => report(event.error || event.message));
	window.addEventListener("unhandledrejection", event => report(event.reason));
	const originalError = console.error.bind(console);
	console.error = (...args: unknown[]) => { originalError(...args); report(args.map(String).join(" ")); };
	const api = {
		state: {
			get value() { return clone(state); },
			async get() { return clone(state); },
			watch(callback: (state: Record<string, unknown>, info: { pending: boolean }) => void) {
				stateWatchers.add(callback);
				callback(clone(state), { pending: false });
				return () => stateWatchers.delete(callback);
			},
			async change(recipe: (draft: Record<string, unknown>) => void) {
				const draft = clone(state);
				await recipe(draft);
				const ops: unknown[] = [];
				diff(state, draft, [], ops);
				if (!ops.length) return clone(state);
				const result = await request<{ revision: number; value: Record<string, unknown> }>("state_change", { ops, baseRevision: revision });
				return clone(result.value);
			},
		},
		presence: {
			get value() { return clone(presence); },
			watch(callback: (people: unknown[]) => void) {
				presenceWatchers.add(callback);
				callback(clone(presence));
				return () => presenceWatchers.delete(callback);
			},
			async set(value: unknown) { await request("presence", { value, visible: !document.hidden }); },
		},
		async send(value: unknown) { return request("send", { value }); },
		async download(blob: Blob, name: string) {
			if (!(blob instanceof Blob) || typeof name !== "string") throw new Error("download expects a Blob and filename");
			return request<boolean>("download", { blob, name });
		},
	};
	Object.defineProperty(window, "lite", { value: api, writable: false, configurable: false });
	window.addEventListener("message", event => {
		const message = event.data;
		if (!message || message.channel !== "lite-widget-host" || message.widgetId !== ids.widgetId || message.frameId !== ids.frameId) return;
		if (message.type === "lite_state") {
			state = message.state.value;
			revision = message.state.revision;
			for (const watcher of stateWatchers) watcher(clone(state), { pending: false });
		} else if (message.type === "lite_presence") {
			presence = message.people;
			for (const watcher of presenceWatchers) watcher(clone(presence));
		} else if (message.type === "lite_result") {
			const request = pending.get(message.requestId);
			if (!request) return;
			pending.delete(message.requestId);
			if (message.ok) request.resolve(message.value);
			else request.reject(new Error(message.error || "Widget request failed"));
		} else if (message.type === "lite_run") {
			void (async () => {
				try {
					const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;
					const run = new AsyncFunction("lite", message.code);
					const value = await run(api);
					post("run_result", { runId: message.runId, ok: true, value: value === undefined ? null : value });
				} catch (error) {
					post("run_result", { runId: message.runId, ok: false, error: error instanceof Error ? error.stack || error.message : String(error) });
				}
			})();
		}
	});
	document.addEventListener("visibilitychange", () => post("presence", { value: null, visible: !document.hidden }));
}
