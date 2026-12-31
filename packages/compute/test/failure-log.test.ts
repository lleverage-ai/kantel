import { failureKind, failurePlace } from "@kantel/contracts/failure-log";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputeApi } from "../src/http.ts";
import { createStubBackend } from "../src/stub-backend.ts";

afterEach(() => vi.restoreAllMocks());

describe("a failure nobody expected", () => {
	it("is said by its kind and place, never its message", () => {
		const driver = Object.assign(new Error("duplicate key (name)=(secret)"), { code: "23505" });
		expect(failureKind(driver)).toBe("Error 23505");
		expect(failureKind(Object.assign(new Error("x"), { code: "a secret" }))).toBe("Error");
		expect(failureKind("secret")).toBe("string");
		expect(failurePlace("secret")).toBe("");
		const place = failurePlace(new TypeError("a secret\n    at secret (secret.ts:1:1)"));
		expect(place).toMatch(/^ at .*failure-log\.test\.ts:\d+:\d+/);
		expect(place).not.toContain("secret");
		// No path of the machine it runs on, and not the whole stack.
		expect(place).not.toContain("/");
		expect(place.split(" < ").length).toBeLessThanOrEqual(6);
	});

	it("is logged under the reference its caller is given, with the route as its template", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const api = createComputeApi({
			backend: createStubBackend(),
			authenticatePerson: async () => {
				throw new TypeError("a secret");
			},
		});
		const answer = (await api.fetch(
			new Request("https://kantel.test/v1/sandboxes/sbx_1", { headers: { authorization: "Bearer someone" } }),
		)) as Response;
		expect(answer.status).toBe(500);
		const { error } = (await answer.json()) as { error: { code: string; message: string } };
		expect(error.code).toBe("unavailable");
		const reference = /\((err_[0-9a-f]{10})\)$/.exec(error.message)?.[1];
		expect(reference).toBeDefined();
		expect(log.mock.calls).toEqual([
			[
				expect.stringMatching(
					new RegExp(
						`^kantel: GET /v1/sandboxes/\\{sandboxId\\} failed, ${reference}: TypeError at .*failure-log\\.test\\.ts`,
					),
				),
			],
		]);
		expect(String(log.mock.calls[0])).not.toContain("secret");
		await api.close();
	});
});
