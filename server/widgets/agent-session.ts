import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type {
	AgentSession,
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { createWidgetTools } from "./agent-tools.js";
import { buildWidgetAgentPrompt } from "./agent-prompt.js";
import type { WidgetHub } from "./hub.js";
import type { WidgetAgentHost } from "./routes.js";

type PiCodingAgentModule = typeof import("@earendil-works/pi-coding-agent");
let piCodingAgentPromise: Promise<PiCodingAgentModule> | null = null;
function loadPiCodingAgent(): Promise<PiCodingAgentModule> {
	if (!piCodingAgentPromise) {
		piCodingAgentPromise = import("@earendil-works/pi-coding-agent");
	}
	return piCodingAgentPromise;
}

interface AgentEntry {
	session: AgentSession;
	unsubscribe(): void;
	running: boolean;
	aborted: boolean;
	run: Promise<void> | null;
}

export interface WidgetAgentManagerOptions {
	modelRuntime?: ModelRuntime;
	createSession?(options: CreateAgentSessionOptions): Promise<CreateAgentSessionResult>;
}

function key(scopeRoot: string, widgetId: string): string {
	return `${realpathSync(scopeRoot)}\0${widgetId}`;
}

function agentError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	if (/no model|api.?key|credential|login|unauthorized/i.test(message)) return `${message}\nRun \"pi auth login <provider>\" to configure a model provider, then retry.`;
	return message;
}

export class WidgetAgentManager implements WidgetAgentHost {
	private readonly entries = new Map<string, AgentEntry>();
	private readonly creating = new Map<string, Promise<AgentEntry>>();
	private readonly customCreateSession?: (options: CreateAgentSessionOptions) => Promise<CreateAgentSessionResult>;
	private runtimePromise: Promise<ModelRuntime> | null = null;
	private ownsRuntime = false;
	private disposed = false;

	constructor(private readonly hub: WidgetHub, private readonly options: WidgetAgentManagerOptions = {}) {
		this.customCreateSession = options.createSession;
		if (options.modelRuntime) this.runtimePromise = Promise.resolve(options.modelRuntime);
	}

	private runtime(): Promise<ModelRuntime> {
		if (!this.runtimePromise) {
			this.ownsRuntime = true;
			this.runtimePromise = loadPiCodingAgent().then(({ ModelRuntime }) => ModelRuntime.create());
		}
		return this.runtimePromise;
	}

	private selectedModel(runtime: ModelRuntime): Pick<CreateAgentSessionOptions, "model"> {
		const reference = process.env.LITE_IDE_WIDGET_MODEL?.trim();
		if (!reference) return {};
		const separator = reference.indexOf("/");
		const provider = separator > 0 ? reference.slice(0, separator) : "";
		const modelId = separator > 0 ? reference.slice(separator + 1) : "";
		const model = provider && modelId ? runtime.getModel(provider, modelId) : undefined;
		if (!model) throw new Error(`Unknown Widget model "${reference}". Use provider/model from pi --list-models.`);
		return { model };
	}

	private async ensure(scopeRoot: string, widgetId: string): Promise<AgentEntry> {
		if (this.disposed) throw new Error("Widget agent is stopped");
		const entryKey = key(scopeRoot, widgetId);
		const existing = this.entries.get(entryKey);
		if (existing) return existing;
		const pending = this.creating.get(entryKey);
		if (pending) return pending;
		const created = this.create(scopeRoot, widgetId, entryKey);
		this.creating.set(entryKey, created);
		try { return await created; }
		finally { this.creating.delete(entryKey); }
	}

	private async create(scopeRoot: string, widgetId: string, entryKey: string): Promise<AgentEntry> {
		await this.hub.read(scopeRoot, widgetId);
		const {
			createAgentSession,
			DefaultResourceLoader,
			getAgentDir,
			SessionManager,
			SettingsManager,
		} = await loadPiCodingAgent();
		const agentDir = getAgentDir();
		const settingsManager = SettingsManager.create(scopeRoot, agentDir);
		const resourceLoader = new DefaultResourceLoader({
			cwd: scopeRoot,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt: buildWidgetAgentPrompt(widgetId),
		});
		await resourceLoader.reload();
		const sessionDir = join(this.hub.store.widgetDirectory(scopeRoot, widgetId), "agent");
		const previous = this.hub.store.getAgentSessionFile(scopeRoot, widgetId);
		const sessionManager = previous && existsSync(previous)
			? SessionManager.open(previous, sessionDir, scopeRoot)
			: SessionManager.create(scopeRoot, sessionDir);
		const modelRuntime = await this.runtime();
		const customTools = createWidgetTools(this.hub, { scopeRoot, currentWidgetId: widgetId });
		const createSession = this.customCreateSession ?? createAgentSession;
		const { session, modelFallbackMessage } = await createSession({
			cwd: scopeRoot,
			agentDir,
			modelRuntime,
			...this.selectedModel(modelRuntime),
			settingsManager,
			resourceLoader,
			sessionManager,
			noTools: "builtin",
			tools: customTools.map(tool => tool.name),
			customTools,
		});
		if (session.sessionFile) this.hub.store.setAgentSessionFile(scopeRoot, widgetId, session.sessionFile);
		if (this.disposed) {
			session.dispose();
			throw new Error("Widget agent is stopped");
		}
		const entry: AgentEntry = { session, running: false, aborted: false, run: null, unsubscribe: () => {} };
		entry.unsubscribe = session.subscribe(event => {
			if (event.type === "agent_start") {
				entry.running = true;
				this.hub.emitAgent(scopeRoot, widgetId, { type: "agent_start" });
			} else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				this.hub.emitAgent(scopeRoot, widgetId, { type: "text_delta", delta: event.assistantMessageEvent.delta });
			} else if (event.type === "tool_execution_start") {
				this.hub.emitAgent(scopeRoot, widgetId, { type: "tool", label: event.toolName });
			} else if (event.type === "message_end" && event.message.role === "assistant" && event.message.errorMessage) {
				this.hub.emitAgent(scopeRoot, widgetId, { type: "agent_error", error: agentError(event.message.errorMessage) });
			} else if (event.type === "auto_retry_end" && !event.success && event.finalError) {
				this.hub.emitAgent(scopeRoot, widgetId, { type: "agent_error", error: agentError(event.finalError) });
			} else if (event.type === "compaction_end" && event.errorMessage) {
				this.hub.emitAgent(scopeRoot, widgetId, { type: "agent_error", error: agentError(event.errorMessage) });
			} else if (event.type === "agent_settled") {
				entry.aborted ||= event.aborted;
			}
		});
		this.entries.set(entryKey, entry);
		if (modelFallbackMessage) this.hub.emitAgent(scopeRoot, widgetId, { type: "tool", label: modelFallbackMessage });
		return entry;
	}

	async prompt(scopeRoot: string, widgetId: string, text: string, _clientId: string): Promise<void> {
		const entry = await this.ensure(scopeRoot, widgetId);
		if (entry.running) throw new Error("Widget agent is already running");
		entry.running = true;
		entry.aborted = false;
		this.hub.emitAgent(scopeRoot, widgetId, { type: "user", text });
		entry.run = (async () => {
			try {
				await entry.session.prompt(text);
			} catch (error) {
				this.hub.emitAgent(scopeRoot, widgetId, { type: "agent_error", error: agentError(error) });
			} finally {
				entry.running = false;
				this.hub.emitAgent(scopeRoot, widgetId, { type: "agent_settled", aborted: entry.aborted });
				entry.run = null;
			}
		})();
	}

	async stop(scopeRoot: string, widgetId: string): Promise<void> {
		const entry = this.entries.get(key(scopeRoot, widgetId));
		if (entry?.running) {
			entry.aborted = true;
			await entry.session.abort();
		}
	}

	isRunning(scopeRoot: string, widgetId: string): boolean {
		const entryKey = key(scopeRoot, widgetId);
		return this.entries.get(entryKey)?.running ?? this.creating.has(entryKey);
	}

	async disposeWidget(scopeRoot: string, widgetId: string): Promise<void> {
		const entryKey = key(scopeRoot, widgetId);
		const entry = this.entries.get(entryKey) ?? await this.creating.get(entryKey);
		if (!entry) return;
		this.entries.delete(entryKey);
		entry.unsubscribe();
		entry.session.dispose();
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await Promise.allSettled([...this.creating.values()]);
		for (const entry of this.entries.values()) {
			entry.unsubscribe();
			entry.session.dispose();
		}
		this.entries.clear();
		if (this.ownsRuntime && this.runtimePromise) (await this.runtimePromise).dispose();
	}
}
