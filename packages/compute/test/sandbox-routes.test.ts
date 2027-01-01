import { createKantelClient } from "@kantel/api/sdk";
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { createComputeApi } from "../src/http.ts";
import { type AnyOf, type ComputeStore, createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { BASE_URL, opened, PEOPLE, setup } from "./service-fixture.ts";

describe("listing sandboxes", () => {
	it("lists the sandboxes of exactly one name, stopped ones too", async () => {
		const { tom: client } = setup();
		const [web, again] = [
			await client.createSandbox({ name: "web", wait: true }),
			await client.createSandbox({ name: "web" }),
		];
		await client.createSandbox({ name: "web-2" });
		await client.stopSandbox(web.id, { wait: true });
		const { items } = await client.listSandboxes({ name: "web", all: true });
		expect(items.map((item) => item.id).sort()).toEqual([web.id, again.id].sort());
	});

	it("does not block listSandboxes on backend usageReports catch-up", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const stub = createStubBackend({ now: () => clock });
		let reportCalls = 0;
		let releaseReports: (() => void) | undefined;
		const backend: SandboxBackend = {
			...stub,
			async usageReports(since, until) {
				reportCalls += 1;
				await new Promise<void>((resolve) => {
					releaseReports = resolve;
				});
				return stub.usageReports ? stub.usageReports(since, until) : [];
			},
		};
		const api = createComputeApi({
			backend,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		// With no running sandboxes, listSandboxes doesn't even invoke usageReports.
		clock += 10_000;
		expect((await tom.listSandboxes()).items).toEqual([]);
		expect(reportCalls).toBe(0);

		// With a running sandbox, listSandboxes resolves without waiting for usageReports.
		await tom.createSandbox({ wait: true });
		clock += 10_000;
		const listed = await tom.listSandboxes();
		expect(listed.items).toHaveLength(1);
		expect(reportCalls).toBe(1);
		releaseReports?.();
		await api.service.idle();
	});

	it("passes ?name= to store.sandboxes.listNewest so name filtering happens in SQL", async () => {
		const store = createMemoryStore();
		const listFilters: unknown[] = [];
		const watched: ComputeStore = {
			...store,
			sandboxes: {
				...store.sandboxes,
				listNewest: (where, options) => {
					listFilters.push({ ...where, ...options.filter });
					return store.sandboxes.listNewest(where, options);
				},
			},
		};
		const { tom } = setup(undefined, { store: watched });
		const target = await tom.createSandbox({ name: "alpha", wait: true });
		await tom.createSandbox({ name: "beta", wait: true });

		listFilters.length = 0;
		const listed = await tom.listSandboxes({ name: "alpha" });
		expect(listed.items.map((item) => item.id)).toEqual([target.id]);
		expect(listFilters).toContainEqual(expect.objectContaining({ accountId: target.accountId, name: "alpha" }));
	});

	it("reads the states it shows from the store in one paged read, never the account's deleted sandboxes, newest first", async () => {
		const store = createMemoryStore();
		const asked: { where: Partial<StoredSandbox>; anyOf?: AnyOf<StoredSandbox> }[] = [];
		const watched: ComputeStore = {
			...store,
			sandboxes: {
				...store.sandboxes,
				listNewest: (where, options) => {
					asked.push({ where: { ...where }, ...(options.anyOf === undefined ? {} : { anyOf: options.anyOf }) });
					return store.sandboxes.listNewest(where, options);
				},
			},
		};
		const { tom } = setup(createStubBackend(), { store: watched });
		const gone = await tom.createSandbox({ wait: true, name: "gone" });
		await tom.deleteSandbox(gone.id);
		const stopped = await tom.createSandbox({ wait: true, name: "stopped" });
		await tom.stopSandbox(stopped.id, { wait: true });
		const running = await tom.createSandbox({ wait: true, name: "running" });
		expect((await store.sandboxes.get(gone.id))?.state).toBe("deleted");

		asked.splice(0);
		expect((await tom.listSandboxes()).items.map((item) => item.id)).toEqual([running.id]);
		expect((await tom.listSandboxes({ all: true })).items.map((item) => item.id)).toEqual([running.id, stopped.id]);
		expect((await tom.listSandboxes({ state: "stopped" })).items.map((item) => item.id)).toEqual([stopped.id]);
		// One paged read per list, each naming the states it shows, never `deleted`.
		const lists = asked.filter(({ where }) => where.accountId !== undefined && where.ownerUserId === undefined);
		expect(lists).toHaveLength(3);
		for (const { anyOf } of lists) {
			expect(anyOf?.state?.length).toBeGreaterThan(0);
			expect(anyOf?.state).not.toContain("deleted");
		}
	});
});

describe("reading a sandbox", () => {
	it("refreshes getSandbox from the record persisted by catchUpUsage on the first read", async () => {
		let clock = Date.UTC(2026, 0, 1);
		const stub = createStubBackend({ now: () => clock });
		const api = createComputeApi({
			backend: stub,
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
			now: () => clock,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		// Advance past multiple 5-minute rollup buckets so catchUpUsage persists closed rollups and peaks through patchSandbox.
		clock += 11 * 60_000;
		const first = await tom.getSandbox(sandbox.id);
		const second = await tom.getSandbox(sandbox.id);
		expect(first.usage?.recentCpu.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(first.usage?.peakCpu).toBeDefined();
		expect(first.usage).toEqual(second.usage);
	});
});

describe("updating a sandbox", () => {
	it("skips reading the account unless visibility is set to organisation", async () => {
		const store = createMemoryStore();
		let accountGets = 0;
		const watched: ComputeStore = {
			...store,
			accounts: {
				...store.accounts,
				get: (id) => {
					accountGets += 1;
					return store.accounts.get(id);
				},
			},
		};
		const { tom } = setup(undefined, { store: watched });
		const sandbox = await tom.createSandbox({ name: "box", wait: true });

		accountGets = 0;
		await tom.updateSandbox(sandbox.id, { labels: { env: "prod" }, name: "renamed" });
		// Only auth/access may read the account; updateSandbox itself does not add a second read.
		const withoutOrgVisibility = accountGets;

		accountGets = 0;
		await expect(tom.updateSandbox(sandbox.id, { visibility: "organisation" })).rejects.toMatchObject({
			code: "invalid",
		});
		expect(accountGets).toBe(withoutOrgVisibility + 1);
	});
});

describe("sandbox shapes", () => {
	it("says what shapes may be asked for: an isolate's memory and, on a host that makes them, any microVM", async () => {
		const { tom } = setup();
		const shapes = await tom.getSandboxShapes();
		expect(shapes.isolate).toEqual({ memoryMb: { min: 128, max: 512, step: 64, default: 256 }, enforced: false });
		expect(shapes.microvm).toMatchObject({
			vcpus: { min: 1, max: 32, step: 1, default: 2 },
			memoryMb: { min: 512, step: 512, default: 4096 },
			memoryMbPerVcpu: { min: 512, max: 8192 },
			custom: true,
		});
		expect(shapes.microvm?.presets.map((preset) => preset.name)).toEqual(["small", "default", "large", "xlarge"]);
		// Hosts keep no warm pools, so no preset says it is warm.
		expect(shapes.microvm?.presets.some((preset) => "warm" in preset)).toBe(false);
	});

	it("answers rates only where the deployment has set its own, as placeholders are no prices", async () => {
		for (const mode of ["hosted", "selfhosted"] as const) {
			const unpriced = setup(undefined, { mode });
			expect((await unpriced.tom.getSandboxShapes()).rates).toBeUndefined();
			// A cost is still answered: scripts read it.
			expect((await unpriced.tom.createSandbox({ type: "isolate", wait: true })).cost.ratePerHour).toBeGreaterThan(0);
			const rates = { currency: "EUR", microvmPerVcpuHour: 0.5, microvmPerGbHour: 0.25, isolatePerGbHour: 0.125 };
			expect((await setup(undefined, { mode, rates }).tom.getSandboxShapes()).rates).toEqual(rates);
		}
	});
});
