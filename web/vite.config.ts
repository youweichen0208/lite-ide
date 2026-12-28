import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Work around an upstream Rollup + @xterm/xterm@6.0.0 ESM minification bug:
 * `lib/xterm.mjs` emits an unused local TS enum `let r; (P => ...)(r ||= {});`
 * inside `InputHandler.requestMode` (DECRQM: `CSI ? Ps $ p`). Rollup drops the
 * `let r;` declaration as unread while leaving `void 0 || (i = {})`, which
 * throws `ReferenceError: i is not defined` in strict ESM the moment any modern
 * TUI (omp, Claude Code, Neovim, etc.) queries mode 2026/2048, permanently
 * deadlocking xterm's write queue. Stripping that dead local enum IIFE before
 * bundling prevents the crash cleanly across all platforms and builds.
 */
function fixXtermDecrqmEnum(): Plugin {
	const DEAD_ENUM_RE = /let\s+([A-Za-z_$][\w$]*);\([A-Za-z_$][\w$]*=>\([^)]*NOT_RECOGNIZED[^)]*\)\)\(\1\|\|=\{\}\);/g;
	return {
		name: "fix-xterm-decrqm-enum",
		transform(code, id) {
			if (!id.replaceAll("\\", "/").includes("@xterm/xterm/lib/xterm.mjs")) return null;
			const patched = code.replace(DEAD_ENUM_RE, "");
			if (patched === code) return null;
			return { code: patched, map: null };
		},
	};
}

// Dev: Vite serves the web UI on :5173 and proxies the WebSocket + any API
// traffic to the backend server (which runs separately via `npm run dev:server`).
// The dev backend is pinned to :8788 (see the dev:server script) so it never
// collides with a globally-installed lite-ide running on the default :8787.
export default defineConfig({
	root: __dirname,
	plugins: [fixXtermDecrqmEnum(), react()],
	build: {
		outDir: join(__dirname, "dist"),
		emptyOutDir: true,
		rollupOptions: {
			output: {
				// 手动分包：大体积第三方库拆出主 chunk，利于浏览器缓存——
				// 业务代码变动时不让用户重新下载 xterm / markdown 渲染器
				manualChunks: {
					react: ["react", "react-dom"],
					codemirror: [
						"@codemirror/state",
						"@codemirror/view",
						"@codemirror/commands",
						"@codemirror/language",
						"@codemirror/search",
						"@codemirror/lang-javascript",
						"@codemirror/lang-python",
						"@codemirror/lang-java",
						"@codemirror/lang-json",
						"@codemirror/lang-css",
						"@codemirror/lang-html",
						"@codemirror/lang-markdown",
						"@lezer/highlight",
					],
					markdown: ["react-markdown", "remark-gfm", "rehype-highlight", "highlight.js"],
					openwiki: [
						"prosemirror-commands",
						"prosemirror-dropcursor",
						"prosemirror-gapcursor",
						"prosemirror-history",
						"prosemirror-inputrules",
						"prosemirror-keymap",
						"prosemirror-markdown",
						"prosemirror-model",
						"prosemirror-schema-list",
						"prosemirror-state",
						"prosemirror-tables",
						"prosemirror-transform",
						"prosemirror-view",
						"markdown-it",
						"lucide",
						"lowlight",
					],
					katex: ["katex"],
					xterm: ["@xterm/xterm", "@xterm/addon-fit", "@xterm/addon-webgl"],
				},
			},
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": "http://localhost:8788",
			"/plugins": "http://localhost:8788",
			"/ws": {
				target: "ws://localhost:8788",
				ws: true,
				// Don't leak sockets when the backend is down/restarting (avoids
				// ERR_INSUFFICIENT_RESOURCES from accumulated dead proxy sockets).
				configure(proxy) {
					proxy.on("error", (_err, _req, socket) => {
						(socket as { destroy?: () => void } | undefined)?.destroy?.();
					});
					proxy.on("proxyReqWs", (_proxyReq, _req, socket) => {
						socket.on("error", () => {});
					});
				},
			},
		},
	},
});
