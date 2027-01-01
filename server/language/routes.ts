import type { Express, Request, Response } from "express";
import type { LanguageManager } from "./manager.js";
import type { OverlayInput } from "./types.js";

export interface LanguageRouteClient {
	cwd: string;
	switchingWorkspace: boolean;
	isAllowedProjectCwd?: (dir: string) => boolean;
}

export interface InstallLanguageRoutesDeps {
	manager: LanguageManager;
	originAllowed: (req: Request) => boolean;
	getClient: (clientId: string) => LanguageRouteClient | undefined;
	isQuiesced: () => boolean;
}

function parseOverlay(raw: unknown): OverlayInput | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.path !== "string" || typeof obj.dirty !== "boolean") return undefined;
	return {
		path: obj.path,
		dirty: obj.dirty,
		...(typeof obj.hash === "string" ? { hash: obj.hash } : {}),
		...(typeof obj.text === "string" ? { text: obj.text } : {}),
	};
}

function parsePositiveInt(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/**
 * Mount `/api/language/*` HTTP endpoints behind the same origin, JSON Content-Type,
 * live `clientId`, and active `cwd` boundaries used by `/api/file` and `/api/scm-operation`.
 */
export function installLanguageRoutes(app: Express, deps: InstallLanguageRoutesDeps): void {
	const setHeaders = (res: Response) => {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("X-Content-Type-Options", "nosniff");
	};

	const admit = (req: Request, res: Response): { clientId: string; cwd: string; body: Record<string, unknown> } | null => {
		if (!deps.originAllowed(req) || !req.is("application/json")) {
			res.status(403).json({ ok: false, error: "Forbidden" });
			return null;
		}
		const body = (req.body && typeof req.body === "object" ? req.body : {}) as Record<string, unknown>;
		const clientId = body.clientId;
		const cwd = body.cwd;
		if (typeof clientId !== "string" || !clientId || typeof cwd !== "string" || !cwd) {
			res.status(400).json({ ok: false, error: "Invalid request" });
			return null;
		}
		const cs = deps.getClient(clientId);
		if (!cs) {
			res.status(403).json({ ok: false, error: "Unknown client" });
			return null;
		}
		if (cs.switchingWorkspace || (cs.cwd !== cwd && cs.isAllowedProjectCwd?.(cwd) !== true) || deps.isQuiesced()) {
			res.status(409).json({ ok: false, error: "Workspace unavailable" });
			return null;
		}
		setHeaders(res);
		return { clientId, cwd, body };
	};

	const withAbort = (req: Request, res: Response): AbortController => {
		const controller = new AbortController();
		const abort = () => {
			if (!res.writableEnded) controller.abort();
		};
		req.on("aborted", abort);
		res.on("close", abort);
		return controller;
	};

	app.post("/api/language/status", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const path = typeof ctx.body.path === "string" ? ctx.body.path : undefined;
		const probe = ctx.body.probe === true;
		const workspaceFallback = ctx.body.workspaceFallback === true;
		if (probe) {
			const result = await deps.manager.probe(ctx.cwd, path, workspaceFallback);
			if (!res.writableEnded) res.json({ ok: true, ...result });
			return;
		}
		res.json({
			ok: true,
			status: deps.manager.getStatus(ctx.cwd, path, workspaceFallback),
			diagnostics: deps.manager.getDiagnostics(ctx.cwd),
		});
	});

	app.post("/api/language/retry", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const path = typeof ctx.body.path === "string" ? ctx.body.path : undefined;
		const workspaceFallback = ctx.body.workspaceFallback === true;
		const status = await deps.manager.retry(ctx.cwd, path, workspaceFallback);
		if (!res.writableEnded) {
			res.json({
				ok: true,
				status,
				diagnostics: deps.manager.getDiagnostics(ctx.cwd),
			});
		}
	});

	app.post("/api/language/definition", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const line = parsePositiveInt(ctx.body.line);
		const col = parsePositiveInt(ctx.body.col);
		const path = typeof ctx.body.path === "string" ? ctx.body.path : undefined;
		const token = typeof ctx.body.token === "string" ? ctx.body.token : undefined;
		if (line === null || col === null || (!path && !token)) {
			res.status(400).json({ ok: false, error: "Invalid position or target" });
			return;
		}
		const controller = withAbort(req, res);
		const result = await deps.manager.definition({
			clientId: ctx.clientId,
			cwd: ctx.cwd,
			path,
			token,
			line,
			col,
			overlay: parseOverlay(ctx.body.overlay),
			signal: controller.signal,
		});
		if (!res.writableEnded) res.json(result);
	});

	app.post("/api/language/references", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const line = parsePositiveInt(ctx.body.line);
		const col = parsePositiveInt(ctx.body.col);
		const path = typeof ctx.body.path === "string" ? ctx.body.path : undefined;
		const token = typeof ctx.body.token === "string" ? ctx.body.token : undefined;
		if (line === null || col === null || (!path && !token)) {
			res.status(400).json({ ok: false, error: "Invalid position or target" });
			return;
		}
		const controller = withAbort(req, res);
		const result = await deps.manager.references({
			clientId: ctx.clientId,
			cwd: ctx.cwd,
			path,
			token,
			line,
			col,
			includeDeclaration: ctx.body.includeDeclaration !== false,
			overlay: parseOverlay(ctx.body.overlay),
			signal: controller.signal,
		});
		if (!res.writableEnded) res.json(result);
	});

	app.post("/api/language/hover", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const line = parsePositiveInt(ctx.body.line);
		const col = parsePositiveInt(ctx.body.col);
		const path = typeof ctx.body.path === "string" ? ctx.body.path : undefined;
		const token = typeof ctx.body.token === "string" ? ctx.body.token : undefined;
		if (line === null || col === null || (!path && !token)) {
			res.status(400).json({ ok: false, error: "Invalid position or target" });
			return;
		}
		const controller = withAbort(req, res);
		const result = await deps.manager.hover({
			clientId: ctx.clientId,
			cwd: ctx.cwd,
			path,
			token,
			line,
			col,
			overlay: parseOverlay(ctx.body.overlay),
			signal: controller.signal,
		});
		if (!res.writableEnded) res.json(result);
	});

	app.post("/api/language/symbols", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const path = typeof ctx.body.path === "string" ? ctx.body.path : undefined;
		const token = typeof ctx.body.token === "string" ? ctx.body.token : undefined;
		if (!path && !token) {
			res.status(400).json({ ok: false, error: "Invalid target" });
			return;
		}
		const controller = withAbort(req, res);
		const result = await deps.manager.documentSymbols({
			clientId: ctx.clientId,
			cwd: ctx.cwd,
			path,
			token,
			overlay: parseOverlay(ctx.body.overlay),
			signal: controller.signal,
		});
		if (!res.writableEnded) res.json(result);
	});

	app.post("/api/language/workspace-symbols", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const query = typeof ctx.body.query === "string" ? ctx.body.query : "";
		const activePath = typeof ctx.body.activePath === "string" ? ctx.body.activePath : undefined;
		const controller = withAbort(req, res);
		const result = await deps.manager.workspaceSymbols({
			clientId: ctx.clientId,
			cwd: ctx.cwd,
			query,
			activePath,
			signal: controller.signal,
		});
		if (!res.writableEnded) res.json(result);
	});

	app.post("/api/language/document", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const token = typeof ctx.body.token === "string" ? ctx.body.token : "";
		if (!token) {
			res.status(400).json({ ok: false, error: "Missing token" });
			return;
		}
		const doc = await deps.manager.readExternalDocument(ctx.clientId, ctx.cwd, token);
		if (!doc) {
			res.status(404).json({ ok: false, error: "External document unavailable or expired" });
			return;
		}
		res.json(doc);
	});

	app.post("/api/language/format", async (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		const path = typeof ctx.body.path === "string" ? ctx.body.path : "";
		const text = typeof ctx.body.text === "string" ? ctx.body.text : null;
		if (!path || text === null || Buffer.byteLength(text, "utf8") > 512 * 1024) {
			res.status(400).json({ ok: false, error: "Invalid format request" });
			return;
		}
		const controller = withAbort(req, res);
		const result = await deps.manager.formatDocument({
			clientId: ctx.clientId,
			cwd: ctx.cwd,
			path,
			text,
			signal: controller.signal,
		});
		if (!res.writableEnded) res.json(result);
	});

	app.post("/api/language/notify-close", (req, res) => {
		const ctx = admit(req, res);
		if (!ctx) return;
		if (typeof ctx.body.path === "string" && ctx.body.path) {
			deps.manager.notifyClose(ctx.clientId, ctx.cwd, ctx.body.path);
		}
		res.json({ ok: true });
	});
}
