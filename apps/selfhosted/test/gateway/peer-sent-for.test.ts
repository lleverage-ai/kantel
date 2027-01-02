// What a call or a port's stream is sent for goes with it to the gateway that has the host's link, over the wire: that one
// judges it as it sends it, its caller is refused in the same words as by its own gateway, and a gateway from before this,
// on either side, is asked and answered as it was.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { isGoneFromHost } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { createMemoryClusterStore, createReplicaKey, type ReplicaRecord } from "@kantel/hosts/cluster";
import { type CallOptions, HostCallError, type HostHub, type OpenOptions } from "@kantel/hosts/hub";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { createGatewayCluster, createPeerTransport } from "../../src/gateway/cluster.ts";
import { type Cleanup, connectHost, joinHost, sharedDatabase, startReplica } from "./cluster-harness.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ID = "sbx-sent";
const SINK = { data: () => undefined, end: () => undefined };
const failure = (work: Promise<unknown>) =>
	work.then(
		() => undefined,
		(error: unknown) => error,
	);

describe("between two gateways over one database", { timeout: 30_000 }, () => {
	/** The host is on one; what the other sends waits, once, where it has looked for who has the host's link. */
	async function setup() {
		const driver = await sharedDatabase(cleanups);
		let waits: { entered: () => void; until: Promise<void> } | undefined;
		const slow: SqlDriver = {
			...driver,
			async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]) {
				const rows = await driver.query<Row>(sql, params);
				if (!sql.includes("LEFT JOIN compute_gateway_replicas")) return rows;
				const at = waits;
				waits = undefined;
				at?.entered();
				await at?.until;
				return rows;
			},
		};
		const holder = await startReplica(driver, cleanups);
		const asker = await startReplica(slow, cleanups);
		const { hostId, credential } = await joinHost(holder);
		const host = await connectHost(holder, hostId, credential, cleanups);
		await asker.cluster.cluster.tick();
		await holder.relay.service.sandboxes.create({ tier: "microvm", sandboxId: ID });
		/** Sends with `send`, and has `meanwhile` done while that is on its way. */
		const during = async (send: () => Promise<unknown>, meanwhile: () => Promise<unknown>) => {
			let open: () => void = () => undefined;
			const entered = new Promise<void>((resolve) => {
				waits = {
					entered: resolve,
					until: new Promise<void>((opened) => {
						open = opened;
					}),
				};
			});
			const error = failure(send());
			await entered;
			await meanwhile();
			const before = host.calls.length;
			open();
			return { error: await error, sent: host.calls.slice(before) };
		};
		const change = (from: string, to: string) =>
			driver.query("UPDATE compute_placements SET data = replace(data, ?, ?) WHERE sandbox_id = ?", [from, to, ID]);
		const sends = {
			"a command": () => asker.relay.service.sandboxes.call(ID, "sandbox.exec", { command: "true" }),
			"a port": () => asker.relay.service.sandboxes.openPort(ID, 22, SINK).then((stream) => stream.close()),
		};
		return { driver, during, change, sends };
	}

	it.each(["a command", "a port"] as const)("%s is refused as its own gateway would, and not sent", async (kind) => {
		const { driver, during, change, sends } = await setup();
		expect(await during(sends[kind], async () => undefined)).toMatchObject({ error: undefined, sent: [{}] });
		const again = await during(sends[kind], () => change('"admission":"', '"admission":"next_'));
		expect(again.error).toEqual(new KantelError("unavailable", "The sandbox was made again meanwhile; try again"));
		const gone = await during(sends[kind], () => change('"state":"running"', '"state":"lost"'));
		expect(gone.error).toMatchObject({ code: "not_found", message: "The sandbox's host no longer has it" });
		expect(isGoneFromHost(gone.error)).toBe(true);
		await change('"state":"lost"', '"state":"running"');
		const deleted = await during(sends[kind], () =>
			driver.query("DELETE FROM compute_placements WHERE sandbox_id = ?", [ID]),
		);
		expect(deleted.error).toEqual(new KantelError("not_found", "No such sandbox"));
		expect(isGoneFromHost(deleted.error)).toBe(false);
		expect([again.sent, gone.sent, deleted.sent]).toEqual([[], [], []]);
	});
});

describe("on the wire", () => {
	/** A gateway whose hub for its peers is `hub`, reached over HTTP. */
	async function gateway(hub: Partial<HostHub>) {
		const store = createMemoryClusterStore();
		const key = await createReplicaKey();
		await store.putReplica({
			id: "rep_from",
			url: "http://from.test",
			publicKey: key.publicKey,
			startedAt: 0,
			heartbeatAt: Date.now(),
		});
		const here = await createGatewayCluster({ store, url: "http://here.test" });
		here.cluster.route({ connected: () => true } as unknown as HostHub, hub as HostHub);
		const sockets = new WebSocketServer({ noServer: true });
		const server: Server = createServer();
		server.on("upgrade", (incoming, socket, head) => here.peerUpgrade(incoming, socket, head, sockets));
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const peer: ReplicaRecord = {
			id: here.cluster.replicaId,
			url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			publicKey: "",
			startedAt: 0,
			heartbeatAt: Date.now(),
		};
		const bodies: string[] = [];
		const transport = createPeerTransport({
			replicaId: "rep_from",
			key,
			fetch: (async (url: string, init: RequestInit) => {
				bodies.push(String(init.body));
				return (await here.peerRoutes(new Request(url, init))) ?? new Response(null, { status: 404 });
			}) as unknown as typeof fetch,
		});
		return { peer, transport, bodies };
	}
	const sentFor = {
		rule: "placed",
		sandboxId: ID,
		at: { hostId: "host_1", createdAt: 5, admission: "adm_1" },
	} as const;

	it("a call and a port carry it, and only where there is one", async () => {
		const given: (CallOptions | OpenOptions | undefined)[] = [];
		const { peer, transport } = await gateway({
			async call<T>(_: string, __: string, ___: unknown, options?: CallOptions) {
				given.push(options);
				return undefined as T;
			},
			async openPort(_, __, ___, ____, opening) {
				given.push(opening);
				return { stream: 1, write: () => undefined, close: () => undefined };
			},
		});
		await transport.call(peer, "host_1", "sandbox.exec", {}, { sentFor });
		await transport.call(peer, "host_1", "sandbox.exec", {}, {});
		for (const how of [{ sentFor }, {}]) {
			(await transport.openPort(peer, "host_1", ID, 22, SINK, how)).close();
		}
		expect(given.map((options) => options?.sentFor)).toEqual([sentFor, undefined, sentFor, undefined]);
	});

	it("an answer says whether it is recorded, a failure too", async () => {
		for (const recorded of [true, false]) {
			for (const fails of [true, false]) {
				const { peer, transport } = await gateway({
					async call<T>(_: string, __: string, ___: unknown, options?: CallOptions) {
						if (recorded) options?.onRecorded?.();
						if (fails) throw new HostCallError({ code: "internal", message: "no space", left: "stopped" });
						return {} as T;
					},
				});
				let told = false;
				const onRecorded = () => {
					told = true;
				};
				const error = await failure(transport.call(peer, "host_1", "sandbox.stop", {}, { sentFor, onRecorded }));
				expect([told, error instanceof HostCallError]).toEqual([recorded, fails]);
			}
		}
	});

	it("one from before this is told of no refusal it couldn't read, and a rule from a later version is passed over", async () => {
		const given: unknown[] = [];
		const { peer, transport } = await gateway({
			async call(_, __, ___, options) {
				given.push(options?.sentFor);
				throw new KantelError("unavailable", "no");
			},
		});
		const error = await failure(transport.call(peer, "host_1", "sandbox.exec", {}, {}));
		expect(error).toMatchObject({ code: "internal", unanswered: false });
		const later = { rule: "later", sandboxId: ID } as unknown as typeof sentFor;
		await failure(transport.call(peer, "host_1", "sandbox.exec", {}, { sentFor: later }));
		expect(given).toEqual([undefined, undefined]);
	});

	it("each refusal fits a close reason, which takes 123 bytes", async () => {
		for (const message of [
			"The sandbox moved to another host meanwhile; try again",
			"The sandbox was made again meanwhile; try again",
			"The sandbox's host no longer has it",
			"No such sandbox",
		]) {
			const { peer, transport } = await gateway({
				openPort: () => Promise.reject(new KantelError("unavailable", message)),
			});
			const error = await failure(transport.openPort(peer, "host_1", ID, 22, SINK, { sentFor }));
			expect(error).toEqual(new KantelError("unavailable", message));
		}
	});
});
