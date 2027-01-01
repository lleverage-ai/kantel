// A revoked host is given nothing more and its link ends, by its record alone: nothing here ends the link as the revoke
// does, so a gateway that is never told, or a host held by an object of its own, goes by what is stored.
import type { SqlDriver } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostCluster, createReplicaKey, createSqlClusterStore, type PeerTransport } from "../src/cluster.ts";
import { HOST_CLOSE_REVOKED, type HostMessage } from "../src/protocol.ts";
import { migrateRelay } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createSqlHostStore, migrateHosts } from "../src/store.ts";
import { FakeHost, facts } from "./fake-host.ts";
import { HeldPlane } from "./held.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** All a host asks for, and what it is given. */
const ASKED = {
	"secrets.fetch": [
		{ sandboxId: "sbx_1", upstream: true },
		{ version: 1, entries: [] },
	],
	"env.fetch": [{ sandboxId: "sbx_1" }, { env: { A: "1" } }],
	"signing.fetch": [{ sandboxId: "sbx_1" }, { version: 1, enabled: false }],
	"bucket.fetch": [
		{ sandboxId: "sbx_1", bucketSourceId: "bks_1" },
		{ id: "bks_1", provider: "s3", bucket: "b" },
	],
	"disk.locate": [
		{ kind: "sticky", objectId: "sdk_1", version: "sdv_1" },
		{ mapDigest: "sha256:aa", holders: [], grant: "g" },
	],
} as const;
const given = <M extends keyof typeof ASKED>(method: M) => ASKED[method][1] as never;

const useCompute = (service: HostsService) =>
	service.useCompute({
		secrets: async () => given("secrets.fetch"),
		env: async () => given("env.fetch"),
		signing: async () => given("signing.fetch"),
		bucketSource: async () => given("bucket.fetch"),
		locateDisk: async () => given("disk.locate"),
		recordEgress: async () => undefined,
	});

/** What the host is answered to each of `ASKED`: a result, or the code of an error. */
async function answers(host: FakeHost, reads: string[] = []) {
	const answered: { [method: string]: unknown } = {};
	const counts: { [method: string]: number } = {};
	for (const [method, [params]] of Object.entries(ASKED)) {
		const id = `h_${method}_${host.sent.length}`;
		reads.length = 0;
		host.send({ type: "call", id, method, params });
		const answer = () => host.sent.find((message: HostMessage) => message.type === "result" && message.id === id);
		await vi.waitFor(() => expect(answer()).toBeDefined());
		answered[method] = answer()?.result ?? answer()?.error?.code;
		counts[method] = reads.length;
	}
	return { answered, counts };
}

const everything = Object.fromEntries(Object.entries(ASKED).map(([method, [, result]]) => [method, result]));
const nothing = Object.fromEntries(Object.keys(ASKED).map((method) => [method, "not_found"]));

async function database(kind: typeof nodeSqliteDatabase | typeof pgliteDatabase = nodeSqliteDatabase) {
	const opened = await kind.open();
	closers.push(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
		await opened.close();
	});
	await migrateHosts(opened.driver);
	await migrateRelay(opened.driver);
	/** Each read of one host's record. */
	const reads: string[] = [];
	const driver: SqlDriver = {
		...opened.driver,
		query: (sql, params) => {
			if (/^\s*SELECT data FROM compute_hosts WHERE id/.test(sql)) reads.push(sql);
			return opened.driver.query(sql, params);
		},
	};
	return { driver, reads };
}

async function joined(service: HostsService, labels: { [key: string]: string } = {}) {
	const { token } = await service.createJoinToken({ name: "box", labels });
	return (await service.register({ token, facts: facts() })).hostId;
}

/** Two gateways over one database that can't reach each other. */
async function cutOff(driver: SqlDriver) {
	const unreachable = async () => {
		throw new Error("the other gateway can't be reached");
	};
	const transport: PeerTransport = {
		call: unreachable,
		openPort: unreachable,
		rewelcome: unreachable,
		disconnect: unreachable,
	};
	const gateway = async (replicaId: string) => {
		const node = createHostCluster({
			store: createSqlClusterStore(driver),
			transport,
			replicaId,
			url: `http://${replicaId}.internal:8080`,
			key: await createReplicaKey(),
			heartbeatMs: 60_000,
			log: () => undefined,
		});
		const service = createHostsService({
			store: createSqlHostStore(driver),
			publicUrl: "https://kantel.test",
			cluster: node,
			log: () => undefined,
		});
		useCompute(service);
		await node.start();
		closers.push(async () => {
			service.close();
			await node.stop();
		});
		return { node, service };
	};
	return { holding: await gateway("rep_a"), revoking: await gateway("rep_b") };
}

async function connected(service: HostsService, hostId: string, front = service) {
	const host = new FakeHost(front, hostId);
	host.connect();
	await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
	return host;
}

describe("a host revoked on a gateway that can't reach the one holding its link", () => {
	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"is given nothing more, and its link ends at that gateway's next refresh ($name)",
		{ timeout: pgliteDatabase.testTimeoutMs },
		async (kind) => {
			const { driver } = await database(kind);
			const { holding, revoking } = await cutOff(driver);
			const host = await connected(holding.service, await joined(holding.service));
			// A label that reads like the flag doesn't make it revoked.
			const other = await connected(holding.service, await joined(holding.service, { note: '"revoked":true' }));
			expect((await answers(host)).answered).toEqual(everything);
			await holding.node.tick();
			expect(host.closedWith).toBeUndefined();

			await revoking.service.revoke(host.hostId);
			expect((await answers(host)).answered).toEqual(nothing);
			expect(host.closedWith).toBeUndefined();

			await holding.node.tick();
			expect(host.closedWith?.code).toBe(HOST_CLOSE_REVOKED);
			expect(other.closedWith).toBeUndefined();
			expect((await answers(other)).answered).toEqual(everything);
		},
	);
});

describe("a host whose link an object of its own holds", () => {
	it("is given nothing more once its record says it is revoked", async () => {
		const { driver } = await database();
		const store = createSqlHostStore(driver);
		const plane = new HeldPlane();
		const service = createHostsService({
			store,
			publicUrl: "https://kantel.test",
			hub: plane.hub,
			log: () => undefined,
		});
		closers.push(() => service.close());
		useCompute(service);
		const host = await connected(service, await joined(service), plane.front as unknown as HostsService);
		expect((await answers(host)).answered).toEqual(everything);
		await store.updateHost(host.hostId, (latest) => ({ ...latest, revoked: true }));
		expect((await answers(host)).answered).toEqual(nothing);
	});
});

describe("what a host asks for", () => {
	// Before its revocation was checked: none, and one for an upstream's credentials with the deployment's key.
	it("costs one read of its record", async () => {
		const { driver, reads } = await database();
		const { holding } = await cutOff(driver);
		const host = await connected(holding.service, await joined(holding.service));
		const each = Object.fromEntries(Object.keys(ASKED).map((method) => [method, 1]));
		expect((await answers(host, reads)).counts).toEqual(each);
		holding.service.useCompute({
			secrets: async () => ({ version: 1, entries: [], upstream: { url: "u", headers: {}, attributionKey: "k" } }),
			recordEgress: async () => undefined,
		});
		const { answered, counts } = await answers(host, reads);
		expect(answered["secrets.fetch"]).toMatchObject({ upstream: { attributionKey: "k" } });
		expect(counts["secrets.fetch"]).toBe(1);
	});
});
