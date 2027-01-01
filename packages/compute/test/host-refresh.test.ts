// Hosts' records brought up to date, and a store that fails part way through it.
import { expect, it } from "vitest";
import { createHostRefresh } from "../src/hosts/host-refresh.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

it("answers a write that fails as other reads go on, and leaves no failure nobody handles", async () => {
	const base = createMemoryStore();
	const stub = createStubBackend();
	const [stubHost] = (await stub.capabilities()).hosts;
	if (stubHost === undefined) throw new Error("no stub host");
	let connected = true;
	const hosts = () =>
		["host_a", "host_b"].slice(0, connected ? 1 : 2).map((id) => ({ ...stubHost, id, name: id, connected }));
	const store: ComputeStore = {
		...base,
		hosts: {
			...base.hosts,
			update: async (...args) => {
				if (!connected) throw new Error("the store is away");
				return base.hosts.update(...args);
			},
		},
		joinTokens: {
			...base.joinTokens,
			list: async (...args) => {
				// The second host's enrolment is read after the first's write has failed.
				await new Promise((resolve) => setTimeout(resolve, 20));
				return base.joinTokens.list(...args);
			},
		},
	};
	const refresh = createHostRefresh({
		store,
		backend: { ...stub, capabilities: async () => ({ ...(await stub.capabilities()), hosts: hosts() }) },
		now: () => 1_000,
		work: { keepGoing: () => undefined },
		pools: { poolsOf: async () => [] },
		templates: { markDirty: () => undefined },
	});
	await refresh.ensureHosts();
	const unhandled: unknown[] = [];
	const note = (error: unknown) => unhandled.push(error);
	process.on("unhandledRejection", note);
	try {
		connected = false;
		await expect(refresh.ensureHosts()).rejects.toThrow("the store is away");
		await new Promise((resolve) => setTimeout(resolve, 20));
	} finally {
		process.off("unhandledRejection", note);
	}
	expect(unhandled).toEqual([]);
});
