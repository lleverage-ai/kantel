import { DatabaseSync } from "node:sqlite";
import { migrateComputeStore } from "@kantel/compute/sql";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { objectSqlDriver } from "../src/audit-outbox.ts";
import { createBootTrimmer, TRIM_AGAIN_MS, TRIM_BATCH } from "../src/deleted-boots.ts";

const BOOT = { baseImage: "ubuntu", setup: "apt-get install -y build-essential\n".repeat(20) };

/** An object's storage holding a real compute store, whose statements can be made to fail. */
async function object() {
	const db = new DatabaseSync(":memory:");
	let failing = false;
	let statements = 0;
	const kept = new Map<string, unknown>();
	const storage = {
		sql: {
			exec(query: string, ...bindings: (string | number | null)[]) {
				if (failing) throw new Error("the storage is away");
				statements += 1;
				const rows = db.prepare(query).all(...bindings);
				return { toArray: () => rows };
			},
		},
		kv: { get: (key: string) => kept.get(key), put: (key: string, value: unknown) => void kept.set(key, value) },
		transactionSync<T>(work: () => T): T {
			const before = new Map(kept);
			db.exec("BEGIN");
			try {
				const done = work();
				db.exec("COMMIT");
				return done;
			} catch (error) {
				db.exec("ROLLBACK");
				kept.clear();
				for (const [key, value] of before) kept.set(key, value);
				throw error;
			}
		},
		sync: async () => undefined,
	};
	await migrateComputeStore(objectSqlDriver(storage.sql, storage.transactionSync));
	const put = db.prepare("INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES (?, ?, ?, 3, ?)");
	const row = (id: string) =>
		db.prepare("SELECT kind, seq, version, data FROM compute_api_records WHERE id = ?").get(id) as {
			seq: number;
			version: number;
			data: string;
		};
	return {
		storage,
		add: (kind: string, id: string, seq: number, data: object) => put.run(kind, id, seq, JSON.stringify(data)),
		row,
		data: (id: string) => JSON.parse(row(id).data),
		withBoot: () =>
			db.prepare("SELECT count(*) AS n FROM compute_api_records WHERE data LIKE '%templateBoot%'").get()?.n,
		fail: (on: boolean) => {
			failing = on;
		},
		statements: () => statements,
	};
}

describe("trimming deleted sandboxes' records", () => {
	const pause = async () => undefined;
	beforeEach(() => {
		vi.spyOn(console, "log").mockImplementation(() => undefined);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
	});
	afterEach(() => vi.restoreAllMocks());

	it("takes how a template boots from deleted ones only, and nothing else from them", async () => {
		const { storage, add, data, row } = await object();
		const rest = {
			accountId: "acc_1",
			name: "é",
			cpu: 1.5,
			template: { id: "tpl_1", version: 2 },
			runs: [{ from: "a" }],
		};
		add("sandboxes", "gone", 1, { state: "deleted", ...rest, templateBoot: BOOT });
		add("sandboxes", "failed", 2, { state: "error", ...rest, templateBoot: BOOT });
		add("sandboxes", "plain", 3, { state: "deleted", ...rest });
		add("events", "event", 4, { state: "deleted", templateBoot: BOOT });
		const plain = row("plain");
		await createBootTrimmer(storage, { pause }).trim();
		expect(data("gone")).toEqual({ state: "deleted", ...rest });
		expect(row("gone")).toMatchObject({ seq: 1, version: 3 });
		expect(data("failed").templateBoot).toEqual(BOOT);
		expect(data("event").templateBoot).toEqual(BOOT);
		expect(row("plain")).toEqual(plain);
	});

	it("goes on from its place in an object that starts again, and does nothing once finished", async () => {
		const { storage, add, withBoot, fail, statements } = await object();
		const all = TRIM_BATCH * 3 + 1;
		for (let i = 0; i < all; i += 1) add("sandboxes", `s${i}`, i, { state: "deleted", templateBoot: BOOT });
		let at = 1_000;
		const stopping = createBootTrimmer(storage, { now: () => at, pause: async () => fail(true) });
		await stopping.trim();
		expect(console.error).toHaveBeenCalledOnce();
		expect(stopping.retryAt).toBe(at + TRIM_AGAIN_MS);
		expect(withBoot()).toBe(all - TRIM_BATCH);
		// It waits a while before it tries again.
		fail(false);
		expect(stopping.trim()).toBeUndefined();
		at += TRIM_AGAIN_MS;
		await stopping.trim();
		expect(withBoot()).toBe(all - TRIM_BATCH * 2);

		fail(false);
		const later = createBootTrimmer(storage, { pause });
		const going = later.trim();
		expect(later.trim()).toBeUndefined();
		await going;
		expect(later.retryAt).toBeUndefined();
		expect(withBoot()).toBe(0);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`trimmed ${all - TRIM_BATCH * 2} deleted`));

		const before = statements();
		expect(later.trim()).toBeUndefined();
		await createBootTrimmer(storage, { pause }).trim();
		expect(statements()).toBe(before);
	});
});
