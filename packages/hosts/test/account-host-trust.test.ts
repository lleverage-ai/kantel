// What an account's own host is trusted with, and what it may report: anyone can add one, so it
// never gets the deployment's attribution key, and nothing it says about itself can break another account's
// placement or the host's own revocation.
import type { BackendEgress } from "@kantel/compute";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import type { HostComputeLink } from "../src/compute-link.ts";
import { parseHostFacts } from "../src/facts.ts";
import { createHostsApi } from "../src/http.ts";
import { HOST_FEATURES, type HostMessage } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { closeReason } from "../src/socket-close.ts";
import { createMemoryHostStore, createSqlHostStore, type HostRecord, migrateHosts } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost, facts } from "./fake-host.ts";

const KEY = "the-deployment-attribution-key";
const EGRESS: BackendEgress = {
	defaultAction: "deny",
	allow: ["example.com"],
	deny: ["evil.test"],
	upstream: { url: "https://proxy.test", headers: { "x-account-secret": "s3cret" } },
	attribution: true,
};

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

/** A shared host the operator joined, with `features`, and one added to `acc_a`, both connected. */
async function setup(features?: readonly string[]) {
	const store = createMemoryHostStore();
	const service = createHostsService({ store, publicUrl: "https://kantel.test" });
	closers.push(() => service.close());
	const sharedToken = await service.createJoinToken({ name: "shared" });
	const joined = await service.register({ token: sharedToken.token, facts: facts({}, features) });
	const shared = new FakeHost(service, joined.hostId, features);
	// An account's join tokens come from the compute API; this one joins account acc_a.
	service.useJoinTokens({ spendJoinToken: async () => ({ id: "enr_a", labels: {}, accountId: "acc_a" }) });
	const own = new FakeHost(service, (await service.register({ token: "kth_enrolment", facts: facts() })).hostId);
	shared.connect();
	own.connect();
	await vi.waitFor(() => expect(shared.welcomed() && own.welcomed()).toBe(true));
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
		attributionKey: KEY,
	});
	return { service, store, backend, shared, own };
}

/** The egress of every call `host` was sent with `method`. */
const egressSent = (host: FakeHost, method: string) =>
	host.sent
		.filter((message: HostMessage) => message.type === "call" && message.method === method)
		.map((message) => (message.params as { egress?: Record<string, unknown> }).egress);

const spec = (sandboxId: string, accountId: string, eligibleHosts: string[]) => ({
	sandboxId,
	accountId,
	type: "microvm" as const,
	subdomain: sandboxId,
	env: {},
	eligibleHosts,
	egress: EGRESS,
});

describe("a host that fetches upstreams' credentials", () => {
	it("is sent none, but for a template's build; one that doesn't fetch them still is", async () => {
		const newer = await setup([HOST_FEATURES.upstreamFetch, HOST_FEATURES.templates]);
		const older = await setup();
		const plain = { ...EGRESS, upstream: { url: "https://proxy.test", headers: {} }, attribution: false };
		for (const { backend, shared } of [newer, older]) {
			await backend.create(spec("sbx_1", "acc_b", [shared.hostId]));
			await backend.policyUpdates.egress("sbx_1", EGRESS).catch(() => undefined);
			await backend.policyUpdates.egress("sbx_1", plain).catch(() => undefined);
			await backend
				.buildTemplate({
					hostId: shared.hostId,
					templateId: "tpl_1",
					version: 1,
					snapshotId: "tpl_1",
					baseImage: "ubuntu:24.04",
					baseDigest: "",
					env: {},
					shape: { vcpus: 2, memoryMb: 2048 },
					keyHash: "k",
					accountId: "acc_b",
					egress: EGRESS,
				})
				.catch(() => undefined);
		}
		const rules = {
			mode: "proxy",
			allow: ["example.com"],
			deny: ["evil.test"],
			defaultDeny: true,
			upstream: "https://proxy.test",
		};
		const asked = { ...rules, upstreamCredentials: true };
		const inline = { ...rules, headers: { "x-account-secret": "s3cret" }, attributionKey: KEY };
		expect(egressSent(newer.shared, "sandbox.create")).toEqual([asked]);
		// An upstream that takes none says so.
		expect(egressSent(newer.shared, "sandbox.egress")).toEqual([asked, rules]);
		expect(egressSent(newer.shared, "template.build")).toEqual([inline]);
		expect(egressSent(older.shared, "sandbox.create")).toEqual([inline]);
		expect(egressSent(older.shared, "sandbox.egress")).toEqual([inline, { ...rules, headers: {} }]);
	});

	it("is answered them where it asks, the deployment's key never on an account's own host", async () => {
		const { service, shared, own } = await setup([HOST_FEATURES.upstreamFetch]);
		const link = (secrets: HostComputeLink["secrets"]) => service.useCompute({ secrets, recordEgress: async () => {} });
		link(async (_host, _sandbox, { upstream }) => ({
			version: 1,
			entries: [],
			...(upstream
				? { upstream: { url: "https://proxy.test", headers: { "x-account-secret": "s3cret" }, attributionKey: KEY } }
				: {}),
		}));
		const fetched = async (host: FakeHost, params: object) => {
			const id = `h${host.sent.length}`;
			host.connection.receive(JSON.stringify({ type: "call", id, method: "secrets.fetch", params }));
			const answer = () => host.sent.find((message: HostMessage) => message.type === "result" && message.id === id);
			await vi.waitFor(() => expect(answer()).toBeDefined());
			return answer()?.result;
		};
		const credentials = { url: "https://proxy.test", headers: { "x-account-secret": "s3cret" } };
		expect(await fetched(shared, { sandboxId: "sbx_1", upstream: true })).toMatchObject({
			upstream: { ...credentials, attributionKey: KEY },
		});
		expect(await fetched(own, { sandboxId: "sbx_own", upstream: true })).toEqual({
			version: 1,
			entries: [],
			upstream: credentials,
		});
		expect(await fetched(shared, { sandboxId: "sbx_1" })).toEqual({ version: 1, entries: [] });
	});
});

describe("an account's own host", () => {
	it("never receives the deployment's attribution key, on any path; shared hosts still do", async () => {
		const { backend, shared, own } = await setup();
		await backend.create(spec("sbx_own", "acc_a", [own.hostId]));
		await backend.create(spec("sbx_shared", "acc_b", [shared.hostId]));
		// Start, resume and recover: the fake host refuses them, but what it was sent is what counts.
		for (const [id, on] of [
			["sbx_own", own.hostId],
			["sbx_shared", shared.hostId],
		] as const) {
			const how = { env: {}, eligibleHosts: [on], egress: EGRESS };
			await backend.start(id, how).catch(() => undefined);
			await backend.resume(id, how).catch(() => undefined);
			await backend.recover(id, how).catch(() => undefined);
			await backend.policyUpdates.egress(id, EGRESS).catch(() => undefined);
		}
		await backend.fork({ sandboxId: "sbx_own" }, [spec("sbx_own_fork", "acc_a", [own.hostId])]);
		await backend.fork({ sandboxId: "sbx_shared" }, [spec("sbx_shared_fork", "acc_b", [shared.hostId])]);

		const rules = {
			mode: "proxy",
			allow: ["example.com"],
			deny: ["evil.test"],
			defaultDeny: true,
			upstream: "https://proxy.test",
			headers: { "x-account-secret": "s3cret" },
		};
		for (const method of ["sandbox.create", "sandbox.start", "sandbox.resume", "sandbox.fork", "sandbox.egress"]) {
			const toOwn = egressSent(own, method);
			const toShared = egressSent(shared, method);
			expect(toOwn.length, method).toBeGreaterThan(0);
			expect(toShared.length, method).toBeGreaterThan(0);
			// The account's rules and upstream reach its host; the key doesn't.
			for (const egress of toOwn) expect(egress, method).toEqual(rules);
			for (const egress of toShared) expect(egress, method).toEqual({ ...rules, attributionKey: KEY });
		}
		expect(JSON.stringify(own.sent)).not.toContain(KEY);
	});

	it("is refused a malformed report at registration and at hello, and a valid one still counts", async () => {
		const { service, backend } = await setup();
		const api = createHostsApi({ hosts: service, authorizeAdmin: async () => undefined });
		const register = (body: object) =>
			api.fetch(
				new Request("https://kantel.test/v1/hosts/register", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		for (const bad of [{ tiers: {} }, { ...facts(), sizes: [{ name: "x", vcpus: "2" }] }, { ...facts(), cpus: -1 }]) {
			const refused = await register({ token: "kth_enrolment", facts: bad });
			expect(refused?.status).toBe(400);
		}
		// Absent facts, and Go's nulls for empty lists, still register.
		expect((await register({ token: "kth_enrolment" }))?.status).toBe(201);
		const nulls = { ...facts(), tiers: null, sizes: null, labels: null };
		expect((await register({ token: "kth_enrolment", facts: nulls }))?.status).toBe(201);
		expect(parseHostFacts({ ...facts(), tiers: ["microvm", "gpu"] })).toMatchObject({
			ok: true,
			value: { tiers: ["microvm"] },
		});
		// A host's disk limits are kept as it says them; malformed ones are dropped, not refused.
		expect(parseHostFacts({ ...facts(), disk: { minGiB: 10, maxGiB: 1024 } })).toMatchObject({
			ok: true,
			value: { disk: { minGiB: 10, maxGiB: 1024 } },
		});
		for (const disk of [{ minGiB: 0, maxGiB: 10 }, { minGiB: 20, maxGiB: 10 }, { minGiB: "1", maxGiB: 10 }, 7]) {
			const parsed = parseHostFacts({ ...facts(), disk });
			expect(parsed.ok && parsed.value).not.toHaveProperty("disk");
		}

		// A hello with malformed facts is refused (4002) and nothing it said is kept.
		const { hostId } = await service.register({ token: "kth_enrolment", facts: facts() });
		let closed: number | undefined;
		const connection = service.hub.accept(hostId, {
			sendText: () => undefined,
			sendBinary: () => undefined,
			close: (code) => {
				closed = code;
			},
		});
		connection.receive(
			JSON.stringify({
				type: "hello",
				hello: { hostId, facts: { ...facts(), tiers: {} }, sandboxes: [], capacity: { freeMemoryMiB: 1 } },
			}),
		);
		await vi.waitFor(() => expect(closed).toBe(4002));
		expect((await service.get(hostId)).tiers).toEqual(["microvm", "isolate"]);
		// Capabilities still aggregate every host.
		expect([...(await backend.capabilities()).types].sort()).toEqual(["isolate", "microvm"]);
	});

	it("can't break placement or its own revocation with a malformed report kept from before", async () => {
		const { service, store, backend, own, shared } = await setup();
		const record = await store.getHost(own.hostId);
		if (record === undefined) throw new Error("no host");
		await store.putHost({ ...record, facts: { tiers: {} } as never, capacity: { warm: 3 } as never });

		const capabilities = await backend.capabilities();
		expect(capabilities.hosts.map((host) => host.id).sort()).toEqual([own.hostId, shared.hostId].sort());
		// A malformed report says no free disk at all, rather than a wrong one.
		expect(capabilities.hosts.find((host) => host.id === own.hostId)).not.toHaveProperty("freeDiskGb");
		// Another account still gets a sandbox; the bad host counts as offering nothing.
		const placed = await backend.create(spec("sbx_b", "acc_b", [shared.hostId, own.hostId]));
		expect(placed.hostId).toBe(shared.hostId);
		expect((await service.get(own.hostId)).tiers).toEqual([]);
		expect((await service.revoke(own.hostId)).state).toBe("revoked");
		// No host of the backend's any more, and said to be revoked, for what follows from that to be finished.
		const after = await backend.capabilities();
		expect(after.hosts.map((host) => host.id)).toEqual([shared.hostId]);
		expect(after.revokedHosts).toEqual([own.hostId]);
	});

	it("boots a disk only on its own host, and only when the service named that host eligible", async () => {
		const { backend, own, shared } = await setup();
		await backend.create(spec("sbx_on_shared", "acc_a", [shared.hostId]));
		const how = (eligibleHosts: string[]) => ({ env: {}, eligibleHosts, egress: EGRESS });
		const sentStarts = () => egressSent(shared, "sandbox.start").length;
		// Its host isn't in the list (only the account's own is): refused, and the shared host is never asked.
		for (const boot of [backend.start, backend.resume, backend.recover]) {
			await expect(boot("sbx_on_shared", how([own.hostId]))).rejects.toMatchObject({ code: "unavailable" });
		}
		expect(sentStarts()).toBe(0);
		await expect(
			backend.fork({ sandboxId: "sbx_on_shared" }, [spec("sbx_fork", "acc_a", [own.hostId])]),
		).rejects.toMatchObject({ code: "unavailable" });
		await expect(
			backend.create({ ...spec("sbx_from", "acc_a", [own.hostId]), fromSnapshot: `${shared.hostId}/snap_1` }),
		).rejects.toMatchObject({ code: "unavailable" });
		// Named (the account may use shared hosts): it is asked, where the disk is.
		await backend.start("sbx_on_shared", how([own.hostId, shared.hostId])).catch(() => undefined);
		expect(sentStarts()).toBe(1);
	});
});

describe("a host's frames", () => {
	/** A connection to the hub, as a host's socket the way ws behaves: `close` throws on a reason past 123 bytes. */
	async function connection(service: Awaited<ReturnType<typeof setup>>["service"]) {
		const { hostId } = await service.register({ token: "kth_enrolment", facts: facts() });
		const sent: HostMessage[] = [];
		let closed: { code: number; reason: string } | undefined;
		const held = service.hub.accept(hostId, {
			sendText: (text) => sent.push(JSON.parse(text) as HostMessage),
			sendBinary: () => undefined,
			close: (code, reason) => {
				if (new TextEncoder().encode(reason).byteLength > 123)
					throw new SyntaxError("The message must not exceed 123 bytes");
				closed = { code, reason };
			},
		});
		const hello = (protocol: unknown = 1) =>
			held.receive(
				JSON.stringify({
					type: "hello",
					hello: {
						hostId,
						facts: { ...facts(), protocol },
						sandboxes: [],
						capacity: { freeMemoryMiB: 1, freeDiskGiB: 1, running: 0, stopped: 0, load1: 0, warm: {} },
					},
				}),
			);
		return { hostId, held, sent, hello, closed: () => closed };
	}

	it("settles a call whose result has a malformed error, and keeps a valid error's code and message", async () => {
		const { service } = await setup();
		const host = await connection(service);
		host.hello();
		await vi.waitFor(() => expect(service.hub.connected(host.hostId)).toBe(true));
		const callId = () => host.sent.filter((message) => message.type === "call").at(-1)?.id;

		const malformed = service.hub.call(host.hostId, "sandbox.exec", {});
		host.held.receive(JSON.stringify({ type: "result", id: callId(), error: { message: { toString: null } } }));
		await expect(malformed).rejects.toMatchObject({ code: "internal", message: "The host's call failed" });

		const refused = service.hub.call(host.hostId, "sandbox.exec", {});
		host.held.receive(JSON.stringify({ type: "result", id: callId(), error: { code: "not_found", message: "gone" } }));
		await expect(refused).rejects.toMatchObject({ code: "not_found", message: "gone" });

		const answered = service.hub.call(host.hostId, "sandbox.exec", {});
		host.held.receive(JSON.stringify({ type: "result", id: callId(), result: { exitCode: 0 } }));
		await expect(answered).resolves.toEqual({ exitCode: 0 });
		expect(service.hub.connected(host.hostId)).toBe(true);
	});

	it("refuses a hello whose refusal is long multibyte text with a close that fits, and nothing unhandled", async () => {
		const { service } = await setup();
		const host = await connection(service);
		host.hello("é".repeat(200));
		await vi.waitFor(() => expect(host.closed()?.code).toBe(4002));
		expect(new TextEncoder().encode(host.closed()?.reason).byteLength).toBeLessThanOrEqual(123);
		expect(service.hub.connected(host.hostId)).toBe(false);
		expect(closeReason("é".repeat(100))).toBe("é".repeat(61));
		expect(closeReason("short")).toBe("short");
	});
});

describe("a host's revocation", () => {
	it("isn't undone by a heartbeat that read the host before it was revoked", async () => {
		const { service, store, own } = await setup();
		const stale = await store.getHost(own.hostId);
		if (stale === undefined) throw new Error("no host");
		await service.revoke(own.hostId);
		// The heartbeat's write lands after the revocation, over the record it read before.
		await store.putHost({ ...stale, lastSeenAt: (stale.lastSeenAt ?? 0) + 1 });
		expect((await store.getHost(own.hostId))?.revoked).toBe(true);
		expect((await service.get(own.hostId)).state).toBe("revoked");
	});

	for (const kind of testDatabaseKinds()) {
		it(`sticks in SQL (${kind.name}) when an older record is written over it`, {
			timeout: kind.testTimeoutMs,
		}, async () => {
			const db = await kind.open();
			closers.push(() => void db.close());
			await migrateHosts(db.driver);
			const store = createSqlHostStore(db.driver);
			const host: HostRecord = {
				id: "host_1",
				name: "box",
				credentialHash: "hash_1",
				labels: { note: '"revoked":true' },
				joinedAt: 1,
				lastSeenAt: 1,
				revoked: false,
				draining: false,
			};
			await store.insertHost(host);
			// A label that reads like the flag doesn't make a live host count as revoked.
			await store.putHost({ ...host, name: "renamed" });
			expect(await store.getHost("host_1")).toMatchObject({ name: "renamed", revoked: false });
			await store.putHost({ ...host, revoked: true });
			await store.putHost({ ...host, lastSeenAt: 2 });
			expect(await store.getHost("host_1")).toMatchObject({ lastSeenAt: 2, revoked: true });
			expect((await store.hostByCredential("hash_1"))?.revoked).toBe(true);
		});
	}
});
