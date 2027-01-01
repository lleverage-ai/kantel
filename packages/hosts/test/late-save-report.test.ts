// A saved snapshot its host reports while the save is still being let through, end to end through the compute API, the
// hosts service and its hub with fake kantel-hosts: the host says so once, and its heartbeats after leave out what hasn't
// changed (`HostWelcome.holdingsDelta`), so that one report is all a create on another host, or a copy, has to go by.
import { createKantelClient } from "@kantel/api/sdk";
import { type ComputeStore, createComputeApi, createMemoryStore, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { joinCompute } from "../src/join-compute.ts";
import { HOST_FEATURES } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
const FEATURES = [
	HOST_FEATURES.egressPolicy,
	HOST_FEATURES.snapshotKeep,
	HOST_FEATURES.mesh,
	HOST_FEATURES.diskSync,
	HOST_FEATURES.snapshotSync,
];
const MAP = `sha256:${"a".repeat(64)}`;

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** A heartbeat; one that says nothing of holdings says they are as they were. */
function heartbeat(host: FakeHost, holdings?: object) {
	host.send({
		type: "heartbeat",
		heartbeat: {
			capacity: {
				freeMemoryMiB: host.freeMemoryMiB,
				freeDiskGiB: 400,
				running: 0,
				stopped: 0,
				load1: 0.1,
				...(holdings === undefined ? {} : { holdings }),
			},
		},
	});
}

const holding = (objectId: string) => ({
	snapshot: [{ objectId, versions: [{ version: "disk", mapDigest: MAP, allocatedBytes: 1 }] }],
});

/** Two hosts in a pool that syncs, a microVM on the first, and a save of it held up just before it is let through. */
async function setup() {
	const service = createHostsService({
		store: createMemoryHostStore(),
		publicUrl: "https://kantel.test",
		log: () => undefined,
	});
	const store = createMemoryStore();
	/** What runs as a save is let through, its record not ready yet. */
	const admission = { before: async () => {} };
	const held: ComputeStore = {
		...store,
		async admitSavedSnapshot(...asked) {
			await admission.before();
			return store.admitSavedSnapshot(...asked);
		},
	};
	const api = createComputeApi({
		backend: createHostBackend({
			hosts: service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		}),
		store: held,
		authenticatePerson: async () => ROOT,
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
		stickyDisks: true,
		secretsKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
	});
	service.useJoinTokens(joinTokenSpender(api.store));
	joinCompute(service, api.service, {
		baseImages: undefined,
		attributionKey: undefined,
		onConnection: () => undefined,
		onUsage: undefined,
	});
	closers.push(
		() => service.close(),
		() => api.close(),
	);
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: (input, init) =>
			api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
	});
	const pool = await root.createPool({ name: "agents", sync: true });
	let byte = 1;
	const join = async () => {
		const token = await root.createHostJoinToken({ pool: pool.name });
		const { hostId } = await service.register({ token: token.token });
		const host = new FakeHost(service, hostId, FEATURES);
		const publicKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)));
		host.moreFacts = { mesh: { publicKey, listenPort: 51820, endpoints: [`[2001:db8::${byte++}]:51820`] } };
		host.answer = (method) =>
			method === "snapshot.save"
				? { id: host.calls.at(-1)?.params.snapshotId, sizeBytes: 1 }
				: method === "disk.fetch"
					? {}
					: undefined;
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		await api.service.idle();
		return host;
	};
	const a = await join();
	const { id: sandboxId, accountId } = await root.createSandbox({ type: "microvm", host: a.hostId, wait: true });
	const b = await join();
	const fetches = (host: FakeHost) => host.calls.filter(({ method }) => method === "disk.fetch");
	/** The ID the host was told to save under. */
	const savedId = () =>
		String(a.calls.findLast(({ method }) => method === "snapshot.save")?.params.snapshotId ?? "none");
	return { api, store, root, a, b, sandboxId, accountId, admission, fetches, savedId };
}

describe("a saved snapshot its host reports as its save is let through", () => {
	/** A save whose host reports it before its record is ready, then says twice that nothing has changed. */
	async function savedLate(options: { readonly copies: boolean }) {
		const all = await setup();
		const { api, store, root, a, sandboxId, accountId, admission, savedId } = all;
		await root.updateAccount(accountId, { snapshotCopies: options.copies });
		admission.before = async () => {
			heartbeat(a, holding(savedId()));
			await vi.waitFor(async () => expect(await store.diskReports.get(a.hostId)).toBeDefined());
			await api.service.idle();
		};
		const saved = await root.saveSnapshot({ sandboxId, name: "base" });
		for (let beat = 0; beat < 2; beat++) heartbeat(a);
		return { ...all, saved };
	}

	it("is fetched at once for a create on another host", async () => {
		const { root, a, b, saved, fetches, savedId } = await savedLate({ copies: false });
		a.freeMemoryMiB = 100;
		heartbeat(a);
		b.hold = (method) => {
			if (method === "disk.fetch") setTimeout(() => heartbeat(b, holding(savedId())), 10);
			return undefined;
		};
		const began = Date.now();
		const made = await root.createSandbox({ type: "microvm", from: saved.id, wait: true });
		expect(made).toMatchObject({ state: "running", hostId: b.hostId });
		expect(fetches(b)).toHaveLength(1);
		// Well under the minute a create waits for a report.
		expect(Date.now() - began).toBeLessThan(5_000);
	}, 90_000);

	it("is copied to another host at once", async () => {
		const { b, fetches, savedId } = await savedLate({ copies: true });
		await vi.waitFor(() => expect(fetches(b)).toMatchObject([{ params: { objectId: savedId() } }]));
	});

	it("leaves nothing behind where the save is refused", async () => {
		const { api, store, root, a, sandboxId, admission, savedId } = await setup();
		const recorded: number[] = [];
		admission.before = async () => {
			heartbeat(a, holding(savedId()));
			await vi.waitFor(async () => expect(await store.diskHolders.list()).toHaveLength(1));
			recorded.push((await store.diskHolders.list()).length);
			throw new Error("the store is away");
		};
		await expect(root.saveSnapshot({ sandboxId, name: "base" })).rejects.toThrow();
		expect(recorded).toEqual([1]);
		await api.service.idle();
		expect(a.calls.filter(({ method }) => method === "snapshot.delete")).toMatchObject([
			{ params: { snapshotId: savedId() } },
		]);
		expect(await store.diskHolders.list()).toEqual([]);
		expect(await store.snapshots.list()).toEqual([]);
	});
});
