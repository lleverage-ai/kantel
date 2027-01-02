// The stack object moving drops every host, and they are all back within seconds: what was due on each is done once it
// is, reading its own sandboxes alone, in one pass for all of them, rather than a sweep of everything for each.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { AcceptedHost, HostSocket } from "@kantel/hosts/hub";
import type { HostMessage } from "@kantel/hosts/protocol";
import type { SqlValue } from "@kantel/sql";
import { afterEach, describe, expect, it, vi } from "vitest";
import { objectSqlDriver } from "../src/audit-outbox.ts";
import { createStackCompute, STEADY_CHECK_MS, type StackCompute, SWEEP_AFTER_CONNECT_MS } from "../src/compute.ts";

const BASE = "https://kantel.test";
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** What the object read of its SQLite: statements, and the rows they answered. */
const read = { statements: 0, rows: 0 };

async function stack(
	db: DatabaseSync,
	now: () => number,
	extra: { readonly wakeAt?: (at: number) => void } = {},
): Promise<StackCompute> {
	const compute = await createStackCompute({
		authenticator: {
			authenticate: async () => ({
				method: "cloudflare_access",
				actor: { kind: "human", userId: "usr_tom" },
				organisationId: "org_1",
			}),
		},
		identity: { authorize: async () => undefined, getUser: () => Promise.reject(new Error("no users here")) },
		sql: objectSqlDriver(
			{
				exec(query: string, ...bindings: SqlValue[]) {
					const statement = db.prepare(query);
					const values = bindings as SQLInputValue[];
					let rows: unknown[] = [];
					if (statement.columns().length > 0) rows = statement.all(...values);
					else statement.run(...values);
					read.statements += 1;
					read.rows += rows.length;
					return { toArray: () => rows };
				},
			},
			<T>(work: () => T): T => {
				db.exec("BEGIN");
				try {
					const result = work();
					db.exec("COMMIT");
					return result;
				} catch (error) {
					db.exec("ROLLBACK");
					throw error;
				}
			},
		),
		accountHosts: { publicUrl: BASE },
		now,
		fetch: async () => new Response("ok"),
		...(extra.wakeAt === undefined ? {} : { wakeAt: extra.wakeAt }),
	});
	closers.push(() => compute.close());
	return compute;
}

async function call(compute: StackCompute, method: string, path: string, body?: unknown) {
	const response = await compute.fetch(
		new Request(`${BASE}${path}`, {
			method,
			headers: { authorization: "Bearer person", "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}),
	);
	return JSON.parse((await response?.text()) ?? "{}") as { readonly [key: string]: unknown };
}

interface Host {
	readonly hostId: string;
	readonly credential: string;
	readonly held: Set<string>;
	readonly calls: string[];
}

async function join(compute: StackCompute): Promise<Host> {
	const { token } = await call(compute, "POST", "/v1/hosts/join-tokens", {});
	const registered = await compute.hosts?.fetch(
		new Request(`${BASE}/v1/hosts/register`, { method: "POST", body: JSON.stringify({ token }) }),
	);
	if (registered === undefined) throw new Error("Registration wasn't served");
	const { hostId, credential } = (await registered.json()) as { hostId: string; credential: string };
	return { hostId, credential, held: new Set(), calls: [] };
}

async function connect(compute: StackCompute, host: Host) {
	const vm = (id: string) => ({ id, tier: "microvm", size: "default", state: "running", createdAt: 1 });
	let accepted: AcceptedHost | undefined;
	const socket: HostSocket = {
		sendText(text) {
			const message = JSON.parse(text) as HostMessage;
			if (message.type !== "call") return;
			host.calls.push(message.method ?? "");
			const params = message.params as { sandboxId: string; snapshotId?: string };
			if (message.method === "sandbox.create") host.held.add(params.sandboxId);
			const result = message.method === "sandbox.stop" ? { id: params.snapshotId, sizeBytes: 1 } : vm(params.sandboxId);
			accepted?.receive(JSON.stringify({ type: "result", id: message.id, result }));
		},
		sendBinary: () => undefined,
		close: () => undefined,
	};
	accepted = await compute.hosts?.connect(host.credential, socket);
	accepted?.receive(
		JSON.stringify({
			type: "hello",
			hello: {
				hostId: host.hostId,
				facts: {
					version: "0.1.0",
					protocol: 1,
					os: "linux",
					arch: "amd64",
					kernel: "6.8",
					hostname: "h",
					cpus: 16,
					memoryMiB: 32_768,
					diskGiB: 500,
					kvm: true,
					nested: true,
					tiers: ["microvm"],
					sizes: [{ name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 }],
					egress: "proxy",
				},
				sandboxes: [...host.held].map(vm),
				capacity: { freeMemoryMiB: 20_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0.1, warm: {} },
			},
		}),
	);
	await vi.waitFor(() => expect(compute.hosts?.service.hub.connected(host.hostId)).toBe(true));
}

const stops = (host: Host) => host.calls.filter((method) => method === "sandbox.stop").length;

/** `count` hosts with a sandbox each due to stop, and `more` running ones each; then the object started again. */
async function returning(count: number, more = 0) {
	const db = new DatabaseSync(":memory:");
	let at = Date.now();
	// It moves: a sandbox placed in the same millisecond as its host's report counts as in that report.
	const first = await stack(db, () => ++at);
	const hosts: Host[] = [];
	for (let n = 0; n < count; n += 1) {
		const host = await join(first);
		await connect(first, host);
		hosts.push(host);
	}
	for (let n = 0; n < count; n += 1) {
		await call(first, "POST", "/v1/sandboxes", { type: "microvm", autoStopMinutes: 1, wait: true });
	}
	const { store } = first.api;
	for (const [index, host] of hosts.entries()) {
		const [due] = await store.sandboxes.list({ hostId: host.hostId });
		if (due === undefined) throw new Error("Each host has a sandbox");
		for (let n = 0; n < more; n += 1) {
			const { stopsAt: _never, ...rest } = due;
			await store.sandboxes.put({ ...rest, id: `sbx_${index}x${n}`, subdomain: `more-${index}-${n}` });
		}
	}
	await first.close();
	at += 2 * 60_000;
	return { hosts, again: await stack(db, () => at) };
}

describe("hosts connecting again together", () => {
	it("have what was due on them done in one pass, with no sweep of everything", async () => {
		const { hosts, again } = await returning(3);
		const everything = vi.spyOn(again.api.service, "sweep");
		const each = vi.spyOn(again.api.service, "sweepHost");
		await Promise.all(hosts.map((host) => connect(again, host)));
		await vi.waitFor(() => expect(hosts.map(stops)).toEqual([1, 1, 1]), { timeout: 5000 });
		expect(each.mock.calls.flat().sort()).toEqual(hosts.map((host) => host.hostId).sort());
		expect(everything).not.toHaveBeenCalled();

		// One back later is seen to on its own.
		const [one] = hosts;
		if (one === undefined) throw new Error("There are hosts");
		await connect(again, one);
		await vi.waitFor(() => expect(each).toHaveBeenCalledTimes(4), { timeout: 5000 });
		expect(each).toHaveBeenLastCalledWith(one.hostId);
	});

	it("arms the alarm for 2 s instead of a bare timer, coalesces returning hosts, and survives an object reset", async () => {
		const db = new DatabaseSync(":memory:");
		let clock = Date.now();
		const first = await stack(db, () => ++clock);
		const hosts = [await join(first), await join(first)];
		for (const host of hosts) await connect(first, host);
		for (let n = 0; n < hosts.length; n += 1) {
			await call(first, "POST", "/v1/sandboxes", { type: "microvm", autoStopMinutes: 1, wait: true });
		}
		await first.close();

		// Warm object in alarm mode: initial alarm records when duties are next due, then hosts reconnect.
		clock += 2 * 60_000;
		let armed: number | undefined;
		const wakeAt = (at: number) => {
			armed = armed === undefined ? at : Math.min(armed, at);
		};
		const warm = await stack(db, () => clock, { wakeAt });
		// Initial alarm runs while no hosts are connected (nothing reachable to stop yet), setting `dutiesDueAt`.
		armed = await warm.alarm();
		const everything = vi.spyOn(warm.api.service, "sweep");
		const each = vi.spyOn(warm.api.service, "sweepHost");

		const reconnectAt = clock;
		armed = undefined;
		await connect(warm, hosts[0]!);
		expect(armed).toBe(reconnectAt + SWEEP_AFTER_CONNECT_MS);

		// An unrelated alarm firing before 2 s keeps the coalesced 2 s wake intact without sweeping early.
		clock = reconnectAt + 500;
		await connect(warm, hosts[1]!);
		const nextBeforeDue = await warm.alarm();
		expect(nextBeforeDue).toBe(reconnectAt + SWEEP_AFTER_CONNECT_MS);
		expect(each).not.toHaveBeenCalled();

		// At t + 2 s, the alarm sweeps both returning hosts via `sweepHost` without a full `sweep()`.
		everything.mockClear();
		clock = reconnectAt + SWEEP_AFTER_CONNECT_MS;
		const afterSweep = await warm.alarm();
		expect(each.mock.calls.flat().sort()).toEqual(hosts.map((h) => h.hostId).sort());
		expect(everything).not.toHaveBeenCalled();
		expect(hosts.map(stops)).toEqual([1, 1]);
		expect(afterSweep).toBeLessThanOrEqual(clock + STEADY_CHECK_MS);
		await warm.close();

		// Object reset within the 2 s window: create another overdue sandbox, reconnect, reset before 2 s,
		// and verify the persisted 2 s alarm settles the host's owed work in the fresh object without waiting 60 s.
		const prep = await stack(db, () => ++clock);
		const host = hosts[0]!;
		await connect(prep, host);
		await call(prep, "POST", "/v1/sandboxes", { type: "microvm", autoStopMinutes: 1, wait: true });
		await prep.close();

		clock += 2 * 60_000;
		armed = undefined;
		const beforeReset = await stack(db, () => clock, { wakeAt });
		await connect(beforeReset, host);
		expect(armed).toBe(clock + SWEEP_AFTER_CONNECT_MS);
		// Simulate Durable Object reset 500 ms later: in-memory state is gone, stored alarm survives at t + 2 s.
		await beforeReset.close();
		clock += 500;

		const fresh = await stack(db, () => clock, { wakeAt });
		await connect(fresh, host);
		// Fire the persisted alarm at the original t + 2 s (well before 60 s).
		clock = armed!;
		const stopsBefore = stops(host);
		await fresh.alarm();
		expect(stops(host)).toBe(stopsBefore + 1);
	});

	it("has everything due looked over within a minute of a host connecting to an object that had nothing to do", async () => {
		const db = new DatabaseSync(":memory:");
		let clock = Date.now();
		const first = await stack(db, () => ++clock);
		const host = await join(first);
		await first.close();

		clock += 10 * 60_000;
		const idle = await stack(db, () => clock, { wakeAt: () => undefined });
		const duties = vi.spyOn(idle.api.service, "runDuties").mockResolvedValue(undefined);
		// With no host there and nothing owed, it asks for no wake at all.
		expect(await idle.alarm()).toBeUndefined();

		const connectedAt = clock;
		await connect(idle, host);
		clock = connectedAt + SWEEP_AFTER_CONNECT_MS;
		expect(await idle.alarm()).toBe(connectedAt + STEADY_CHECK_MS);
		expect(duties).toHaveBeenCalledTimes(1);
		clock = connectedAt + STEADY_CHECK_MS;
		expect(await idle.alarm()).toBe(clock + STEADY_CHECK_MS);
		expect(duties).toHaveBeenCalledTimes(2);
	});

	it("does what was asked for while everything due was being done, though a host coming back wakes it first", async () => {
		const db = new DatabaseSync(":memory:");
		let clock = Date.now();
		const first = await stack(db, () => ++clock);
		const host = await join(first);
		await connect(first, host);
		await call(first, "POST", "/v1/sandboxes", { type: "microvm", autoStopMinutes: 1, wait: true });
		const [stored] = await first.api.store.sandboxes.list({ hostId: host.hostId });
		if (stored?.stopsAt === undefined) throw new Error("The sandbox stops by itself");
		await first.close();

		// A second before it is due to stop.
		clock = stored.stopsAt - 1000;
		const busy = await stack(db, () => clock, { wakeAt: () => undefined });
		const startedAt = clock;
		vi.spyOn(busy.api.service, "sweepHost").mockResolvedValue(undefined);
		const duties = vi.spyOn(busy.api.service, "runDuties").mockImplementationOnce(async () => {
			// Written once the pass has gone by it, which asks for a wake when it is due.
			await call(busy, "PATCH", `/v1/sandboxes/${stored.id}`, { name: "renamed" });
			await connect(busy, host);
			return undefined;
		});
		expect(await busy.alarm()).toBeLessThanOrEqual(startedAt + SWEEP_AFTER_CONNECT_MS);
		clock = startedAt + SWEEP_AFTER_CONNECT_MS;
		duties.mockResolvedValue(undefined);
		// What was asked for has been done: the next is a minute away, not at once.
		expect(await busy.alarm()).toBe(clock + STEADY_CHECK_MS);
		expect(duties).toHaveBeenCalledTimes(2);
	});
});
