#!/usr/bin/env node
// Runs before build. Never use dist as proof that an old server import is valid.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { isBuiltin, createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve as resolveImport } from "import-meta-resolve";
import ts from "typescript";
import { parse } from "yaml";

const isFile = path => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const read = path => readFileSync(path, "utf8");

function* sources(dir, pattern = /\.[cm]?[jt]sx?$/) {
	for (const e of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, e.name);
		if (e.isDirectory() && !["scratch", "node_modules"].includes(e.name)) yield* sources(path, pattern);
		else if (e.isFile() && pattern.test(e.name)) yield path;
	}
}

function moduleSpecifier(node) {
	const parent = node.parent;
	return (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node
		|| ts.isCallExpression(parent) && parent.arguments[0] === node &&
			["import", "require", "require.resolve", "import.meta.resolve"].includes(parent.expression.getText())
		|| ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)
		|| ts.isNewExpression(parent) && parent.expression.getText() === "URL" && parent.arguments?.[0] === node;
}

function validModule(root, file, specifier, commonJS) {
	if (isBuiltin(specifier)) return true;
	if (specifier.startsWith(".")) {
		const path = resolve(dirname(file), specifier);
		const output = relative(join(root, "dist"), path);
		if (output.startsWith("server" + sep)) return isFile(join(root, output.replace(/\.js$/, ".ts")));
		if (isFile(path)) return true;
		if (/\.[cm]?jsx?$/.test(file)) return false;
	}
	if (!commonJS && /\.[cm]?tsx?$/.test(file)) {
		return !!ts.resolveModuleName(specifier, file, { moduleResolution: ts.ModuleResolutionKind.Bundler }, ts.sys).resolvedModule;
	}
	try {
		const resolved = commonJS ? createRequire(file).resolve(specifier) : fileURLToPath(resolveImport(specifier, pathToFileURL(file).href));
		return isFile(resolved);
	} catch { return false; }
}

export function checkTestIntegrity(root) {
	const errors = [];
	const scripts = JSON.parse(read(join(root, "package.json"))).scripts;
	const entry = (file, name) => {
		if (!isFile(join(root, name))) errors.push(`${file}: missing entry ${name}`);
	};
	function commands(file, command) {
		for (const [, path] of command.matchAll(/(?:^|[\s"'])(?:\.\/)?(tests\/[\w./-]+\.(?:[mc]?[jt]sx?|ps1))\b/g)) entry(file, path);
		for (const [, name] of command.matchAll(/\bnpm run(?:-script)?\s+([\w][\w:.-]*)\b/g)) {
			if (!Object.hasOwn(scripts, name)) errors.push(`${file}: missing npm script ${name}`);
		}
	}
	for (const [name, command] of Object.entries(scripts)) commands("package.json#" + name, command);
	const workflows = join(root, ".github/workflows");
	if (statSync(workflows, { throwIfNoEntry: false })?.isDirectory()) {
		for (const name of readdirSync(workflows).filter(n => /\.ya?ml$/.test(n))) {
			const workflow = parse(read(join(workflows, name)));
			for (const job of Object.values(workflow.jobs ?? {})) for (const step of job.steps ?? []) {
				if (step.run) commands(name, step.run);
			}
		}
	}

	let files = 0, smoke = 0;
	const defaults = new Set();
	for (const path of sources(join(root, "tests"))) {
		files++;
		const file = relative(root, path).split(sep).join("/");
		const source = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true);
		const error = (node, message) => errors.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}: ${message}`);
		for (const d of source.parseDiagnostics) errors.push(`${file}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
		function visit(node) {
			if (file === "tests/run-smoke.mjs" && ts.isVariableDeclaration(node) && node.name.text === "ALL" && ts.isArrayLiteralExpression(node.initializer)) {
				for (const item of node.initializer.elements) {
					const name = item.text;
					if (!ts.isStringLiteralLike(item) || !/^[\w-]+$/.test(name) || defaults.has(name) || /(?:^|-)live(?:-|$)/.test(name)) {
						error(item, "invalid, repeated or live smoke default " + item.getText(source)); continue;
					}
					defaults.add(name);
					entry(file, `tests/${name}.mjs`); smoke++;
				}
			}
			if (ts.isPropertyAssignment(node) && node.name.text === "executablePath" && ts.isBinaryExpression(node.initializer)) {
				const { left, operatorToken, right } = node.initializer;
				if ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(operatorToken.kind)
					&& ts.isIdentifier(left) && left.text === "CHROME_PATH"
					&& ts.isCallExpression(right) && right.expression.getText(source) === "chromium.executablePath") {
					error(node, "pass CHROME_PATH directly so Playwright can select its headless shell");
				}
			}
			if (ts.isPropertyAssignment(node) && node.name.text === "type" && ts.isStringLiteralLike(node.initializer)
				&& /^terminal_(create|input|resize|replay|kill|rename|output|exit|list)$/.test(node.initializer.text)
				&& node.parent.properties.some(property => property.name?.text === "conversationId")) {
				error(node, node.initializer.text + " must use workspaceId instead of conversationId");
			}
			if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateTail(node) || ts.isTemplateMiddle(node)) {
				const parent = node.parent;
				const imported = moduleSpecifier(node) && !ts.isNewExpression(parent);
				if (imported && !validModule(root, path, node.text, ts.isCallExpression(parent) && parent.expression.getText(source) === "require")) {
					error(node, "unresolved import " + node.text);
				}
			}
			ts.forEachChild(node, visit);
		}
		visit(source);
	}
	if (!smoke) errors.push("tests/run-smoke.mjs: missing smoke defaults");
	return { errors, files, smoke };
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === script) {
	const { errors, files, smoke } = checkTestIntegrity(dirname(dirname(script)));
	for (const message of errors) console.error(message);
	console.log(`Checked ${files} test files, ${smoke} smoke defaults, npm and CI entries. ${errors.length} errors.`);
	if (errors.length) process.exitCode = 1;
}
