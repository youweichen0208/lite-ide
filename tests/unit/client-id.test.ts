import { describe, expect, it } from "vitest";
import { isValidClientId } from "../../server/client-id.js";

describe("isValidClientId", () => {
	it("accepts UUIDs and plain slugs", () => {
		for (const id of ["3f2b8a52-1d0c-4a37-9a1e-8f7b6c5d4e3a", "tester", "settings-test-client", "a.b_c-d", "A".repeat(128)]) {
			expect(isValidClientId(id), id).toBe(true);
		}
	});

	it("rejects anything that could escape directories or is not a string", () => {
		for (const id of ["", ".", "..", "../x", "a/b", "a\\b", ".hidden", "-x", "a b", "x\0y", "A".repeat(129), 5, null, {}, []]) {
			expect(isValidClientId(id), String(id)).toBe(false);
		}
	});
});
