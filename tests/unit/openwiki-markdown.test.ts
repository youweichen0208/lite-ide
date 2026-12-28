import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import MarkdownIt from "markdown-it";
import { history, redo, undo } from "prosemirror-history";
import { EditorState } from "prosemirror-state";
import {
	addColumnAfter,
	CellSelection,
	deleteColumn,
	selectedRect,
	splitCell,
	TableMap,
} from "prosemirror-tables";
import { Transform } from "prosemirror-transform";
import { afterEach, describe, expect, it } from "vitest";
import { saveMarkdownScreenshot } from "../../server/markdown-images.js";
import { localPath } from "../../web/src/openwiki/assets.js";
import { openMarkdown, printMarkdown, schema } from "../../web/src/openwiki/markdown.js";
import { mergeSelection, normalizeTable, resetWidths } from "../../web/src/openwiki/table-actions.js";

const SAMPLE_NOTES = `# 1. module

python 本身有很多现成功能（专业叫法：**模块 Module**）。

## 1.1 import: 把整个工具箱搬过来

当你写<mark>import 工具箱名</mark>时，必须喊出<mark>工具箱名.工具名</mark>。

\`\`\`python
import math  # 工具箱

print(math.sqrt(16))
\`\`\`

- **优点**：知道<mark>sqrt</mark>来自<mark>math</mark>。
`;

const VALID_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

describe("openwiki markdown lossless round-trip", () => {
	it("parses Feishu-style notes with headings, highlight marks, and Python code blocks", () => {
		const { doc, serialize } = openMarkdown(SAMPLE_NOTES);
		doc.check();
		expect(doc.child(0).attrs.level).toBe(1);
		expect(doc.child(2).attrs.level).toBe(2);
		expect(doc.child(3).child(1).marks[0]?.type.name).toBe("highlight");
		expect(doc.child(4).attrs.params).toBe("python");
		expect(doc.child(4).textContent.split("\n").length).toBe(3);
		expect(serialize(doc)).toBe(SAMPLE_NOTES);

		const edited = new Transform(doc).replaceWith(1, 2, schema.text("I")).doc;
		expect(serialize(edited)).toBe(SAMPLE_NOTES.replace("1. module", "I. module"));
	});

	it("preserves frontmatter, reference definitions, CRLF, indentation, and blank lines around an edit", () => {
		const original =
			"\uFEFF---\r\ntitle: 测试\r\n---\r\n\r\n\r\n*   [a][ref]\r\n*   b\r\n\r\nTitle\r\n=====\r\n\r\n[ref]: ./a.md \"note\"\r\n\r\n<!-- stored -->\r\n";
		const { doc, serialize } = openMarkdown(original);
		doc.check();
		expect(doc.childCount).toBe(5);
		const headingPos = doc.child(0).nodeSize + doc.child(1).nodeSize + 1;
		const edited = new Transform(doc).replaceWith(headingPos, headingPos + 5, schema.text("新标题")).doc;
		expect(serialize(edited)).toBe(original.replace("Title\r\n=====", "# 新标题"));
	});

	it("round-trips tasks, tables, code fences, inline HTML, and lists", () => {
		for (const md of [
			"- [ ] 早上\n- [x] 下午",
			"| 甲 | 乙 |\n| :--- | ---: |\n| **一** | a\\|b |",
			"<mark>高亮</mark>和<u>下划线</u>与~~过期~~",
			"````ts\nconst code = \"```\";\n````",
			"1. foo\n2. bar",
			"> yes\n>\n> no",
			"a <sup>2</sup> b",
			"![](./file.png)",
			"[链接](docs/a.md)",
		]) {
			const { doc } = openMarkdown(md);
			doc.check();
			const output = printMarkdown(doc);
			expect(openMarkdown(output).doc.toJSON()).toEqual(doc.toJSON());
		}
	});

	it("preserves wiki links and highlight colors while rejecting unsafe inline style attributes", () => {
		const original =
			"参见 [[知识库/页面|小节]] 和 [[首页]]，<mark style=\"background-color: #ccebc5\">已读</mark>。";
		const { doc, serialize } = openMarkdown(original);
		const p = doc.firstChild!;
		expect(p.textContent).toBe("参见 小节 和 首页，已读。");
		expect(p.child(1).marks[0]?.attrs.target).toBe("知识库/页面");
		expect(p.child(5).marks[0]?.attrs.color).toBe("#ccebc5");
		expect(serialize(new Transform(doc).insert(1, schema.text("A")).doc)).toBe("A" + original);
		expect(
			openMarkdown("<mark style=\"background:url(https://example.com)\">x</mark>").doc.firstChild!.firstChild!
				.type.name,
		).toBe("raw_inline");
	});
});

describe("openwiki layout, code indent, and path security", () => {
	it("keeps code indentation purely presentational without mutating code whitespace", () => {
		const fence = "~~~python title=demo\nif True:\n    print(1)\n~~~";
		for (const indent of [1, 2, 3]) {
			const source = `<!-- openwiki:code-indent-${indent} -->\n\n${fence}`;
			const { doc, serialize } = openMarkdown(source);
			expect(doc.firstChild!.attrs.indent).toBe(indent);
			expect(doc.firstChild!.attrs.params).toBe("python title=demo");
			expect(doc.firstChild!.textContent).toBe("if True:\n    print(1)");
			expect(serialize(doc)).toBe(source);
			expect(openMarkdown(printMarkdown(doc)).doc.eq(doc)).toBe(true);
		}
	});

	it("round-trips columns, callout, alignment, and headerless tables", () => {
		for (const value of [
			"<!-- openwiki:columns -->\n\n## **left**\n\nsecond\n\n<!-- openwiki:column-break -->\n\n- [x] right\n\n<!-- openwiki:end-columns -->",
			"<!-- openwiki:callout -->\n\n> note\n\n<!-- openwiki:end-callout -->",
			"<!-- openwiki:center -->\n\n## Heading",
			"<!-- openwiki:right -->\n\n**text**",
			"<!-- openwiki:no-header -->\n| a | b |\n| :--- | ---: |\n| x | y |",
		]) {
			const { doc } = openMarkdown(value);
			expect(doc.childCount).toBe(1);
			expect(doc.firstChild!.type.name).not.toBe("raw_block");
			expect(openMarkdown(printMarkdown(doc)).doc.eq(doc)).toBe(true);
		}
	});

	it("rejects hidden paths, escapes, and URI schemes in localPath()", () => {
		expect(localPath("../img/a%20b.png")).toBe("../img/a b.png");
		for (const bad of [
			"/tmp/a",
			"//host/a",
			"a%2fb",
			"a%5Cb",
			"%252e%252e/a",
			"a%00",
			"file:///x",
			"C:/x",
			"a#b",
			"a?b",
			"bad%",
			".git/config",
			"../.scratch/shot.png",
			"./%2escratch/shot.png",
			"../.ssh/id_rsa",
			"./.env",
		]) {
			expect(localPath(bad)).toBeNull();
		}
	});
});

describe("openwiki tables", () => {
	const grid =
		"| A | B | C |\n| :--- | ---: | :---: |\n| **one** | [two](./a.md) | 3 |\n| ![a](./p.png) | x\\|y | 6 |";
	const marker = (data: unknown) => `<!-- openwiki:table-v1 ${JSON.stringify(data)} -->\n`;
	const meta = { header: true, rows: 3, widths: [126, 88, 142], spans: [] as number[][] };

	it("merges across header, preserves widths, supports undo/redo, split, and reset", () => {
		const source = marker(meta) + grid;
		const { doc, serialize } = openMarkdown(source);
		const map = TableMap.get(doc.firstChild!);
		let state = EditorState.create({
			doc,
			plugins: [history()],
			selection: CellSelection.create(doc, 1 + map.map[7], 2),
		});
		const apply = (tr: any) => {
			state = state.apply(tr);
			state.doc.check();
		};
		const check = () => {
			expect(TableMap.get(state.doc.firstChild!).problems).toBeNull();
			expect(openMarkdown(serialize(state.doc)).doc.eq(state.doc)).toBe(true);
		};

		expect(mergeSelection(state, apply)).toBe(true);
		check();
		const saved = serialize(state.doc);
		expect(saved).toMatch(/A<br>B<br>\*\*one\*\*<br>\[two\].*<br>!\[a\].*<br>x\\\|y/);
		expect(saved).toMatch(/\[0,0,3,2\]/);
		expect(new MarkdownIt({ html: true }).render(saved)).toMatch(/<table>/);

		expect(undo(state, apply)).toBe(true);
		expect(serialize(state.doc)).toBe(source);
		expect(redo(state, apply)).toBe(true);
		expect(serialize(state.doc)).toBe(saved);

		for (const [cmd, action] of [
			[splitCell, "split"],
			[addColumnAfter, "column-after"],
			[deleteColumn, "delete-column"],
		] as const) {
			const rect = selectedRect(state);
			expect(cmd(state, (tr) => apply(normalizeTable(tr, rect, action)))).toBe(true);
			check();
		}

		expect(resetWidths(state, apply)).toBe(true);
		expect(serialize(state.doc).includes("openwiki:")).toBe(false);
		check();
	});

	it("falls back safely to raw_block when table metadata is corrupt or overlapping", () => {
		const source = marker({ ...meta, spans: [[0, 0, 1, 2]] }) + grid;
		const { doc, serialize } = openMarkdown(source);
		expect(doc.firstChild!.type.name).toBe("raw_block");
		expect(serialize(doc)).toBe(source);
	});
});

describe("saveMarkdownScreenshot server storage", () => {
	const temps: string[] = [];
	afterEach(() => {
		while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
	});

	it("saves PNG next to markdown doc, increments sequence, deduplicates identical sibling, and rejects hidden dirs/non-PNG", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-openwiki-shot-"));
		temps.push(root);
		mkdirSync(join(root, "docs"), { recursive: true });
		mkdirSync(join(root, ".scratch"), { recursive: true });
		writeFileSync(join(root, "docs/note.md"), "# Note\n");
		writeFileSync(join(root, ".scratch/draft.md"), "# Hidden\n");

		const first = saveMarkdownScreenshot(root, "docs/note.md", VALID_1X1_PNG_BASE64, {
			suggestedName: "2026-12-28-screenshot-01.png",
		});
		expect(first).toEqual({ relativePath: "./2026-12-28-screenshot-01.png", dirRel: "docs" });
		expect(readFileSync(join(root, "docs/2026-12-28-screenshot-01.png")).toString("base64")).toBe(
			VALID_1X1_PNG_BASE64,
		);

		// Identical bytes + matching basename reuses existing file without creating a duplicate.
		const deduped = saveMarkdownScreenshot(root, "docs/note.md", VALID_1X1_PNG_BASE64, {
			basename: "2026-12-28-screenshot-01.png",
		});
		expect(deduped.relativePath).toBe("./2026-12-28-screenshot-01.png");

		// Second save allocates -02.png.
		const second = saveMarkdownScreenshot(root, "docs/note.md", VALID_1X1_PNG_BASE64, {
			suggestedName: "2026-12-28-screenshot-01.png",
		});
		expect(second.relativePath).toBe("./2026-12-28-screenshot-02.png");

		// Rejects hidden directory notes and non-PNG payloads.
		expect(() => saveMarkdownScreenshot(root, ".scratch/draft.md", VALID_1X1_PNG_BASE64)).toThrow(
			/Hidden directory/,
		);
		expect(() =>
			saveMarkdownScreenshot(root, "docs/note.md", Buffer.from("not a png").toString("base64")),
		).toThrow(/PNG/);
	});
});
