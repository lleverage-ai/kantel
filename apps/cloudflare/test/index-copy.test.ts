import { DatabaseSync } from "node:sqlite";
import { computeStoreSchema, migrateComputeStore, pendingIndexChanges, sqlCollection } from "@kantel/compute/sql";
import type { SqlDriver } from "@kantel/sql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { objectSqlDriver } from "../src/audit-outbox.ts";
import { BUILD_UP_TO_BYTES, createIndexBuilder, LOOK_AGAIN_MS } from "../src/index-builds.ts";
import { createIndexCopier, SLOW_PART_MS } from "../src/index-copy.ts";
import { OBJECT_STORAGE_LIMIT } from "../src/storage-report.ts";

const missingComputeIndexes = async (driver: SqlDriver) =>
	(await pendingIndexChanges(driver)).filter(({ sql }) => sql.startsWith("CREATE"));
const LARGE = BUILD_UP_TO_BYTES + 1;
/** Indexes a store from before them doesn't have. */
const LATER = ["compute_api_records_events_by_sandbox_seq", "compute_api_records_sandboxes_by_state"];
/** So long that a run ends after one part. */
const ONE_PART = 30_000;
/** What resets an object: everything since it last waited for its storage is lost. */
class Reset extends Error {}

interface Item {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly state: string;
}

/** Repeatable "random" numbers from 0 to 1. */
function numbers(seed: number): () => number {
	let at = seed;
	return () => {
		at = (at * 1_103_515_245 + 12_345) % 2_147_483_648;
		return at / 2_147_483_648;
	};
}

/** An object's storage as the platform keeps it: what is written between two waits is one transaction. */
function object() {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE object_keys (key TEXT PRIMARY KEY, value TEXT); BEGIN");
	let depth = 0;
	const storage = {
		sql: {
			databaseSize: LARGE,
			exec(query: string, ...bindings: (string | number | null)[]) {
				const rows = db.prepare(query).all(...bindings);
				return { toArray: () => rows };
			},
		},
		kv: {
			get: (key: string): unknown => {
				const row = db.prepare("SELECT value FROM object_keys WHERE key = ?").get(key);
				return row === undefined ? undefined : JSON.parse(String(row.value));
			},
			put: (key: string, value: unknown) =>
				void db.prepare("INSERT OR REPLACE INTO object_keys VALUES (?, ?)").run(key, JSON.stringify(value)),
			delete: (key: string) => void db.prepare("DELETE FROM object_keys WHERE key = ?").run(key),
		},
		transactionSync<T>(work: () => T): T {
			const name = `s${depth++}`;
			db.exec(`SAVEPOINT ${name}`);
			try {
				return work();
			} catch (error) {
				db.exec(`ROLLBACK TO ${name}`);
				throw error;
			} finally {
				db.exec(`RELEASE ${name}`);
				depth -= 1;
			}
		},
		async sync() {
			db.exec("COMMIT; BEGIN");
		},
	};
	const driver = objectSqlDriver(storage.sql, storage.transactionSync, { sync: storage.sync });
	return { db, storage, driver, reset: () => db.exec("ROLLBACK; BEGIN") };
}

const LEAVES = `UPDATE OR REPLACE compute_api_records SET kind = 'departures', version = 1,
	seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM compute_api_records WHERE kind = 'departures')
	WHERE kind = 'events' AND id = ? RETURNING id`;
const ROWS = "SELECT rowid, kind, id, seq, version, data FROM compute_api_records ORDER BY rowid";

describe("copying a large compute store to its new indexes", () => {
	let at = 0;
	beforeEach(() => {
		at = 1_800_000_000_000;
		for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
	});
	afterEach(() => vi.restoreAllMocks());

	/** A store with records but not its later indexes, and another that only takes the same writes. */
	async function stores() {
		const [it, twin] = [object(), object()];
		const both = [it, twin].map(({ driver }) => ({
			driver,
			events: sqlCollection<Item>(driver, "events"),
			environments: sqlCollection<Item>(driver, "environments"),
		}));
		const same = async (write: (of: (typeof both)[number]) => Promise<unknown>) => {
			const [mine, theirs] = await Promise.all(both.map((of) => write(of).catch((error: Error) => error.name)));
			expect(mine).toEqual(theirs);
			expect(mine).not.toBe("KantelError");
		};
		for (const { driver } of both) {
			await migrateComputeStore(driver);
			for (const name of LATER) await driver.batch([{ sql: `DROP INDEX ${name}` }]);
			// The account its records are of, which a new one is taken only for while it is open.
			await driver.query(
				`INSERT INTO compute_api_records (rowid, kind, id, seq, version, data) VALUES (59998, 'accounts', 'acc', 1, 1, '{"id":"acc"}')`,
			);
			// So far apart that a start leaves its indexes alone, as a store with that many records does.
			await driver.query(
				"INSERT INTO compute_api_records (rowid, kind, id, seq, version, data) VALUES (60000, 'items', 'far', 1, 1, '{}')",
			);
			await driver.query(
				"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 160) INSERT INTO compute_api_records (rowid, kind, id, seq, version, data) SELECT i, CASE WHEN i % 4 = 0 THEN 'environments' ELSE 'events' END, 'old_' || i, i, 1, json_object('id', 'old_' || i, 'accountId', 'acc', 'sandboxId', 'sbx_' || (i % 9), 'name', 'name_' || i, 'state', 'a') FROM n",
			);
		}
		const random = numbers(7);
		let made = 0;
		/** A new record, and a change, a replacement and a deletion of any there are, copied yet or not. */
		const writes = async () => {
			const id = () =>
				`${random() < 0.7 || made === 0 ? "old" : "new"}_${1 + Math.floor(random() * Math.max(160, made))}`;
			const kind = random() < 0.5 ? "events" : "environments";
			const item = (of: string): Item => ({
				id: of,
				accountId: "acc",
				name: `name_${Math.floor(random() * 200)}`,
				state: "b",
			});
			const [added, put] = [item(`new_${++made}`), item(id())];
			const [changed, gone, state] = [id(), id(), `s${made}`];
			await same((of) => of[kind].insert(added));
			await same((of) => of[kind].put(put));
			await same((of) => of[kind].update(changed, (from) => ({ ...from, state })));
			await same((of) => of.events.delete(gone));
			// As a member leaves (`OwnerWrites`): the record's row becomes one of another kind, over an earlier one's, whose row
			// goes without a trigger hearing of it. Made again between, as one who joins again is, in a newer row.
			const member = item(`old_${4 * (1 + Math.floor(random() * 6))}`);
			await same((of) => of.events.insert(member));
			await same((of) => of.driver.query(LEAVES, [member.id]));
			// The newest of all, whose `rowid` the next one takes.
			if (made % 3 === 0) await same((of) => of[kind].delete(added.id));
		};
		return { ...it, writes, records: () => [it, twin].map(({ db }) => db.prepare(ROWS).all()) };
	}
	type Store = Awaited<ReturnType<typeof stores>>;

	/** The gateway's alarm over `store` in a fresh object, each part taking `took`; `onPart` runs as each is stored. */
	function alarm(
		store: Pick<Store, "storage" | "driver">,
		options: { took?: number; off?: boolean; onPart?: () => Promise<void> } = {},
	) {
		let work: Promise<void> = Promise.resolve();
		let waits = 0;
		const { storage } = store;
		const copier = createIndexCopier(
			{
				...storage,
				async sync() {
					await storage.sync();
					// The first is slow, so the rest are smaller.
					at += options.took ?? (waits++ === 1 ? 600 : 150);
					await options.onPart?.();
				},
			},
			{ background: (of) => (work = of), off: options.off ?? false, now: () => at, pause: async () => undefined },
		);
		const builder = createIndexBuilder(storage, store.driver, copier, () => at);
		return async () => {
			const next = await builder.pass();
			await work;
			if (next !== undefined) at = Math.max(at, next);
			return next;
		};
	}
	const finish = async (pass: () => Promise<number | undefined>) => {
		for (let passes = 0; passes < 200; passes++) if ((await pass()) === undefined) return;
		throw new Error("it never finished");
	};
	const stage = ({ storage }: Pick<Store, "storage">) =>
		(storage.kv.get("kantel:index-copy") as { stage: string } | undefined)?.stage;
	const tables = ({ db }: Pick<Store, "db">) =>
		db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') AND name LIKE 'compute%' ORDER BY name",
			)
			.all()
			.map(({ name }) => name);
	const DONE = ["compute_api_records", "compute_api_records_index_names"];
	const indexesOf = ({ db }: Pick<Store, "db">) =>
		db
			.prepare(
				"SELECT name, sql FROM sqlite_master WHERE tbl_name = 'compute_api_records' AND type = 'index' AND sql IS NOT NULL ORDER BY rowid",
			)
			.all()
			.map(({ name, sql }) => ({ name: String(name), on: String(sql).replace(/^.* ON "?\w+"? /, "") }));

	it("loses no write made before, between or after any of its parts", async () => {
		const store = await stores();
		const during = new Set<string | undefined>();
		await finish(
			alarm(store, {
				onPart: async () => {
					during.add(stage(store));
					await store.writes();
				},
			}),
		);
		expect([...during]).toEqual(["copy", "check", "empty", undefined]);
		const [mine, theirs] = store.records();
		expect(mine).toEqual(theirs);
		expect(tables(store)).toEqual(DONE);
		// As a new store's, in the same order, which is what decides between two that would do.
		const fresh = object();
		await migrateComputeStore(fresh.driver);
		expect(indexesOf(store)).toEqual(indexesOf(fresh).map(({ name, on }) => ({ name: `${name}_2`, on })));
		await store.writes();
		const [after, twin] = store.records();
		expect(after).toEqual(twin);
	});

	it("goes on past a row that took an earlier one's place, which was copied, before it was itself", async () => {
		const store = await stores();
		const row =
			"INSERT INTO compute_api_records (rowid, kind, id, seq, version, data) VALUES (?, ?, 'mbr', 999, 1, '{}')";
		await store.driver.query(row, [0, "departures"]);
		await store.driver.query(row, [59_999, "events"]);
		await finish(
			alarm(store, {
				onPart: async () => {
					const { stage, after = -1 } = (store.storage.kv.get("kantel:index-copy") ?? {}) as {
						stage?: string;
						after?: number;
					};
					if (stage === "copy" && after >= 0) await store.driver.query(LEAVES, ["mbr"]);
				},
			}),
		);
		expect(tables(store)).toEqual(DONE);
		expect(store.db.prepare("SELECT rowid, kind FROM compute_api_records WHERE id = 'mbr'").all()).toEqual([
			{ rowid: 59_999, kind: "departures" },
		]);
	});

	it("goes on from any part the object was reset at, with the version before run meanwhile", async () => {
		const stages = new Set<string | undefined>();
		for (let resetAt = 1, ended = false; !ended; resetAt++) {
			const store = await stores();
			let parts = 0;
			const builds: string[] = [];
			const previous = {
				...store.driver,
				batch: async (statements: readonly { readonly sql: string }[]) => {
					builds.push(...statements.map(({ sql }) => sql).filter((sql) => sql.includes("INDEX IF NOT EXISTS")));
					await store.driver.batch(statements);
				},
			};
			const first = alarm(store, {
				onPart: async () => {
					if (++parts === resetAt) throw new Reset();
				},
			});
			while (parts < resetAt && !ended) ended = (await first()) === undefined;
			// What the next part wrote wasn't stored yet.
			store.reset();
			stages.add(stage(store));
			// That version's start, and its look for missing indexes: none is built on a table this large.
			await migrateComputeStore(previous);
			expect(builds).toEqual([]);
			if (["empty", undefined].includes(stage(store))) expect(await missingComputeIndexes(store.driver)).toEqual([]);
			await store.writes();
			await store.storage.sync();
			await finish(alarm(store, { onPart: store.writes }));
			const [mine, theirs] = store.records();
			expect(mine).toEqual(theirs);
			expect(tables(store)).toEqual(DONE);
		}
		expect([...stages]).toEqual(["copy", "check", "empty", undefined]);
	});

	it("does it again for a later version's indexes", async () => {
		const store = await stores();
		await finish(alarm(store));
		const [later] = LATER;
		// As if this version had just added it, and no longer had another.
		store.db.exec(`DROP INDEX ${later}_2; DROP INDEX ${later}`);
		store.db.exec("CREATE INDEX compute_api_records_by_space ON compute_api_records_index_names (kind)");
		expect(await missingComputeIndexes(store.driver)).toHaveLength(1);
		await finish(alarm(store, { onPart: store.writes }));
		expect(await missingComputeIndexes(store.driver)).toEqual([]);
		expect(indexesOf(store).every(({ name }) => name.endsWith("_3"))).toBe(true);
		expect(
			store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'compute_api_records_by_space'").get(),
		).toBeUndefined();
		const [mine, theirs] = store.records();
		expect(mine).toEqual(theirs);
		expect(tables(store)).toEqual(DONE);
	});

	it("doesn't take an index for built that the version which began the copy didn't have", async () => {
		const store = await stores();
		await alarm(store, { took: ONE_PART })();
		// On the table in use, as a version in between may have built it, and on neither.
		const [built, missing] = ["compute_api_records_order", LATER[0]];
		store.db.exec(`DROP INDEX ${built}_2; DROP INDEX ${missing}_2`);
		await finish(alarm(store, { onPart: store.writes }));
		// A second copy made both.
		expect(await missingComputeIndexes(store.driver)).toEqual([]);
		const names = indexesOf(store).map(({ name }) => name);
		expect(names).toEqual(expect.arrayContaining([`${built}_3`, `${missing}_3`]));
		const [mine, theirs] = store.records();
		expect(mine).toEqual(theirs);
	});

	/** A copy that was stopped: the store as it was, the rest cleared away, and none begun again. */
	async function stopped(store: Store, why: RegExp, pass = alarm(store)) {
		const indexes = indexesOf(store);
		for (let passes = 0; passes < 20 && stage(store) !== undefined; passes++) await pass();
		expect(vi.mocked(console.error).mock.calls.flat().join()).toMatch(why);
		expect(await pass()).toBe(at);
		expect(tables(store)).toEqual(["compute_api_records"]);
		expect(indexesOf(store)).toEqual(indexes);
		expect((await missingComputeIndexes(store.driver)).map(({ name }) => name).sort()).toEqual([...LATER].sort());
		await store.writes();
		const [mine, theirs] = store.records();
		expect(mine).toEqual(theirs);
	}

	it("isn't begun without room for a second store", async () => {
		const store = await stores();
		store.storage.sql.databaseSize = OBJECT_STORAGE_LIMIT / 2;
		const began = at;
		expect(await alarm(store)()).toBe(began + LOOK_AGAIN_MS);
		expect(tables(store)).toEqual(["compute_api_records"]);
		store.storage.sql.databaseSize = LARGE;
		await alarm(store, { took: ONE_PART })();
		expect(stage(store)).not.toBeUndefined();
	});

	it.each(["copy", "check"])("is stopped when the object is nearly full, at the %s", async (when) => {
		const store = await stores();
		const pass = alarm(store, {
			onPart: async () => {
				if (stage(store) === when) store.storage.sql.databaseSize = OBJECT_STORAGE_LIMIT * 0.95;
			},
		});
		await pass();
		await stopped(store, /nearly full/, pass);
	});

	it("is stopped when a record differs", async () => {
		const store = await stores();
		const pass = alarm(store, {
			onPart: async () => {
				if (stage(store) === "check")
					store.db.exec(
						"UPDATE compute_api_records_next SET data = json_set(data, '$.state', 'z') WHERE rowid = 60000",
					);
			},
		});
		await pass();
		await stopped(store, /1 records differ/, pass);
	});

	it("is stopped when its parts are slow, however small", async () => {
		const store = await stores();
		const pass = alarm(store, { took: SLOW_PART_MS + 1 });
		await pass();
		await stopped(store, /parts in a row took over/);
	});

	it("is stopped when run after run fails, or resets the object", async () => {
		const store = await stores();
		for (let runs = 0; runs < 4; runs++) {
			let syncs = 0;
			// The first wait is for the run's own count, the next for its first part.
			await alarm(store, {
				onPart: async () => {
					if (++syncs === 1) throw new Reset();
				},
			})();
			store.reset();
		}
		await stopped(store, /3 runs in a row did nothing/);
	});

	it("is stopped by the switch, and begun afresh once it is on again", async () => {
		const store = await stores();
		await alarm(store, { took: ONE_PART })();
		const off = alarm(store, { off: true });
		await off();
		expect(stage(store)).toBe("empty");
		expect(store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()).toEqual([]);
		await off();
		expect(stage(store)).toBe("empty");
		await store.writes();
		await finish(alarm(store, { onPart: store.writes }));
		const [mine, theirs] = store.records();
		expect(mine).toEqual(theirs);
		expect(tables(store)).toEqual(DONE);
	});

	it("leaves an old table it can't empty, until the switch has been off", async () => {
		const store = await stores();
		const pass = alarm(store, { took: 1_500 });
		for (let passes = 0; passes < 40 && stage(store) !== "empty"; passes++) await pass();
		expect(stage(store)).toBe("empty");
		const failing = { ...store, storage: { ...store.storage, sync: async () => Promise.reject(new Reset()) } };
		for (let runs = 0; runs < 5; runs++) await alarm(failing)();
		expect(vi.mocked(console.error).mock.calls.flat().join()).toMatch(/gave up emptying compute_api_records_old/);
		// Nothing is left to do for the store itself.
		expect(await alarm(store)()).toBeUndefined();
		expect(tables(store)).toContain("compute_api_records_old");
		// A later version's index is missing: no copy is begun beside that table, whose name its own old one would need.
		store.db.exec(`DROP INDEX ${LATER[0]}_2; DROP INDEX ${LATER[0]}`);
		const left = tables(store);
		const looked = at;
		expect(await alarm(store)()).toBe(looked + LOOK_AGAIN_MS);
		expect(tables(store)).toEqual(left);
		await alarm(store, { off: true })();
		await finish(alarm(store, { onPart: store.writes }));
		const [mine, theirs] = store.records();
		expect(mine).toEqual(theirs);
		expect(tables(store)).toEqual(DONE);
	});

	it("gives every index of the schema another name, on the second table", async () => {
		const store = await stores();
		await alarm(store, { took: ONE_PART })();
		const made = store.db
			.prepare(
				"SELECT count(*) AS n FROM sqlite_master WHERE type = 'index' AND tbl_name = 'compute_api_records_next' AND sql IS NOT NULL",
			)
			.get();
		expect(made?.n).toBe(computeStoreSchema("sqlite").filter((sql) => /^CREATE (UNIQUE )?INDEX/.test(sql)).length);
	});
});
