import { expect, test } from "vitest";
import { compactWorkspacePath } from "../../web/src/display-path.js";
test("workspace paths abbreviate home and long middle sections on either platform", () => {
	expect(compactWorkspacePath("/Users/alice/projects/lite-ide")).toBe("~/projects/lite-ide");
	expect(compactWorkspacePath("/home/alice/projects/team/lite-ide")).toBe("~/projects/…/lite-ide");
	expect(compactWorkspacePath("C:\\Users\\alice\\projects\\team\\lite-ide")).toBe("~/projects/…/lite-ide");
	expect(compactWorkspacePath("/srv/work/project")).toBe("/srv/…/project");
});
