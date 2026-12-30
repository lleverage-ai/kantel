import { type AuthenticatePerson, type ComputeApi, createComputeApi, type PersonIdentity } from "@kantel/compute";
import { createStubBackend } from "@kantel/compute/stub";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryBundleStore } from "../src/bundles.ts";

const PEOPLE: Readonly<Record<string, PersonIdentity>> = {
	"Bearer ada": { userId: "u_ada", name: "Ada", superAdmin: true },
	"Bearer bob": { userId: "u_bob", name: "Bob" },
};

const authenticatePerson: AuthenticatePerson = async (request) => PEOPLE[request.headers.get("authorization") ?? ""];

const opened: ComputeApi[] = [];

afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

async function whoami(api: ComputeApi, token: string) {
	const response = await api.fetch(
		new Request("https://kantel.test/v1/whoami", { headers: { authorization: `Bearer ${token}` } }),
	);
	expect(response?.status).toBe(200);
	return (await response?.json()) as {
		readonly features?: {
			readonly accountHosts: boolean;
			readonly mounts: boolean;
			readonly stickyDisks: boolean;
			readonly templates: boolean;
			readonly images: boolean;
			readonly githubRunners: boolean;
		};
	};
}

describe("GET /v1/whoami features", () => {
	it("reports all optional features as false when none are enabled", async () => {
		const api = createComputeApi({
			backend: createStubBackend(),
			authenticatePerson,
		});
		opened.push(api);

		const caller = await whoami(api, "ada");
		expect(caller.features).toEqual({
			accountHosts: false,
			mounts: false,
			stickyDisks: false,
			templates: false,
			images: false,
			githubRunners: false,
		});
	});

	it("reports each enabled feature accurately for both people and API keys", async () => {
		const api = createComputeApi({
			backend: createStubBackend(),
			authenticatePerson,
			accountHosts: true,
			stickyDisks: true,
			templates: true,
			githubRunners: {},
			baseImages: {
				indexUrl: "https://images.kantel.test/index.json",
				index: async () => undefined,
			},
			mounts: {
				bundles: createMemoryBundleStore(),
			},
		});
		opened.push(api);

		const personCaller = await whoami(api, "bob");
		expect(personCaller.features).toEqual({
			accountHosts: true,
			mounts: true,
			stickyDisks: true,
			templates: true,
			images: true,
			githubRunners: true,
		});

		// Create an API key and verify key callers receive the same deployment feature flags.
		const createKey = await api.fetch(
			new Request("https://kantel.test/v1/api-keys", {
				method: "POST",
				headers: { authorization: "Bearer bob", "content-type": "application/json" },
				body: JSON.stringify({ name: "ci", preset: "read-only" }),
			}),
		);
		expect(createKey?.status).toBe(201);
		const created = (await createKey?.json()) as { readonly secret: string };

		const keyCaller = await whoami(api, created.secret);
		expect(keyCaller.features).toEqual({
			accountHosts: true,
			mounts: true,
			stickyDisks: true,
			templates: true,
			images: true,
			githubRunners: true,
		});
	});
});
