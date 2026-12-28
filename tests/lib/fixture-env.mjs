import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

/** Create an isolated LITE_IDE_DATA_DIR and HOME inside a temp test directory. */
export function fixtureDataDir(root) {
	const data = resolve(root);
	mkdirSync(data, { recursive: true });
	return data;
}

export function profileEnv(root) {
	const data = fixtureDataDir(root);
	const home = join(data, "home");
	mkdirSync(home, { recursive: true });
	return {
		HOME: home,
		USERPROFILE: home,
		LITE_IDE_DATA_DIR: data,
		LITE_IDE_OFFLINE: "1",
	};
}

export const wikiFixtureEnv = profileEnv;
