// A host's answer and the event it sends after it are written in that order, whatever the event says and however long the
// answer's own write takes in the database: here with the SQL store, whose write is held once what it writes is decided.
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createHostCluster,
	createMemoryClusterStore,
	createReplicaKey,
	type HostCluster,
	type PeerTransport,
} from "../src/cluster.ts";
import { HOST_FEATURES, HostMethods, type HostSandbox } from "../src/protocol.ts";
import { createHostsService } from "../src/service.ts";
import { createSqlHostStore, migrateHosts } from "../src/store.ts";
import { type Barrier, barrier } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ID = "sbx-written";
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** Two gateways over one database, the host connected to the first. */
async function setup() {
	const db = await nodeSqliteDatabase.open();
	closers.push(() => db.close());
	let writing: { readonly says: string; readonly at: Barrier } | undefined;
	const driver: SqlDriver = {
		...db.driver,
		async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]) {
			const held = writing;
			if (held !== undefined && sql.includes("UPDATE compute_placements") && String(params).includes(held.says)) {
				writing = undefined;
				await held.at.pass();
			}
			return db.driver.query<Row>(sql, params);
		},
	};
	await migrateHosts(driver);
	const registry = createSqlHostStore(driver);
	const members = createMemoryClusterStore();
	const nodes: HostCluster[] = [];
	const transport = {
		call: (to, ...call) =>
			nodes
				.find(({ replicaId }) => replicaId === to.id)
				?.local()
				.call(...call),
		disconnect: async () => undefined,
		rewelcome: async () => undefined,
		openPort: () => Promise.reject(new Error("not used")),
	} as PeerTransport;
	const gateway = async (id: string) => {
		const node = createHostCluster({
			store: members,
			transport,
			replicaId: id,
			url: `http://${id}.internal`,
			key: await createReplicaKey(),
			heartbeatMs: 60_000,
			log: () => undefined,
		});
		nodes.push(node);
		const service = createHostsService({
			store: registry,
			publicUrl: "https://kantel.test",
			cluster: node,
			log: () => undefined,
		});
		await node.start();
		closers.push(async () => {
			service.close();
			await node.stop();
		});
		return { node, service };
	};
	const holder = await gateway("rep_holder");
	const asker = await gateway("rep_asker");
	const { token } = await holder.service.createJoinToken({ name: "box" });
	const { hostId } = await holder.service.register({ token });
	const host = new FakeHost(holder.service, hostId, [HOST_FEATURES.admissions]);
	host.connect();
	await vi.waitFor(() => expect(host.welcomed()).toBe(true));
	await holder.service.sandboxes.create({ sandboxId: ID, tier: "microvm" });
	await asker.node.tick();
	return {
		services: { "its own": holder.service, "the other": asker.service },
		host,
		/** The next write that says `state` waits at the barrier answered, decided already. */
		holdWrite(state: string) {
			const at = barrier();
			writing = { says: `"state":"${state}"`, at };
			return at;
		},
		state: async () => (await registry.getPlacement(ID))?.state,
		says: (sandbox: HostSandbox) => host.send({ type: "event", event: { kind: "sandbox", at: Date.now(), sandbox } }),
	};
}

describe.each(["its own", "the other"] as const)("asked through %s gateway", (through) => {
	it.each([
		{ asked: HostMethods.start, was: "stopped", answers: "running" },
		{ asked: HostMethods.stop, was: "running", answers: "stopped" },
	] as const)("an event after the answer to $asked stands, where the placement says the same already", async (each) => {
		const { services, host, holdWrite, state, says } = await setup();
		const call = (method: string) => services[through].sandboxes.call(ID, method);
		if (each.was === "stopped") await call(HostMethods.stop);
		const writing = holdWrite(each.answers);
		const calling = call(each.asked);
		await writing.entered;
		says({ ...(host.sandboxes.get(ID) as HostSandbox), state: each.was });
		// Time for the event to be written first, where nothing holds it back.
		await new Promise((resolve) => setTimeout(resolve, 20));
		writing.open();
		await calling;
		await vi.waitFor(async () => expect(await state()).toBe(each.was));
	});
});
