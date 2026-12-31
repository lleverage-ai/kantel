// The live relay (live-relay.ts): its notices, and two gateways' relays over one Postgres (KANTEL_TEST_POSTGRES_URL,
// skipped without one), each hearing the other's changes and not its own, apart from another schema's, and telling its
// watchers to read again once its listening connection comes back. What a relay does about a notice that never came runs
// over a bus in this process that can lose them.
import { EventEmitter } from "node:events";
import type { SandboxChange } from "@kantel/compute";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BEAT_MS, liveChannel, noticeOf, postgresLiveRelay } from "../../src/gateway/live-relay.ts";

const databaseUrl = process.env.KANTEL_TEST_POSTGRES_URL ?? "";

const change: SandboxChange = {
	sandboxId: "sbx_1",
	accountId: "acc_1",
	state: "stopped",
	previousState: "stopping",
	at: 5,
};

describe("notices", () => {
	test("read back what a relay sends, and refuse anything else", () => {
		expect(noticeOf(JSON.stringify({ origin: "a", change }))).toEqual({ origin: "a", change });
		const { previousState: _gone, ...made } = change;
		expect(noticeOf(JSON.stringify({ origin: "a", change: made }))).toEqual({ origin: "a", change: made });
		expect(noticeOf(JSON.stringify({ origin: "a", seq: 2, change }))).toEqual({ origin: "a", seq: 2, change });
		expect(noticeOf(JSON.stringify({ origin: "a", seq: 2 }))).toEqual({ origin: "a", seq: 2 });
		for (const payload of [
			undefined,
			"",
			"not json",
			"null",
			JSON.stringify({ change }),
			JSON.stringify({ origin: "a" }),
			JSON.stringify({ origin: "a", change: { ...change, at: "5" } }),
			JSON.stringify({ origin: "a", change: { ...change, sandboxId: 1 } }),
			JSON.stringify({ origin: "a", change: { ...change, previousState: 1 } }),
			JSON.stringify({ origin: "a", seq: "1", change }),
		]) {
			expect(noticeOf(payload)).toBeUndefined();
		}
	});

	test("go on a channel of the schema's, a name Postgres takes", () => {
		expect(liveChannel("kantel")).toMatch(/^kantel_live_[0-9a-f]{16}$/);
		expect(liveChannel("kantel")).toBe(liveChannel("kantel"));
		expect(liveChannel("kantel")).not.toBe(liveChannel("other"));
	});
});

describe("a notice that never came", () => {
	const stops: (() => Promise<void> | void)[] = [];
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(async () => {
		for (const stop of stops.splice(0)) await stop();
		vi.useRealTimers();
	});

	/** Moves the clock on by `ms`, a step at a time, what is waiting on promises going on after each. Bun has only this. */
	const pass = async (ms: number) => {
		const step = Math.min(ms, 500);
		for (let gone = 0; gone < ms; gone += step) {
			vi.advanceTimersByTime(step);
			for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
		}
	};
	const beats = (count: number) => pass(BEAT_MS * count);
	/** What was sent arrives, with no beat. */
	const arrives = () => pass(10);

	/** Postgres's channel, as far as a relay sees it: each notice goes to every connection that listens and isn't cut. */
	class Bus {
		readonly listening = new Set<Connection>();
		/** Refuses what is sent, as Postgres does one too large, or while it can't be reached. */
		refuses = false;
		/** What each statement sent. */
		readonly statements: string[][] = [];
		notify(channel: string, payloads: readonly string[]) {
			this.statements.push([...payloads]);
			if (this.refuses) throw new Error("payload string too long");
			for (const connection of this.listening) {
				if (connection.cut) continue;
				for (const payload of payloads) connection.emit("notification", { channel, payload });
			}
		}
	}

	class Connection extends EventEmitter {
		/** Nothing arrives over it, and nobody was told: a network that drops what it is given. */
		cut = false;
		readonly #bus: Bus;
		constructor(bus: Bus) {
			super();
			this.#bus = bus;
		}
		async connect() {}
		async query() {
			this.#bus.listening.add(this);
		}
		async end() {
			this.#bus.listening.delete(this);
		}
	}

	const relay = (bus: Bus) => {
		const received: string[] = [];
		const connections: Connection[] = [];
		const seen = { resyncs: 0 };
		const made = postgresLiveRelay({
			schema: "kantel",
			query: async (_text, [channel, payloads]) => bus.notify(channel as string, payloads as string[]),
			connect: () => {
				const connection = new Connection(bus);
				connections.push(connection);
				return connection as unknown as pg.Client;
			},
			log: () => {},
		});
		made.start(
			(taken) => received.push(taken.sandboxId),
			() => {
				seen.resyncs += 1;
			},
		);
		stops.push(() => made.stop());
		const send = (sandboxId: string) => made.send({ ...change, sandboxId });
		return { send, received, connections, seen, stop: () => made.stop() };
	};

	/** Two gateways that have heard each other, `one` having told its watchers of nothing but its first LISTEN. */
	const two = async () => {
		const bus = new Bus();
		const one = relay(bus);
		const other = relay(bus);
		await beats(2);
		expect(one.seen.resyncs).toBe(1);
		return { bus, one, other };
	};

	test("is nothing while all arrive: one resync, for the first LISTEN", async () => {
		const { bus, one, other } = await two();
		for (let at = 0; at < 50; at++) other.send(`sbx_${at}`);
		await beats(5);
		expect(one.received).toEqual(Array.from({ length: 50 }, (_, at) => `sbx_${at}`));
		expect(one.seen.resyncs).toBe(1);
		// Those made while one is sent go together, not a statement each.
		expect(Math.max(...bus.statements.map((payloads) => payloads.length))).toBe(49);
	});

	test("was refused: the next change shows it, and with none, the next beat", async () => {
		const { bus, one, other } = await two();
		bus.refuses = true;
		other.send("sbx_lost");
		await arrives();
		bus.refuses = false;
		other.send("sbx_next");
		await arrives();
		expect(one.received).toEqual(["sbx_next"]);
		expect(one.seen.resyncs).toBe(2);

		bus.refuses = true;
		other.send("sbx_lost");
		await arrives();
		bus.refuses = false;
		await beats(5);
		expect(one.received).toEqual(["sbx_next"]);
		expect(one.seen.resyncs).toBe(3);
	});

	test("was made while the listener was cut without a word: it listens again, and says so", async () => {
		const { one, other } = await two();
		(one.connections[0] as Connection).cut = true;
		other.send("sbx_lost");
		await beats(3);
		expect(one.connections).toHaveLength(2);
		// As it listened again, and as the other's number showed one had been missed.
		expect(one.seen.resyncs).toBe(3);
		other.send("sbx_next");
		await arrives();
		expect(one.received).toEqual(["sbx_next"]);
	});

	test("may have been made by a gateway that went without a word", async () => {
		const { one, other } = await two();
		other.send("sbx_1");
		await other.stop();
		await beats(2);
		expect(one.seen.resyncs).toBe(1);
		await beats(10);
		expect(one.seen.resyncs).toBe(2);
	});

	test("isn't looked for from a gateway of before the numbers", async () => {
		const { bus, one } = await two();
		bus.notify(liveChannel("kantel"), [
			JSON.stringify({ origin: "older", change: { ...change, sandboxId: "sbx_old" } }),
		]);
		await beats(5);
		expect(one.received).toEqual(["sbx_old"]);
		expect(one.seen.resyncs).toBe(1);
	});

	test("sends no beat while nobody watches and no other replica exists, and resumes when either does", async () => {
		const bus = new Bus();
		let hasWatcher = false;
		let hasPeer = false;
		const connections: Connection[] = [];
		const seen = { resyncs: 0 };
		const made = postgresLiveRelay({
			schema: "kantel",
			query: async (_text, [channel, payloads]) => bus.notify(channel as string, payloads as string[]),
			connect: () => {
				const connection = new Connection(bus);
				connections.push(connection);
				return connection as unknown as pg.Client;
			},
			log: () => {},
			hasPeers: () => hasPeer,
		});
		made.start(
			() => {},
			() => {
				seen.resyncs += 1;
			},
			() => hasWatcher,
		);
		stops.push(() => made.stop());
		await arrives();
		expect(seen.resyncs).toBe(1);

		// Idle for a full minute: no watchers and no peers -> zero pg_notify statements.
		bus.statements.length = 0;
		await beats(6);
		expect(bus.statements.length, `idle pg_notify/min: ${bus.statements.length}`).toBe(0);

		// A watcher arrives while the listening connection silently went deaf: beats resume, detect it and resync.
		hasWatcher = true;
		(connections[0] as Connection).cut = true;
		await beats(3);
		expect(connections).toHaveLength(2);
		expect(seen.resyncs).toBe(2);

		// Watcher leaves: goes quiet again.
		hasWatcher = false;
		await beats(1);
		bus.statements.length = 0;
		await beats(6);
		expect(bus.statements).toHaveLength(0);

		// Another replica exists: beats resume and detect a lost notice or silent peer.
		hasPeer = true;
		const other = relay(bus);
		await beats(2);
		expect(bus.statements.length).toBeGreaterThan(0);
		await other.stop();
		hasPeer = false;
		await beats(5);
		expect(seen.resyncs).toBe(3);

		// Once the silent peer is cleared and no watchers remain, goes quiet again.
		bus.statements.length = 0;
		await beats(6);
		expect(bus.statements).toHaveLength(0);
	});
});

describe.skipIf(databaseUrl === "")("relays over Postgres", () => {
	const stops: (() => Promise<void> | void)[] = [];
	const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });

	afterEach(async () => {
		for (const stop of stops.splice(0)) await stop();
	});
	afterAll(async () => {
		await pool.end();
	});

	/** A relay on `schema`; its first `unreachable` listening connections go nowhere. */
	const relay = (schema: string, clients: pg.Client[] = [], unreachable = 0) => {
		const received: SandboxChange[] = [];
		const probes: string[] = [];
		let resyncs = 0;
		let connections = 0;
		const made = postgresLiveRelay({
			schema,
			query: (text, values) => pool.query(text, [...values]),
			connect: () => {
				connections += 1;
				const client = new pg.Client(
					connections <= unreachable
						? { host: "127.0.0.1", port: 1, connectionTimeoutMillis: 200 }
						: { connectionString: databaseUrl },
				);
				clients.push(client);
				return client;
			},
			log: () => {},
			retryMs: [50],
		});
		made.start(
			(taken) => {
				if (taken.sandboxId.startsWith("sbx_probe")) probes.push(taken.sandboxId);
				else received.push(taken);
			},
			() => {
				resyncs += 1;
			},
		);
		stops.push(() => made.stop());
		return {
			relay: made,
			received,
			probes,
			get resyncs() {
				return resyncs;
			},
		};
	};

	const until = async (done: () => boolean, what: string) => {
		const deadline = Date.now() + 5_000;
		while (!done()) {
			if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	};

	/** Waits until a relay's listener is in: a notice it sends to itself is ignored, so another relay's is needed. */
	const listening = async (to: { probes: string[] }, from: { relay: { send(c: SandboxChange): void } }) => {
		const probe = `sbx_probe_${crypto.randomUUID()}`;
		let last = 0;
		await until(() => {
			if (Date.now() - last > 100) {
				last = Date.now();
				from.relay.send({ ...change, sandboxId: probe });
			}
			return to.probes.includes(probe);
		}, "the listener");
	};

	test("carry a change to the other gateway, not back to its own, and not to another schema's", async () => {
		const schema = `live_${crypto.randomUUID().slice(0, 8)}`;
		const one = relay(schema);
		const two = relay(schema);
		const elsewhere = relay(`${schema}_other`);
		await listening(two, one);
		await listening(one, two);
		await listening(elsewhere, relay(`${schema}_other`));

		one.relay.send(change);
		await until(() => two.received.length === 1, "the other gateway");
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(two.received).toEqual([change]);
		expect(one.received).toEqual([]);
		expect(elsewhere.received).toEqual([]);
	});

	test("listen again after a dropped connection, and say the watchers may have missed some", async () => {
		const schema = `live_${crypto.randomUUID().slice(0, 8)}`;
		const clients: pg.Client[] = [];
		const one = relay(schema, clients);
		const two = relay(schema);
		await listening(one, two);
		// Its first LISTEN says so too, though nobody watched yet, and so may the first notice it hears, one of several.
		const before = one.resyncs;
		expect(before).toBeGreaterThanOrEqual(1);

		// The database ends the listening connection, as a restart or failover would.
		const listener = clients[0] as pg.Client & { processID?: number };
		await pool.query("SELECT pg_terminate_backend($1)", [listener.processID]);
		await until(() => one.resyncs > before, "the resync");
		await listening(one, two);
		two.relay.send(change);
		await until(() => one.received.length === 1, "a change after the drop");
		expect(one.received).toEqual([change]);
		expect(clients.length).toBeGreaterThanOrEqual(2);
	});

	test("say the watchers may have missed some once a first LISTEN that failed to open gets in", async () => {
		const schema = `live_${crypto.randomUUID().slice(0, 8)}`;
		const clients: pg.Client[] = [];
		const one = relay(schema, clients, 2);
		const two = relay(schema);
		await listening(one, two);
		expect(clients.length).toBe(3);
		expect(one.resyncs).toBeGreaterThanOrEqual(1);
	});

	test("send nothing and stop listening once stopped", async () => {
		const schema = `live_${crypto.randomUUID().slice(0, 8)}`;
		const one = relay(schema);
		const two = relay(schema);
		await listening(two, one);
		await one.relay.stop();
		one.relay.send(change);
		two.relay.send(change);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(two.received).toEqual([]);
		expect(one.received).toEqual([]);
	});
});
