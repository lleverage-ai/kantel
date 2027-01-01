/** What a page of sandboxes and a page of snapshots cost in statements, and in rounds of them: those made side by side. */
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, expect, it } from "vitest";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type { StoredHost, StoredSandbox, StoredSnapshot } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** Holds each statement until all that would go with it have been asked for, then lets them go together: a round. */
function inRounds(inner: SqlDriver) {
	let statements = 0;
	let rounds = 0;
	let waiting: (() => void)[] = [];
	let ran: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
	const driver: SqlDriver = {
		...inner,
		async query(sql, params) {
			expect(params?.length ?? 0).toBeLessThanOrEqual(100);
			statements += 1;
			ran.push({ sql, params: params ?? [] });
			await new Promise<void>((resolve) => {
				if (waiting.push(resolve) > 1) return;
				setTimeout(() => {
					rounds += 1;
					for (const go of waiting.splice(0)) go();
				}, 5);
			});
			return inner.query(sql, params);
		},
	};
	return {
		driver,
		async spent(call: () => Promise<{ readonly items: readonly unknown[] }>) {
			[statements, rounds, waiting, ran] = [0, 0, [], []];
			const { items } = await call();
			return { items: items.length, statements, rounds };
		},
		/** The plan of each statement the last call made. */
		async plans() {
			const explain = inner.dialect === "postgres" ? "EXPLAIN" : "EXPLAIN QUERY PLAN";
			const each = ran.map(({ sql, params }) => inner.query(`${explain} ${sql}`, params));
			return (await Promise.all(each)).map((rows) => rows.map((row) => row.detail ?? row["QUERY PLAN"]).join("\n"));
		},
	};
}

it.each([nodeSqliteDatabase, pgliteDatabase])(
	"reads what a page of sandboxes or snapshots names in one statement a kind, side by side, however long it is ($name)",
	{ timeout: 60_000 },
	async (kind) => {
		const database = await kind.open();
		closers.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counted = inRounds(database.driver);
		const plain = createSqlComputeStore(database.driver);
		const backend = { ...createStubBackend(), usageReports: undefined };
		const { tom } = setup(backend, { store: createSqlComputeStore(counted.driver) });
		const account = (await tom.createOrganisation({ name: "Acme" })).id;
		const box = await tom.createSandbox({ account, type: "microvm", autoStopMinutes: null, wait: true });
		const taken = await tom.takeSnapshot(box.id, {});
		const sandbox = (await plain.sandboxes.get(box.id)) as StoredSandbox;
		const snapshot = (await plain.snapshots.get(taken.id)) as StoredSnapshot;
		const host = (await plain.hosts.list())[0] as StoredHost;
		await plain.sandboxes.delete(box.id);
		await plain.snapshots.delete(taken.id);
		// Each with a host, a maker and a snapshot of its own, as they were kept before their records said who and when, or
		// never made, the snapshot it was to be made from gone for half; and each a saved snapshot, kept as then too.
		for (let at = 0; at < 100; at++) {
			const createdBy = { kind: "user", id: `usr_${at}`, name: `usr_${at}` } as const;
			const { ref: _ref, hostId: _host, ...older } = snapshot;
			await plain.hosts.put({ ...host, id: `host_${at}`, name: `own-${at}`, accountId: account });
			await plain.users.put({ id: `usr_${at}`, name: `Person ${at}`, superAdmin: false, createdAt: 1 } as never);
			const { latestSnapshotAt: _at, latestSnapshotId: _latest, hostId: _on, ...rest } = sandbox;
			await plain.sandboxes.put({
				...rest,
				id: `sbx_${at}`,
				createdBy,
				...(at % 5 === 4
					? { state: "error", runs: [], source: { snapshotId: `snap_${at % 2 === 0 ? at : "gone"}` } }
					: { state: "stopped", runs: [], hostId: `host_${at}`, latestSnapshotId: `snap_${at}` }),
			} as StoredSandbox);
			await plain.snapshots.put({
				...older,
				id: `snap_${at}`,
				kind: "saved",
				name: `save-${at}`,
				memory: false,
				ref: `ks_${at}`,
				sandboxId: `sbx_${at}`,
				createdAt: 1_000 + at,
			});
			await plain.diskHolders.put({
				id: `holder_${at}`,
				kind: "snapshot",
				objectId: `ks_${at}`,
				version: "disk",
				state: "held",
				hostId: `host_${at}`,
				ref: `ks_${at}`,
			} as never);
		}
		// Another account's, which no statement is to go through.
		for (let at = 0; at < 1_500; at++) {
			await plain.snapshots.put({ ...snapshot, id: `snap_other_${at}`, accountId: "acc_other", ref: `other_${at}` });
		}
		if (kind === pgliteDatabase) await database.driver.query("ANALYZE compute_api_records");
		const of = { account };
		const spent: Record<string, object> = {};
		const plans: string[] = [];
		for (const limit of [1, 20, 100]) {
			spent[`sandboxes ${limit}`] = await counted.spent(() => tom.listSandboxes({ ...of, all: true, limit }));
			if (limit === 100) plans.push(...(await counted.plans()));
			spent[`snapshots ${limit}`] = await counted.spent(() =>
				tom.listSnapshots({ ...of, kind: "saved", limit, hosts: true }),
			);
			if (limit === 100) plans.push(...(await counted.plans()));
		}
		const { items } = await tom.listSandboxes({ ...of, all: true, limit: 100 });
		expect(items.map((item) => [item.createdBy.name, item.hostName, item.latestSnapshotAt, item.nextStep])).toEqual(
			Array.from({ length: 100 }, (_, from) => {
				const at = 99 - from;
				return at % 5 === 4
					? [`Person ${at}`, undefined, undefined, at % 2 === 0 ? "resume" : "delete"]
					: [`Person ${at}`, `own-${at}`, 1_000 + at, undefined];
			}),
		);
		const saves = (await tom.listSnapshots({ ...of, kind: "saved", limit: 100, hosts: true })).items;
		expect(saves.map(({ hosts, sandboxName }) => [hosts?.map(({ hostName }) => hostName), sandboxName])).toEqual(
			Array.from({ length: 100 }, (_, from) => [[`own-${99 - from}`], sandbox.name]),
		);
		// Whose the call is, the page, then what it names: its snapshots, makers and hosts.
		expect(spent).toMatchObject({
			"sandboxes 1": { items: 1, statements: 4, rounds: 3 },
			"sandboxes 20": { items: 20, statements: 5, rounds: 3 },
			"sandboxes 100": { items: 100, statements: 5, rounds: 3 },
			// Then its uses, memory, holders and sandboxes, these asked for twice (`sandboxesRead`, 80 at a time), and its hosts.
			"snapshots 1": { items: 1, statements: 8, rounds: 4 },
			"snapshots 20": { items: 20, statements: 8, rounds: 4 },
			"snapshots 100": { items: 100, statements: 10, rounds: 4 },
		});
		expect(plans).toHaveLength(15);
		for (const plan of plans) {
			expect(plan).not.toMatch(/Seq Scan|SCAN compute_api_records|compute_api_records_order \(kind=\?\)$/m);
		}
	},
);
