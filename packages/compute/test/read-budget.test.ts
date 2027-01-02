/**
 * Statement- and row-read budgets for hot compute plane routes and periodic passes over a counting `SqlDriver`.
 *
 * The hosted gateway runs inside a 128 MB Durable Object, so hot routes must stay O(page) or O(active) even when the
 * database holds a large accumulated history of deleted sandboxes, exited commands with big outputs, snapshots, events,
 * webhook deliveries, egress entries, expired file URLs and expired device logins. Each budget below is far below the
 * seeded history size so any regression back to an unbounded collection read fails immediately.
 */
import { createKantelClient } from "@kantel/api/sdk";
import { AUTOMATIC_SNAPSHOT_TTL_MS } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendDiskSync } from "../src/backend.ts";
import { createMemoryBundleStore } from "../src/bundles.ts";
import { createDiskHolderRecords } from "../src/disks/disk-holder-records.ts";
import { HOST_SEEN_PRECISION_MS } from "../src/hosts/host-records.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { IDLE_TICK_MS, ORPHAN_SWEEP_EVERY_MS, RUNNER_LABEL } from "../src/runners/github-runners.ts";
import { RETIRE_LEASE_MS, SNAPSHOT_EXPIRY_EVERY_MS } from "../src/snapshots/snapshot-bytes.ts";
import { EXPIRED_SNAPSHOTS_PAGE } from "../src/snapshots/snapshot-expiry.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	createMemoryStore,
	diskHolderId,
	type StoredCommand,
	type StoredDelivery,
	type StoredDeviceLogin,
	type StoredDiskHolder,
	type StoredEgressEntry,
	type StoredEvent,
	type StoredFileUrl,
	type StoredSample,
	type StoredSandbox,
	type StoredSnapshot,
} from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { createTemplateCleanup } from "../src/templates/template-cleanup.ts";
import { TEMPLATE_RECONCILE_SAFETY_MS } from "../src/templates/templates.ts";
import { ROLLUP_MS, USAGE_INTERVAL_MS } from "../src/usage/usage-series.ts";
import { createWebhookDispatcher, newWebhookSecret } from "../src/webhooks.ts";
import { openAccounts } from "./accounts-fixture.ts";
import { fakeGithub, testPem } from "./github-runners-fixture.ts";
import { setup } from "./service-fixture.ts";
import { sizedBackend } from "./snapshot-fixture.ts";
import { streaming } from "./streaming.ts";
import { whole } from "./whole.ts";

interface ReadStats {
	readonly statements: number;
	readonly rowsRead: number;
	readonly bytesRead: number;
}

function countingDriver(inner: SqlDriver) {
	let statements = 0;
	let rowsRead = 0;
	let bytesRead = 0;
	const driver: SqlDriver = {
		dialect: inner.dialect,
		async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
			statements++;
			const rows = await inner.query<Row>(sql, params);
			rowsRead += rows.length;
			for (const row of rows) {
				if (typeof row.data === "string") bytesRead += row.data.length;
			}
			return rows;
		},
		async batch(stmts) {
			statements += stmts.length;
			return inner.batch(stmts);
		},
		...(inner.batchQuery === undefined
			? {}
			: {
					async batchQuery(stmts) {
						statements += stmts.length;
						const results = await inner.batchQuery!(stmts);
						for (const rows of results) {
							rowsRead += rows.length;
							for (const row of rows) {
								if (typeof row.data === "string") bytesRead += row.data.length;
							}
						}
						return results;
					},
				}),
	};
	return {
		driver,
		reset() {
			statements = 0;
			rowsRead = 0;
			bytesRead = 0;
		},
		stats: (): ReadStats => ({ statements, rowsRead, bytesRead }),
	};
}

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("hot route statement and row read budgets", { timeout: 60_000 }, () => {
	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"saves a snapshot, and lists sandboxes never made whose snapshot has gone, in as much however many there are ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const { tom } = setup({ ...createStubBackend(), usageReports: undefined }, { store, now: () => NOW });
			const box = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const spent = async (call: () => Promise<unknown>) => {
				counter.reset();
				await call();
				return counter.stats();
			};
			const replace = () => tom.saveSnapshot({ name: "one", sandboxId: box.id, replace: true });
			const list = () => tom.listSandboxes({ all: true, limit: 50 });
			const proto = (await store.snapshots.get((await replace()).id)) as StoredSnapshot;
			const sandbox = (await store.sandboxes.get(box.id)) as StoredSandbox;
			const lose = (at: number) =>
				store.sandboxes.put({
					...sandbox,
					id: `sbx_lost_${at}`,
					state: "error",
					hostId: undefined,
					latestSnapshotId: undefined,
					source: { snapshotId: `snap_gone_${at}` },
				});
			await lose(0);
			const [saved, listed] = [await spent(replace), await spent(list)];
			for (let at = 1; at < 200; at++) {
				await store.snapshots.put({ ...proto, id: `snap_other_${at}`, name: `other-${at}`, ref: `ref_${at}` });
			}
			for (let at = 1; at < 30; at++) await lose(at);
			const more = await spent(replace);
			expect([more.statements, more.rowsRead]).toEqual([saved.statements, saved.rowsRead]);
			expect((await spent(list)).statements).toBe(listed.statements);
			const lost = (await list()).items.filter(({ id }) => id !== box.id);
			expect(lost.map(({ nextStep }) => nextStep)).toEqual(Array(30).fill("delete"));
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"takes a place within an account's limit without reading the sandbox back, however many there are ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const made = (id: string, state: StoredSandbox["state"] = "starting") =>
				({
					id,
					accountId: "acc_1",
					state,
					labels: { note: "x".repeat(1_000) },
					...(state === "starting" ? { booting: { heartbeatAt: 1 } } : {}),
				}) as unknown as StoredSandbox;
			const starting = (current: StoredSandbox) => made(current.id);
			const spent = async (call: () => Promise<unknown>, answer: unknown) => {
				counter.reset();
				expect(await call()).toEqual(answer);
				return counter.stats();
			};
			/** What each way of taking places costs, with `others` of the account's there and the limit at what they leave. */
			const costs = async (round: string, others: number) => {
				await store.sandboxes.put(made(`sbx_${round}_stopped`, "stopped"));
				const insert = (ids: readonly string[], limit: number) => () =>
					store.insertSandboxesWithinLimit(
						ids.map((id) => made(`sbx_${round}_${id}`)),
						"acc_1",
						limit,
					);
				const start = (limit: number) => () => store.updateSandboxWithinLimit(`sbx_${round}_stopped`, starting, limit);
				return {
					create: await spent(insert(["a"], others + 1), true),
					forks: await spent(insert(["b", "c", "d"], others + 4), true),
					createRefused: await spent(insert(["e"], others + 4), false),
					startRefused: await spent(start(others + 4), "full"),
					start: await spent(start(others + 5), made(`sbx_${round}_stopped`)),
				};
			};
			const few = await costs("few", 0);
			for (let at = 0; at < 300; at++) await store.sandboxes.put(made(`sbx_${at}`, at < 50 ? "running" : "stopped"));
			const many = await costs("many", 55);
			const counts = (costs: typeof few) =>
				Object.entries(costs).map(([call, { statements, rowsRead }]) => [call, statements, rowsRead]);
			// On Postgres each has its turn on the account besides, whose lock answers a row.
			const turn = kind === pgliteDatabase ? 1 : 0;
			expect(counts(many)).toEqual(counts(few));
			expect(counts(many)).toEqual([
				["create", 1 + turn, 1 + turn],
				["forks", kind === pgliteDatabase ? 2 : 3, kind === pgliteDatabase ? 4 : 1],
				["createRefused", 1 + turn, turn],
				// Read, refused, and read again: whether the limit refused it or another write came first.
				["startRefused", 3 + turn, 2 + turn],
				["start", 2 + turn, 2 + turn],
			]);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"sizes a save by the files it shares in as many statements however many snapshots share them ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const { backend, next } = sizedBackend();
			const { tom } = setup(backend, { store, now: () => NOW });
			const box = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			for (let at = 0; at < 60; at++) {
				const { id: sandboxId, accountId } = box;
				const snapshot = { id: `snap_${at}`, ref: `ref_${at}`, accountId, sandboxId, state: "ready", createdAt: at };
				await store.snapshots.put({ ...snapshot, kind: "automatic" } as StoredSnapshot);
			}
			const save = async (name: string, sharing: number) => {
				const others = Array.from({ length: sharing }, (_, at) => `ref_${at}`);
				Object.assign(next, { bytes: 100, unique: 10 });
				// Each other snapshot shares a file with the save, and one file is no other's with a record.
				next.shared = (ref) => [
					...others.map((other) => ({ refs: [ref, other], bytes: 2 })),
					{ refs: [ref, "ref_unrecorded"], bytes: 5 },
				];
				counter.reset();
				const { sizeBytes } = await tom.saveSnapshot({ name, sandboxId: box.id });
				return { sizeBytes, statements: counter.stats().statements };
			};
			const few = await save("few", 1);
			const many = await save("many", 60);
			// What it shares counts for it, the one saved.
			expect([few.sizeBytes, many.sizeBytes]).toEqual([17, 135]);
			expect(many.statements).toBe(few.statements);
		},
	);

	it("sweeps saved snapshots' copies in a few statements however many there are, a page of them at a time", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const asked: { sql: string; params: readonly SqlValue[]; rows: number }[] = [];
		const store = createSqlComputeStore({
			...countingDriver(database.driver).driver,
			async query(sql, params = []) {
				const rows = await database.driver.query(sql, params);
				asked.push({ sql, params, rows: rows.length });
				return rows as never;
			},
		});
		const box = await setup(undefined, { store }).tom.createSandbox({ autoStopMinutes: null, wait: true });
		const proto = { sandboxId: box.id, accountId: box.accountId, kind: "saved", state: "ready" } as const;
		const put = async (at: number, recorded: boolean) => {
			const ref = `ref_${at}`;
			if (recorded) await store.snapshots.put({ ...proto, id: `snap_${at}`, ref } as StoredSnapshot);
			for (const hostId of ["host_a", "host_b"]) {
				const id = diskHolderId("snapshot", ref, "disk", hostId);
				const holder = { id, kind: "snapshot", objectId: ref, version: "disk", hostId, state: "held", since: 1, ref };
				await store.diskHolders.put(holder as StoredDiskHolder);
			}
		};
		const records = createDiskHolderRecords({
			store,
			now: () => 10,
			hosts: async () => [],
			reportGraceMs: 1,
			forgetHost: () => undefined,
		});
		const swept = async () => {
			asked.length = 0;
			await records.sweep(10);
			return asked.length;
		};
		for (let at = 0; at < 30; at++) await put(at, true);
		expect(await swept()).toBeLessThanOrEqual(3);
		for (let at = 30; at < 1_000; at++) await put(at, true);
		expect(await swept()).toBeLessThanOrEqual(12);
		expect(Math.max(...asked.map(({ rows }) => rows))).toBeLessThanOrEqual(500);
		expect(await store.diskHolders.list()).toHaveLength(2_000);
		for (const { sql, params } of asked) {
			const plan = (await database.driver.query(`EXPLAIN QUERY PLAN ${sql}`, params)).map(({ detail }) => `${detail}`);
			expect(plan.join("; ")).toMatch(/USING (COVERING )?INDEX compute_api_records_(order|snapshots_by_ref)/);
			expect(plan.join("; ")).not.toContain("SCAN compute_api_records");
		}

		// Of a page with both, only those whose snapshot has no record go.
		for (let at = 1_000; at < 1_010; at++) await put(at, at % 2 === 0);
		await swept();
		const left = new Set((await store.diskHolders.list()).map(({ ref }) => ref));
		expect([left.size, left.has("ref_1000"), left.has("ref_1001")]).toEqual([1_005, true, false]);
	});

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"lists every sandbox, those with a label, a person's accounts and saved snapshots with their hosts in as many reads however many there are ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => NOW,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const box = await client.createSandbox({ wait: true, labels: { team: "a" } });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;
			const spent = async (call: () => Promise<unknown>) => {
				counter.reset();
				await call();
				return counter.stats();
			};
			const rare = () => client.listSandboxes({ all: true, limit: 10, label: { ticket: "PROJ-1" } });
			const every = () => client.listSandboxes({ all: true, limit: 10 });
			const accounts = () => client.listAccounts();
			const members = () => client.listMembers("acc_org_0");
			const held = () => client.listSnapshots({ sandboxId: box.id, kind: "saved", hosts: true, limit: 100 });
			const save = async (at: number) => {
				const ref = `ssnap_${at}`;
				await store.snapshots.put({
					id: `snap_${at}`,
					accountId: box.accountId,
					kind: "saved",
					name: `saved-${at}`,
					sandboxId: box.id,
					sandboxType: "microvm",
					state: "ready",
					memory: false,
					ref,
					hostId: STUB_HOST_ID,
					createdAt: NOW + at,
				});
				for (const hostId of [STUB_HOST_ID, "host_b"]) {
					const id = `snapshot:${ref}:disk:${hostId}`;
					await store.diskHolders.put({
						id,
						kind: "snapshot",
						objectId: ref,
						version: "disk",
						hostId,
						state: "held",
						since: NOW,
						ref,
					});
				}
			};
			await save(0);

			await store.sandboxes.put({ ...proto, id: "sbx_rare", labels: { ticket: "PROJ-1" } });
			const join = async (at: number) => {
				await store.accounts.put({
					id: `acc_org_${at}`,
					kind: "organisation",
					name: `Org ${at}`,
					defaultVisibility: "private",
					createdAt: NOW + at,
				});
				for (const [accountId, userId] of [
					[`acc_org_${at}`, "usr_tom"],
					["acc_org_0", `usr_${at}`],
				] as const) {
					const user = { id: userId, name: userId, superAdmin: false, personalAccountId: `acc_p_${userId}` };
					if (userId !== "usr_tom") await store.users.put({ ...user, createdAt: NOW });
					await store.members.put({ id: `${accountId}:${userId}`, accountId, userId, role: "member", joinedAt: NOW });
				}
			};
			await join(0);
			const calls = [rare, every, accounts, members, held];
			const few: ReadStats[] = [];
			for (const call of calls) few.push(await spent(call));

			const states = ["running", "stopped", "paused", "error"] as const;
			for (let at = 0; at < 300; at++) {
				await store.sandboxes.put({ ...proto, id: `sbx_${at}`, state: states[at % 4] ?? "stopped" });
			}
			for (let at = 1; at < 12; at++) await join(at);
			for (let at = 1; at < 40; at++) await save(at);
			const many: ReadStats[] = [];
			for (const call of calls) many.push(await spent(call));

			expect(many.map(({ statements }) => statements)).toEqual(few.map(({ statements }) => statements));
			expect((await rare()).items.map(({ id }) => id)).toEqual(["sbx_rare"]);
			// None of the rest is read out for the one with the label, nor for a page of every one, past the page and the next.
			expect(many[0]?.rowsRead).toBe(few[0]?.rowsRead);
			expect((many[1]?.rowsRead ?? 0) - (few[1]?.rowsRead ?? 0)).toBeLessThanOrEqual(11);
			expect((await members()).items).toHaveLength(13);
			expect((await held()).items.map(({ hosts }) => hosts?.length)).toEqual(Array(40).fill(2));
			// Each with its people counted, read as no more rows than its accounts and the caller's memberships.
			const listed = (await client.listAccounts()).items;
			expect(listed).toHaveLength(13);
			expect(listed.find(({ id }) => id === "acc_org_0")?.memberCount).toBe(13);
			expect(listed.filter(({ memberCount }) => memberCount === 1)).toHaveLength(12);
			expect((many[2]?.rowsRead ?? 0) - (few[2]?.rowsRead ?? 0)).toBe(22);
			// Who is calling needs no count, nor pays for one.
			expect((await client.getCaller()).accounts.every(({ memberCount }) => memberCount === undefined)).toBe(true);
		},
	);

	it("keeps command get, lists, sandbox lifecycle, device login, file URLs, webhooks and sweep within budget despite large history", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		let clock = NOW;
		const stub = createStubBackend();
		const api: ComputeApi = createComputeApi({
			// Its readings are taken on a timer, whose reads would count as whichever call they fell in.
			backend: { ...stub, fileStreams: streaming(stub), usageReports: undefined },
			store,
			mounts: { bundles: createMemoryBundleStore() },
			now: () => clock,
			authenticatePerson: async () => ({
				userId: "usr_tom",
				name: "Tom",
				email: "tom@example.test",
				superAdmin: true,
			}),
		});
		cleanups.push(() => api.close());

		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});

		// Seed realistic live entities + a large accumulated history that dwarfs every budget below.
		const liveBox = await client.createSandbox({ wait: true });
		const accountId = liveBox.accountId;
		const tempBox = await client.createSandbox({ wait: true });
		await client.deleteSandbox(tempBox.id);
		const deletedProto = (await store.sandboxes.get(tempBox.id)) as StoredSandbox;

		// 400 deleted sandboxes
		for (let i = 0; i < 400; i++) {
			await store.sandboxes.put({ ...deletedProto, id: `sbx_deleted_${i}` });
		}
		// 200 exited commands with 64 KiB output each (~12.8 MiB total) + 1 target command
		const bigOut = "x".repeat(64 * 1024);
		for (let i = 0; i < 200; i++) {
			const cmd: StoredCommand = {
				id: `cmd_old_${i}`,
				sandboxId: liveBox.id,
				accountId,
				command: `echo ${i}`,
				cwd: "/",
				state: "exited",
				exitCode: 0,
				stdout: bigOut,
				stderr: "",
				truncated: false,
				startedAt: NOW - 10_000 + i,
				endedAt: NOW - 9_900 + i,
				durationMs: 100,
			};
			await store.commands.put(cmd);
		}
		const targetCmd: StoredCommand = {
			id: "cmd_target",
			sandboxId: liveBox.id,
			accountId,
			command: "echo ok",
			cwd: "/",
			state: "exited",
			exitCode: 0,
			stdout: "ok\n",
			stderr: "",
			truncated: false,
			startedAt: NOW - 100,
			endedAt: NOW - 50,
			durationMs: 50,
		};
		await store.commands.put(targetCmd);

		// 300 snapshots (saved + automatic)
		for (let i = 0; i < 300; i++) {
			const snap: StoredSnapshot = {
				id: `snp_hist_${i}`,
				accountId,
				kind: i % 3 === 0 ? "saved" : "automatic",
				name: i % 3 === 0 ? `snap-${i}` : undefined,
				sandboxId: `sbx_deleted_${i}`,
				sandboxType: "microvm",
				state: "ready",
				createdAt: NOW - 100_000 + i,
				memory: false,
			};
			await store.snapshots.put(snap);
		}

		// 500 events
		for (let i = 0; i < 500; i++) {
			const evt: StoredEvent = {
				id: `evt_hist_${i}`,
				type: "sandbox.running",
				accountId,
				sandboxId: liveBox.id,
				createdAt: NOW - 500_000 + i * 1000,
				data: { state: "running" },
			};
			await store.events.put(evt);
		}

		// 1 enabled webhook with 500 finished deliveries + 1 due pending delivery
		await store.webhooks.put({
			id: "whk_main",
			accountId,
			name: "main",
			url: "https://hooks.example.test/in",
			events: ["sandbox.running"],
			enabled: true,
			createdAt: NOW - 10_000,
			secret: newWebhookSecret(),
			consecutiveFailures: 0,
		});
		for (let i = 0; i < 500; i++) {
			const dlv: StoredDelivery = {
				id: `dlv_hist_${i}`,
				webhookId: "whk_main",
				accountId,
				eventId: `evt_hist_${i}`,
				eventType: "sandbox.running",
				state: "delivered",
				attempts: 1,
				createdAt: NOW - 500_000 + i * 1000,
				body: "{}",
				history: [],
			};
			await store.deliveries.put(dlv);
		}
		await store.deliveries.put({
			id: "dlv_due",
			webhookId: "whk_main",
			accountId,
			eventId: "evt_due",
			eventType: "sandbox.running",
			state: "pending",
			attempts: 0,
			nextAttemptAt: NOW,
			createdAt: NOW,
			body: "{}",
			history: [],
		});

		// 500 expired device logins + 1 live pending
		for (let i = 0; i < 500; i++) {
			const dl: StoredDeviceLogin = {
				id: `dev_exp_${i}`,
				userCode: `EXP0-${String(i).padStart(4, "0")}`,
				clientName: "cli",
				state: "pending",
				createdAt: NOW - 3_600_000,
				expiresAt: NOW - 60_000,
			};
			await store.deviceLogins.put(dl);
		}
		await store.deviceLogins.put({
			id: "dev_live",
			userCode: "LIVE-0001",
			clientName: "cli",
			state: "pending",
			createdAt: NOW - 1_000,
			expiresAt: NOW + 600_000,
		});

		// 500 expired file URLs
		for (let i = 0; i < 500; i++) {
			const fu: StoredFileUrl = {
				id: `fu_exp_${i}`,
				sandboxId: liveBox.id,
				accountId,
				path: `/tmp/${i}.txt`,
				method: "GET",
				createdAt: NOW - 3_600_000,
				expiresAt: NOW - 60_000,
				grantee: "user:usr_tom",
			};
			await store.fileUrls.put(fu);
		}

		// 500 egress rows on deleted sandboxes
		for (let i = 0; i < 500; i++) {
			const egr: StoredEgressEntry = {
				id: `egr_old_${i}`,
				sandboxId: `sbx_deleted_${i % 400}`,
				accountId,
				at: NOW - 10 * 86_400_000,
				method: "CONNECT",
				host: "example.test",
				port: 443,
				decision: "allowed",
				swapped: [],
				inspected: false,
				bytesUp: 0,
				bytesDown: 0,
			};
			await store.egress.put(egr);
		}

		// 1. Command get: O(1) lookup, never touches the 200 other commands' outputs.
		counter.reset();
		const got = await client.getCommand(liveBox.id, targetCmd.id);
		expect(got.id).toBe(targetCmd.id);
		const cmdGetStats = counter.stats();
		expect(cmdGetStats.statements, `getCommand stats: ${JSON.stringify(cmdGetStats)}`).toBeLessThanOrEqual(15);
		expect(cmdGetStats.rowsRead, `getCommand stats: ${JSON.stringify(cmdGetStats)}`).toBeLessThanOrEqual(15);
		expect(cmdGetStats.bytesRead, `getCommand stats: ${JSON.stringify(cmdGetStats)}`).toBeLessThan(64 * 1024);

		// 2. Sandbox list: never reads the 400 deleted sandboxes.
		counter.reset();
		const boxes = await client.listSandboxes();
		expect(boxes.items.map((b) => b.id)).toEqual([liveBox.id]);
		const listBoxesStats = counter.stats();
		expect(listBoxesStats.statements, `listSandboxes stats: ${JSON.stringify(listBoxesStats)}`).toBeLessThanOrEqual(50);
		expect(listBoxesStats.rowsRead, `listSandboxes stats: ${JSON.stringify(listBoxesStats)}`).toBeLessThanOrEqual(50);
		expect(listBoxesStats.bytesRead, `listSandboxes stats: ${JSON.stringify(listBoxesStats)}`).toBeLessThan(64 * 1024);

		// 3. Events list (page of 20): pages newest-first, never reads all 500 events.
		counter.reset();
		const eventsPage = await client.listEvents({ limit: 20 });
		expect(eventsPage.items).toHaveLength(20);
		const listEventsStats = counter.stats();
		expect(listEventsStats.statements, `listEvents stats: ${JSON.stringify(listEventsStats)}`).toBeLessThanOrEqual(20);
		expect(listEventsStats.rowsRead, `listEvents stats: ${JSON.stringify(listEventsStats)}`).toBeLessThanOrEqual(250);

		// 4. Start device login: prunes a bounded batch (<= 100) and counts pending via covering index.
		counter.reset();
		const devRes = await api.fetch(
			new Request("http://compute.test/v1/auth/device", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ clientName: "cli" }),
			}),
		);
		expect(devRes?.ok).toBe(true);
		const devStats = counter.stats();
		expect(devStats.statements, `startDeviceLogin stats: ${JSON.stringify(devStats)}`).toBeLessThanOrEqual(10);
		expect(devStats.rowsRead, `startDeviceLogin stats: ${JSON.stringify(devStats)}`).toBeLessThanOrEqual(110);
		expect(devStats.bytesRead, `startDeviceLogin stats: ${JSON.stringify(devStats)}`).toBeLessThan(8 * 1024);

		// 5. Mint a signed file URL: expired ones are the sweep's to remove.
		counter.reset();
		const download = await client.createDownloadUrl(liveBox.id, { path: "/tmp/a.txt" });
		let prev = -1;
		while (counter.stats().statements !== prev) {
			prev = counter.stats().statements;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		const fileStats = counter.stats();
		expect(fileStats.statements, `createDownloadUrl stats: ${JSON.stringify(fileStats)}`).toBeLessThanOrEqual(10);
		expect(fileStats.rowsRead, `createDownloadUrl stats: ${JSON.stringify(fileStats)}`).toBeLessThanOrEqual(10);
		expect(fileStats.bytesRead, `createDownloadUrl stats: ${JSON.stringify(fileStats)}`).toBeLessThan(32 * 1024);

		// Used, with nothing to wait for: the URL, its maker, and the sandbox once.
		await client.writeFile(liveBox.id, { path: "/tmp/a.txt", content: "a" });
		for (const method of ["HEAD", "GET"]) {
			counter.reset();
			const used = await api.fetch(new Request(download.url, { method }));
			expect(used?.status).toBe(200);
			expect(counter.stats().statements, `${method} file URL stats`).toBeLessThanOrEqual(5);
			await used?.body?.cancel();
		}

		// 6. Stop sandbox: seeks running commands via (sandboxId, state), never loads the 200 exited commands.
		counter.reset();
		await client.stopSandbox(liveBox.id, { wait: true });
		const stopStats = counter.stats();
		expect(stopStats.statements, `stopSandbox stats: ${JSON.stringify(stopStats)}`).toBeLessThanOrEqual(35);
		expect(stopStats.rowsRead, `stopSandbox stats: ${JSON.stringify(stopStats)}`).toBeLessThanOrEqual(35);
		expect(stopStats.bytesRead, `stopSandbox stats: ${JSON.stringify(stopStats)}`).toBeLessThan(64 * 1024);

		// 7. Webhook drain: reads only pending deliveries, never the 500 delivered ones.
		const dispatcher = createWebhookDispatcher({
			store,
			now: () => clock,
			fetch: async () => new Response("", { status: 200 }),
		});
		counter.reset();
		await dispatcher.drain();
		const webhookStats = counter.stats();
		expect(webhookStats.statements, `webhook drain stats: ${JSON.stringify(webhookStats)}`).toBeLessThanOrEqual(20);
		expect(webhookStats.rowsRead, `webhook drain stats: ${JSON.stringify(webhookStats)}`).toBeLessThanOrEqual(20);

		// 8. Delete webhook with 500 deliveries: bounded SQL batches, zero delivery JSON bytes loaded.
		counter.reset();
		await client.deleteWebhook("whk_main");
		const delWhStats = counter.stats();
		expect(delWhStats.statements, `deleteWebhook stats: ${JSON.stringify(delWhStats)}`).toBeLessThanOrEqual(20);
		expect(delWhStats.bytesRead, `deleteWebhook stats: ${JSON.stringify(delWhStats)}`).toBeLessThan(16 * 1024);

		// 9. Sweep: bounded statements and rows (never loads the 400 deleted sandboxes, 200 exited commands, or 500 events).
		clock += 1_000;
		counter.reset();
		await api.service.sweep();
		const sweepStats = counter.stats();
		expect(sweepStats.statements, `sweep stats: ${JSON.stringify(sweepStats)}`).toBeLessThanOrEqual(60);
		// 500 of them the IDs alone of one page of the egress log, looked over for what may go.
		expect(sweepStats.rowsRead, `sweep stats: ${JSON.stringify(sweepStats)}`).toBeLessThanOrEqual(800);
		expect(sweepStats.bytesRead, `sweep stats: ${JSON.stringify(sweepStats)}`).toBeLessThan(512 * 1024);
	});

	it("pages sandboxes via listNewest through watchSandboxes during account teardown", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const sql = createSqlComputeStore(database.driver);
		let unboundedAccountListCalls = 0;
		let listNewestCalls = 0;
		const wrapped = {
			...sql,
			sandboxes: {
				...sql.sandboxes,
				list: (where?: Partial<StoredSandbox>, anyOf?: Parameters<typeof sql.sandboxes.list>[1]) => {
					if (where?.accountId !== undefined && anyOf === undefined) unboundedAccountListCalls++;
					return sql.sandboxes.list(where, anyOf);
				},
				listNewest: ((where, opts) => {
					listNewestCalls++;
					return sql.sandboxes.listNewest(where, opts);
				}) as typeof sql.sandboxes.listNewest,
			},
		};
		const api = createComputeApi({
			backend: createStubBackend(),
			store: wrapped,
			now: () => NOW,
			authenticatePerson: async () => ({
				userId: "usr_paged",
				name: "Paged",
				email: "paged@example.test",
				superAdmin: false,
			}),
		});
		cleanups.push(() => api.close());
		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const box = await client.createSandbox({ wait: true });
		await client.deleteSandbox(box.id);
		const proto = (await sql.sandboxes.get(box.id)) as StoredSandbox;
		// Seed 130 deleted sandboxes so teardown must span multiple 100-row pages.
		for (let i = 0; i < 130; i++) {
			await sql.sandboxes.put({ ...proto, id: `sbx_page_${i}` });
		}
		unboundedAccountListCalls = 0;
		listNewestCalls = 0;
		await client.deleteCaller();
		expect(unboundedAccountListCalls).toBe(0);
		expect(listNewestCalls).toBeGreaterThanOrEqual(2);
		expect(await sql.sandboxes.list({ accountId: box.accountId })).toEqual([]);
	});

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"pages an account's and a sandbox's snapshots by their index as they are deleted, whatever others have ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const paged: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const store = createSqlComputeStore({
				...database.driver,
				query(sql, params = []) {
					if (/kind = 'snapshots' .*ORDER BY .*\sLIMIT \?$/s.test(sql)) paged.push({ sql, params });
					return database.driver.query(sql, params);
				},
			});
			const { ann, tom } = setup({ ...createStubBackend(), usageReports: undefined }, { store, now: () => NOW });
			const box = await ann.createSandbox({ type: "microvm", wait: true });
			const proto = (await store.snapshots.get((await ann.takeSnapshot(box.id, {})).id)) as StoredSnapshot;
			await ann.deleteSandbox(box.id);
			const { accountId: other } = await tom.getCaller();
			const seed = (at: number, fields: Partial<StoredSnapshot>) =>
				store.snapshots.put({ ...proto, id: `snap_${at}`, ref: `ref_${at}`, createdAt: NOW + (at % 50), ...fields });
			// The sandbox's, some on their way out already; the account's own, of no sandbox there; and another account's.
			for (let at = 0; at < 130; at++) await seed(at, at % 10 === 0 ? { state: "deleting" } : {});
			for (let at = 130; at < 260; at++) await seed(at, { sandboxId: "sbx_gone" });
			for (let at = 260; at < 700; at++) await seed(at, { accountId: other, sandboxId: "sbx_other" });
			const postgres = database.driver.dialect === "postgres";
			if (postgres) await database.driver.query("ANALYZE compute_api_records");

			paged.splice(0);
			await ann.deleteCaller();
			expect(await store.snapshots.list({ accountId: box.accountId })).toEqual([]);
			expect(await store.snapshots.list({ accountId: other })).toHaveLength(440);
			// Two pages of the sandbox's, then two of the account's.
			expect(paged).toHaveLength(4);
			for (const [at, { sql, params }] of paged.entries()) {
				const rows = await database.driver.query(`EXPLAIN ${postgres ? "" : "QUERY PLAN "}${sql}`, params);
				const plan = rows.map((row) => String(row.detail ?? row["QUERY PLAN"])).join("\n");
				// Postgres plans by a sample it takes at random, and may sort what another index of the sandbox's or the account's
				// finds, once few are left.
				expect(plan).toContain(
					`compute_api_records_snapshots_by_${at < 2 ? "sandbox" : "account"}_${postgres ? "" : "created"}`,
				);
				expect(plan).not.toMatch(/Seq Scan|TEMP B-TREE/);
			}
		},
	);

	it("deletes NUL-bearing rows directly in Postgres SQL, not one by one", {
		timeout: pgliteDatabase.testTimeoutMs,
	}, async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		let singleDeletes = 0;
		const store = createSqlComputeStore({
			dialect: database.driver.dialect,
			query: (sql, params) => {
				if (sql.startsWith("DELETE FROM compute_api_records WHERE kind = ? AND id = ?")) singleDeletes++;
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		});
		await openAccounts(store, "acc_a", "acc_b");

		// 1. Commands containing an escaped NUL delete directly in SQL via compute_api_jsonb.
		await store.commands.put({
			id: "cmd_nul_1",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			command: "bin",
			cwd: "/",
			state: "exited",
			stdout: "a\u0000b",
			stderr: "",
			truncated: false,
			startedAt: NOW,
		});
		await store.commands.put({
			id: "cmd_nul_2",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			command: "bin",
			cwd: "/",
			state: "exited",
			stdout: "c",
			stderr: "",
			truncated: false,
			startedAt: NOW + 1,
		});
		await store.commands.put({
			id: "cmd_other",
			sandboxId: "sbx_b",
			accountId: "acc_b",
			command: "keep",
			cwd: "/",
			state: "exited",
			stdout: "ok",
			stderr: "",
			truncated: false,
			startedAt: NOW,
		});
		expect(await store.deleteCommandsForSandbox("sbx_a", 200)).toBe(2);
		expect(singleDeletes).toBe(0);
		expect((await store.commands.list()).map((c) => c.id)).toEqual(["cmd_other"]);

		// 2. Deliveries containing an escaped NUL delete directly in SQL in deleteDeliveriesForWebhook & deleteAccountHistory.
		await store.deliveries.put({
			id: "dlv_nul_1",
			webhookId: "whk_a",
			accountId: "acc_a",
			eventId: "evt_1",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: NOW,
			body: "a\u0000b",
			history: [],
		});
		await store.deliveries.put({
			id: "dlv_nul_2",
			webhookId: "whk_b",
			accountId: "acc_a",
			eventId: "evt_2",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: NOW,
			body: "c\u0000d",
			history: [],
		});
		await store.deliveries.put({
			id: "dlv_other",
			webhookId: "whk_other",
			accountId: "acc_b",
			eventId: "evt_3",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: NOW,
			body: "ok",
			history: [],
		});
		expect(await store.deleteDeliveriesForWebhook("whk_a", 200)).toBe(1);
		expect(await store.deleteAccountHistory("deliveries", "acc_a", 200)).toBe(1);
		expect(singleDeletes).toBe(0);
		expect((await store.deliveries.list()).map((d) => d.id)).toEqual(["dlv_other"]);
	});

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"finds an integration's runner sandboxes without reading the account's others ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			let clock = NOW;
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => clock,
				secretsKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
				githubRunners: { app: fakeGithub().app },
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const { githubRunners } = await client.createGithubRunners({
				name: "ci",
				appId: 1,
				privateKey: await testPem(),
				owner: "octo-org",
				runnerGroupId: 7,
			});
			const keyId = (await store.githubRunners.get(githubRunners.id))?.keyId ?? "";
			const box = await client.createSandbox({ wait: true });
			const { id: _id, ...proto } = (await store.sandboxes.get(box.id)) as StoredSandbox;
			await client.deleteSandbox(box.id);
			const labels = { [RUNNER_LABEL]: githubRunners.id };
			const put = (id: string, over: Partial<StoredSandbox> = {}) =>
				store.sandboxes.put({ ...proto, id, state: "stopped", ...over });
			/** What the duties read once a sweep for orphans is due. */
			const sweep = async () => {
				clock += ORPHAN_SWEEP_EVERY_MS + IDLE_TICK_MS;
				await api.service.runDuties();
				await api.service.idle();
				counter.reset();
				clock += ORPHAN_SWEEP_EVERY_MS + IDLE_TICK_MS;
				await api.service.runDuties();
				return counter.stats().rowsRead;
			};
			await put("sbx_other");
			const few = await sweep();
			for (let at = 0; at < 300; at++) await put(`sbx_${at}`);
			expect(await sweep()).toBe(few);

			// One it made and has no record of goes; one someone else labelled as its own, and any other, stays.
			await put("sbx_orphan", { labels, createdBy: { kind: "api_key", id: keyId, name: "ci" } });
			await put("sbx_forged", { labels });
			await sweep();
			const state = async (id: string) => (await store.sandboxes.get(id))?.state;
			expect([await state("sbx_orphan"), await state("sbx_forged"), await state("sbx_other")]).toEqual([
				"deleted",
				"stopped",
				"stopped",
			]);
		},
	);

	it("keeps usage ticks, sandbox creates, separated samples (with legacy merge) and steady-state template sweeps within SQLite budgets", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		let statements = 0;
		let writes = 0;
		let rowsRead = 0;
		let bytesRead = 0;
		let bytesWritten = 0;
		const observed: string[] = [];
		const kinds: unknown[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			async query<Row extends SqlRow = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<Row[]> {
				statements++;
				observed.push(sql);
				kinds.push(params[0]);
				if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
					writes++;
					for (const p of params) if (typeof p === "string") bytesWritten += p.length;
				}
				const rows = await database.driver.query<Row>(sql, params);
				rowsRead += rows.length;
				for (const row of rows) {
					for (const v of Object.values(row)) if (typeof v === "string") bytesRead += v.length;
				}
				return rows;
			},
			batch: async (stmts) => void (await driver.batchQuery!(stmts)),
			async batchQuery(stmts) {
				statements += stmts.length;
				for (const s of stmts) {
					observed.push(s.sql);
					kinds.push(s.params?.[0]);
					if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(s.sql)) {
						writes++;
						for (const p of s.params ?? []) if (typeof p === "string") bytesWritten += p.length;
					}
				}
				return database.driver.batchQuery!(stmts);
			},
		};
		const reset = () => {
			statements = 0;
			writes = 0;
			rowsRead = 0;
			bytesRead = 0;
			bytesWritten = 0;
			observed.splice(0);
			kinds.splice(0);
		};

		const store = createSqlComputeStore(driver);
		let clock = NOW;
		const runtime = { hostId: STUB_HOST_ID, kernel: "6.1.102", firecracker: "1.10.1" };
		const stub = createStubBackend({ now: () => clock });
		const api: ComputeApi = createComputeApi({
			backend: {
				...stub,
				usageReports: undefined,
				templateRuntimes: async () => [{ ...runtime }],
				buildTemplate: async (spec) => ({
					hostId: spec.hostId,
					ref: `tsn_ref_${spec.snapshotId}`,
					sizeBytes: 1024,
				}),
				deleteTemplateSnapshot: async () => undefined,
			},
			store,
			templates: true,
			limits: { concurrentSandboxes: 23 },
			now: () => clock,
			authenticatePerson: async () => ({
				userId: "usr_tom",
				name: "Tom",
				email: "tom@example.test",
				superAdmin: true,
			}),
		});
		cleanups.push(() => api.close());

		const client = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});

		// Create 20 microVMs and seed 288 5-minute samples (~45 KB each) into sandboxSamples.
		const boxes: string[] = [];
		const daySamples: StoredSample[] = Array.from({ length: 288 }, (_, i) => ({
			at: NOW - (288 - i) * ROLLUP_MS,
			cpu: 0.25,
			memoryMb: 256,
			cpuMax: 0.4,
			memoryMbMax: 300,
			diskMb: 1024,
			io: 0.05,
			readings: 60,
		}));
		for (let i = 0; i < 20; i++) {
			const created = await client.createSandbox({ type: "microvm", wait: true });
			boxes.push(created.id);
			await store.sandboxSamples.put({ id: created.id, accountId: created.accountId, samples: daySamples });
		}
		const targetId = boxes[0]!;

		// 1A: Quiet usage tick -> 0 SQL statements, 0 writes.
		reset();
		await api.service.recordUsage(STUB_HOST_ID, {
			at: clock,
			intervalMs: USAGE_INTERVAL_MS,
			run: "run_1",
			seq: 1,
			host: { cpu: 0.1, memUsedBytes: 1e9, memTotalBytes: 8e9, diskUsedBytes: 1e9, diskTotalBytes: 8e9 },
			sandboxes: [],
		});
		expect({ statements, writes, rowsRead }).toEqual({ statements: 0, writes: 0, rowsRead: 0 });

		// 1A: Busy usage tick (10 sandboxes) -> 1 covering-index SELECT, 0 writes, tiny bytes read.
		reset();
		clock += USAGE_INTERVAL_MS;
		await api.service.recordUsage(STUB_HOST_ID, {
			at: clock,
			intervalMs: USAGE_INTERVAL_MS,
			run: "run_1",
			seq: 2,
			host: { cpu: 0.2, memUsedBytes: 2e9, memTotalBytes: 8e9, diskUsedBytes: 1e9, diskTotalBytes: 8e9 },
			sandboxes: boxes.slice(0, 10).map((id) => ({
				id,
				kind: "microvm" as const,
				cpu: 0.2,
				memUsedBytes: 256 * 1024 * 1024,
				memLimitBytes: 512 * 1024 * 1024,
			})),
		});
		expect(statements).toBe(1);
		expect(writes).toBe(0);
		expect(bytesRead).toBeLessThan(4_000);
		expect(await store.usageClaims.list()).toHaveLength(0);

		// A list's poll of its sandboxes' readings: signing in, its sandboxes in one read, and its caller's place in their
		// account, however many there are.
		reset();
		const since = Object.fromEntries(boxes.map((id) => [id, 0]));
		expect((await client.listSandboxUsage({ since })).items).toHaveLength(20);
		expect(statements).toBeLessThanOrEqual(4);
		expect(bytesRead).toBeLessThan(20_000);

		// A command: its sandbox read at most 3 times (authorisation, post-put running check, finish) and updated by expected value.
		reset();
		await client.runCommand(targetId, { command: "true" });
		const sandboxReads = observed.filter(
			(sql, index) => sql.startsWith("SELECT data FROM") && kinds[index] === "sandboxes",
		);
		expect(sandboxReads.length).toBeLessThanOrEqual(3);
		expect(
			observed.some((sql) =>
				sql.startsWith(
					"UPDATE compute_api_records SET data = ?, version = version + 1 WHERE kind = ? AND id = ? AND data = ?",
				),
			),
		).toBe(true);

		// 4: updateSandbox (label edit) and listSandboxes stay slim despite 288 stored samples per sandbox.
		reset();
		await client.updateSandbox(targetId, { labels: { env: "prod" } });
		expect(bytesRead).toBeLessThan(12_000);
		expect(bytesWritten).toBeLessThan(4_000);

		reset();
		const listed = await client.listSandboxes();
		expect(listed.items).toHaveLength(20);
		expect(bytesRead).toBeLessThan(60_000);

		// 4: Rolling-upgrade merge: legacy samples inline on StoredSandbox merge cleanly with sandboxSamples.
		const legacySample: StoredSample = {
			at: NOW + ROLLUP_MS,
			cpu: 0.75,
			memoryMb: 400,
			cpuMax: 0.9,
			memoryMbMax: 450,
			readings: 60,
		};
		await store.sandboxes.update(targetId, (current) => ({ ...current, samples: [legacySample] }));
		clock = NOW + 2 * ROLLUP_MS;
		const usage = await client.getSandboxUsage(targetId, {
			since: NOW - 2 * ROLLUP_MS,
			intervalSeconds: 300,
		});
		expect(usage.points.some((point) => Math.abs(point.cpu - 0.75) < 0.01)).toBe(true);

		// 2: createSandbox reads bounded bytes (no full sandbox list) and enforces concurrentSandboxes atomically.
		reset();
		await client.createSandbox({ type: "microvm", wait: true });
		expect(bytesRead).toBeLessThan(10_000);
		// The limit is counted by the insert it holds for, and nowhere else.
		expect(observed.filter((sql) => sql.startsWith("SELECT COUNT(*)"))).toEqual([]);

		// 21 active sandboxes, limit is 23 -> 5 racing creates admit exactly 2 and refuse 3.
		const raced = await Promise.allSettled(
			Array.from({ length: 5 }, () => client.createSandbox({ type: "microvm", wait: true })),
		);
		expect(raced.filter((r) => r.status === "fulfilled")).toHaveLength(2);
		expect(raced.filter((r) => r.status === "rejected")).toHaveLength(3);
		expect(await store.countActiveSandboxes(listed.items[0]!.accountId)).toBe(23);

		// 5: Steady-state template sweep reads 0 template rows, re-runs on runtime change and after safety interval.
		await client.publishTemplateBase({
			image: "kantel/sandbox",
			channel: "stable",
			digest: `sha256:${"a".repeat(64)}`,
		});
		for (let i = 0; i < 3; i++) {
			await client.createTemplate({ name: `tpl-${i}`, spec: {} });
		}
		await api.service.idle();
		await api.service.sweep();
		await api.service.idle();

		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(observed.filter((sql) => sql.includes("template")).length).toBe(0);
		expect(statements).toBeLessThanOrEqual(8);

		// Runtime change (reported on host reconnect) triggers reconcile on the very next sweep.
		runtime.kernel = "6.1.120";
		await api.service.reportHostConnection("host_1", true);
		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(statements).toBeGreaterThan(8);

		// Settled again -> skipped until TEMPLATE_RECONCILE_SAFETY_MS elapses.
		await api.service.sweep();
		await api.service.idle();
		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(statements).toBeLessThanOrEqual(8);

		clock += TEMPLATE_RECONCILE_SAFETY_MS + 1;
		reset();
		await api.service.sweep();
		await api.service.idle();
		expect(statements).toBeGreaterThan(8);
	});

	it("keeps 64 sandboxes' means, new and then added to, in a write for each record and no read of their account", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		const clock = { now: Math.ceil(NOW / ROLLUP_MS) * ROLLUP_MS };
		const { api, tom } = setup({ ...createStubBackend(), usageReports: undefined }, { store, now: () => clock.now });
		const first = await tom.createSandbox({ type: "microvm", wait: true });
		const made = (await store.sandboxes.get(first.id)) as StoredSandbox;
		const ids = Array.from({ length: 64 }, (_, at) => `sbx_${at}`);
		for (const id of ids) await store.sandboxes.put({ ...made, id, name: id, subdomain: id });
		let seq = 0;
		const tick = async () => {
			await api.service.recordUsage(STUB_HOST_ID, {
				at: clock.now,
				intervalMs: USAGE_INTERVAL_MS,
				run: "run_1",
				seq: ++seq,
				host: { cpu: 0.2, memUsedBytes: 2e9, memTotalBytes: 8e9, diskUsedBytes: 1e9, diskTotalBytes: 8e9 },
				sandboxes: ids.map((id) => ({
					id,
					kind: "microvm" as const,
					cpu: 0.2,
					memUsedBytes: 256 * 1024 * 1024,
					memLimitBytes: 512 * 1024 * 1024,
				})),
			});
			await api.service.idle();
		};
		await tick();
		for (const revision of [1, 2]) {
			clock.now += ROLLUP_MS;
			counter.reset();
			await tick();
			const { statements } = counter.stats();
			expect((await store.sandboxSamples.list()).map((each) => each.revision)).toEqual(ids.map(() => revision));
			// The batch read and the host's, then each sandbox's means and its own record.
			expect(statements).toBe(2 + 64 * 2);
		}
	});

	it("cuts repeated reads in key sign-in, snapshot lists, watchers and webhook emit across SQLite and Postgres", {
		timeout: 60_000,
	}, async () => {
		for (const kind of [nodeSqliteDatabase, pgliteDatabase]) {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);

			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			let sessionOpen = true;
			const backend = { ...createStubBackend(), usageReports: undefined };
			const api = createComputeApi({
				backend,
				store,
				mounts: { bundles: createMemoryBundleStore() },
				now: () => NOW,
				authenticatePerson: async () => ({
					userId: "usr_tom",
					name: "Tom",
					email: "tom@example.test",
					superAdmin: false,
					session: "ses_1",
				}),
				sessionLive: async () => sessionOpen,
			});
			cleanups.push(() => api.close());

			const authed = (token: string) =>
				createKantelClient({
					baseUrl: "http://compute.test/v1",
					token,
					fetch: async (input, init) =>
						(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
				});

			const person = authed("tok");
			const createdKey = await person.createApiKey({ name: "ci", scopes: ["sandboxes:read", "sandboxes:write"] });
			const keyClient = authed(createdKey.secret);

			// Point 1: warm API key request signs in + resolves actingAccount/roleIn in 1 SQL statement (2 total for listSandboxes).
			await keyClient.listSandboxes(); // first use stamps lastUsedAt
			counter.reset();
			await keyClient.listSandboxes();
			expect(counter.stats().statements, `${kind.name} key listSandboxes`).toBe(2);

			// So does a person's, and their personal token's, in their own account or in the one the call names.
			const issued = await person.createPersonalToken({ name: "cli" });
			const org = await person.createOrganisation({ name: "Acme" });
			for (const [who, caller] of [
				["person", person],
				["token", authed(issued.secret)],
			] as const) {
				for (const query of [{}, { account: org.id }]) {
					await caller.listSandboxes(query);
					counter.reset();
					await caller.listSandboxes(query);
					expect(counter.stats().statements, `${kind.name} ${who} listSandboxes`).toBe(2);
				}
			}
			await person.revokePersonalToken(issued.token.id);
			await expect(authed(issued.secret).listSandboxes()).rejects.toThrow();

			// Revoking the key takes effect immediately.
			await person.revokeApiKey(createdKey.key.id);
			await expect(keyClient.listSandboxes()).rejects.toThrow();
			const freshKey = await person.createApiKey({
				name: "ci-2",
				scopes: ["sandboxes:read", "sandboxes:write", "snapshots:read", "snapshots:write"],
			});
			const freshKeyClient = authed(freshKey.secret);

			// Point 3: listSnapshots and getSnapshot only aggregate uses for their own snapshot IDs and look up their own hosts.
			const box = await freshKeyClient.createSandbox({ wait: true });
			const snap = await freshKeyClient.takeSnapshot(box.id, {});
			const boxRecord = (await store.sandboxes.get(box.id)) as StoredSandbox;
			for (let i = 0; i < 120; i += 1) {
				await store.sandboxes.put({
					...boxRecord,
					id: `sbx_snap_child_${i}`,
					state: "stopped",
					source: { snapshotId: i < 2 ? snap.id : `snp_other_${i % 20}` },
				});
			}
			for (let i = 0; i < 40; i += 1) {
				await store.hosts.put({
					id: `host_extra_${i}`,
					name: `extra-${i}`,
					state: "online",
					tiers: ["microvm"],
					kvm: true,
					nestedVirtualisation: false,
					capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 100 },
					allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
					labels: {},
					joinedAt: NOW,
				});
			}
			counter.reset();
			const listedSnaps = await freshKeyClient.listSnapshots({ limit: 1 });
			expect(listedSnaps.items).toHaveLength(1);
			expect(listedSnaps.items[0]?.uses).toBe(2);
			expect(counter.stats().rowsRead, `${kind.name} listSnapshots`).toBeLessThanOrEqual(10);

			counter.reset();
			const oneSnap = await freshKeyClient.getSnapshot(snap.id);
			expect(oneSnap.uses).toBe(2);
			expect(counter.stats().rowsRead, `${kind.name} getSnapshot`).toBeLessThanOrEqual(12);

			// Point 5: boolean filter pushed to SQL (0 disabled webhooks read) and emit skips second lookup when none wants it.
			for (let i = 0; i < 20; i += 1) {
				await store.webhooks.put({
					id: `whk_disabled_${i}`,
					accountId: box.accountId,
					name: `disabled-${i}`,
					url: `https://disabled.example/${i}`,
					secret: newWebhookSecret(),
					events: ["sandbox.stopped"],
					enabled: false,
					consecutiveFailures: 0,
					createdAt: NOW,
				});
			}
			counter.reset();
			expect(await store.webhooks.list({ accountId: box.accountId, enabled: true })).toEqual([]);
			expect(counter.stats().rowsRead, `${kind.name} enabled webhook filter`).toBe(0);

			// Point 4: watchEvents cuts off immediately when a key is revoked or a session ends.
			const watchRes = await api.fetch(
				new Request("http://compute.test/v1/events/live", { headers: { authorization: `Bearer ${freshKey.secret}` } }),
			);
			expect(watchRes?.status).toBe(200);
			/** Whether the watch ends having said nothing of the stop or start made since: what came before may still come. */
			const cutOff = async (reader: ReadableStreamDefaultReader<Uint8Array>, since: string) => {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) return true;
					if (new TextDecoder().decode(value).includes(`"state":"${since}`)) return false;
				}
			};
			const reader = watchRes!.body!.getReader();
			await reader.read(); // hello
			await person.revokeApiKey(freshKey.key.id);
			await person.stopSandbox(box.id);
			expect(await cutOff(reader, "stop"), `${kind.name} revoked key watch cutoff`).toBe(true);

			const personWatch = await api.fetch(
				new Request("http://compute.test/v1/events/live", { headers: { authorization: "Bearer tok" } }),
			);
			expect(personWatch?.status).toBe(200);
			const personReader = personWatch!.body!.getReader();
			await personReader.read(); // hello
			// Its stop has ended, so the start below has nothing to wait for, after which a sign-in that ended is refused.
			await api.service.idle();
			sessionOpen = false;
			await person.startSandbox(box.id);
			expect(await cutOff(personReader, "starting"), `${kind.name} ended session watch cutoff`).toBe(true);
			sessionOpen = true;
		}
	});

	it("reads an account's hosts and the caller's place in it once, however many hosts' usage is asked for", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counter = countingDriver(database.driver);
		const stub = createStubBackend({ now: () => NOW });
		const ids = Array.from({ length: 12 }, (_, i) => `host_own_${i}`);
		let owner = "";
		const api = createComputeApi({
			backend: {
				...stub,
				capabilities: async () => {
					const read = await stub.capabilities();
					const [host] = read.hosts;
					if (host === undefined || owner === "") return read;
					return { ...read, hosts: [host, ...ids.map((id) => ({ ...host, id, name: id, accountId: owner }))] };
				},
			},
			store: createSqlComputeStore(counter.driver),
			accountHosts: true,
			now: () => NOW,
			authenticatePerson: async (request) => {
				const name = request.headers.get("authorization")?.slice(7) ?? "";
				return { userId: `usr_${name}`, name, email: `${name}@example.test` };
			},
		});
		cleanups.push(() => api.close());
		const person = (token: string) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
		const tom = person("tom");
		owner = (await tom.createOrganisation({ name: "Acme" })).id;
		const since = Object.fromEntries([...ids, STUB_HOST_ID, "host_none"].map((id) => [id, 0]));
		const seen = async (who: ReturnType<typeof person>) =>
			(await who.listHostUsage({ since })).items.map(({ hostId }) => hostId);
		expect(await seen(tom)).toEqual(ids);
		const statementsOf = async (count: number) => {
			counter.reset();
			await tom.listHostUsage({ since: Object.fromEntries(ids.slice(0, count).map((id) => [id, 0])) });
			return counter.stats().statements;
		};
		// Once first, for what a gateway does only at the start.
		await statementsOf(1);
		const forOne = await statementsOf(1);
		expect(await statementsOf(12)).toBe(forOne);
		// Not the shared host, nor one that isn't there, nor another account's.
		expect(await seen(person("ann"))).toEqual([]);
	});

	it("asks who has left once for a whole list, and reads the hosts once to plan forks", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const counter = countingDriver(database.driver);
		const store = createSqlComputeStore(counter.driver);
		const stub = createStubBackend({ now: () => NOW });
		let hostReads = 0;
		const api = createComputeApi({
			backend: {
				...stub,
				capabilities: async () => {
					hostReads += 1;
					return stub.capabilities();
				},
			},
			store,
			now: () => NOW,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test" }),
		});
		cleanups.push(() => api.close());
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const account = (await tom.createOrganisation({ name: "Acme" })).id;
		const of: string[] = [];
		for (let i = 0; i < 12; i += 1) {
			const { id } = await tom.createSandbox({ account, visibility: "private", wait: true });
			await tom.stopSandbox(id, {});
			// Three each of four people, of whom two have left.
			const ownerUserId = `usr_${i % 4}`;
			await store.sandboxes.update(id, (current) => ({ ...current, ownerUserId }));
			if (i % 4 < 2) of.push(id);
			else {
				const member = { id: `${account}:${ownerUserId}`, accountId: account, userId: ownerUserId };
				await store.members.put({ ...member, role: "member", joinedAt: NOW });
			}
		}
		const listed = async (read: () => Promise<{ readonly items: readonly unknown[] }>) => {
			await read();
			counter.reset();
			const { items } = await read();
			return { items: items.length, statements: counter.stats().statements };
		};
		const sandboxes = await listed(() => tom.listSandboxes({ account, all: true }));
		const snapshots = await listed(() => tom.listSnapshots({ account }));
		// Whose people are still there is one statement for either list.
		expect(sandboxes).toEqual({ items: of.length, statements: 4 });
		expect(snapshots).toEqual({ items: of.length, statements: 6 });

		const { id } = await tom.createSandbox({ account, wait: true });
		hostReads = 0;
		await tom.forkSandbox(id, { count: 3 });
		expect(hostReads).toBe(1);
	});

	it("lists sandboxes without how their templates boot or their environments, answering what each alone does", async () => {
		for (const kind of [nodeSqliteDatabase, pgliteDatabase]) {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			// No readings of its own, which a read of one sandbox would catch up on and a list wouldn't.
			const { usageReports: _, ...backend } = createStubBackend({ now: () => NOW });
			const api = createComputeApi({
				backend,
				store,
				now: () => NOW,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test" }),
			});
			cleanups.push(() => api.close());
			const tom = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const setup = "echo step\n".repeat(4_000);
			// Text Postgres's own JSON can't hold: the list still answers it as it is.
			const labels = { tag: "a\u0000b\ud800" };
			for (let i = 0; i < 10; i += 1) {
				const { id } = await tom.createSandbox({ type: "microvm", labels, env: { A: "b" }, wait: true });
				await store.sandboxes.update(id, (current) => ({
					...current,
					templateBoot: { baseImage: "kantel/base", baseDigest: `sha256:${"b".repeat(64)}`, setup },
				}));
			}
			await tom.listSandboxes({});
			counter.reset();
			const { items } = await tom.listSandboxes({});
			expect(items).toHaveLength(10);
			if (kind === nodeSqliteDatabase) expect(counter.stats().bytesRead).toBeLessThan(30_000);
			for (const listed of items) expect(listed).toEqual(await tom.getSandbox(listed.id));
			// Left out of what is read, never of what is kept.
			expect((await store.sandboxes.get(items[0]?.id ?? ""))?.templateBoot?.setup).toBe(setup);
		}
	});

	it("skips empty also= lookups on listCommands and answers forks that start without re-reading them", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const queries: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
		const traced: SqlDriver = {
			...database.driver,
			query(sql, params = []) {
				queries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
				return database.driver.query(sql, params);
			},
			batch(statements) {
				for (const statement of statements) {
					queries.push({ sql: statement.sql.replace(/\s+/g, " ").trim(), params: statement.params ?? [] });
				}
				return database.driver.batch(statements);
			},
		};
		const store = createSqlComputeStore(traced);
		const { usageReports: _, ...backend } = createStubBackend({ now: () => NOW });
		const api = createComputeApi({
			backend,
			store,
			now: () => NOW,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test" }),
		});
		cleanups.push(() => api.close());
		const call = async (method: string, path: string, body?: unknown) => {
			const response = await api.fetch(
				new Request(`http://compute.test/v1${path}`, {
					method,
					headers: {
						authorization: "Bearer tok",
						...(body === undefined ? {} : { "content-type": "application/json" }),
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
			);
			if (response === undefined) throw new Error(`Unmatched ${method} ${path}`);
			return { status: response.status, body: await response.json() };
		};

		const created = (await call("POST", "/sandboxes", { type: "isolate", wait: true })) as {
			status: number;
			body: { id: string };
		};
		expect(created.status).toBe(201);
		const sandboxId = created.body.id;
		await call("POST", `/sandboxes/${sandboxId}/commands`, { command: "echo hi" });

		// Empty `also=` (and comma-only `also=,,`) must not trigger a `WHERE kind = 'commands' AND id IN ('')` lookup.
		for (const also of ["", ",,"]) {
			queries.length = 0;
			const listed = await call("GET", `/sandboxes/${sandboxId}/commands?since=${NOW + 1_000}&also=${also}`);
			expect(listed.status).toBe(200);
			expect(listed.body).toEqual({ items: [] });
			expect(queries.filter((q) => q.sql.includes("kind = 'commands' AND id IN"))).toEqual([]);
		}

		// Followed with nothing new, the newest command's output is neither read nor sent again; one started in the same
		// millisecond is.
		const newest = `/sandboxes/${sandboxId}/commands?since=${NOW}`;
		const { items } = (await call("GET", newest)).body as { items: { id: string }[] };
		queries.length = 0;
		expect((await call("GET", `${newest}&except=${items[0]?.id}`)).body).toEqual({ items: [] });
		expect(queries.filter((q) => q.sql.includes("kind = 'commands'"))).toHaveLength(1);
		const { body: second } = await call("POST", `/sandboxes/${sandboxId}/commands`, { command: "echo again" });
		const { body: found } = await call("GET", `${newest}&except=${items[0]?.id}`);
		expect((found as typeof second & { items: unknown[] }).items).toMatchObject([
			{ id: (second as { id: string }).id },
		]);

		// Forks answer from the records just written; waited for, each is read once more after the last has booted.
		const sandboxSelects = () =>
			queries.filter((q) => q.sql.startsWith("SELECT") && q.params[0] === "sandboxes").length;

		queries.length = 0;
		const asyncForks = (await call("POST", `/sandboxes/${sandboxId}/fork`, { count: 4, wait: false })) as {
			status: number;
			body: { items: { id: string; state: string }[] };
		};
		expect(asyncForks.status).toBe(201);
		expect(asyncForks.body.items).toHaveLength(4);
		expect(asyncForks.body.items.every((item) => item.state === "starting")).toBe(true);
		const selectsWaitFalse = sandboxSelects();
		await api.service.idle();
		const selectsWaitFalseAfterBg = sandboxSelects();
		// No per-fork re-reads before response or during background boot.
		expect(selectsWaitFalse).toBeLessThanOrEqual(3);
		expect(selectsWaitFalseAfterBg).toBe(selectsWaitFalse);

		queries.length = 0;
		const syncForks = (await call("POST", `/sandboxes/${sandboxId}/fork`, { count: 4, wait: true })) as {
			status: number;
			body: { items: { id: string; state: string }[] };
		};
		expect(syncForks.status).toBe(201);
		expect(syncForks.body.items).toHaveLength(4);
		expect(syncForks.body.items.every((item) => item.state === "running")).toBe(true);
		expect(sandboxSelects()).toBeLessThanOrEqual(3 + 4);
		for (const item of syncForks.body.items) {
			const fetched = await call("GET", `/sandboxes/${item.id}`);
			expect(fetched.body).toEqual(item);
		}
	});

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"lists hosts and account hosts in constant statements regardless of host count and reads saved snapshots once ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const stub = createStubBackend();
			let hostCount = 2;
			const makeHosts = (count: number) =>
				Array.from({ length: count }, (_, index) => ({
					id: `host_${index}`,
					name: `box-${index}`,
					connected: true,
					version: "0.9.0",
					os: "linux",
					arch: "x86_64" as const,
					tiers: ["microvm" as const],
					kvm: true,
					nestedVirtualisation: false,
					capacity: { vcpus: 16, memoryMb: 32_768, diskGb: 500 },
					labels: {},
					accountId: "acc_p_usr_tom",
					diskUsage: {
						totalBytes: 500_000_000_000,
						usedBytes: 50_000_000_000,
						sandboxesBytes: 10_000_000_000,
						snapshotsBytes: 2_000_000_000,
						imagesBytes: 5_000_000_000,
						templatesBytes: 0,
						bundlesBytes: 0,
						otherBytes: 0,
						measuredAt: NOW,
						snapshotOwnBytes: { [`host_${index}/snap_0`]: 123_456 },
					},
				}));
			const api = createComputeApi({
				backend: {
					...stub,
					usageReports: undefined,
					capabilities: async () => ({ ...(await stub.capabilities()), hosts: makeHosts(hostCount) }),
				},
				store,
				accountHosts: true,
				now: () => NOW,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			// Warm up caller, hosts and seed 40 saved snapshots + 50 automatic snapshots + 100 deleted sandboxes.
			await client.listHosts();
			const accountId = "acc_p_usr_tom";
			for (let i = 0; i < 40; i++) {
				const h = `host_${i % 12}`;
				await store.snapshots.put({
					id: `snp_saved_${i}`,
					accountId,
					kind: "saved",
					name: `saved-${i}`,
					sandboxId: `sbx_del_${i}`,
					sandboxType: "microvm",
					state: "ready",
					createdAt: NOW - i,
					memory: false,
					hostId: h,
					ref: `${h}/snap_${i % 4}`,
					sizeBytes: 100_000,
				});
			}
			for (let i = 0; i < 50; i++) {
				await store.snapshots.put({
					id: `snp_auto_${i}`,
					accountId,
					kind: "automatic",
					sandboxId: `sbx_del_${i}`,
					sandboxType: "microvm",
					state: "ready",
					createdAt: NOW - i,
					memory: false,
					hostId: "host_0",
					ref: `host_0/auto_${i}`,
					sizeBytes: 50_000,
				});
			}
			const fullCaps = {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ssh: true,
				desktop: false,
				browser: false,
				ports: true,
				docker: false,
				kvm: false,
				pause: true,
			};
			for (let i = 0; i < 100; i++) {
				await store.sandboxes.put({
					id: `sbx_del_${i}`,
					accountId,
					ownerUserId: "usr_tom",
					visibility: "organisation",
					name: `del-${i}`,
					subdomain: `del-${i}`,
					type: "microvm",
					state: "deleted",
					image: "kantel/base:1",
					hostId: `host_${i % 12}`,
					createdAt: NOW - 10_000,
					createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
					autoStopMinutes: null,
					idleStopMinutes: null,
					env: { BIG: "x".repeat(4096) },
					labels: {},
					hostLabels: {},
					runs: [],
					samples: [],
					ports: [],
					capabilities: fullCaps,
				});
			}
			// Two live sandboxes on host_0 and host_1 so allocated counts are exercised too.
			for (let i = 0; i < 2; i++) {
				await store.sandboxes.put({
					id: `sbx_live_${i}`,
					accountId,
					ownerUserId: "usr_tom",
					visibility: "organisation",
					name: `live-${i}`,
					subdomain: `live-${i}`,
					type: "microvm",
					state: "running",
					image: "kantel/base:1",
					hostId: `host_${i}`,
					resources: { vcpus: 2, memoryMb: 2048, diskGb: 20 },
					createdAt: NOW - 1_000,
					createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
					autoStopMinutes: null,
					idleStopMinutes: null,
					env: { BIG: "y".repeat(8192) },
					labels: {},
					hostLabels: {},
					runs: [{ from: NOW - 1_000 }],
					samples: [],
					ports: [],
					capabilities: fullCaps,
				});
			}
			const measure = async (fn: () => Promise<unknown>) => {
				counter.reset();
				const result = await fn();
				return { stats: counter.stats(), result };
			};

			// 2 hosts (warmed up so ensureHosts writes nothing).
			await client.listHosts();
			const fewAdmin = await measure(() => client.listHosts());
			const fewAccount = await measure(() => client.listAccountHosts());

			// Grow to 12 hosts (warmed up so ensureHosts writes nothing).
			hostCount = 12;
			await client.listHosts();
			const manyAdmin = await measure(() => client.listHosts());
			const manyAccount = await measure(() => client.listAccountHosts());

			expect(
				manyAdmin.stats.statements,
				`listHosts statements (2 -> 12 hosts): ${fewAdmin.stats.statements} -> ${manyAdmin.stats.statements}; rows: ${fewAdmin.stats.rowsRead} -> ${manyAdmin.stats.rowsRead}`,
			).toBe(fewAdmin.stats.statements);
			expect(manyAdmin.stats.statements).toBe(6);
			expect(
				manyAccount.stats.statements,
				`listAccountHosts statements (2 -> 12 hosts): ${fewAccount.stats.statements} -> ${manyAccount.stats.statements}; rows: ${fewAccount.stats.rowsRead} -> ${manyAccount.stats.rowsRead}`,
			).toBe(fewAccount.stats.statements);
			expect(manyAccount.stats.statements).toBe(6);
			// Rows read grows only by the 10 extra host rows (not 10 * 40 snapshots).
			expect(manyAdmin.stats.rowsRead - fewAdmin.stats.rowsRead).toBe(10);
			// An account's own read the saved snapshots on them alone: two more of these have one there.
			expect(manyAccount.stats.rowsRead - fewAccount.stats.rowsRead).toBe(12);
			// Projected reads skip each live sandbox's 8 KB `env` and every deleted sandbox.
			expect(manyAdmin.stats.bytesRead).toBeLessThan(20_000);

			// Verify correctness of allocated counts and diskUsage attribution.
			const listed = (
				manyAdmin.result as {
					items: {
						id: string;
						allocated: { sandboxes: number; vcpus: number };
						diskUsage?: { savedSnapshotsBytes: number; automaticSnapshotsBytes: number };
					}[];
				}
			).items;
			expect(listed).toHaveLength(12);
			expect(listed.find((h) => h.id === "host_0")?.allocated).toMatchObject({ sandboxes: 1, vcpus: 2 });
			expect(listed.find((h) => h.id === "host_0")?.diskUsage).toMatchObject({
				savedSnapshotsBytes: 123_456,
				automaticSnapshotsBytes: 2_000_000_000 - 123_456,
			});
			expect(listed.find((h) => h.id === "host_5")?.allocated).toMatchObject({ sandboxes: 0, vcpus: 0 });

			// An account's own hosts read what is on them, however much others keep elsewhere.
			for (let i = 0; i < 200; i++) {
				await store.snapshots.put({
					id: `snp_other_${i}`,
					accountId: "acc_other",
					kind: "saved",
					name: `other-${i}`,
					sandboxType: "microvm",
					state: "ready",
					createdAt: NOW - i,
					memory: false,
					hostId: "host_other",
					ref: `host_other/snap_${i}`,
					sizeBytes: 100_000,
				});
			}
			const beside = await measure(() => client.listAccountHosts());
			expect(beside.stats).toEqual(manyAccount.stats);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"sandboxesRead omits legacy inline samples and expireSnapshots filters in SQL ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			let clock = NOW;
			const api = createComputeApi({
				backend: createStubBackend(),
				store,
				now: () => clock,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const box = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;
			const daySamples: StoredSample[] = Array.from({ length: 288 }, (_, i) => ({
				at: NOW - (288 - i) * ROLLUP_MS,
				cpu: 0.25,
				memoryMb: 256,
				readings: 60,
			}));
			const bigEnv = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`VAR_${i}`, "x".repeat(100)]));
			const legacyIds: string[] = [];
			for (let i = 0; i < 20; i++) {
				const id = `sbx_leg_${i}`;
				legacyIds.push(id);
				await store.sandboxes.put({ ...proto, id, state: "stopped", samples: daySamples, env: bigEnv });
			}
			// F3: sandboxesRead must not project legacy inline samples (~450 KB for 20 sandboxes).
			counter.reset();
			const read = await store.sandboxesRead(legacyIds);
			expect(read).toHaveLength(20);
			expect(counter.stats().bytesRead).toBeLessThan(12_000);

			// F5: 200 ready automatic snapshots (5 expiring soon, 195 far out).
			const baseSnap: StoredSnapshot = {
				id: "snap_0",
				accountId: proto.accountId,
				sandboxId: box.id,
				sandboxType: "microvm",
				kind: "automatic",
				state: "ready",
				memory: false,
				sizeBytes: 1024,
				createdAt: NOW,
				expiresAt: NOW + AUTOMATIC_SNAPSHOT_TTL_MS,
				ref: `${STUB_HOST_ID}/snap_0`,
				hostId: STUB_HOST_ID,
			};
			for (let i = 0; i < 200; i++) {
				await store.snapshots.put({
					...baseSnap,
					id: `snap_auto_${i}`,
					ref: `${STUB_HOST_ID}/snap_auto_${i}`,
					expiresAt: i < 5 ? NOW + 1_000 : NOW + AUTOMATIC_SNAPSHOT_TTL_MS,
				});
			}

			// Nothing expired yet: 0 automatic snapshot rows cross the wire.
			counter.reset();
			await api.service.sweep();
			await api.service.idle();
			expect(counter.stats().rowsRead).toBeLessThan(20);
			expect(counter.stats().bytesRead).toBeLessThan(5_000);

			// Five expire, none depended on: dependents() must not load the 20 ~20 KB sandboxes.
			clock += SNAPSHOT_EXPIRY_EVERY_MS + 5_000;
			counter.reset();
			await api.service.sweep();
			await api.service.idle();
			expect(counter.stats().bytesRead).toBeLessThan(30_000);
			for (let i = 0; i < 5; i++) expect(await store.snapshots.get(`snap_auto_${i}`)).toBeUndefined();
			expect(await store.snapshots.get("snap_auto_5")).toBeDefined();
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"keeps saved snapshot copies without re-reading snapshots, sticky holders or sandboxes per snapshot ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const observed: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const inner = countingDriver(database.driver);
			const traced: SqlDriver = {
				dialect: inner.driver.dialect,
				query(sql, params = []) {
					observed.push({ sql, params });
					return inner.driver.query(sql, params);
				},
				batch: (stmts) => inner.driver.batch(stmts),
				...(inner.driver.batchQuery === undefined ? {} : { batchQuery: (stmts) => inner.driver.batchQuery!(stmts) }),
			};
			const store = createSqlComputeStore(traced);
			const stub = createStubBackend();
			const baseCaps = await stub.capabilities();
			const hostA = {
				...baseCaps.hosts[0]!,
				id: "host_a",
				name: "a",
				features: ["disk-sync", "snapshot-sync", "snapshot-keep"],
				meshAddress: "fd00::1",
				freeDiskGb: 500,
				poolId: undefined as string | undefined,
			};
			const hostB = { ...hostA, id: "host_b", name: "b", meshAddress: "fd00::2" };
			const fetches: string[] = [];
			const backend = {
				...stub,
				capabilities: async () => ({ ...baseCaps, hosts: [hostA, hostB] }),
				diskSync: whole<BackendDiskSync>({
					fetch: async (hostId, request) => {
						fetches.push(`${hostId}:${request.objectId}`);
					},
				}),
			};
			let clock = NOW;
			const api = createComputeApi({
				backend,
				store,
				now: () => clock,
				secretsKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
				stickyDisks: true,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const box = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;
			const pools = await store.pools.list();
			const poolId = pools[0]!.id;
			await store.pools.put({ ...pools[0]!, sync: true });
			hostA.poolId = poolId;
			hostB.poolId = poolId;
			// Allow 12 GiB of saved snapshots on host_b, so 12 of the 20 1 GiB snapshots fit.
			for (const h of await store.hosts.list()) {
				await store.hosts.put({ ...h, poolId, savedSnapshotBytesLimit: 12 * 1024 ** 3 });
			}
			for (let i = 0; i < 200; i++) {
				await store.diskHolders.put({
					id: `sticky:dsk_${i}:v1:host_a`,
					kind: "sticky",
					objectId: `dsk_${i}`,
					version: "v1",
					hostId: "host_a",
					state: "held",
					since: NOW,
				});
			}
			for (let i = 0; i < 20; i++) {
				const ref = `ssnap_${i}`;
				await store.snapshots.put({
					id: `snap_saved_${i}`,
					accountId: proto.accountId,
					sandboxId: box.id,
					sandboxType: "microvm",
					kind: "saved",
					state: "ready",
					memory: false,
					sizeBytes: 1024 ** 3,
					createdAt: NOW,
					ref,
					poolId,
				});
				await store.diskHolders.put({
					id: `snapshot:${ref}:disk:host_a`,
					kind: "snapshot",
					objectId: ref,
					version: "disk",
					hostId: "host_a",
					state: "held",
					since: NOW,
					mapDigest: `sha256:${"1".repeat(64)}`,
					ref,
				});
			}

			clock += 10 * 60_000;
			observed.splice(0);
			inner.reset();
			fetches.splice(0);
			await api.service.sweep();
			await api.service.idle();

			// Allowance on host_b admits exactly 12 copies across the single pass (not 20).
			expect(fetches).toHaveLength(12);
			// No per-snapshot single-row sandbox GETs (was 20 * 20 = 400).
			const singleSandboxGets = observed.filter(
				({ sql, params }) =>
					sql.startsWith("SELECT data FROM compute_api_records WHERE kind = ? AND id = ?") && params[0] === "sandboxes",
			);
			expect(singleSandboxGets).toHaveLength(0);
			// Saved snapshots are read as a page, then with the account's allowance, before the copies are claimed and after,
			// however many are claimed (excluding expireSnapshots's creating check).
			const savedLists = observed.filter(
				({ sql, params }) =>
					sql.includes("kind = 'snapshots'") && params.includes("saved") && !params.includes("creating"),
			);
			expect(savedLists).toHaveLength(3);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"host refresh skips key-order rewrites and updates changed hosts in one statement ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const observed: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const traced: SqlDriver = {
				dialect: database.driver.dialect,
				query(sql, params = []) {
					observed.push({ sql, params });
					return database.driver.query(sql, params);
				},
				batch: (stmts) => database.driver.batch(stmts),
				...(database.driver.batchQuery === undefined
					? {}
					: { batchQuery: (stmts) => database.driver.batchQuery!(stmts) }),
			};
			const store = createSqlComputeStore(traced);
			const stub = createStubBackend();
			let clock = NOW;
			const baseCaps = await stub.capabilities();
			const backend = {
				...stub,
				capabilities: async () => ({
					...baseCaps,
					hosts: baseCaps.hosts.map((host) => ({ ...host, lastSeenAt: clock })),
				}),
			};
			const api = createComputeApi({
				backend,
				store,
				now: () => clock,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});

			// First list inserts the host record; second list with identical facts writes nothing.
			await client.listHosts();
			observed.splice(0);
			await client.listHosts();
			expect(observed.filter(({ sql }) => sql.startsWith("UPDATE compute_api_records"))).toHaveLength(0);

			// Past HOST_SEEN_PRECISION_MS: updates in one conditional UPDATE without a SELECT data, version round trip.
			clock += HOST_SEEN_PRECISION_MS + 1_000;
			observed.splice(0);
			await client.listHosts();
			const hostVersionReads = observed.filter(
				({ sql, params }) => sql.startsWith("SELECT data, version") && params[0] === "hosts",
			);
			const hostUpdates = observed.filter(
				({ sql, params }) => sql.startsWith("UPDATE compute_api_records") && params[1] === "hosts",
			);
			expect(hostVersionReads).toHaveLength(0);
			expect(hostUpdates).toHaveLength(1);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"sweeps sticky disks, lists templates and cleans up after them reading each kind once, a page at a time ($name)",
		async (kind) => {
			const digest = (of: string) => `sha256:${of.repeat(64)}`;
			/** What each costs with `size` sticky disks, a quarter as many templates, and as many sandboxes and snapshots. */
			const costs = async (size: number) => {
				const database = await kind.open();
				cleanups.push(() => database.close());
				await migrateComputeStore(database.driver);
				const asked: { sql: string; params: readonly SqlValue[]; rows: number; bytes: number }[] = [];
				const store = createSqlComputeStore({
					...countingDriver(database.driver).driver,
					async query(sql, params = []) {
						const rows = await database.driver.query(sql, params);
						const bytes = rows.reduce((sum, { data }) => sum + (typeof data === "string" ? data.length : 0), 0);
						asked.push({ sql, params, rows: rows.length, bytes });
						return rows as never;
					},
				});
				let clock = NOW;
				const disks = Array.from({ length: size }, (_, at) => ({
					diskId: `sdk_${at}`,
					versions: [`sdv_${at}_1`, `sdv_${at}_2`],
				}));
				const stub = createStubBackend();
				const stickyHoldings = async () => [{ hostId: "host_a", reportedAt: clock, disks }];
				const api = createComputeApi({
					backend: { ...stub, usageReports: undefined, stickyHoldings },
					store,
					stickyDisks: true,
					templates: true,
					now: () => clock,
					authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom" }),
				});
				cleanups.push(() => api.close());
				const client = createKantelClient({
					baseUrl: "http://compute.test/v1",
					token: "tok",
					fetch: async (input, init) =>
						(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
				});
				const box = (await store.sandboxes.get((await client.createSandbox({ wait: true })).id)) as StoredSandbox;
				const { accountId } = box;
				const templates = size / 4;
				let seq = 1_000_000;
				const records: [kind: string, record: { readonly id: string }][] = [];
				const add = (of: string, record: { readonly id: string; readonly [field: string]: unknown }) =>
					records.push([of, record]);
				const hold = (holding: string, objectId: string, version: string, hostId: string, more = {}) =>
					add("diskHolders", {
						id: `${holding}:${objectId}:${version}:${hostId}`,
						kind: holding,
						objectId,
						version,
						hostId,
						state: "held",
						since: 1,
						...more,
					});
				for (let at = 0; at < size; at++) {
					// One in ten deleted, its delete stopped before its first version went.
					const gone = at % 10 === 9;
					const disk = { id: `sdk_${at}`, accountId: `acc_${at % 7}`, name: `disk-${at}`, head: `sdv_${at}_2` };
					add("stickyDisks", { ...disk, ...(gone ? { deletedAt: NOW - 1 } : {}) });
					// Each one's first its own host has let go of, and another still holds.
					for (const version of gone ? [0] : [0, 1, 2]) {
						const id = `sdv_${at}_${version}`;
						add("stickyDiskVersions", { id, diskId: disk.id, hostId: "host_a", mapDigest: digest("a"), createdAt: 1 });
						for (const hostId of ["host_a", "host_b"]) hold("sticky", disk.id, id, hostId);
					}
					const ref = `host_a/ssnap_${at}`;
					hold("snapshot", `ssnap_${at}`, "disk", "host_a", { ref });
					add("snapshots", { id: `snap_${at}`, accountId, kind: "saved", name: ref, state: "ready", ref });
					add("sandboxes", {
						...box,
						id: `sbx_${at}`,
						state: "stopped",
						env: { NOTE: "x".repeat(2_000) },
						template: { id: `tpl_${at % templates}`, version: 1 },
					});
				}
				const postgres = kind === pgliteDatabase;
				const seed = async () => {
					for (let from = 0; from < records.length; from += 200) {
						await database.driver.batch(
							records.slice(from, from + 200).map(([of, record]) => ({
								sql: "INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES (?, ?, ?, 1, ?)",
								params: [of, record.id, ++seq, JSON.stringify(record)],
							})),
						);
					}
					records.length = 0;
					if (postgres) await database.driver.query("ANALYZE compute_api_records");
				};
				await seed();
				/** The reads of `kinds` alone: a sweep does more than the disks'. */
				const spent = async (kinds: readonly string[], call: () => Promise<unknown>) => {
					asked.length = 0;
					await call();
					const reads = asked.filter(
						({ sql, params }) =>
							/^(SELECT|WITH)/.test(sql) &&
							kinds.some(
								(each) => sql.includes(`kind = '${each}'`) || (sql.includes("kind = ?") && params[0] === each),
							),
					);
					// So few rows Postgres would read whole: what is asked is whether an index can answer.
					if (postgres) await database.driver.query("SET enable_seqscan = off");
					for (const { sql, params } of reads) {
						const explain = postgres ? "EXPLAIN" : "EXPLAIN QUERY PLAN";
						const plan = JSON.stringify(await database.driver.query(`${explain} ${sql}`, params));
						expect(plan).not.toMatch(/SCAN compute_api_records|Seq Scan on compute_api_records/);
					}
					if (postgres) await database.driver.query("SET enable_seqscan = on");
					return reads;
				};
				clock += 11 * 60_000;
				const sweep = await spent(["stickyDisks", "stickyDiskVersions", "diskHolders"], async () => {
					await api.service.sweep();
					await api.service.idle();
				});
				const live = size - size / 10;
				// A delete's leftovers gone with their holders, and nothing another host still holds.
				expect(await store.stickyDiskVersions.list()).toHaveLength(live * 3);
				expect(await store.diskHolders.list({ kind: "sticky" })).toHaveLength(live * 6);
				// Added now, as the sweep would reconcile each.
				for (let at = 0; at < templates; at++) {
					const spec = { base: { image: "kantel/sandbox", digest: digest("b") } };
					add("templates", {
						id: `tpl_${at}`,
						accountId,
						name: `template-${at}`,
						version: 1,
						spec,
						createdBy: box.createdBy,
					});
					for (let build = 0; build < 6; build++) {
						const state = build === 0 ? "ready" : "discarded";
						add("templateSnapshots", {
							id: `tsn_${at}_${build}`,
							templateId: `tpl_${at}`,
							accountId,
							state,
							startedAt: 1,
						});
					}
					for (const hostId of ["host_a", "host_b"]) {
						hold("template", `tsn_${at}_0`, "1", hostId, { cpu: { flags: "f".repeat(1_000) } });
					}
				}
				const history = ["c", "b"].map((of) => ({ digest: digest(of), publishedAt: 1 }));
				const base = { image: "kantel/sandbox", channel: "stable", digest: digest("c") };
				add("templateBases", { id: "kantel/sandbox:stable", ...base, publishedAt: 1, history });
				await seed();
				let listed: Awaited<ReturnType<typeof client.listTemplates>>["items"] = [];
				const list = await spent(["templates", "templateSnapshots", "templateBases", "sandboxes"], async () => {
					listed = (await client.listTemplates()).items;
				});
				expect(listed).toHaveLength(templates);
				for (const template of listed) {
					expect(template).toMatchObject({ sandboxCount: 4, build: { state: "ready", behind: { releases: 1 } } });
				}
				const cleanup = createTemplateCleanup({ store, backend: stub, now: () => clock });
				const clean = await spent(["templateSnapshots", "diskHolders"], async () => {
					expect(await cleanup.retryDeletions()).toBe(false);
				});
				return { sweep, list, clean };
			};
			const [few, many] = [await costs(20), await costs(400)];
			const statements = ({ sweep, list, clean }: typeof few) => [sweep.length, list.length, clean.length];
			// Each kind's pages, and for every 80 disks with a version its host let go of, a read of its copies.
			expect(statements(few)).toEqual([5, 4, 3]);
			expect(statements(many)).toEqual([17, 4, 3]);
			const most = (of: keyof typeof few) => Math.max(...many[of].map(({ rows }) => rows));
			expect(most("sweep")).toBeLessThanOrEqual(500);
			expect(most("clean")).toBeLessThanOrEqual(500);
			// Of the 400 sandboxes it counts, and the entries thrown away, next to nothing.
			expect(many.list.reduce((sum, { bytes }) => sum + bytes, 0)).toBeLessThan(150_000);
		},
	);

	it("reads whose a sandbox's host is once a call for someone kept off the shared ones, unless it is on another host by then", async () => {
		const store = createMemoryStore();
		let kept = false;
		const api = createComputeApi({
			backend: createStubBackend(),
			store,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			sharedHosts: async () => !kept,
		});
		cleanups.push(() => api.close());
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		const { id } = await tom.createSandbox({ wait: true });
		const { hostId = "", accountId } = (await store.sandboxes.get(id)) ?? {};
		await store.hosts.put({ id: hostId, name: "own", accountId, state: "online", tiers: [], labels: {} } as never);
		kept = true;
		const reads = vi.spyOn(store.hosts, "get");
		await tom.readFile(id, { path: "/" }).catch(() => undefined);
		expect(reads).toHaveBeenCalledTimes(1);
		// A command's sandbox is read again once it is recorded, on the same host still.
		reads.mockClear();
		expect((await tom.runCommand(id, { command: "true" })).state).toBe("exited");
		expect(reads).toHaveBeenCalledTimes(1);
		// On a shared one by then, the command isn't run, and its record goes.
		await store.hosts.put({ id: "host_shared", name: "shared", state: "online", tiers: [], labels: {} } as never);
		const put = store.commands.put.bind(store.commands);
		vi.spyOn(store.commands, "put").mockImplementationOnce(async (command) => {
			await put(command);
			await store.sandboxes.update(id, (current) => ({ ...current, hostId: "host_shared" }));
		});
		const before = (await store.commands.list({ sandboxId: id })).length;
		await expect(tom.runCommand(id, { command: "true" })).rejects.toMatchObject({ code: "forbidden" });
		expect(await store.commands.list({ sandboxId: id })).toHaveLength(before);
	});

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"reads what depends on expiring snapshots once for those taken over, and once before and once after the rest are marked, in their accounts alone ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const reads: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const store = createSqlComputeStore({
				...database.driver,
				query(sql, params = []) {
					if (/wanted\b.*kind = 'sandboxes'/s.test(sql)) reads.push({ sql, params });
					return database.driver.query(sql, params);
				},
			});
			const clock = { at: NOW };
			const { api, tom } = setup(
				{ ...createStubBackend(), usageReports: undefined },
				{ store, now: () => clock.at, snapshotExpiry: true, snapshotExpiryDelayMs: 0 },
			);
			const box = await tom.createSandbox({ autoStopMinutes: null, wait: true });
			const snapshot = (await store.snapshots.get((await tom.takeSnapshot(box.id, {})).id)) as StoredSnapshot;
			const sandbox = (await store.sandboxes.get(box.id)) as StoredSandbox;
			for (let at = 0; at < 40; at++) {
				const accountId = `acc_${at % 4}`;
				const fields = { ...snapshot, accountId, sandboxId: `sbx_old_${at}`, expiresAt: NOW - 1 };
				await store.snapshots.put({ ...fields, id: `snap_due_${at}`, ref: `${STUB_HOST_ID}/due_${at}` });
				// Marked by a gateway that then died.
				await store.snapshots.put({
					...fields,
					id: `snap_left_${at}`,
					ref: `${STUB_HOST_ID}/left_${at}`,
					state: "deleting",
					retiring: { by: "gateway-gone", token: `ret_${at}`, at: NOW - RETIRE_LEASE_MS },
				});
			}
			for (let at = 0; at < 300; at++) {
				await store.sandboxes.put({ ...sandbox, id: `sbx_${at}`, accountId: `acc_${at % 60}`, state: "stopped" });
			}
			for (const [id, latestSnapshotId] of [
				["sbx_1", "snap_due_1"],
				["sbx_2", "snap_left_2"],
			] as const) {
				await store.sandboxes.update(id, (current) => ({ ...current, latestSnapshotId }));
			}
			const postgres = database.driver.dialect === "postgres";
			if (postgres) await database.driver.query("ANALYZE compute_api_records");

			reads.splice(0);
			clock.at += SNAPSHOT_EXPIRY_EVERY_MS;
			await api.service.sweep();
			await api.service.idle();
			const left = (await store.snapshots.list()).filter(({ id }) => id !== snapshot.id);
			expect(left.map(({ id, state }) => `${id} ${state}`).sort()).toEqual(["snap_due_1 ready", "snap_left_2 ready"]);
			expect(reads).toHaveLength(3);
			for (const { sql, params } of reads) {
				expect(params).toHaveLength(2);
				const rows = await database.driver.query(`EXPLAIN ${postgres ? "" : "QUERY PLAN "}${sql}`, params);
				const plan = rows.map((row) => String(row.detail ?? row["QUERY PLAN"])).join("\n");
				expect(plan).toMatch(
					postgres
						? /by_account_state.*\n.*Index Cond: .*'accountId'.*'state'/
						: /by_account_state \(kind=\? AND <expr>=\? AND <expr>=\?\)/,
				);
			}
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"counts > 500 expired snapshot candidate refs in one grouped SQL query without reading unrelated snapshots ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const inner = countingDriver(database.driver);
			const observed: { readonly sql: string; readonly params: readonly SqlValue[] }[] = [];
			const traced: SqlDriver = {
				dialect: inner.driver.dialect,
				query(sql, params = []) {
					observed.push({ sql, params });
					return inner.driver.query(sql, params);
				},
				batch: (stmts) => inner.driver.batch(stmts),
				...(inner.driver.batchQuery === undefined ? {} : { batchQuery: (stmts) => inner.driver.batchQuery!(stmts) }),
			};
			const store = createSqlComputeStore(traced);
			let clock = NOW;
			const api = createComputeApi({
				backend: createStubBackend(),
				store,
				now: () => clock,
				snapshotExpiry: true,
				snapshotExpiryDelayMs: 0,
			});
			cleanups.push(() => api.close());

			// Seed 520 expired automatic snapshots (> 500 old threshold) plus 200 unrelated saved snapshots.
			const expiredCount = 520;
			for (let i = 0; i < expiredCount; i++) {
				await store.snapshots.put({
					id: `snap_exp_${i}`,
					accountId: "acc_a",
					sandboxId: `sbx_old_${i}`,
					sandboxType: "microvm",
					kind: "automatic",
					state: "ready",
					memory: false,
					sizeBytes: 1024,
					createdAt: NOW - AUTOMATIC_SNAPSHOT_TTL_MS - 1_000,
					expiresAt: NOW - 1_000,
					ref: `${STUB_HOST_ID}/exp_${i}`,
				});
			}
			// One saved snapshot shares ref with snap_exp_0 so it must be preserved.
			await store.snapshots.put({
				id: "snap_saved_shared",
				accountId: "acc_a",
				sandboxId: "sbx_old_0",
				sandboxType: "microvm",
				kind: "saved",
				state: "ready",
				memory: false,
				sizeBytes: 1024,
				createdAt: NOW - 500,
				ref: `${STUB_HOST_ID}/exp_0`,
			});
			for (let i = 0; i < 200; i++) {
				await store.snapshots.put({
					id: `snap_unrelated_${i}`,
					accountId: "acc_b",
					sandboxId: `sbx_other_${i}`,
					sandboxType: "microvm",
					kind: "saved",
					state: "ready",
					memory: false,
					sizeBytes: 1024,
					createdAt: NOW - 500,
					ref: `${STUB_HOST_ID}/unrelated_${i}`,
				});
			}

			// First check store.snapshotRefCounts directly with > 500 candidate refs.
			const candidateRefs = Array.from({ length: expiredCount }, (_, i) => `${STUB_HOST_ID}/exp_${i}`);
			inner.reset();
			observed.splice(0);
			const counts = await store.snapshotRefCounts(candidateRefs);
			const refCountStats = inner.stats();
			expect(counts.size).toBe(expiredCount);
			expect(counts.get(`${STUB_HOST_ID}/exp_0`)).toBe(2);
			expect(counts.get(`${STUB_HOST_ID}/exp_1`)).toBe(1);
			expect(refCountStats.statements).toBe(1);
			expect(refCountStats.rowsRead).toBe(expiredCount);
			expect(refCountStats.bytesRead).toBe(0);

			// End-to-end expiry pass: never runs a full-store listNewest scan of snapshots, keeps the shared ref.
			clock += SNAPSHOT_EXPIRY_EVERY_MS;
			observed.splice(0);
			await api.service.sweep();
			await api.service.idle();
			const fullSnapshotScans = observed.filter(
				({ sql }) => sql.includes("kind = 'snapshots'") && sql.includes("ORDER BY seq DESC LIMIT"),
			);
			expect(fullSnapshotScans).toHaveLength(0);
			// One for each page of them.
			const groupedRefQueries = observed.filter(
				({ sql }) => sql.includes("kind = 'snapshots'") && sql.includes("GROUP BY"),
			);
			expect(groupedRefQueries).toHaveLength(Math.ceil(expiredCount / EXPIRED_SNAPSHOTS_PAGE));
			expect((await store.snapshots.get("snap_exp_0"))?.state).toBe("ready");
			expect(await store.snapshots.get("snap_exp_1")).toBeUndefined();
			expect(await store.snapshots.get("snap_unrelated_0")).toBeDefined();
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"counts undeleted sandboxes per environment in one SQL read without loading sandbox payloads ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => NOW,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const envA = await client.createEnvironment({ name: "alpha" });
			const envB = await client.createEnvironment({ name: "beta" });
			const envUnused = await client.createEnvironment({ name: "unused" });
			const box = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;
			const bigEnv = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`VAR_${i}`, "x".repeat(120)]));
			// 120 undeleted sandboxes (mix of multi-env, legacy environmentId-only, private, and empty environmentIds) + 120 deleted.
			for (let i = 0; i < 120; i++) {
				const base = {
					...proto,
					id: `sbx_env_${i}`,
					state: i % 2 === 0 ? ("running" as const) : ("stopped" as const),
					env: bigEnv,
				};
				if (i < 40) {
					await store.sandboxes.put({
						...base,
						visibility: "private",
						environmentId: envA.id,
						environmentIds: [envA.id, envB.id],
					});
				} else if (i < 80) {
					// Legacy record with environmentId alone (no environmentIds array).
					await store.sandboxes.put({ ...base, environmentId: envA.id, environmentIds: undefined });
				} else if (i < 100) {
					// Empty environmentIds takes precedence over legacy environmentId, matching environmentIdsOf.
					await store.sandboxes.put({ ...base, environmentId: envA.id, environmentIds: [] });
				} else {
					await store.sandboxes.put({ ...base, environmentId: envB.id, environmentIds: [envB.id] });
				}
				await store.sandboxes.put({
					...proto,
					id: `sbx_del_${i}`,
					state: "deleted",
					env: bigEnv,
					environmentId: envA.id,
					environmentIds: [envA.id, envB.id],
				});
			}
			// Another account's sandbox naming envA must never be counted.
			await store.sandboxes.put({
				...proto,
				id: "sbx_other_account",
				accountId: "acc_other",
				state: "running",
				environmentId: envA.id,
				environmentIds: [envA.id],
			});

			counter.reset();
			const listed = await client.listEnvironments();
			const listStats = counter.stats();
			const byId = new Map(listed.items.map((item) => [item.id, item.sandboxCount]));
			expect(byId.get(envA.id)).toBe(80);
			expect(byId.get(envB.id)).toBe(60);
			expect(byId.get(envUnused.id)).toBe(0);
			expect(listStats.statements).toBeLessThanOrEqual(5);
			expect(listStats.rowsRead).toBeLessThanOrEqual(15);
			expect(listStats.bytesRead).toBeLessThan(8_000);

			counter.reset();
			const got = await client.getEnvironment(envA.id);
			const getStats = counter.stats();
			expect(got.sandboxCount).toBe(80);
			expect(getStats.statements).toBeLessThanOrEqual(5);
			expect(getStats.rowsRead).toBeLessThanOrEqual(10);
			expect(getStats.bytesRead).toBeLessThan(4_000);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"goes on with the prune of deleted sandboxes' egress where a gateway that ended left it, writing once a sweep ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const inner = countingDriver(database.driver);
			const settingWrites: string[] = [];
			const traced: SqlDriver = {
				dialect: inner.driver.dialect,
				query(sql, params = []) {
					if (/^(INSERT|UPDATE)\b/i.test(sql) && params.includes("settings")) {
						settingWrites.push(String(params.find((p) => p === "egressPrune") ?? ""));
					}
					return inner.driver.query(sql, params);
				},
				batch: (stmts) => inner.driver.batch(stmts),
				...(inner.driver.batchQuery === undefined ? {} : { batchQuery: (stmts) => inner.driver.batchQuery!(stmts) }),
			};
			const store = createSqlComputeStore(traced);
			const wakes: number[] = [];
			const makeApi = () =>
				createComputeApi({
					backend: { ...createStubBackend(), usageReports: undefined },
					store,
					now: () => NOW,
					duties: {
						mode: "alarm",
						wakeAt: (at) => {
							wakes.push(at);
						},
					},
					authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
				});

			const api1 = makeApi();
			cleanups.push(() => api1.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api1.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const live = await client.createSandbox({ autoStopMinutes: null, wait: true });

			// 1. Seed 2,000 live egress rows (not pruned) followed by 500 expired dead-sandbox rows.
			const oldAt = NOW - 10 * 86_400_000;
			const seedEntries: StoredEgressEntry[] = [
				...Array.from({ length: 2_000 }, (_, i) => ({
					id: `egr_live_${i}`,
					sandboxId: live.id,
					accountId: live.accountId,
					at: oldAt + i,
					method: "CONNECT",
					host: "example.test",
					port: 443,
					decision: "allowed" as const,
					swapped: [],
					inspected: false,
					bytesUp: 0,
					bytesDown: 0,
				})),
				...Array.from({ length: 500 }, (_, i) => ({
					id: `egr_dead_${i}`,
					sandboxId: "sbx_deleted_gone",
					accountId: live.accountId,
					at: oldAt + i,
					method: "CONNECT",
					host: "example.test",
					port: 443,
					decision: "allowed" as const,
					swapped: [],
					inspected: false,
					bytesUp: 0,
					bytesDown: 0,
				})),
			];
			await store.egressWrites.append(seedEntries);

			// Sweep 1 scans 4 x 500 = 2,000 live rows and writes the cursor once (not per row).
			settingWrites.length = 0;
			wakes.length = 0;
			await api1.service.sweep();
			await api1.service.idle();
			expect(settingWrites.filter((id) => id === "egressPrune")).toHaveLength(1);
			expect(wakes).toEqual([]);

			// Simulate unannounced DO eviction: start api2 over the same SQL store without closing api1 first.
			const api2 = makeApi();
			cleanups.push(() => api2.close());
			inner.reset();
			await api2.service.sweep();
			await api2.service.idle();
			// Resumed from persisted cursor: scanned only the 500 dead rows (not re-scanning the 2,000 live rows) and deleted all 500.
			expect(inner.stats().rowsRead).toBeLessThan(600);
			expect(await store.egress.list({ sandboxId: "sbx_deleted_gone" })).toEqual([]);

			// A third gateway starting right after eviction within the hour skips scanning egress altogether.
			const api3 = makeApi();
			cleanups.push(() => api3.close());
			inner.reset();
			await api3.service.sweep();
			await api3.service.idle();
			expect(inner.stats().rowsRead).toBeLessThan(20);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"filters >80 hosts in SQL for listHostAllocatedSandboxes and checks hasAny without loading record payloads ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => NOW,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const box = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;

			// 100 requested hosts hold 15 allocated sandboxes; 150 other hosts hold 250 allocated sandboxes.
			const wantedHosts = Array.from({ length: 100 }, (_, i) => `host_req_${i}`);
			for (let i = 0; i < 15; i += 1) {
				await store.sandboxes.put({ ...proto, id: `sbx_req_${i}`, hostId: wantedHosts[i], state: "running" });
			}
			for (let i = 0; i < 250; i += 1) {
				await store.sandboxes.put({ ...proto, id: `sbx_oth_${i}`, hostId: `host_oth_${i % 150}`, state: "running" });
			}

			counter.reset();
			const allocated = await store.listHostAllocatedSandboxes(wantedHosts);
			const allocStats = counter.stats();
			expect(allocated).toHaveLength(15);
			expect(allocStats.statements).toBe(1);
			expect(allocStats.rowsRead).toBe(15);

			// hasAny reads at most 1 row and 0 bytes of JSON payload even when many large records exist.
			for (let i = 0; i < 30; i += 1) {
				await store.sandboxes.put({
					...proto,
					id: `sbx_big_${i}`,
					accountId: "acc_has_any",
					state: "deleted",
					env: { BIG: "z".repeat(4_000) },
				});
			}
			await store.apiKeys.put({
				id: "key_revoked",
				accountId: "acc_has_any",
				ownerUserId: "usr_tom",
				name: "revoked",
				prefix: "ksk_rev",
				secretHash: "hash_rev",
				scopes: ["sandboxes:read"],
				createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
				createdAt: NOW,
				revokedAt: NOW,
			});

			counter.reset();
			expect(await store.sandboxes.hasAny({ accountId: "acc_has_any" })).toBe(true);
			expect(await store.apiKeys.hasAny({ accountId: "acc_has_any" }, { absent: ["revokedAt"] })).toBe(false);
			expect(await store.sandboxes.hasAny({ accountId: "acc_has_any" }, { exclude: { state: ["deleted"] } })).toBe(
				false,
			);
			const hasAnyStats = counter.stats();
			expect(hasAnyStats.statements).toBe(3);
			expect(hasAnyStats.rowsRead).toBe(1);
			expect(hasAnyStats.bytesRead).toBe(0);

			// count runs SELECT COUNT(*) without loading record payloads either.
			counter.reset();
			expect(await store.sandboxes.count({ accountId: "acc_has_any" })).toBe(30);
			expect(await store.sandboxes.count({ accountId: "acc_has_any" }, { exclude: { state: ["deleted"] } })).toBe(0);
			expect(await store.apiKeys.count({ accountId: "acc_has_any" }, { absent: ["revokedAt"] })).toBe(0);
			const countStats = counter.stats();
			expect(countStats.statements).toBe(3);
			expect(countStats.rowsRead).toBe(3);
			expect(countStats.bytesRead).toBe(0);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"projects sandboxes in sampleUsage and reportHostConnection and checks environment existence in one ID query ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			let clock = NOW;
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => clock,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const box = await client.createSandbox({ type: "microvm", wait: true });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;
			const bigEnv = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`V_${i}`, "x".repeat(300)]));
			const bigTemplateBoot = {
				baseImage: "kantel/sandbox",
				setup: "y".repeat(8_192),
				vcpus: 2,
				memoryMb: 4096,
			} as unknown as StoredSandbox["templateBoot"];
			for (let i = 0; i < 20; i += 1) {
				await store.sandboxes.put({
					...proto,
					id: `sbx_proj_${i}`,
					state: i < 15 ? "running" : "stopped",
					hostId: STUB_HOST_ID,
					env: bigEnv,
					templateBoot: bigTemplateBoot,
				});
			}

			// 1. reportHostConnection reads only SeenSandbox + hasDeleteOwed (never the ~18 KiB env/templateBoot payloads).
			counter.reset();
			await api.service.reportHostConnection(STUB_HOST_ID, true);
			const connStats = counter.stats();
			expect(connStats.statements).toBe(1);
			expect(connStats.rowsRead).toBe(21);
			expect(connStats.bytesRead).toBeLessThan(8_000);

			// 2. sampleUsage projects running and stopped exporting sandboxes without loading env/templateBoot.
			clock += 5_000;
			await api.service.recordUsage(STUB_HOST_ID, {
				at: clock,
				intervalMs: USAGE_INTERVAL_MS,
				host: { cpu: 0.1, memUsedBytes: 1024, memTotalBytes: 4096, diskUsedBytes: 0, diskTotalBytes: 0 },
				sandboxes: Array.from({ length: 20 }, (_, i) => ({
					id: `sbx_proj_${i}`,
					kind: "microvm" as const,
					cpu: 0.2,
					memUsedBytes: 128 * 1024 * 1024,
					memLimitBytes: 4096 * 1024 * 1024,
				})),
			});
			// Warm cache for the 5 stopped sandboxes, then record another tick to measure steady-state export.
			await api.service.sampleUsage(new Set([box.accountId]));
			clock += 5_000;
			await api.service.recordUsage(STUB_HOST_ID, {
				at: clock,
				intervalMs: USAGE_INTERVAL_MS,
				host: { cpu: 0.1, memUsedBytes: 1024, memTotalBytes: 4096, diskUsedBytes: 0, diskTotalBytes: 0 },
				sandboxes: Array.from({ length: 20 }, (_, i) => ({
					id: `sbx_proj_${i}`,
					kind: "microvm" as const,
					cpu: 0.2,
					memUsedBytes: 128 * 1024 * 1024,
					memLimitBytes: 4096 * 1024 * 1024,
				})),
			});
			counter.reset();
			const exported = await api.service.sampleUsage(new Set([box.accountId]));
			expect(exported).toHaveLength(20);
			const usageStats = counter.stats();
			expect(usageStats.statements).toBe(2);
			expect(usageStats.bytesRead).toBeLessThan(8_000);

			// 3. existingEnvironmentIds checks N environments in 1 covering ID query with 0 payload bytes read.
			const envIds: string[] = [];
			for (let i = 0; i < 6; i += 1) {
				const env = await client.createEnvironment({ name: `proj-env-${i}` });
				envIds.push(env.id);
				const stored = await store.environments.get(env.id);
				if (stored !== undefined) {
					await store.environments.put({
						...stored,
						variables: Array.from({ length: 10 }, (_, j) => ({
							name: `K_${j}`,
							protected: false,
							value: "z".repeat(1_000),
							bindings: [],
							updatedAt: clock,
						})),
					});
				}
			}
			counter.reset();
			const existing = await store.existingEnvironmentIds([...envIds, "env_missing"]);
			expect(existing.size).toBe(6);
			expect(counter.stats()).toEqual({ statements: 1, rowsRead: 6, bytesRead: 0 });
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"scopes usage tick lookups to reported sandbox IDs instead of scanning stopped and error sandboxes ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			let clock = NOW;
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => clock,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});

			const boxA = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const boxB = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const proto = (await store.sandboxes.get(boxA.id)) as StoredSandbox;

			for (let i = 0; i < 60; i += 1) {
				await store.sandboxes.put({
					...proto,
					id: `sbx_stopped_${i}`,
					state: i % 2 === 0 ? "stopped" : "paused",
					hostId: STUB_HOST_ID,
				});
			}

			counter.reset();
			clock += USAGE_INTERVAL_MS;
			const owned = await api.service.recordUsage(STUB_HOST_ID, {
				at: clock,
				intervalMs: USAGE_INTERVAL_MS,
				host: { cpu: 0.1, memUsedBytes: 1024, memTotalBytes: 4096, diskUsedBytes: 0, diskTotalBytes: 0 },
				sandboxes: [
					{
						id: boxA.id,
						kind: "microvm",
						cpu: 0.2,
						memUsedBytes: 128 * 1024 * 1024,
						memLimitBytes: 4096 * 1024 * 1024,
					},
					{
						id: boxB.id,
						kind: "microvm",
						cpu: 0.3,
						memUsedBytes: 128 * 1024 * 1024,
						memLimitBytes: 4096 * 1024 * 1024,
					},
					{
						id: "sbx_other_host",
						kind: "microvm",
						cpu: 0.1,
						memUsedBytes: 128 * 1024 * 1024,
						memLimitBytes: 4096 * 1024 * 1024,
					},
				],
			});
			expect([...(owned ?? [])].sort()).toEqual([boxA.id, boxB.id].sort());
			expect(counter.stats().statements).toBe(1);
			expect(counter.stats().rowsRead).toBe(2);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"excludes non-owed error sandboxes from listHostAllocatedSandboxes in SQL ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => NOW,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});

			const box = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const proto = (await store.sandboxes.get(box.id)) as StoredSandbox;

			for (let i = 0; i < 60; i += 1) {
				await store.sandboxes.put({
					...proto,
					id: `sbx_err_${i}`,
					state: "error",
					hostId: STUB_HOST_ID,
					...(i === 0 ? { env: { NOTE: 'mentions "deleteOwed" in value' } } : {}),
				});
			}
			for (let i = 0; i < 2; i += 1) {
				await store.sandboxes.put({
					...proto,
					id: `sbx_errowed_${i}`,
					state: "error",
					hostId: STUB_HOST_ID,
					deleteOwed: { previousState: "error", at: NOW },
				});
			}

			counter.reset();
			const allocated = await store.listHostAllocatedSandboxes([STUB_HOST_ID]);
			expect(allocated).toHaveLength(3);
			expect(allocated.filter((row) => row.state === "error")).toHaveLength(2);
			expect(counter.stats().statements).toBe(1);
			expect(counter.stats().rowsRead).toBe(3);

			counter.reset();
			const allAllocated = await store.listHostAllocatedSandboxes();
			expect(allAllocated).toHaveLength(3);
			expect(counter.stats().rowsRead).toBe(3);
		},
	);

	it.each([nodeSqliteDatabase, pgliteDatabase])(
		"skips noteActivity reads for sandboxes without idleStopMinutes and updates with expected in 1 statement ($name)",
		async (kind) => {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const counter = countingDriver(database.driver);
			const store = createSqlComputeStore(counter.driver);
			let clock = NOW;
			const api = createComputeApi({
				backend: { ...createStubBackend(), usageReports: undefined },
				store,
				now: () => clock,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: false }),
			});
			cleanups.push(() => api.close());
			const client = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});

			const defaultBox = await client.createSandbox({ autoStopMinutes: null, wait: true });
			const idleBox = await client.createSandbox({ autoStopMinutes: null, idleStopMinutes: 10, wait: true });

			// Baseline: a call inside the 15s throttle window triggers no activity query even on the old code.
			await client.listFiles(defaultBox.id, { path: "/" });
			await api.service.idle();
			clock += 1_000;
			counter.reset();
			await client.listFiles(defaultBox.id, { path: "/" });
			await api.service.idle();
			const baseStatements = counter.stats().statements;

			// Default sandbox (no idleStopMinutes): crossing the 15s window still issues 0 extra activity statements.
			clock += 20_000;
			counter.reset();
			await client.listFiles(defaultBox.id, { path: "/" });
			await api.service.idle();
			expect(counter.stats().statements).toBe(baseStatements);

			// Idle-stop sandbox: active use writes lastActiveAt in 1 statement (UPDATE_IF_SAME, no preceding SELECT).
			clock += 20_000;
			counter.reset();
			await client.listFiles(idleBox.id, { path: "/" });
			await api.service.idle();
			expect(counter.stats().statements).toBe(baseStatements + 1);
			expect((await store.sandboxes.get(idleBox.id))?.lastActiveAt).toBe(clock);
			expect((await store.sandboxes.get(defaultBox.id))?.lastActiveAt).toBe(NOW);

			// A concurrent edit invalidating `expected` still falls back cleanly and preserves the concurrent field.
			await store.sandboxes.update(idleBox.id, (cur) => ({ ...cur, labels: { env: "prod" } }));
			clock += 20_000;
			await client.listFiles(idleBox.id, { path: "/" });
			await api.service.idle();
			const afterRace = await store.sandboxes.get(idleBox.id);
			expect(afterRace?.lastActiveAt).toBe(clock);
			expect(afterRace?.labels).toEqual({ env: "prod" });
		},
	);
});
