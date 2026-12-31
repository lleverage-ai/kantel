import { createKantelClient } from "@kantel/api/sdk";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	type StoredCommand,
	type StoredDelivery,
	type StoredSnapshot,
} from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const BASE_URL = "http://compute.test/v1";
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const DAY_MS = 86_400_000;
const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true },
	"ann-token": { userId: "usr_Ann", name: "Ann", email: "ann@example.test" },
};

const opened: ComputeApi[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function setup(store: ComputeStore) {
	const api = createComputeApi({
		backend: createStubBackend(),
		store,
		now: () => NOW,
		authenticatePerson: async (request) => {
			const header = request.headers.get("authorization") ?? "";
			const token = header.startsWith("Bearer ") ? header.slice(7) : "";
			return PEOPLE[token];
		},
	});
	opened.push(api);
	const clientFor = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				return (await api.fetch(request)) ?? new Response("Not found", { status: 404 });
			},
		});
	return { tom: clientFor("tom-token"), ann: clientFor("ann-token") };
}

describe("paged histories and prefix deletion", () => {
	for (const kind of testDatabaseKinds()) {
		const timeout = kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs };

		it(
			`pages commands newest-first on ${kind.name} without reading out more of their output than it answers`,
			timeout,
			async () => {
				const database = await kind.open();
				cleanups.push(() => database.close());
				await migrateComputeStore(database.driver);

				let readOut = 0;
				const trackedDriver: SqlDriver = {
					dialect: database.driver.dialect,
					async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
						const rows = await database.driver.query<Row>(sql, params);
						if (sql.includes("kind = 'commands'")) readOut += JSON.stringify(rows).length;
						return rows;
					},
					batch: (stmts) => database.driver.batch(stmts),
					...(database.driver.batchQuery === undefined ? {} : { batchQuery: database.driver.batchQuery }),
				};
				const sqlRaw = createSqlComputeStore(trackedDriver);
				const wholeCommandLists: unknown[] = [];
				const watchedSql: ComputeStore = {
					...sqlRaw,
					commands: {
						...sqlRaw.commands,
						list: (where, anyOf) => {
							wholeCommandLists.push({ where, anyOf });
							return sqlRaw.commands.list(where, anyOf);
						},
					},
				};

				const answers: { pages: string[][]; cursors: (string | undefined)[] }[] = [];
				for (const store of [createMemoryStore(), watchedSql]) {
					const { tom } = setup(store);
					const sandbox = await tom.createSandbox({ wait: true });
					// 7 commands including a 3-way startedAt tie so page boundaries split tied timestamps.
					const times = [1_000, 2_000, 2_000, 2_000, 3_000, 4_000, 5_000];
					for (const [i, startedAt] of times.entries()) {
						const cmd: StoredCommand = {
							id: `cmd_${i}`,
							sandboxId: sandbox.id,
							accountId: sandbox.accountId,
							command: `echo ${i}`,
							cwd: "/",
							state: "exited",
							exitCode: 0,
							stdout: `${"a".repeat(100_000)}END_${i}`,
							stderr: "",
							truncated: false,
							startedAt,
							endedAt: startedAt + 10,
							durationMs: 10,
						};
						await store.commands.put(cmd);
					}

					wholeCommandLists.splice(0);
					readOut = 0;

					const pages: string[][] = [];
					const cursors: (string | undefined)[] = [];
					let cursor: string | undefined;
					for (;;) {
						const page = await tom.listCommands(sandbox.id, { limit: 2, cursor, outputBytes: 5 });
						const ids = page.items.map((item) => item.id);
						pages.push(ids);
						cursors.push(page.nextCursor);
						for (const { id, stdout, outputCut } of page.items) {
							expect([stdout, outputCut]).toEqual([id.replace("cmd", "END"), true]);
						}
						if (page.nextCursor === undefined) break;
						cursor = page.nextCursor;
					}
					answers.push({ pages, cursors });
				}

				expect(readOut).toBeLessThan(10_000);
				expect(wholeCommandLists).toEqual([]);
				expect(answers[1]?.pages).toEqual(answers[0]?.pages);
				expect(answers[1]?.pages).toEqual([["cmd_6", "cmd_5"], ["cmd_4", "cmd_3"], ["cmd_2", "cmd_1"], ["cmd_0"]]);
				// A cursor an older gateway gave, an offset, goes on from there, and by position after.
				const { tom } = setup(watchedSql);
				const [sandbox] = (await tom.listSandboxes()).items;
				const older = await tom.listCommands(sandbox!.id, { limit: 2, cursor: btoa("4") });
				expect(older.items.map((item) => item.id)).toEqual(["cmd_2", "cmd_1"]);
				expect(older.nextCursor).toBe(answers[1]?.cursors[2]);
				expect(atob(older.nextCursor ?? "")).toMatch(/^t:2000:\d+$/);
			},
		);

		it(
			`pages snapshots newest-first on ${kind.name} with visibility filtering and shared memory refs`,
			timeout,
			async () => {
				const database = await kind.open();
				cleanups.push(() => database.close());
				await migrateComputeStore(database.driver);
				const sqlRaw = createSqlComputeStore(database.driver);
				const wholeSnapshotLists: unknown[] = [];
				const watchedSql: ComputeStore = {
					...sqlRaw,
					snapshots: {
						...sqlRaw.snapshots,
						list: (where, anyOf) => {
							// Only bulk memory-ref lookups (`memory: true` + `anyOf.ref`) are allowed during listSnapshots.
							if (where?.memory !== true || anyOf?.ref === undefined) wholeSnapshotLists.push({ where, anyOf });
							return sqlRaw.snapshots.list(where, anyOf);
						},
					},
				};

				const answers: {
					readonly all: { id: string; memory: boolean }[][];
					readonly saved: string[][];
					readonly bySandbox: string[][];
				}[] = [];

				for (const store of [createMemoryStore(), watchedSql]) {
					const { tom, ann } = setup(store);
					const org = await tom.createOrganisation({ name: "Acme" });
					// Bootstrap Ann so she has a user record, then add her as a member of Acme.
					await ann.listAccounts();
					await store.members.put({
						id: `${org.id}:usr_Ann`,
						accountId: org.id,
						userId: "usr_Ann",
						role: "member",
						joinedAt: NOW,
					});
					const sharedBox = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
					const privateBox = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });

					const specs: readonly {
						id: string;
						kind: "automatic" | "saved";
						sandboxId: string;
						state: "ready" | "deleting";
						memory: boolean;
						ref: string;
						createdAt: number;
					}[] = [
						// Oldest: a memory snapshot sharing ref_shared with snap_4 (which has memory: false).
						{
							id: "snap_0",
							kind: "automatic",
							sandboxId: sharedBox.id,
							state: "ready",
							memory: true,
							ref: "ref_shared",
							createdAt: 1_000,
						},
						// Private sandbox automatic snapshot — hidden from Ann.
						{
							id: "snap_1",
							kind: "automatic",
							sandboxId: privateBox.id,
							state: "ready",
							memory: false,
							ref: "ref_priv",
							createdAt: 2_000,
						},
						// Deleting snapshot — always hidden.
						{
							id: "snap_2",
							kind: "automatic",
							sandboxId: sharedBox.id,
							state: "deleting",
							memory: false,
							ref: "ref_del",
							createdAt: 2_000,
						},
						// Tie at 3_000 across saved and automatic.
						{
							id: "snap_3",
							kind: "saved",
							sandboxId: sharedBox.id,
							state: "ready",
							memory: false,
							ref: "ref_s3",
							createdAt: 3_000,
						},
						{
							id: "snap_4",
							kind: "automatic",
							sandboxId: sharedBox.id,
							state: "ready",
							memory: false,
							ref: "ref_shared",
							createdAt: 3_000,
						},
						{
							id: "snap_5",
							kind: "saved",
							sandboxId: privateBox.id,
							state: "ready",
							memory: false,
							ref: "ref_s5",
							createdAt: 4_000,
						},
					];
					for (const spec of specs) {
						const snap: StoredSnapshot = {
							id: spec.id,
							accountId: org.id,
							kind: spec.kind,
							...(spec.kind === "saved" ? { name: spec.id } : {}),
							sandboxId: spec.sandboxId,
							sandboxType: "isolate",
							state: spec.state,
							trigger: "manual",
							memory: spec.memory,
							sizeBytes: 100,
							createdAt: spec.createdAt,
							takenAt: spec.createdAt,
							createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
							ref: spec.ref,
						};
						await store.snapshots.put(snap);
					}

					wholeSnapshotLists.splice(0);
					const collect = async (query: { readonly kind?: "saved" | "automatic"; readonly sandboxId?: string }) => {
						const out: { id: string; memory: boolean }[][] = [];
						let cursor: string | undefined;
						for (;;) {
							const page = await ann.listSnapshots({ account: org.id, limit: 2, cursor, ...query });
							out.push(page.items.map((item) => ({ id: item.id, memory: item.memory })));
							if (page.nextCursor === undefined) break;
							cursor = page.nextCursor;
						}
						return out;
					};

					const all = await collect({});
					const saved = (await collect({ kind: "saved" })).map((p) => p.map((x) => x.id));
					const bySandbox = (await collect({ sandboxId: sharedBox.id })).map((p) => p.map((x) => x.id));
					answers.push({ all, saved, bySandbox });
				}

				expect(wholeSnapshotLists).toEqual([]);
				expect(answers[1]).toEqual(answers[0]);
				// Ann sees snap_5 (saved), snap_4 (memory inherited via ref_shared!), snap_3 (saved), snap_0 (memory).
				// snap_1 (Tom's private sandbox) and snap_2 (deleting) are excluded.
				expect(answers[1]?.all).toEqual([
					[
						{ id: "snap_5", memory: false },
						{ id: "snap_4", memory: true },
					],
					[
						{ id: "snap_3", memory: false },
						{ id: "snap_0", memory: true },
					],
				]);
				expect(answers[1]?.saved).toEqual([["snap_5", "snap_3"]]);
				expect(answers[1]?.bySandbox).toEqual([["snap_4", "snap_3"], ["snap_0"]]);
			},
		);

		it(`pages webhook deliveries newest-first within 30 days on ${kind.name}`, timeout, async () => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const sqlRaw = createSqlComputeStore(database.driver);
			const wholeDeliveryLists: unknown[] = [];
			const watchedSql: ComputeStore = {
				...sqlRaw,
				deliveries: {
					...sqlRaw.deliveries,
					list: (where, anyOf) => {
						wholeDeliveryLists.push({ where, anyOf });
						return sqlRaw.deliveries.list(where, anyOf);
					},
				},
			};

			const answers: string[][][] = [];
			for (const store of [createMemoryStore(), watchedSql]) {
				const { tom } = setup(store);
				const { webhook } = await tom.createWebhook({
					name: "h",
					url: "https://example.test/h",
					events: ["sandbox.created"],
				});
				const times = [
					NOW - 31 * DAY_MS, // too old
					NOW - 30 * DAY_MS, // boundary: included
					NOW - 10 * DAY_MS,
					NOW - 10 * DAY_MS, // tie
					NOW - DAY_MS,
				];
				for (const [i, createdAt] of times.entries()) {
					const dlv: StoredDelivery = {
						id: `dlv_${i}`,
						webhookId: webhook.id,
						accountId: webhook.accountId,
						eventId: `evt_${i}`,
						eventType: "sandbox.created",
						state: "delivered",
						attempts: 1,
						createdAt,
						body: "{}",
						history: [],
					};
					await store.deliveries.put(dlv);
				}

				wholeDeliveryLists.splice(0);
				const pages: string[][] = [];
				let cursor: string | undefined;
				for (;;) {
					const page = await tom.listWebhookDeliveries(webhook.id, { limit: 2, cursor });
					pages.push(page.items.map((item) => item.id));
					if (page.nextCursor === undefined) break;
					cursor = page.nextCursor;
				}
				answers.push(pages);
			}

			expect(wholeDeliveryLists).toEqual([]);
			expect(answers[1]).toEqual(answers[0]);
			expect(answers[1]).toEqual([
				["dlv_4", "dlv_3"],
				["dlv_2", "dlv_1"],
			]);
		});

		it(
			`deletes a person's idempotency records by prefix on ${kind.name} without listing all idempotency records`,
			timeout,
			async () => {
				const database = await kind.open();
				cleanups.push(() => database.close());
				await migrateComputeStore(database.driver);
				const sqlRaw = createSqlComputeStore(database.driver);
				const wholeIdempotencyLists: unknown[] = [];
				const watchedSql: ComputeStore = {
					...sqlRaw,
					idempotency: {
						...sqlRaw.idempotency,
						list: (where, anyOf) => {
							wholeIdempotencyLists.push({ where, anyOf });
							return sqlRaw.idempotency.list(where, anyOf);
						},
					},
				};

				const { ann } = setup(watchedSql);
				const { key } = await ann.createApiKey({ name: "k", scopes: ["sandboxes:read"] });
				const { token } = await ann.createPersonalToken({ name: "p", scopes: ["sandboxes:read"] });

				const ownIds = [
					"user:usr_Ann:createSandbox:1",
					"user:usr_Ann:createSandbox:2",
					`key:${key.id}:createSandbox:1`,
					`pat:${token.id}:createSandbox:1`,
				];
				const otherIds = [
					"user:usr_ann:createSandbox:case_diff",
					"user:usr_Ann_extra:createSandbox:1",
					"user:usr_other:createSandbox:1",
					"key:key_other:createSandbox:1",
				];
				for (const id of [...ownIds, ...otherIds]) {
					await watchedSql.idempotency.put({ id, body: "{}", createdAt: NOW });
				}

				wholeIdempotencyLists.splice(0);
				await ann.deleteCaller();
				expect(wholeIdempotencyLists).toEqual([]);
				const remaining = (await sqlRaw.idempotency.list()).map((record) => record.id).sort();
				expect(remaining).toEqual([...otherIds].sort());
			},
		);
	}
});
