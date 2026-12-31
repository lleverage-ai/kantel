/** Snapshot deletes under random interleavings of everything that uses one. */
import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { createComputeApi } from "../src/http.ts";
import { RETIRE_LEASE_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshot-bytes.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { BASE_URL, opened, PEOPLE } from "./service-fixture.ts";

describe("snapshot deletes under random interleavings", () => {
	/** A small seeded generator (mulberry32), so a failing seed can be run again. */
	function random(seed: number) {
		let state = seed >>> 0;
		const next = () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = state;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
		};
		return { next, pick: <T>(items: readonly T[]): T | undefined => items[Math.floor(next() * items.length)] };
	}

	async function run(seed: number) {
		const rng = random(seed);
		const base = createMemoryStore();
		const faults = { on: false };
		const flaky = () => faults.on && rng.next() < 0.3;
		const fail = () => new KantelError("unavailable", "An injected failure");
		// Transient failures of the reads expiry and deletes depend on: every sandbox, and a ref's records.
		const store = {
			...base,
			sandboxes: {
				...base.sandboxes,
				list: async (where?: Parameters<typeof base.sandboxes.list>[0]) => {
					if (where === undefined && flaky()) throw fail();
					return base.sandboxes.list(where);
				},
			},
			snapshots: {
				...base.snapshots,
				list: async (where?: Parameters<typeof base.snapshots.list>[0]) => {
					if (where?.ref !== undefined && flaky()) throw fail();
					return base.snapshots.list(where);
				},
			},
		} as ReturnType<typeof createMemoryStore>;
		const stub = createStubBackend();
		const deleted = new Set<string>();
		const violations: string[] = [];
		const oldHost = seed % 2 === 0;
		// Half the seeds on a host without snapshot.keep, where a save shares its source's bytes.
		const { keepSnapshot: _keep, ...withoutKeep } = stub;
		const backend: SandboxBackend = {
			...(seed % 2 === 0 ? withoutKeep : stub),
			deleteSnapshot: async (ref) => {
				if (flaky()) throw fail();
				// Bytes are deleted only once every record that names them is settling; and expiry deletes nothing on a
				// host that can't keep copies (what a sweep there settles is a delete asked for by hand).
				for (const record of await base.snapshots.list({ ref })) {
					const settling = record.state === "deleting" && record.retiring?.settling === true;
					if (!settling) violations.push(`seed ${seed}: ${ref} deleted under ${record.id} (${record.state})`);
					else if (oldHost) {
						violations.push(`seed ${seed}: expiry deleted ${ref} on a host that can't keep copies`);
					}
				}
				deleted.add(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const clock = { at: Date.UTC(2026, 0, 1) };
		const gateway = () => {
			const api = createComputeApi({
				backend,
				store,
				authenticatePerson: async (request) =>
					request.headers.get("authorization") === "Bearer tom-token" ? PEOPLE["tom-token"] : undefined,
				now: () => clock.at,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			opened.push(api);
			return api;
		};
		const gateways = [gateway(), gateway()] as const;
		const clients = gateways.map((api) =>
			createKantelClient({
				baseUrl: BASE_URL,
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			}),
		);
		const [primary] = clients;
		if (primary === undefined) throw new Error("no client");
		const client = () => rng.pick(clients) ?? primary;
		const seen = new Set<string>();
		const deletedByHand = new Set<string>();
		const refsDeletedByHand = new Set<string>();

		const check = async (step: string) => {
			const records = await base.snapshots.list();
			const byIdNow = new Map(records.map((record) => [record.id, record]));
			for (const event of await base.events.list()) {
				if (event.type !== "snapshot.deleted" || event.snapshotId === undefined) continue;
				const record = byIdNow.get(event.snapshotId);
				if (record !== undefined && record.state !== "deleting") {
					throw new Error(`seed ${seed}, ${step}: ${record.id} said deleted, but ${record.state}`);
				}
			}
			for (const record of records) {
				if (record.ref !== undefined) seen.add(record.ref);
				const settling = record.state === "deleting" && record.retiring?.settling === true;
				if (!settling && record.ref !== undefined && deleted.has(record.ref)) {
					throw new Error(`seed ${seed}, ${step}: ${record.id} (${record.state}) names deleted bytes ${record.ref}`);
				}
			}
			const byId = new Map(records.map((record) => [record.id, record]));
			for (const sandbox of await base.sandboxes.list()) {
				if (sandbox.state === "deleted" || sandbox.state === "deleting") continue;
				const needed = [
					sandbox.latestSnapshotId,
					sandbox.state === "paused" ? sandbox.pausedSnapshotId : undefined,
					sandbox.hostId === undefined && sandbox.latestSnapshotId === undefined
						? sandbox.source?.snapshotId
						: undefined,
				];
				for (const id of needed) {
					// A delete by hand removes what it is asked to, as it always has; expiry never removes what is needed.
					if (id === undefined || deletedByHand.has(id)) continue;
					const record = byId.get(id);
					if (record === undefined || record.retiring?.settling === true) {
						throw new Error(`seed ${seed}, ${step}: ${sandbox.id} (${sandbox.state}) depends on ${id}, which is gone`);
					}
				}
			}
		};

		await primary.createSandbox({ autoStopMinutes: null, wait: true });
		await primary.createSandbox({ autoStopMinutes: null, wait: true });
		for (let step = 0; step < 60; step += 1) {
			faults.on = rng.next() < 0.5;
			const sandboxes = (await base.sandboxes.list()).filter(
				(sandbox) => sandbox.state !== "deleted" && sandbox.state !== "deleting",
			);
			const running = sandboxes.filter((sandbox) => sandbox.state === "running");
			const stopped = sandboxes.filter((sandbox) => sandbox.state === "stopped" || sandbox.state === "paused");
			const snapshots = (await base.snapshots.list()).filter((record) => record.state === "ready");
			// One to three actors at once, interleaved at every await: the gateways' requests and sweeps alike.
			const choices = [
				"take",
				"take",
				"delete",
				"crash",
				"fork",
				"stop",
				"resume",
				"fail",
				"advance",
				"sweep",
				"sweep",
			] as const;
			const actions = Array.from({ length: 1 + Math.floor(rng.next() * 3) }, () => rng.pick(choices) ?? "sweep");
			const action = actions.join("+");
			const done = async (call: () => Promise<unknown>) => {
				await call().catch(() => undefined);
				for (const api of gateways) await api.service.idle();
			};
			const act = async (action: (typeof choices)[number]) => {
				switch (action) {
					case "take": {
						const sandbox = rng.pick(running);
						if (sandbox !== undefined) await done(() => client().takeSnapshot(sandbox.id, {}));
						break;
					}
					case "delete": {
						const snapshot = rng.pick(snapshots);
						if (snapshot !== undefined) {
							deletedByHand.add(snapshot.id);
							// A delete by hand gives up on bytes its host couldn't delete, as it always has: not expiry's leak.
							if (snapshot.ref !== undefined) refsDeletedByHand.add(snapshot.ref);
							await done(() => client().deleteSnapshot(snapshot.id));
						}
						break;
					}
					case "crash": {
						// An expiry whose gateway died between its mark and its settling (on a host that keeps copies, where
						// expiry runs): the mark is left, for the sweep after its lease.
						const snapshot = rng.pick(
							snapshots.filter(
								(record) =>
									record.kind === "automatic" && record.expiresAt !== undefined && record.expiresAt <= clock.at,
							),
						);
						if (snapshot !== undefined && !oldHost) {
							await base.snapshots.update(snapshot.id, (current) =>
								current.state !== "ready"
									? undefined
									: {
											...current,
											state: "deleting",
											retiring: { by: "gateway-dead", token: "ret_dead", at: clock.at },
										},
							);
						}
						break;
					}
					case "fork": {
						const snapshot = rng.pick(snapshots.filter((record) => record.kind === "automatic"));
						if (snapshot?.sandboxId !== undefined) {
							const sandboxId = snapshot.sandboxId;
							await done(() => client().forkSandbox(sandboxId, { snapshotId: snapshot.id, wait: true }));
						}
						break;
					}
					case "stop": {
						const sandbox = rng.pick(running);
						if (sandbox !== undefined) {
							await done(() => client().stopSandbox(sandbox.id, { keepMemory: rng.next() < 0.5, wait: true }));
						}
						break;
					}
					case "resume": {
						const sandbox = rng.pick(stopped);
						if (sandbox !== undefined) await done(() => client().resumeSandbox(sandbox.id, { wait: true }));
						break;
					}
					case "fail": {
						// A fork whose create failed: never placed, it is to be made from its source (still there, as a create
						// that failed after it adopted its source would find it).
						const ready = new Set(snapshots.map((record) => record.id));
						const sandbox = rng.pick(
							sandboxes.filter((each) => each.source?.snapshotId !== undefined && ready.has(each.source.snapshotId)),
						);
						if (sandbox !== undefined) {
							await base.sandboxes.update(sandbox.id, (current) => ({
								...current,
								state: "error",
								hostId: undefined,
								latestSnapshotId: undefined,
							}));
						}
						break;
					}
					case "advance":
						clock.at += Math.floor(rng.next() * 3 * 24 * 3_600_000);
						break;
					default: {
						clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
						const api = rng.pick(gateways) ?? gateways[0];
						await done(async () => {
							await api.service.sweep();
						});
					}
				}
			};
			await Promise.all(actions.map(act));
			faults.on = false;
			expect(violations).toEqual([]);
			await check(`step ${step} (${action})`);
		}
		// Everything settles once nothing fails: no delete left under way, and no bytes nothing names.
		faults.on = false;
		for (let round = 0; round < 4; round += 1) {
			clock.at += RETIRE_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS;
			for (const api of gateways) {
				await api.service.sweep();
				await api.service.idle();
			}
			await check(`settling round ${round}`);
		}
		expect(violations).toEqual([]);
		const records = await base.snapshots.list();
		const settling = records.filter((record) => record.state === "deleting");
		expect(
			settling.map((record) => record.id),
			`seed ${seed}: deletes left settling`,
		).toEqual([]);
		const named = new Set(records.flatMap((record) => (record.ref === undefined ? [] : [record.ref])));
		const leaked = [...seen].filter((ref) => !named.has(ref) && !deleted.has(ref) && !refsDeletedByHand.has(ref));
		expect(leaked, `seed ${seed}: bytes no record names`).toEqual([]);
	}

	// KANTEL_SNAPSHOT_SEEDS runs more (200, say) locally.
	const seeds = Number(process.env.KANTEL_SNAPSHOT_SEEDS ?? 16);
	for (let seed = 1; seed <= seeds; seed += 1) {
		it(`keeps every snapshot something names and leaks no bytes (seed ${seed})`, async () => {
			await run(seed);
		});
	}
});
