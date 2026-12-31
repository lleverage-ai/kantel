// A fork of several, against a host that takes its time: made side by side, at most eight at once and as many as the host
// has room for, answered in the order asked for; one at a time where the host might drop one's snapshot for another's.
import { createKantelClient } from "@kantel/api/sdk";
import { createComputeApi, joinTokenSpender } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import { HOST_FEATURES } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost } from "./fake-host.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** A running sandbox on a host that takes 20 ms over each fork, and counts how many it is at. */
async function setup(features: readonly string[], freeMemoryMiB = 20_000) {
	const service = createHostsService({
		store: createMemoryHostStore(),
		publicUrl: "https://kantel.test",
		log: () => undefined,
	});
	const api = createComputeApi({
		backend: createHostBackend({
			hosts: service,
			publicUrl: "https://kantel.test",
			tickets: createTunnelTickets(createMemoryRelayStore()),
		}),
		authenticatePerson: async () => ({ userId: "usr_root", name: "Root", superAdmin: true }),
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
	});
	closers.push(
		() => service.close(),
		() => api.close(),
	);
	service.useJoinTokens(joinTokenSpender(api.store));
	service.useCompute({ secrets: async () => undefined, recordEgress: async () => undefined });
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const { hostId } = await service.register({ token: (await root.createHostJoinToken({ name: "box" })).token });
	const host = new FakeHost(service, hostId, features);
	host.freeMemoryMiB = freeMemoryMiB;
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	const { id } = await root.createSandbox({ type: "microvm", wait: true });
	const making = { now: 0, most: 0 };
	host.hold = async (method) => {
		if (method !== "sandbox.fork") return;
		making.most = Math.max(making.most, ++making.now);
		await new Promise((resolve) => setTimeout(resolve, 20));
	};
	const done = host.done.push.bind(host.done);
	host.done.push = (...methods) => {
		if (methods.includes("sandbox.fork")) making.now -= 1;
		return done(...methods);
	};
	return { root, host, id, making, service };
}

describe("a live fork of several", () => {
	it("makes eight at once, and answers them in order", async () => {
		const { root, id, making } = await setup([HOST_FEATURES.liveForks]);
		const { items } = await root.forkSandbox(id, { count: 10, name: "copy", wait: true });
		expect(making.most).toBe(8);
		expect(items.map(({ name, state }) => `${name} ${state}`)).toEqual(
			Array.from({ length: 10 }, (_, index) => `copy-${index + 1} running`),
		);
	});

	it("numbers each by its own egress revision, which its stop then names", async () => {
		const { root, host, id } = await setup([HOST_FEATURES.liveForks]);
		const { items } = await root.forkSandbox(id, { count: 1, wait: true });
		const sent = (method: string) => host.calls.filter((call) => call.method === method).at(-1)?.params;
		const { revision } = sent("sandbox.fork") ?? {};
		expect(revision).toEqual(expect.any(Number));
		await root.stopSandbox(items[0]?.id ?? "", { wait: true });
		expect(sent("sandbox.stop")).toMatchObject({ sandboxId: items[0]?.id, revision });
	});

	it("asks for its source as it runs, and is refused, leaving nothing placed, once that has stopped", async () => {
		const { root, host, id, service } = await setup([HOST_FEATURES.liveForks]);
		// Stopped by another gateway as the fork was on its way, its host as kantel-host answers then.
		const message = `sandbox ${id} stopped before it could be forked as it ran; fork it again`;
		host.refuse = (method, { live }) =>
			method === "sandbox.fork" && live === true ? { code: "conflict", message } : undefined;
		const { items } = await root.forkSandbox(id, { wait: true });
		expect(items).toMatchObject([{ state: "error", reason: message }]);
		await vi.waitFor(async () => expect(await service.sandboxes.placement(items[0]?.id ?? "")).toBeUndefined());
	});

	it("makes one at a time on a host that may drop one's snapshot for another's", async () => {
		const { root, id, making } = await setup([]);
		const { items } = await root.forkSandbox(id, { count: 3, wait: true });
		expect(making.most).toBe(1);
		expect(items.map(({ state }) => state)).toEqual(["running", "running", "running"]);
	});

	it("makes one its host has no room for beside the others after them", async () => {
		const { root, host, id, making } = await setup([HOST_FEATURES.liveForks]);
		const hold = host.hold;
		const refused = new Set<unknown>();
		let beside = 0;
		host.hold = (method, params) => {
			if (method !== "sandbox.fork" || making.now < 3) return hold?.(method, params);
			// Admitted as it comes, as kantel-host does: no room for a fourth while it makes three.
			making.now += 1;
			beside += 1;
			refused.add(params.newId);
			return undefined;
		};
		host.refuse = (_method, { newId }) =>
			refused.delete(newId) ? { code: "capacity", message: "this host hasn't the disk free" } : undefined;
		const { items } = await root.forkSandbox(id, { count: 6, wait: true });
		expect(beside).toBeGreaterThan(0);
		expect(making.most).toBe(3);
		expect(items.map(({ state }) => state)).toEqual(Array.from({ length: 6 }, () => "running"));
	});

	it("fails the ones its host never has room for, and only those", async () => {
		const { root, host, id } = await setup([HOST_FEATURES.liveForks]);
		host.refuse = (method) =>
			method === "sandbox.fork" && host.sandboxes.size >= 4
				? { code: "capacity", message: "this host hasn't the memory free" }
				: undefined;
		const { items } = await root.forkSandbox(id, { count: 5, wait: true });
		expect(items.map(({ state }) => state).sort()).toEqual(["error", "error", "running", "running", "running"]);
	});
});

describe("a fork of several from a stopped sandbox's snapshot", () => {
	it("tries one its host refused for room again after the others, which its tries before don't stand in the way of", async () => {
		// Room for four in all, until the host's next report: the source, as it was made, and its three forks.
		const { root, host, id } = await setup([HOST_FEATURES.liveForks], 9_000);
		await root.stopSandbox(id, { wait: true });
		let making = 0;
		let refused = 0;
		const refusing = new Set<unknown>();
		host.hold = async (method, params) => {
			if (method !== "sandbox.create") return;
			// It makes one at a time.
			if (making > 0) {
				refusing.add(params.sandboxId);
				return;
			}
			making += 1;
			await new Promise((resolve) => setTimeout(resolve, 20));
			making -= 1;
		};
		host.refuse = (method, { sandboxId }) => {
			if (method !== "sandbox.create" || !refusing.delete(sandboxId)) return undefined;
			refused += 1;
			return { code: "capacity", message: "this host hasn't the disk free" };
		};
		const { items } = await root.forkSandbox(id, { count: 3, wait: true });
		expect(refused).toBeGreaterThan(0);
		expect(items.map(({ state }) => state)).toEqual(["running", "running", "running"]);
	});
});
