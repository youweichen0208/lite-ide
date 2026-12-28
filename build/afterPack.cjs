// electron-builder afterPack hook:
// - Windows: builds a console-subsystem copy (`lite-ide-console.exe`) for ConPTY
//   and patches node-pty helpers before packaging.
// - macOS: applies free ad-hoc signing (`codesign --force --deep --sign -`) so
//   Apple Silicon does not treat the unsigned app as damaged.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function prepareConsoleHost(directory, executableBase) {
	const vswhere = path.join(process.env["ProgramFiles(x86)"], "Microsoft Visual Studio", "Installer", "vswhere.exe");
	const tools = execFileSync(vswhere, [
		"-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
		"-find", "VC\\Tools\\MSVC\\**\\bin\\Hostx64\\x64\\editbin.exe", "-utf8",
	], { encoding: "utf8" }).trim().split(/\r?\n/).filter(Boolean);
	const editbin = tools.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1);
	if (!editbin) throw Error("Install MSVC x64 Build Tools to build the desktop console host");
	const target = path.join(directory, "lite-ide-console.exe");
	fs.copyFileSync(path.join(directory, executableBase + ".exe"), target);
	execFileSync(editbin, ["/NOLOGO", "/SUBSYSTEM:CONSOLE", target], { stdio: "inherit" });
}

// electron-builder strips `**/*.d.ts` from node_modules by default, which breaks
// bundled `tsgo` (`@typescript/typescript-*/lib/tsc`) because it requires sibling
// `lib/lib.*.d.ts` files at runtime. Restore them before code signing.
function restoreTsgoLibs(projectDir, packagedRoot) {
	const pkgTsDir = path.join(packagedRoot, "node_modules", "@typescript");
	if (!fs.existsSync(pkgTsDir)) return;
	for (const entry of fs.readdirSync(pkgTsDir, { withFileTypes: true })) {
		if (!entry.isDirectory() || !entry.name.startsWith("typescript-")) continue;
		const srcLib = path.join(projectDir, "node_modules", "@typescript", entry.name, "lib");
		const dstLib = path.join(pkgTsDir, entry.name, "lib");
		if (!fs.existsSync(srcLib) || !fs.existsSync(dstLib)) continue;
		let copied = 0;
		for (const file of fs.readdirSync(srcLib)) {
			if (!file.endsWith(".d.ts")) continue;
			fs.copyFileSync(path.join(srcLib, file), path.join(dstLib, file));
			copied++;
		}
		console.log(`[afterPack] restored ${copied} tsgo lib .d.ts files for @typescript/${entry.name}`);
	}
}

module.exports = async function afterPack(context) {
	const product = context.packager.appInfo.productFilename;
	const executableBase = context.packager.executableName || product;
	const packagedRoot = context.electronPlatformName === "darwin"
		? path.join(context.appOutDir, `${product}.app`, "Contents/Resources/app")
		: path.join(context.appOutDir, "resources/app");

	restoreTsgoLibs(context.packager.projectDir, packagedRoot);

	if (context.electronPlatformName === "win32") {
		prepareConsoleHost(context.appOutDir, executableBase);
		const { patchWindowsPtyFiles } = require(path.join(packagedRoot, "dist/server/patch-windows-pty.js"));
		patchWindowsPtyFiles(path.join(packagedRoot, "node_modules/node-pty"));
		return;
	}

	if (context.electronPlatformName !== "darwin") return;

	const appPath = path.join(context.appOutDir, `${product}.app`);
	if (!fs.existsSync(appPath)) {
		console.warn(`[afterPack] 没找到 ${appPath}，跳过 ad-hoc 签名`);
		return;
	}

	console.log(`[afterPack] ad-hoc 签名 ${appPath} ...`);
	execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
		stdio: "inherit",
	});
	console.log("[afterPack] ad-hoc 签名完成");
};
