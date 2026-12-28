import "prosemirror-view/style/prosemirror.css";
import "prosemirror-gapcursor/style/gapcursor.css";
import "prosemirror-tables/style/tables.css";
import "../openwiki/openwiki.css";

import { memo, useEffect, useLayoutEffect, useRef } from "react";
import { Slice } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { withToken } from "../auth-token";
import { getClientId } from "../client-id";
import { markdownImageUrl } from "../markdown-image";
import { codeBlock } from "../openwiki/code";
import { plugins } from "../openwiki/commands";
import { notify } from "../openwiki/dom";
import { imageSource } from "../openwiki/files";
import { createFind } from "../openwiki/find";
import { formatting } from "../openwiki/format";
import { setOpenWikiContext } from "../openwiki/host";
import { imageView } from "../openwiki/image";
import { openExternalLink } from "../openwiki/links";
import { openMarkdown, schema } from "../openwiki/markdown";
import { createOutline } from "../openwiki/outline";
import { slashMenu } from "../openwiki/slash";
import { tableControls } from "../openwiki/table-controls";

export interface OpenWikiMarkdownEditorProps {
	file: { cwd: string; path: string; name?: string };
	value: string;
	readOnly?: boolean;
	showOutline?: boolean;
	onChange: (next: string) => void;
	onOpenRelative?: (relativePath: string) => void;
}

function resolveDocRelativePath(docPath: string, relativeRef: string): string {
	const base = docPath.replaceAll("\\", "/").split("/").slice(0, -1);
	for (const part of relativeRef.replaceAll("\\", "/").split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") base.pop();
		else base.push(part);
	}
	return base.join("/");
}

function uint8ToBase64(data: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < data.length; i += 0x4000) {
		binary += String.fromCharCode(...data.subarray(i, i + 0x4000));
	}
	return btoa(binary);
}

/** 1:1 OpenIDEA Wiki (ProseMirror) rich Markdown editor hosted inside Lite IDE. */
export const OpenWikiMarkdownEditor = memo(function OpenWikiMarkdownEditor({
	file,
	value,
	readOnly = false,
	showOutline = true,
	onChange,
	onOpenRelative,
}: OpenWikiMarkdownEditorProps) {
	const hostRef = useRef<HTMLDivElement>(null);
	const mainRef = useRef<HTMLDivElement>(null);
	const scrollerRef = useRef<HTMLElement>(null);
	const editorElRef = useRef<HTMLDivElement>(null);
	const portalRef = useRef<HTMLDivElement>(null);
	const toastRef = useRef<HTMLDivElement>(null);

	const onChangeRef = useRef(onChange);
	const onOpenRelativeRef = useRef(onOpenRelative);
	const readOnlyRef = useRef(readOnly);
	const fileRef = useRef(file);
	onChangeRef.current = onChange;
	onOpenRelativeRef.current = onOpenRelative;
	readOnlyRef.current = readOnly;
	fileRef.current = file;

	const viewRef = useRef<EditorView | null>(null);
	const modelRef = useRef<ReturnType<typeof openMarkdown> | null>(null);
	const outlineRef = useRef<ReturnType<typeof createOutline> | null>(null);
	const findRef = useRef<ReturnType<typeof createFind> | null>(null);
	const formatRef = useRef<ReturnType<typeof formatting> | null>(null);
	const slashRef = useRef<ReturnType<typeof slashMenu> | null>(null);
	const lastEmittedRef = useRef<string | null>(null);
	const loadedFileKeyRef = useRef<string>("");

	// Keep the host bridge context pointing at the current file & portal.
	const syncHostContext = () => {
		const portal = portalRef.current;
		const toast = toastRef.current;
		if (!portal) return;
		setOpenWikiContext({
			portal,
			toast,
			host: {
				resolveImageUrl(relativePath: string) {
					return markdownImageUrl(relativePath, fileRef.current);
				},
				openRelativeFile(relativePath: string) {
					onOpenRelativeRef.current?.(relativePath);
				},
				async saveScreenshot(data, { basename, suggestedName }) {
					const currentFile = fileRef.current;
					if (!currentFile.cwd || !currentFile.path) return null;
					const res = await fetch(withToken("/api/markdown-screenshot"), {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							clientId: getClientId(),
							cwd: currentFile.cwd,
							docPath: currentFile.path,
							basename,
							suggestedName,
							dataBase64: uint8ToBase64(data),
						}),
					});
					if (!res.ok) return null;
					const body = (await res.json()) as { ok?: boolean; relativePath?: string };
					if (!body.ok || !body.relativePath) return null;
					return { relativePath: body.relativePath };
				},
			},
		});
	};

	useLayoutEffect(() => {
		const hostEl = hostRef.current;
		const mainEl = mainRef.current;
		const scroller = scrollerRef.current;
		const root = editorElRef.current;
		const portal = portalRef.current;
		if (!hostEl || !mainEl || !scroller || !root || !portal) return;

		syncHostContext();

		let refresh = 0;
		const outline = createOutline(hostEl, scroller);
		const find = createFind(() => viewRef.current ?? undefined, mainEl);
		const format = formatting(() => viewRef.current!);
		const slash = slashMenu((type) => void format.insert(type));
		outlineRef.current = outline;
		findRef.current = find;
		formatRef.current = format;
		slashRef.current = slash;

		const updateTools = () => {
			const view = viewRef.current;
			if (!view || view.isDestroyed) return;
			slash.update(view);
			format.update();
			find.refresh();
		};
		const refreshUI = () => {
			if (!refresh) {
				refresh = requestAnimationFrame(() => {
					refresh = 0;
					outline.refresh();
					updateTools();
				});
			}
		};

		const initialModel = openMarkdown(value);
		modelRef.current = initialModel;
		lastEmittedRef.current = value;
		loadedFileKeyRef.current = `${file.cwd}\0${file.path}`;
		outline.setName(file.name || file.path.split("/").at(-1) || "未命名");

		const initialState = EditorState.create({
			doc: initialModel.doc,
			plugins: [...plugins(() => void format.insert("link")), find.plugin, tableControls()],
		});

		const view = new EditorView(root, {
			state: initialState,
			editable: () => !readOnlyRef.current,
			attributes: () => ({
				role: "textbox",
				"aria-label": "Wiki 正文",
				"aria-multiline": "true",
				"aria-readonly": String(readOnlyRef.current),
				spellcheck: "false",
			}),
			nodeViews: {
				code_block: codeBlock((doc) => (modelRef.current ?? initialModel).serialize(doc)),
				image: imageView,
			},
			dispatchTransaction(this: EditorView, tr) {
				if (readOnlyRef.current && tr.docChanged) return;
				const next = this.state.apply(tr);
				const edited = next.doc !== this.state.doc;
				this.updateState(next);
				if (edited && modelRef.current) {
					const serialized = modelRef.current.serialize(next.doc);
					lastEmittedRef.current = serialized;
					onChangeRef.current(serialized);
					refreshUI();
				}
				if (!this.composing) updateTools();
			},
			handleKeyDown: (_, e) => slash.keydown(e),
			handleClickOn(editor, _, node, pos, e) {
				if (
					node.type.name !== "list_item" ||
					node.attrs.checked == null ||
					!(e.target as Element).closest("button.check")
				) {
					return false;
				}
				if (editor.editable) {
					editor.dispatch(
						editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: !node.attrs.checked }),
					);
				}
				return true;
			},
			handleDOMEvents: {
				focus() {
					syncHostContext();
					refreshUI();
				},
				blur() {
					slash.close();
					format.hide();
				},
				compositionend() {
					refreshUI();
				},
				beforeinput(editor, event) {
					if (
						!editor.editable ||
						event.isComposing ||
						!event.cancelable ||
						event.inputType !== "insertText" ||
						!event.data?.match(/[\r\n]/)
					) {
						return false;
					}
					const { $from, $to } = editor.state.selection;
					if (!$from.sameParent($to) || !$from.parent.type.spec.code) return false;
					event.preventDefault();
					editor.dispatch(editor.state.tr.insertText(event.data.replace(/\r\n?/g, "\n")).scrollIntoView());
					return true;
				},
				click(_, e) {
					const a = (e.target as Element).closest("a");
					if (a) {
						e.preventDefault();
						if (
							view.state.selection.empty &&
							!e.altKey &&
							e.button === 0 &&
							openExternalLink(a.getAttribute("href"))
						) {
							return true;
						}
						if (view.editable && view.state.selection.empty) void format.insert("link");
						return true;
					}
					return false;
				},
			},
			handlePaste(editor, e) {
				const data = e.clipboardData;
				const { $from, empty } = editor.state.selection;
				if (!data || !editor.editable || $from.parent.type.spec.code) return false;
				const image = data.files[0];
				if (!image?.type.startsWith("image/")) {
					if (
						!empty ||
						$from.depth !== 1 ||
						$from.parent.type !== schema.nodes.paragraph ||
						$from.parent.content.size
					) {
						return false;
					}
					const text = data.getData("text/plain");
					if (
						!/^(?:#{1,6} |[-*+] |\d+\. |```|~~~|> |\|.*\|[ \t]*$)/m.test(text) ||
						data.getData("text/html").includes("data-pm-slice")
					) {
						return false;
					}
					try {
						const { doc } = openMarkdown(text);
						editor.dispatch(editor.state.tr.replaceSelection(new Slice(doc.content, 0, 0)).scrollIntoView());
						return true;
					} catch {
						return false;
					}
				}
				const { doc } = editor.state;
				const selection = editor.state.selection;
				void image
					.arrayBuffer()
					.then((buf) => {
						if (doc !== editor.state.doc || !editor.editable) {
							notify("文档已变更，请重新粘贴图片。");
							return;
						}
						const node = schema.nodes.image.create({
							src: imageSource(new Uint8Array(buf)),
							alt: image.name,
						});
						editor.dispatch(editor.state.tr.setSelection(selection).replaceSelectionWith(node).scrollIntoView());
					})
					.catch((error) => notify(error instanceof Error ? error.message : String(error)));
				return true;
			},
		});
		viewRef.current = view;

		const onRootClick = (event: MouseEvent) => {
			if (
				!view.editable ||
				view.composing ||
				event.button !== 0 ||
				event.shiftKey ||
				event.ctrlKey ||
				event.metaKey ||
				event.altKey ||
				!window.getSelection()?.isCollapsed ||
				(event.target !== view.dom && event.target !== root)
			) {
				return;
			}
			const { doc } = view.state;
			if (doc.lastChild?.type !== schema.nodes.code_block) return;
			const block = view.nodeDOM(doc.content.size - doc.lastChild.nodeSize);
			if (!(block instanceof HTMLElement) || event.clientY < block.getBoundingClientRect().bottom) return;
			const tr = view.state.tr.insert(doc.content.size, schema.nodes.paragraph.create());
			tr.setSelection(TextSelection.create(tr.doc, doc.content.size + 1));
			view.dispatch(tr.setMeta("addToHistory", false).scrollIntoView());
			view.focus();
		};
		root.addEventListener("click", onRootClick);
		scroller.addEventListener("scroll", updateTools, { passive: true });
		window.addEventListener("resize", refreshUI);

		outline.refresh();
		refreshUI();

		return () => {
			if (refresh) cancelAnimationFrame(refresh);
			root.removeEventListener("click", onRootClick);
			scroller.removeEventListener("scroll", updateTools);
			window.removeEventListener("resize", refreshUI);
			slash.destroy();
			format.destroy();
			find.destroy();
			outline.destroy();
			view.destroy();
			portal.replaceChildren();
			viewRef.current = null;
			modelRef.current = null;
			outlineRef.current = null;
			findRef.current = null;
			formatRef.current = null;
			slashRef.current = null;
			setOpenWikiContext({ portal: null, toast: null, host: null });
		};
		// Mount ProseMirror once per editor instance; prop updates reconcile smoothly below.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Sync external value / file switch updates into ProseMirror without clobbering local typing.
	useEffect(() => {
		const view = viewRef.current;
		const scroller = scrollerRef.current;
		const outline = outlineRef.current;
		const find = findRef.current;
		const format = formatRef.current;
		const slash = slashRef.current;
		if (!view || view.isDestroyed || !scroller || !outline || !find || !format || !slash) return;

		syncHostContext();
		const nextFileKey = `${file.cwd}\0${file.path}`;
		const sameFile = loadedFileKeyRef.current === nextFileKey;
		outline.setName(file.name || file.path.split("/").at(-1) || "未命名");

		if (sameFile && value === lastEmittedRef.current) return;

		const oldPos = view.state.selection.head;
		const previousScroll = scroller.scrollTop;
		const nextModel = openMarkdown(value);
		modelRef.current = nextModel;
		lastEmittedRef.current = value;
		loadedFileKeyRef.current = nextFileKey;

		find.reset();
		slash.close();
		format.hide();

		let nextState = EditorState.create({
			doc: nextModel.doc,
			plugins: [...plugins(() => void format.insert("link")), find.plugin, tableControls()],
		});
		if (sameFile) {
			nextState = nextState.apply(
				nextState.tr.setSelection(
					TextSelection.near(nextState.doc.resolve(Math.min(oldPos, nextState.doc.content.size))),
				),
			);
		}
		view.updateState(nextState);
		scroller.scrollTop = sameFile ? previousScroll : 0;
		outline.refresh();
	}, [file.cwd, file.path, file.name, value]);

	// Sync readOnly changes cleanly.
	useEffect(() => {
		const view = viewRef.current;
		if (!view || view.isDestroyed) return;
		view.setProps({ editable: () => !readOnly });
		if (readOnly) {
			slashRef.current?.close();
			formatRef.current?.hide();
		}
	}, [readOnly]);

	// Sync desktop outline visibility cleanly from TopBar `···` menu.
	useEffect(() => {
		outlineRef.current?.setVisible(showOutline);
	}, [showOutline]);

	return (
		<div ref={hostRef} className="openwiki-host">
			<div ref={mainRef} className="openwiki-main">
				<section ref={scrollerRef} className="openwiki-scroll" aria-label="文档">
					<div ref={editorElRef} className="openwiki-editor" />
				</section>
			</div>
			<div ref={toastRef} className="openwiki-toast" role="status" hidden />
			<div ref={portalRef} className="openwiki-portal" />
		</div>
	);
});
