/** Saves at once under one name, or for the last place their account has, and a replacement cut short. */
import type { KantelApiError } from "@kantel/api/sdk";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { describe, expect, it } from "vitest";
import { SAVE_TAKING_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshots/snapshot-bytes.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type { ComputeStore } from "../src/store.ts";
import { failure, opened, setup } from "./service-fixture.ts";
import { refOf, sizedBackend } from "./snapshot-fixture.ts";
import { STORES, sqlTimeout } from "./stores-fixture.ts";

describe.each(STORES)("saves at once, stored $name", sqlTimeout, ({ make }) => {
	/** Two gateways over one store, a running sandbox on each, and what saves made at once through both come to. */
	async function gateways(limits: { savedSnapshots?: number } = {}) {
		const store = await make();
		const { backend, released, takes } = sizedBackend();
		const { api: first, tom: one } = setup(backend, { store, limits });
		const { api: second, tom: two } = setup(backend, { store, limits });
		const a = await one.createSandbox({ autoStopMinutes: null, wait: true });
		const b = await two.createSandbox({ autoStopMinutes: null, wait: true });
		/** Each past its first checks, its bytes taken, before either is stored. */
		async function atOnce(first: { name: string; replace?: boolean }, second: { name: string; replace?: boolean }) {
			const before = takes.count;
			let open = () => {};
			takes.gate = new Promise((resolve) => {
				open = resolve;
			});
			const saving = Promise.allSettled([
				one.saveSnapshot({ ...first, sandboxId: a.id }),
				two.saveSnapshot({ ...second, sandboxId: b.id }),
			]);
			while (takes.count < before + 2) await new Promise((resolve) => setTimeout(resolve, 2));
			open();
			takes.gate = undefined;
			const results = await saving;
			return {
				saved: results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
				refused: results.flatMap((result) =>
					result.status === "rejected" ? [(result.reason as KantelApiError).code] : [],
				),
			};
		}
		const kept = async () => (await store.snapshots.list({ kind: "saved" })).map(({ id, state }) => ({ id, state }));
		/** Once what was replaced has had its bytes deleted, which no answer waits for. */
		const cleared = () => Promise.all([first, second].map(({ service }) => service.idle()));
		return { store, tom: one, sandboxId: a.id, released, atOnce, kept, cleared };
	}

	it("lets one through under a name, and one for an account's last place, the other's bytes going again", async () => {
		const { store, released, atOnce, kept } = await gateways({ savedSnapshots: 2 });
		const named = await atOnce({ name: "one" }, { name: "one" });
		expect(named.refused).toEqual(["conflict"]);
		expect(await kept()).toEqual([{ id: named.saved[0]?.id, state: "ready" }]);
		expect(released).toHaveLength(1);

		const last = await atOnce({ name: "two" }, { name: "three" });
		expect(last.refused).toEqual(["exhausted"]);
		expect(await kept()).toEqual([...named.saved, ...last.saved].map(({ id }) => ({ id, state: "ready" })));
		expect(released).toHaveLength(2);
		expect(released).not.toContain(await refOf(store, last.saved[0]?.id ?? ""));
	});

	it("leaves one under a name that two replace, and replaces both of two an older gateway let have it", async () => {
		const { store, tom, sandboxId, released, atOnce, kept, cleared } = await gateways();
		await tom.saveSnapshot({ name: "one", sandboxId });
		await atOnce({ name: "one", replace: true }, { name: "one", replace: true });
		await cleared();
		const [left, ...others] = await kept();
		expect(others).toEqual([]);
		expect(left?.state).toBe("ready");
		expect(released).toHaveLength(2);

		const twin = await tom.saveSnapshot({ name: "other", sandboxId });
		await store.snapshots.update(twin.id, (current) => ({ ...current, name: "one" }));
		// The name still names one of them, and is still taken.
		expect((await tom.createSandbox({ from: "one", wait: true })).source?.snapshotId).toBe(left?.id);
		expect((await failure(tom.saveSnapshot({ name: "one", sandboxId }))).code).toBe("conflict");
		const replaced = await tom.saveSnapshot({ name: "one", sandboxId, replace: true });
		await cleared();
		expect(await kept()).toEqual([{ id: replaced.id, state: "ready" }]);
	});
});

describe.each(STORES)("a replacement cut short, stored $name", sqlTimeout, ({ make }) => {
	it("leaves one snapshot ready under the name, wherever its gateway went, and the sweep clears the other", async () => {
		// The gateway goes at its nth write once the replacement is stored: nothing it writes from then on lands.
		for (let writes = 0; writes < 5; writes++) {
			const base = await make();
			const dying = { armed: false, left: writes };
			const write = <Args extends readonly unknown[], Answer>(call: (...args: Args) => Promise<Answer>) => {
				return async (...args: Args): Promise<Answer> => {
					if (dying.armed && dying.left-- <= 0) throw new Error("the gateway went");
					return call(...args);
				};
			};
			const store: ComputeStore = {
				...base,
				snapshots: {
					...base.snapshots,
					put: write(base.snapshots.put),
					update: write(base.snapshots.update),
					delete: write(base.snapshots.delete),
				},
				admitSavedSnapshot: write(base.admitSavedSnapshot),
			};
			const clock = { at: Date.UTC(2026, 0, 1) };
			const { backend } = sizedBackend();
			const { tom } = setup(backend, { store, now: () => clock.at });
			const { id: sandboxId } = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await tom.saveSnapshot({ name: "one", sandboxId });
			dying.armed = true;
			await tom.saveSnapshot({ name: "one", sandboxId, replace: true }).catch(() => undefined);

			const saved = await base.snapshots.list({ kind: "saved" });
			const ready = saved.filter((snapshot) => snapshot.state === "ready");
			expect(ready, `${writes} writes landed`).toHaveLength(1);
			// Stored, stored with its bytes, then let through with the old one's end: only from there is it the new one's name.
			expect(ready[0]?.id === old.id, `${writes} writes landed`).toBe(writes < 3);

			const { api, tom: after } = setup(backend, { store: base, now: () => clock.at });
			clock.at += SAVE_TAKING_MS + 3 * SNAPSHOT_EXPIRY_EVERY_MS;
			await api.service.sweep();
			await api.service.idle();
			expect((await base.snapshots.list({ kind: "saved" })).map(({ id }) => id)).toEqual([ready[0]?.id]);
			expect((await after.createSandbox({ from: "one", wait: true })).source?.snapshotId).toBe(ready[0]?.id);
		}
	});

	it("keeps the one it was to replace when its account takes nothing new by then", async () => {
		const store = await make();
		const { backend, takes, released } = sizedBackend();
		const { tom } = setup(backend, { store });
		const sandbox = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		const old = await tom.saveSnapshot({ name: "one", sandboxId: sandbox.id });
		const before = takes.count;
		let open = () => {};
		takes.gate = new Promise((resolve) => {
			open = resolve;
		});
		const replacing = failure(tom.saveSnapshot({ name: "one", sandboxId: sandbox.id, replace: true }));
		while (takes.count === before) await new Promise((resolve) => setTimeout(resolve, 2));
		// Its deletion is being decided, and may yet be refused.
		await store.accounts.update(sandbox.accountId, (account) => ({ ...account, closingAt: Date.now() }));
		open();
		expect((await replacing).code).toBe("conflict");
		expect((await store.snapshots.list({ kind: "saved" })).map(({ id, state }) => ({ id, state }))).toEqual([
			{ id: old.id, state: "ready" },
		]);
		expect(released).not.toContain(await refOf(store, old.id));
	});
});

describe.each(testDatabaseKinds())("a save replaced before its answer comes, on $name", (kind) => {
	it("is answered as saved, says so, and isn't made again by a retry of the call", { timeout: 60_000 }, async () => {
		const database = await kind.open();
		try {
			await migrateComputeStore(database.driver);
			// What happens once a save is written, before its gateway hears.
			let meanwhile: (() => Promise<unknown>) | undefined;
			const held = createSqlComputeStore({
				...database.driver,
				async batchQuery(statements) {
					const answers = (await database.driver.batchQuery?.(statements)) ?? [];
					if (statements.some(({ sql }) => sql.startsWith("UPDATE") && sql.includes("kind = 'snapshots'"))) {
						const then = meanwhile;
						meanwhile = undefined;
						await then?.();
					}
					return answers;
				},
			});
			const store = createSqlComputeStore(database.driver);
			const { backend, takes } = sizedBackend();
			const one = setup(backend, { store: held });
			const two = setup(backend, { store });
			const { id: sandboxId } = await one.tom.createSandbox({ autoStopMinutes: null, wait: true });
			const old = await one.tom.saveSnapshot({ name: "one", sandboxId });

			let last: { readonly id: string } | undefined;
			meanwhile = async () => {
				last = await two.tom.saveSnapshot({ name: "one", sandboxId, replace: true });
			};
			const replace = { name: "one", sandboxId, replace: true };
			const first = await one.tom.saveSnapshot(replace, { idempotencyKey: "replace" });
			expect(last).toBeDefined();
			const taken = takes.count;
			for (const { tom } of [one, two]) {
				expect((await tom.saveSnapshot(replace, { idempotencyKey: "replace" })).id).toBe(first.id);
			}
			expect(takes.count).toBe(taken);
			expect((await store.snapshots.list({ kind: "saved" })).map(({ id, state }) => ({ id, state }))).toEqual([
				{ id: last?.id, state: "ready" },
			]);
			const said = async (type: "snapshot.saved" | "snapshot.deleted") =>
				(await store.events.list({ type })).map(({ snapshotId }) => snapshotId).sort();
			expect(await said("snapshot.saved")).toEqual([old.id, first.id, last?.id].sort());
			expect(await said("snapshot.deleted")).toEqual([old.id, first.id].sort());
		} finally {
			await Promise.all(opened.splice(0).map((api) => api.close()));
			await database.close();
		}
	});
});
