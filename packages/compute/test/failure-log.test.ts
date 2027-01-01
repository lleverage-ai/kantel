import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { failureKind, failurePlace, loggedAs } from "@kantel/contracts/failure-log";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createComputeApi } from "../src/http.ts";
import { createMemoryStore } from "../src/store.ts";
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

describe("a failure its work goes on without", () => {
	it("is logged with what it was on, never its message, and not where the record only moved on or went", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(loggedAs("a test's work", "sbx_1")(new KantelError("not_found", "No such sandbox"))).toBeUndefined();
		expect(loggedAs("a test's work", "sbx_1")(new KantelError("conflict", "The sandbox is stopped"))).toBeUndefined();
		expect(log).not.toHaveBeenCalled();
		// The second within the minute is only counted.
		for (const id of ["sbx_2", "sbx_3"])
			expect(loggedAs("a test's work", id)(new TypeError("a secret"))).toBeUndefined();
		expect(log.mock.calls).toEqual([
			[expect.stringMatching(/^kantel: a test's work failed for sbx_2 \(TypeError\) at .*failure-log\.test\.ts/)],
		]);
		expect(String(log.mock.calls[0])).not.toContain("secret");
	});

	it("is logged for a sandbox that runs on without its environment's set-up", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const store = createMemoryStore();
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			secretsKey: Buffer.alloc(32, 7).toString("base64"),
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom" }),
		});
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		const environment = await tom.createEnvironment({ name: "code" });
		await tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: "a secret" });
		const update = store.sandboxes.update.bind(store.sandboxes);
		vi.spyOn(store.sandboxes, "update").mockImplementation(async (id, ...rest) => {
			if ((await store.sandboxes.get(id))?.state === "running") throw new Error("the store is away");
			return update(id, ...rest);
		});
		const made = await tom.createSandbox({ type: "microvm", environment: "code", wait: true });
		expect(made.state).toBe("running");
		expect(log.mock.calls.flat()).toContainEqual(
			expect.stringMatching(new RegExp(`^kantel: environment set-up failed for ${made.id} \\(Error\\)`)),
		);
		vi.restoreAllMocks();
		await api.close();
	});
});
