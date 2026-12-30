import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandProgress, ExecResult, SandboxBackend } from "../src/backend.ts";
import {
	appendWithBudget,
	fitCommandRecord,
	jsonStringBytes,
	MAX_COMMAND_ROW_BYTES,
	MAX_OUTPUT_BYTES,
	truncateJsonBytes,
} from "../src/command-output.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type { StoredCommand } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const BASE_URL = "http://compute.test/v1";
const MiB = 1024 * 1024;
const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const utf8 = new TextEncoder();

const opened: ComputeApi[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Wraps a `SqlDriver` to reject any INSERT/UPDATE whose bound string exceeds `maxRowBytes` UTF-8 bytes. */
function enforcingRowLimit(driver: SqlDriver, maxRowBytes: number) {
	let commandUpdates = 0;
	let maxBytesWritten = 0;
	const check = (params?: readonly SqlValue[]) => {
		if (params === undefined) return;
		for (const param of params) {
			if (typeof param !== "string") continue;
			const len = utf8.encode(param).byteLength;
			if (len > maxBytesWritten) maxBytesWritten = len;
			if (len > maxRowBytes) {
				throw new Error(`SQLITE_TOOBIG: string or BLOB too big (${len} > ${maxRowBytes})`);
			}
		}
	};
	const wrapped: SqlDriver = {
		dialect: driver.dialect,
		async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
			if (/^\s*UPDATE\b/i.test(sql) && params?.includes("commands")) commandUpdates++;
			if (/^\s*(INSERT|UPDATE)\b/i.test(sql)) check(params);
			return driver.query<Row>(sql, params);
		},
		async batch(statements) {
			for (const stmt of statements) {
				if (/^\s*(INSERT|UPDATE)\b/i.test(stmt.sql)) check(stmt.params);
			}
			return driver.batch(statements);
		},
	};
	return {
		driver: wrapped,
		commandUpdates: () => commandUpdates,
		maxBytesWritten: () => maxBytesWritten,
		resetUpdates: () => {
			commandUpdates = 0;
		},
	};
}

describe("command output byte sizing", () => {
	it("matches JSON.stringify UTF-8 byte length across ASCII, escapes, CJK, emoji and lone surrogates without splitting pairs", () => {
		const samples = [
			"plain ascii 123",
			'quotes " and \\ and \n\r\t\b\f',
			"\u0000\u0007\u001b[31mred\u001b[0m",
			"café naïve — 漢語日本語",
			"emoji 😀🚀🎉 end",
			"lone \ud800 high and \udfff low",
		];
		for (const sample of samples) {
			const exact = utf8.encode(JSON.stringify(sample)).byteLength - 2;
			expect(jsonStringBytes(sample), sample).toBe(exact);
			for (let cap = 0; cap <= exact + 2; cap++) {
				const cut = truncateJsonBytes(sample, cap);
				const encoded = utf8.encode(JSON.stringify(cut.text)).byteLength - 2;
				expect(encoded).toBeLessThanOrEqual(cap);
				expect(cut.bytes).toBe(encoded);
				expect(cut.truncated).toBe(cut.text.length < sample.length);
				// Never leaves a new unpaired high surrogate when the input had a valid pair.
				if (sample === "emoji 😀🚀🎉 end") {
					const last = cut.text.charCodeAt(cut.text.length - 1);
					expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
				}
			}
		}
	});

	it("preserves diagnostic notes when appending to a full stream", () => {
		const full = "漢".repeat(100); // 300 bytes
		const note = "Kantel lost this command's result\n";
		const out = appendWithBudget(full, note, 120);
		expect(out.text.endsWith(note)).toBe(true);
		expect(out.truncated).toBe(true);
		expect(jsonStringBytes(out.text)).toBeLessThanOrEqual(120);
	});

	it("records command ends cleanly under Cloudflare D1 (2 MB) and Durable Object SQLite (8 MB) row limits", async () => {
		const cases = [
			// 1 MiB CJK per stream = 6 MiB UTF-8 total (> 2 MB D1 cap)
			{
				name: "1 MiB CJK on both streams (2 MB limit)",
				limit: 2_000_000,
				stdout: "漢".repeat(MiB),
				stderr: "漢".repeat(MiB),
			},
			// 1 MiB ANSI ESC per stream = 12 MiB JSON total (> 8 MB DO SQLite cap)
			{
				name: "1 MiB ANSI escapes on both streams (8 MB limit)",
				limit: 8_000_000,
				stdout: "\u001b".repeat(MiB),
				stderr: "\u001b".repeat(MiB),
			},
			// 1 MiB ASCII on both streams = 2.1 MiB total (> 2 MB D1 cap)
			{
				name: "1 MiB ASCII on both streams (2 MB limit)",
				limit: 2_000_000,
				stdout: "a".repeat(MiB),
				stderr: "b".repeat(MiB),
			},
		];

		for (const testCase of cases) {
			const db = await nodeSqliteDatabase.open();
			cleanups.push(() => db.close());
			await migrateComputeStore(db.driver);
			const limited = enforcingRowLimit(db.driver, testCase.limit);
			const store = createSqlComputeStore(limited.driver);
			const base = createStubBackend();
			const api = createComputeApi({
				backend: {
					...base,
					async exec(): Promise<ExecResult> {
						return { exitCode: 0, stdout: testCase.stdout, stderr: testCase.stderr, timedOut: false };
					},
				},
				store,
				now: () => NOW,
				authenticatePerson: async () => ({
					userId: "usr_tom",
					name: "Tom",
					email: "tom@example.test",
					superAdmin: true,
				}),
			});
			opened.push(api);
			const tom = createKantelClient({
				baseUrl: BASE_URL,
				token: "tok",
				fetch: async (input, init) =>
					(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
			});
			const box = await tom.createSandbox({ wait: true });
			const cmd = await tom.runCommand(box.id, { command: "noisy" });
			expect(cmd.state, testCase.name).toBe("exited");
			expect(cmd.exitCode, testCase.name).toBe(0);
			expect(cmd.truncated, testCase.name).toBe(true);
			expect(limited.maxBytesWritten(), testCase.name).toBeLessThanOrEqual(MAX_COMMAND_ROW_BYTES);
			const stored = await store.commands.get(cmd.id);
			expect(stored?.state, testCase.name).toBe("exited");
			expect(utf8.encode(JSON.stringify(stored)).byteLength, testCase.name).toBeLessThanOrEqual(testCase.limit);
		}
	});

	it("keeps a full 1 MiB single-stream ASCII command intact and stops rewriting progress once capped", async () => {
		const db = await nodeSqliteDatabase.open();
		cleanups.push(() => db.close());
		await migrateComputeStore(db.driver);
		const limited = enforcingRowLimit(db.driver, 2_000_000);
		const store = createSqlComputeStore(limited.driver);
		const base = createStubBackend();
		let clock = NOW;

		let pollOutput = "";
		let doneResult: ExecResult | CommandProgress | undefined;
		let releaseDetached!: () => void;
		const api = createComputeApi({
			backend: {
				...base,
				async exec(_sandboxId, opts) {
					if (opts.detached) {
						return new Promise<ExecResult>((resolve) => {
							releaseDetached = () => resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
							opts.signal?.addEventListener("abort", () =>
								resolve({ exitCode: 137, stdout: "", stderr: "", timedOut: false }),
							);
						});
					}
					return { exitCode: 0, stdout: "x".repeat(2 * MiB), stderr: "", timedOut: false };
				},
				async commandResult(): Promise<ExecResult | CommandProgress | undefined> {
					if (doneResult !== undefined) return doneResult;
					return { running: true, stdout: pollOutput, stderr: "", truncated: false };
				},
			},
			store,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		cleanups.push(() => {
			releaseDetached?.();
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const box = await tom.createSandbox({ wait: true });

		// Single-stream 1 MiB ASCII stays full 1 MiB.
		const single = await tom.runCommand(box.id, { command: "single" });
		expect(single.stdout.length).toBe(MAX_OUTPUT_BYTES);
		expect(single.truncated).toBe(true);

		// Detached command growing non-ASCII output via recordProgress.
		const detached = await tom.runCommand(box.id, { command: "stream", detached: true });
		pollOutput = "漢".repeat(400_000); // 1.2 MB UTF-8 -> exceeds 1 MiB per-stream byte cap
		limited.resetUpdates();
		const p1 = await tom.getCommand(box.id, detached.id);
		expect(p1.state).toBe("running");
		expect(p1.truncated).toBe(true);
		expect(limited.commandUpdates()).toBe(1);

		// Further growth beyond the cap must NOT rewrite the row again.
		pollOutput = "漢".repeat(800_000);
		const p2 = await tom.getCommand(box.id, detached.id);
		expect(p2.stdout.length).toBe(p1.stdout.length);
		expect(limited.commandUpdates()).toBe(1);
		releaseDetached?.();

		// When another gateway loses the command (`not_found` past LOST_COMMAND_MS), the lost-result note fits and ends it.
		const db2 = await nodeSqliteDatabase.open();
		cleanups.push(() => db2.close());
		await migrateComputeStore(db2.driver);
		const lim2 = enforcingRowLimit(db2.driver, 2_000_000);
		const store2 = createSqlComputeStore(lim2.driver);
		let lost = false;
		let releaseDetached2!: () => void;
		const api2 = createComputeApi({
			backend: {
				...createStubBackend(),
				async exec(_sandboxId, opts) {
					return new Promise<ExecResult>((resolve) => {
						releaseDetached2 = () => resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
						opts.signal?.addEventListener("abort", () =>
							resolve({ exitCode: 137, stdout: "", stderr: "", timedOut: false }),
						);
					});
				},
				async commandResult() {
					if (lost) throw new KantelError("not_found", "gone");
					return { running: true, stdout: "漢".repeat(500_000), stderr: "漢".repeat(500_000), truncated: true };
				},
			},
			store: store2,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		opened.push(api2);
		// A second gateway sharing `store2` (not following the command locally) polls progress and records the lost end.
		const api2Reader = createComputeApi({
			backend: {
				...createStubBackend(),
				async commandResult() {
					if (lost) throw new KantelError("not_found", "gone");
					return { running: true, stdout: "漢".repeat(500_000), stderr: "漢".repeat(500_000), truncated: true };
				},
			},
			store: store2,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		opened.push(api2Reader);
		const tom2 = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await api2.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const tom2Reader = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await api2Reader.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const box2 = await tom2.createSandbox({ wait: true });
		const det2 = await tom2.runCommand(box2.id, { command: "lost-after-full", detached: true });
		await tom2Reader.getCommand(box2.id, det2.id);
		clock += 120_000;
		lost = true;
		const ended = await tom2Reader.getCommand(box2.id, det2.id);
		releaseDetached2?.();
		expect(ended.state).toBe("exited");
		expect(ended.stderr).toContain("Kantel lost this command's result");
		expect(lim2.maxBytesWritten()).toBeLessThanOrEqual(2_000_000);
	});

	it("still records a command's end even if a store enforces a tighter limit than MAX_COMMAND_ROW_BYTES", async () => {
		const db = await nodeSqliteDatabase.open();
		cleanups.push(() => db.close());
		await migrateComputeStore(db.driver);
		// Tight 4 KB limit: normal fitted output would still trigger SQLITE_TOOBIG, exercising the fallback path.
		const limited = enforcingRowLimit(db.driver, 4_096);
		const store = createSqlComputeStore(limited.driver);
		const base = createStubBackend();
		const api = createComputeApi({
			backend: {
				...base,
				async exec(): Promise<ExecResult> {
					return { exitCode: 42, stdout: "z".repeat(20_000), stderr: "e".repeat(20_000), timedOut: false };
				},
			},
			store,
			now: () => NOW,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const box = await tom.createSandbox({ wait: true });
		const cmd = await tom.runCommand(box.id, { command: "tight" });
		expect(cmd.state).toBe("exited");
		expect(cmd.exitCode).toBe(42);
		expect(cmd.truncated).toBe(true);
		expect(cmd.stderr).toContain("exceeded the store's row size limit");
		expect((await store.commands.get(cmd.id))?.state).toBe("exited");
	});

	it("keeps stored command records backward- and forward-compatible", () => {
		const legacy: StoredCommand = {
			id: "cmd_old",
			sandboxId: "sbx_1",
			accountId: "acc_1",
			command: "echo hi",
			cwd: "/",
			state: "exited",
			exitCode: 0,
			stdout: "hi\n",
			stderr: "",
			truncated: false,
			startedAt: NOW,
			endedAt: NOW + 10,
			durationMs: 10,
		};
		const fitted = fitCommandRecord(legacy);
		// Exact same keys: old gateways read new records and new gateways read old records unchanged.
		expect(Object.keys(fitted).sort()).toEqual(Object.keys(legacy).sort());
		expect(fitted).toEqual(legacy);
	});

	it("reports accurate truncation and limit metadata from readCommandOutput for combined, escaped and omitted caps", async () => {
		const db = await nodeSqliteDatabase.open();
		cleanups.push(() => db.close());
		await migrateComputeStore(db.driver);
		const limited = enforcingRowLimit(db.driver, 2_000_000);
		const store = createSqlComputeStore(limited.driver);
		const base = createStubBackend();
		let nextResult: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
		const api = createComputeApi({
			backend: {
				...base,
				commandOutput: undefined,
				async exec(): Promise<ExecResult> {
					return nextResult;
				},
			},
			store,
			now: () => NOW,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const box = await tom.createSandbox({ wait: true });

		// 1. Both ASCII streams oversized -> combined budget trims each to ~900 KB; both must report truncated: true.
		nextResult = { exitCode: 0, stdout: "a".repeat(1_048_576), stderr: "b".repeat(1_048_576), timedOut: false };
		const both = await tom.runCommand(box.id, { command: "both-full" });
		const bothOut = await tom.readCommandOutput(box.id, both.id, { stream: "stdout", offset: 0, length: 64 });
		const bothErr = await tom.readCommandOutput(box.id, both.id, { stream: "stderr", offset: 0, length: 64 });
		expect(bothOut.truncated).toBe(true);
		expect(bothOut.limit).toBe(bothOut.size);
		expect(bothErr.truncated).toBe(true);
		expect(bothErr.limit).toBe(bothErr.size);

		// 2. JSON-escaped stdout capped well below 1 MiB raw UTF-8 + small uncut stderr.
		nextResult = { exitCode: 0, stdout: "\u001b".repeat(300_000), stderr: "tiny\n", timedOut: false };
		const esc = await tom.runCommand(box.id, { command: "esc-stdout" });
		const escOut = await tom.readCommandOutput(box.id, esc.id, { stream: "stdout", offset: 0, length: 64 });
		const escErr = await tom.readCommandOutput(box.id, esc.id, { stream: "stderr", offset: 0, length: 64 });
		expect(escOut.truncated).toBe(true);
		expect(escOut.limit).toBe(escOut.size);
		expect(escErr.truncated).toBe(false);
		expect(escErr.content).toBe("tiny\n");
	});

	it("preserves kill reasons through combined-budget fitting and keeps synthetic end diagnostics past consumed offsets", async () => {
		const db = await nodeSqliteDatabase.open();
		cleanups.push(() => db.close());
		await migrateComputeStore(db.driver);
		const limited = enforcingRowLimit(db.driver, 2_000_000);
		const store = createSqlComputeStore(limited.driver);
		let clock = NOW;
		let lost = false;
		const fullErr = "e".repeat(MAX_OUTPUT_BYTES);
		const halfOut = "o".repeat(900_000);
		const halfErr = "r".repeat(900_000);
		let progressMode: "full-err" | "both-900k" = "full-err";
		const releases: (() => void)[] = [];

		const backendFor = (): SandboxBackend => ({
			...createStubBackend(),
			commandOutput: undefined,
			async exec(_sandboxId, opts) {
				return new Promise<ExecResult>((resolve) => {
					releases.push(() => resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false }));
					opts.signal?.addEventListener("abort", () =>
						resolve({ exitCode: 137, stdout: "", stderr: "", timedOut: false }),
					);
				});
			},
			async commandResult() {
				if (lost) throw new KantelError("not_found", "gone");
				if (progressMode === "full-err") {
					return { running: true, stdout: "", stderr: fullErr, truncated: true };
				}
				return { running: true, stdout: halfOut, stderr: halfErr, truncated: true };
			},
		});

		const api = createComputeApi({
			backend: backendFor(),
			store,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		const readerApi = createComputeApi({
			backend: backendFor(),
			store,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		opened.push(api, readerApi);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await api.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});
		const reader = createKantelClient({
			baseUrl: BASE_URL,
			token: "tok",
			fetch: async (input, init) =>
				(await readerApi.fetch(new Request(input, init))) ?? new Response("Not found", { status: 404 }),
		});

		// Case 1: incremental reader consumes full 1 MiB stderr while running, then command loses its result ->
		// synthetic reason is appended past the consumed offset (not replacing it), so the next read receives it.
		const box = await tom.createSandbox({ type: "microvm", wait: true });
		const cmd = await tom.runCommand(box.id, { command: "tail-lost", detached: true });
		await reader.getCommand(box.id, cmd.id);
		const runningPart = await reader.readCommandOutput(box.id, cmd.id, {
			stream: "stderr",
			offset: MAX_OUTPUT_BYTES - 10,
			length: 64,
		});
		expect(runningPart.size).toBe(MAX_OUTPUT_BYTES);
		const consumedOffset = runningPart.offset + utf8.encode(runningPart.content).byteLength;
		expect(consumedOffset).toBe(MAX_OUTPUT_BYTES);

		clock += 120_000;
		lost = true;
		await reader.getCommand(box.id, cmd.id);
		const afterLost = await reader.readCommandOutput(box.id, cmd.id, {
			stream: "stderr",
			offset: consumedOffset,
			length: 4096,
		});
		expect(afterLost.ended).toBe(true);
		expect(afterLost.content).toContain("Kantel lost this command's result");
		expect(limited.maxBytesWritten()).toBeLessThanOrEqual(2_000_000);

		// Case 2: paused sandbox stopped with 900 KB already on both streams -> kill reason survives combined fitting.
		lost = false;
		progressMode = "both-900k";
		const cmd2 = await tom.runCommand(box.id, { command: "paused-kill", detached: true });
		await reader.getCommand(box.id, cmd2.id);
		await tom.stopSandbox(box.id, { keepMemory: true, wait: true });
		await tom.stopSandbox(box.id, { wait: true });
		const killed = await tom.getCommand(box.id, cmd2.id);
		expect(killed.state).toBe("killed");
		expect(killed.stderr).toContain("let go of the memory it was paused with");
		expect(limited.maxBytesWritten()).toBeLessThanOrEqual(2_000_000);
		for (const release of releases) release();
	});
});
