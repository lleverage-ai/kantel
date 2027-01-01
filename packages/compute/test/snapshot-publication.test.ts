/** A sandbox's new newest snapshot, and a delete of it on another gateway, in every order the two can land in. */
import { d1Database, pgliteDatabase, testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { STOP_LEASE_MS } from "../src/due.ts";
import { SAVE_ADMISSION_LEASE_MS, SAVE_TAKING_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshots/snapshot-bytes.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

/** The store, `before` told of each call of it, which waits for that. */
function interposed(store: ComputeStore, before: () => Promise<void>): ComputeStore {
	const wrap = (value: unknown): unknown => {
		if (typeof value === "function") {
			return async (...args: unknown[]) => {
				await before();
				return value(...args);
			};
		}
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, wrap(part)]));
	};
	return wrap(store) as ComputeStore;
}

/** The stub, asked to stop a sandbox again as a host is: it answers another snapshot of the disk it kept. */
function stopsAgain(): SandboxBackend {
	const stub = createStubBackend();
	const disks = new Map<string, string>();
	const copy = async (ref: string) => {
		const kept = await stub.keepSnapshot(ref);
		if (kept === undefined) throw new Error("the stub keeps copies");
		return kept;
	};
	return {
		...stub,
		async stop(sandboxId, options) {
			const disk = disks.get(sandboxId);
			if (disk !== undefined) return { ...(await copy(disk)), memory: options.keepMemory };
			const taken = await stub.stop(sandboxId, options);
			disks.set(sandboxId, (await copy(taken.ref)).ref);
			return taken;
		},
	};
}

/** A gateway's store that, once armed, does something at its `at`th call, and says whether it came to it. */
function gapped(store: ComputeStore) {
	let left = Number.POSITIVE_INFINITY;
	let then = async () => {};
	return {
		store: interposed(store, async () => {
			if (left-- === 0) await then();
		}),
		arm(at: number, what: () => Promise<void>) {
			left = at;
			then = what;
		},
		/** Whether what it was armed for was done. */
		disarm() {
			const done = left < 0;
			left = Number.POSITIVE_INFINITY;
			return done;
		},
	};
}

function resolvers<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

type Client = ReturnType<typeof setup>["tom"];
const WAYS = [
	{ way: "pause", publish: (tom: Client, id: string) => tom.stopSandbox(id, { keepMemory: true, wait: true }) },
	{ way: "stop", publish: (tom: Client, id: string) => tom.stopSandbox(id, { wait: true }) },
	{ way: "manual snapshot", publish: (tom: Client, id: string) => tom.takeSnapshot(id, {}) },
] as const;

const databases: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
});
/** D1 is SQLite with a round trip more: left to the store's own tests. */
const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "memory", make: async () => createMemoryStore() },
	...testDatabaseKinds()
		.filter((kind) => kind !== d1Database)
		.map((kind) => ({
			name: kind.name,
			make: async () => {
				const database = await kind.open();
				databases.push(database);
				await migrateComputeStore(database.driver);
				return createSqlComputeStore(database.driver);
			},
		})),
];

// Said of each call of a gateway that goes.
beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => undefined));

describe.each(STORES)("a sandbox's new newest snapshot, in $name", { timeout: 60_000 }, ({ name, make }) => {
	/** Two gateways over one store, each of whose calls of it can be come between. */
	async function gateways() {
		const base = await make();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const stub = stopsAgain();
		const bytes = { taken: new Set<string>(), deleted: new Set<string>() };
		const backend: SandboxBackend = {
			...stub,
			async stop(...asked) {
				const taken = await stub.stop(...asked);
				bytes.taken.add(taken.ref);
				return taken;
			},
			async takeSnapshot(...asked) {
				const taken = await stub.takeSnapshot(...asked);
				bytes.taken.add(taken.ref);
				return taken;
			},
			async deleteSnapshot(ref) {
				bytes.deleted.add(ref);
				await stub.deleteSnapshot(ref);
			},
		};
		const gateway = () => {
			const calls = gapped(base);
			return { calls, ...setup(backend, { store: calls.store, now: () => clock.at++ }) };
		};
		const first = gateway();
		const second = gateway();
		const running = async () =>
			(await second.tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true })).id;
		/** Deletes each of a sandbox's snapshots the second gateway shows, where it may. */
		const deleteEach = async (sandboxId: string) => {
			for (const { id } of (await second.tom.listSnapshots({ sandboxId })).items) {
				await second.tom.deleteSnapshot(id).catch(() => undefined);
			}
		};
		/** The sandbox's record, each snapshot it names being there. */
		const whole = async (sandboxId: string, when: string) => {
			const sandbox = await base.sandboxes.get(sandboxId);
			for (const id of [sandbox?.latestSnapshotId, sandbox?.pausedSnapshotId]) {
				if (id !== undefined) expect((await base.snapshots.get(id))?.state, `${id} ${when}`).toBe("ready");
			}
			return sandbox;
		};
		/** Makes `call` through a gateway that goes at its `gap`th call of the store. Answers whether it went first. */
		const dying = async (
			gap: number,
			call: (tom: Client) => Promise<unknown>,
			/** Asked at each call from there on whether it goes at it: at the first, unless said. */
			now: () => Promise<boolean> = async () => true,
		) => {
			const { calls, tom } = gateway();
			const went = resolvers<boolean>();
			// Nothing it asks of the store from then on lands.
			let gone = false;
			const goes = async () => {
				calls.arm(0, goes);
				gone ||= await now();
				if (!gone) return;
				went.resolve(true);
				throw new Error("the gateway went");
			};
			calls.arm(gap, goes);
			const ended = call(tom).then(
				() => false,
				() => true,
			);
			return Promise.race([went.promise, ended]);
		};
		return { base, bytes, clock, dying, first, second, running, deleteEach, whole };
	}

	it.each(WAYS)("is there still when a delete lands anywhere in a $way", async ({ way, publish }) => {
		const { first, running, deleteEach, whole } = await gateways();
		for (let gap = 0, came = true; came; gap++) {
			const id = await running();
			first.calls.arm(gap, () => deleteEach(id));
			await publish(first.tom, id);
			came = first.calls.disarm();
			const sandbox = await whole(id, `with a delete at call ${gap}`);
			if (way !== "manual snapshot") expect(sandbox?.latestSnapshotId, `at call ${gap}`).toBeDefined();
		}
	});

	it.each(WAYS)("never outlives a sandbox deleted anywhere in a $way", async ({ publish }) => {
		const { base, bytes, first, second, running } = await gateways();
		for (let gap = 0, came = true; came; gap++) {
			const id = await running();
			let deleting: Promise<unknown> | undefined;
			first.calls.arm(gap, async () => {
				deleting = second.tom.deleteSandbox(id);
				await deleting;
			});
			await publish(first.tom, id).catch(() => undefined);
			came = first.calls.disarm();
			await (deleting ?? second.tom.deleteSandbox(id));
			await first.api.service.idle();
			expect((await base.sandboxes.get(id))?.state, `deleted at call ${gap}`).toBe("deleted");
			expect(await base.snapshots.list({ sandboxId: id }), `deleted at call ${gap}`).toEqual([]);
			expect(
				[...bytes.taken].filter((ref) => !bytes.deleted.has(ref)),
				`deleted at call ${gap}`,
			).toEqual([]);
		}
	});

	// Some hundreds of races: PGlite, the slowest, has the ones above.
	it.skipIf(name === pgliteDatabase.name).each(WAYS)(
		"is there still when a $way ends anywhere in a delete",
		async ({ publish }) => {
			const { first, second, running, deleteEach, whole } = await gateways();
			for (let began = 0, came = true; came; began++) {
				for (let held = 0, within = true; within; held++) {
					const id = await running();
					let deleting: Promise<void> | undefined;
					// The delete begins at one call of the publication, and is held at one of its own until that has ended.
					const ended = resolvers<void>();
					first.calls.arm(began, async () => {
						const reached = resolvers<void>();
						second.calls.arm(held, async () => {
							reached.resolve();
							await ended.promise;
						});
						deleting = deleteEach(id);
						await Promise.race([reached.promise, deleting]);
					});
					await publish(first.tom, id);
					ended.resolve();
					await deleting;
					came = first.calls.disarm();
					within = second.calls.disarm() && came;
					await whole(id, `with a delete from call ${began} held at its call ${held}`);
				}
			}
		},
	);

	it.each(WAYS)("can be deleted or is named, wherever the gateway of a $way went", async ({ way, publish }) => {
		const { base, bytes, clock, dying, second, running, deleteEach, whole } = await gateways();
		for (let gap = 0, came = true; came; gap++) {
			const id = await running();
			came = await dying(gap, (tom) => publish(tom, id));
			await deleteEach(id);
			await whole(id, `with its gateway gone at call ${gap}`);

			// Past the lease of a stop, and of a snapshot its host may have been at still.
			clock.at += STOP_LEASE_MS + SAVE_TAKING_MS + SAVE_ADMISSION_LEASE_MS + SNAPSHOT_EXPIRY_EVERY_MS;
			for (let sweep = 0; sweep < 2; sweep++) {
				await second.api.service.sweep();
				await second.api.service.idle();
			}
			const sandbox = await whole(id, `once swept, with its gateway gone at call ${gap}`);
			expect(["running", "stopped", "paused"], `at call ${gap}`).toContain(sandbox?.state);
			await deleteEach(id);
			const left = (await base.snapshots.list({ sandboxId: id })).map((snapshot) => snapshot.id);
			const kept = sandbox?.state === "running" ? [] : [sandbox?.latestSnapshotId].filter((one) => one !== undefined);
			expect(left, `at call ${gap}`).toEqual(kept);
			if (way !== "manual snapshot") continue;
			const unrecorded = [...bytes.taken].filter((ref) => !bytes.deleted.has(ref));
			expect(unrecorded, `at call ${gap}`).toEqual([]);
		}
	});

	it("is one that is there, wherever the gateway of a delete of it went", async () => {
		const { dying, first, running, whole } = await gateways();
		for (let gap = 0, came = true; came; gap++) {
			const id = await running();
			const before = await first.tom.takeSnapshot(id, {});
			const newest = await first.tom.takeSnapshot(id, {});
			came = await dying(gap, (tom) => tom.deleteSnapshot(newest.id));
			const sandbox = await whole(id, `with its delete's gateway gone at call ${gap}`);
			expect([before.id, newest.id]).toContain(sandbox?.latestSnapshotId);
		}
	});

	it("is one that is there, however a delete of it and of the one before overlap", async () => {
		const { first, second, running, whole } = await gateways();
		for (const later of [true, false]) {
			for (let gap = 0, came = true; came; gap++) {
				const id = await running();
				const oldest = await first.tom.takeSnapshot(id, {});
				const pair = [await first.tom.takeSnapshot(id, {}), await first.tom.takeSnapshot(id, {})];
				const [outer, inner] = later ? pair : pair.reverse();
				first.calls.arm(gap, () => second.tom.deleteSnapshot(inner?.id ?? "").then(() => undefined));
				await first.tom.deleteSnapshot(outer?.id ?? "");
				came = first.calls.disarm();
				const sandbox = await whole(id, `with the other's delete at call ${gap}`);
				if (came) expect(sandbox?.latestSnapshotId, `at call ${gap}`).toBe(oldest.id);
			}
		}
	});

	// Hundreds of races, as above.
	it.skipIf(name === pgliteDatabase.name)(
		"is one that is there, where a delete goes as another overlaps it whole",
		async () => {
			const { dying, first, second, running, whole } = await gateways();
			for (const later of [true, false]) {
				for (let began = 0, within = true; within; began++) {
					for (let gone = 0, came = true; came; gone++) {
						const id = await running();
						await first.tom.takeSnapshot(id, {});
						const pair = [await first.tom.takeSnapshot(id, {}), await first.tom.takeSnapshot(id, {})];
						const [outer, inner] = later ? pair : pair.reverse();
						let calls = 0;
						came = false;
						// Held at one call for the other's delete, and gone some calls after it.
						await dying(
							began,
							(tom) => tom.deleteSnapshot(outer?.id ?? ""),
							async () => {
								if (calls === 0) await second.tom.deleteSnapshot(inner?.id ?? "").catch(() => undefined);
								if (calls++ < gone) return false;
								came = true;
								return true;
							},
						);
						within = calls > 0;
						await whole(id, `with the other's delete at call ${began}, gone ${gone} calls after`);
					}
				}
			}
		},
	);

	// Thousands of store calls, which only their order matters to.
	it.runIf(name === "memory")("is one that is there, where a delete goes as another is held", async () => {
		const { dying, first, second, running, whole } = await gateways();
		for (const later of [true, false]) {
			for (let began = 0, within = true; within; began++) {
				for (let gap = 0, came = true; came; gap++) {
					const id = await running();
					await first.tom.takeSnapshot(id, {});
					const pair = [await first.tom.takeSnapshot(id, {}), await first.tom.takeSnapshot(id, {})];
					const [goes, stays] = later ? pair : pair.reverse();
					const reached = resolvers<void>();
					const resumed = resolvers<void>();
					second.calls.arm(began, async () => {
						reached.resolve();
						await resumed.promise;
					});
					const held = second.tom.deleteSnapshot(stays?.id ?? "");
					await Promise.race([reached.promise, held]);
					came = await dying(gap, (tom) => tom.deleteSnapshot(goes?.id ?? ""));
					await whole(id, `with one gone at call ${gap}, the other held at call ${began}`);
					resumed.resolve();
					await held;
					within = second.calls.disarm();
					await whole(id, `with one gone at call ${gap}, the other on from call ${began}`);
				}
			}
		}
	});
});
