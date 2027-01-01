import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecResult } from "../src/backend.ts";
import { MAX_OUTPUT_CHARS, MAX_STORED_BYTES, storedPrefix, withinCaps } from "../src/commands/command-output.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { keptCommands } from "./whole.ts";

const MiB = 1024 * 1024;
/** A Durable Object's limit on a row: the smallest of the stores Kantel runs on. */
const ROW_LIMIT = 8_000_000;
const LOST = "Kantel lost this command's result";
const stored = (text: string) => new TextEncoder().encode(JSON.stringify(text)).byteLength - 2;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Two gateways over one store that refuses a row a Durable Object would, and a backend whose command says `says`. */
async function gateways() {
	const db = await nodeSqliteDatabase.open();
	cleanups.push(() => db.close());
	await migrateComputeStore(db.driver);
	let writes = 0;
	const driver: SqlDriver = {
		...db.driver,
		async query<Row extends SqlRow = SqlRow>(sql: string, params: readonly SqlValue[] = []): Promise<Row[]> {
			if (/^\s*UPDATE\b/i.test(sql) && params.includes("commands")) writes++;
			for (const param of params) {
				if (typeof param === "string" && Buffer.byteLength(param) > ROW_LIMIT) {
					throw new Error("string or blob too big: SQLITE_TOOBIG");
				}
			}
			return db.driver.query<Row>(sql, params);
		},
	};
	const store = createSqlComputeStore(driver);
	const says = {
		/** What a foreground command answers. */
		result: { exitCode: 0, stdout: "", stderr: "", timedOut: false } as ExecResult,
		/** What a detached one has written so far. */
		stdout: "",
		stderr: "",
		/** Its end, once it has one. */
		end: undefined as ExecResult | undefined,
		lost: false,
	};
	let clock = Date.UTC(2026, 11, 30, 12);
	const releases: (() => void)[] = [];
	const gateway = () => {
		const api: ComputeApi = createComputeApi({
			backend: {
				...createStubBackend(),
				exec: async (_sandboxId, options) =>
					options.detached !== true
						? says.result
						: new Promise<ExecResult>((resolve) => {
								const end = () => resolve({ exitCode: 137, stdout: "", stderr: "", timedOut: false });
								releases.push(end);
								options.signal?.addEventListener("abort", end);
							}),
				keptCommands: keptCommands({
					result: async () => {
						if (says.lost) throw new KantelError("not_found", "gone");
						if (says.end !== undefined) return says.end;
						return { running: true, stdout: says.stdout, stderr: says.stderr, truncated: false };
					},
				}),
			},
			store,
			now: () => clock,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.test", superAdmin: true }),
		});
		cleanups.push(() => api.close());
		return createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tok",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
	};
	// The second doesn't follow the first's commands, so it asks the backend for them.
	const [runner, reader] = [gateway(), gateway()];
	cleanups.push(() => {
		for (const release of releases) release();
	});
	const box = await runner.createSandbox({ type: "microvm", wait: true });
	return {
		store,
		says,
		box,
		runner,
		reader,
		writes: () => writes,
		detached: async () => (await runner.runCommand(box.id, { command: "noisy", detached: true })).id,
		later: () => {
			clock += 120_000;
		},
		/** The whole of what a stream has from `offset`, as an attach reads on. */
		from: async (id: string, stream: "stdout" | "stderr", offset: number) => {
			const read: Buffer[] = [];
			for (let at = offset; ; ) {
				const part = await reader.readCommandOutput(box.id, id, { stream, offset: at, encoding: "base64" });
				const bytes = Buffer.from(part.content, "base64");
				if (bytes.byteLength === 0) return { content: Buffer.concat(read).toString(), part };
				read.push(bytes);
				at += bytes.byteLength;
			}
		},
	};
}

describe("how much of a command's output its record keeps", () => {
	it("measures text as it is stored, and never cuts a character in half", () => {
		for (const text of [
			"plain ascii 123",
			'quotes " and \\ and \n\r\t\b\f',
			"\u0000\u0007\u001b[31mred\u001b[0m\u007f",
			"café naïve — 漢語日本語",
			"emoji 😀🚀🎉 end",
			"lone \ud800 high and \udfff low",
		]) {
			expect(storedPrefix(text, Number.POSITIVE_INFINITY), text).toEqual({ text, bytes: stored(text) });
			for (let max = 0; max <= stored(text); max++) {
				const cut = storedPrefix(text, max);
				expect(text.startsWith(cut.text)).toBe(true);
				expect(cut.bytes).toBe(stored(cut.text));
				expect(cut.bytes).toBeLessThanOrEqual(max);
				// As much as fits: the next character wouldn't have.
				const next = String.fromCodePoint(text.codePointAt(cut.text.length) ?? 0);
				if (cut.text !== text) expect(cut.bytes + stored(next)).toBeGreaterThan(max);
			}
		}
	});

	it("keeps the characters it always has, unless they would take too much of a row", () => {
		for (const character of ["x", "\n", "漢"]) {
			expect(withinCaps(character.repeat(MAX_OUTPUT_CHARS + 1))).toBe(character.repeat(MAX_OUTPUT_CHARS));
		}
		const escapes = withinCaps("\u001b".repeat(MAX_OUTPUT_CHARS));
		expect(stored(escapes)).toBeGreaterThan(MAX_STORED_BYTES - 6);
		expect(stored(escapes)).toBeLessThanOrEqual(MAX_STORED_BYTES);
	});

	it.each([
		["ANSI escapes", "\u001b"],
		["Chinese", "漢"],
		["emoji", "😀"],
		["plain text", "x"],
	])("records the end of a command that filled both streams with %s", async (_name, character) => {
		const { store, says, box, runner, from } = await gateways();
		says.result = { exitCode: 3, stdout: character.repeat(MiB), stderr: character.repeat(MiB + 1), timedOut: false };
		// A long command leaves its output's room as it was.
		const ran = await runner.runCommand(box.id, { command: `noisy # ${"x".repeat(100_000)}` });
		expect(ran).toMatchObject({ state: "exited", exitCode: 3, truncated: true });
		expect(await store.commands.get(ran.id)).toMatchObject({ state: "exited", exitCode: 3 });
		const { part } = await from(ran.id, "stderr", 0);
		expect(part).toMatchObject({ ended: true, truncated: true, limit: Math.min(part.size, MAX_OUTPUT_CHARS) });
	});

	it("says which of the two streams was cut", async () => {
		const { says, box, runner, reader } = await gateways();
		says.result = { exitCode: 0, stdout: "\u001b".repeat(MiB), stderr: "tiny\n", timedOut: false };
		const { id } = await runner.runCommand(box.id, { command: "noisy" });
		expect(await reader.readCommandOutput(box.id, id, { stream: "stdout" })).toMatchObject({ truncated: true });
		expect(await reader.readCommandOutput(box.id, id, { stream: "stderr" })).toMatchObject({
			truncated: false,
			content: "tiny\n",
		});
	});

	it.each([
		["escapes, past the size it is stored at", "\u001b".repeat(700_000)],
		["Chinese, past 1 MiB of UTF-8", "漢".repeat(400_000)],
	])("doesn't take a stream kept whole for cut when the other is: %s", async (_name, whole) => {
		const { store, says, box, reader, detached, later } = await gateways();
		const read = async (id: string) => {
			const of = (stream: "stdout" | "stderr") =>
				reader.readCommandOutput(box.id, id, { stream, length: 1, encoding: "base64" });
			return [(await of("stdout")).truncated, (await of("stderr")).truncated];
		};
		const id = await detached();
		await store.commands.update(id, (command) => ({ ...command, stderr: whole }));
		Object.assign(says, { stdout: "x".repeat(10), stderr: whole });
		expect(await reader.getCommand(box.id, id)).toMatchObject({ state: "running", truncated: false });
		says.stdout = "x".repeat(MiB + 1);
		expect(await reader.getCommand(box.id, id)).toMatchObject({ truncated: true, stderr: whole });
		expect(await read(id)).toEqual([true, false]);
		says.end = { exitCode: 0, stdout: says.stdout, stderr: whole, timedOut: false };
		later();
		expect(await reader.getCommand(box.id, id)).toMatchObject({ state: "exited", truncated: true, stderr: whole });
		expect(await read(id)).toEqual([true, false]);
	});

	it("says a stream is cut from the first reading past what is kept, though no more of it is kept", async () => {
		const { says, box, reader, detached, writes, later } = await gateways();
		const id = await detached();
		says.stdout = "x".repeat(MiB);
		expect((await reader.getCommand(box.id, id)).truncated).toBe(false);
		says.stdout = "x".repeat(MiB + 1);
		expect((await reader.getCommand(box.id, id)).truncated).toBe(true);
		const before = writes();
		says.stdout = "x".repeat(MiB + 2);
		await reader.getCommand(box.id, id);
		expect(writes()).toBe(before);
		says.lost = true;
		later();
		expect((await reader.getCommand(box.id, id)).state).toBe("exited");
		expect(await reader.readCommandOutput(box.id, id, { stream: "stdout", length: 1 })).toMatchObject({
			truncated: true,
		});
		expect(await reader.readCommandOutput(box.id, id, { stream: "stderr", length: 1 })).toMatchObject({
			truncated: false,
		});
	});

	it("keeps a stream cut though an earlier reading, from before it was, comes late", async () => {
		const { store, says, box, reader, detached, writes } = await gateways();
		const id = await detached();
		says.stdout = "x".repeat(MiB + 1);
		await reader.getCommand(box.id, id);
		says.stdout = "x".repeat(MiB);
		const before = writes();
		expect(await reader.getCommand(box.id, id)).toMatchObject({ truncated: true });
		expect(writes()).toBe(before);
		expect(await store.commands.get(id)).toMatchObject({ truncated: true, cut: { stdout: { cut: true } } });
	});

	it("writes nothing for readings no newer than what an older gateway recorded as cut", async () => {
		const { store, says, box, reader, detached, writes } = await gateways();
		const id = await detached();
		says.stdout = "x".repeat(MiB);
		await store.commands.update(id, (command) => ({ ...command, stdout: says.stdout, truncated: true }));
		await reader.getCommand(box.id, id);
		const before = writes();
		await reader.getCommand(box.id, id);
		expect(writes()).toBe(before);
		expect(await store.commands.get(id)).toMatchObject({ truncated: true });
	});

	it("writes nothing for a command that has said nothing yet", async () => {
		const { box, reader, detached, writes } = await gateways();
		const id = await detached();
		const before = writes();
		await reader.getCommand(box.id, id);
		expect(writes()).toBe(before);
	});

	it("tells a stream its backend cut by its length, though bytes of it that weren't UTF-8 were replaced", async () => {
		const { says, box, runner, reader } = await gateways();
		// 1 MiB of bytes, half of them replaced by three each.
		says.result = { exitCode: 0, stdout: "x\uFFFD".repeat(MiB / 2), stderr: "tiny", timedOut: false, truncated: true };
		const { id } = await runner.runCommand(box.id, { command: "noisy" });
		const read = (stream: "stdout" | "stderr") =>
			reader.readCommandOutput(box.id, id, { stream, length: 1, encoding: "base64" });
		expect(await read("stdout")).toMatchObject({ truncated: true });
		expect(await read("stderr")).toMatchObject({ truncated: false });
	});

	it("doesn't take a stream that is whole at the limit for cut when the other is", async () => {
		const { says, box, runner, reader } = await gateways();
		says.result = { exitCode: 0, stdout: "x".repeat(MiB), stderr: "\u001b".repeat(700_000), timedOut: false };
		const { id } = await runner.runCommand(box.id, { command: "noisy" });
		const read = (stream: "stdout" | "stderr") => reader.readCommandOutput(box.id, id, { stream, length: 1 });
		expect([(await read("stdout")).truncated, (await read("stderr")).truncated]).toEqual([false, true]);
	});

	it.each([
		["characters", "e".repeat(MiB)],
		["bytes", `${"漢".repeat(Math.floor(MiB / 3))}`],
	])("tells a stream an older gateway cut by its %s after this one had named the other", async (_name, stderr) => {
		const { store, says, box, reader, detached } = await gateways();
		const id = await detached();
		says.stdout = "x".repeat(MiB + 1);
		await reader.getCommand(box.id, id);
		await store.commands.update(id, (command) => ({ ...command, state: "exited", stderr }));
		const read = await reader.readCommandOutput(box.id, id, { stream: "stderr", length: 1, encoding: "base64" });
		expect(read).toMatchObject({ truncated: true });
	});

	it("writes nothing more of a running command's output once its cap is full", async () => {
		const { says, box, reader, detached, writes } = await gateways();
		const id = await detached();
		says.stdout = "\u001b".repeat(700_000);
		const before = writes();
		const full = await reader.getCommand(box.id, id);
		expect(full).toMatchObject({ state: "running", truncated: true });
		expect(writes()).toBe(before + 1);
		says.stdout = "\u001b".repeat(800_000);
		expect((await reader.getCommand(box.id, id)).stdout).toBe(full.stdout);
		expect(writes()).toBe(before + 1);
	});

	it("puts why a command ended after all a reader has seen, though the other stream filled up since", async () => {
		const { says, box, reader, detached, later, from } = await gateways();
		const id = await detached();
		says.stderr = "e".repeat(MiB);
		await reader.getCommand(box.id, id);
		const seen = (await from(id, "stderr", 0)).content.length;
		expect(seen).toBe(MiB);

		says.stdout = "o".repeat(MiB);
		await reader.getCommand(box.id, id);
		says.lost = true;
		later();
		expect((await reader.getCommand(box.id, id)).state).toBe("exited");
		const rest = await from(id, "stderr", seen);
		expect(rest.content).toContain(LOST);
		expect(rest.part.ended).toBe(true);
		expect((await from(id, "stdout", 0)).content).toBe(says.stdout);
	});

	it.each([
		["the same", "", false],
		["longer", "\u001b", true],
		["lost", undefined, false],
	])("keeps all an older gateway recorded past the caps, when the command's end is %s", async (_name, more, cut) => {
		const older = "\u001b".repeat(700_000);
		const { store, says, box, reader, detached, later, from } = await gateways();
		const id = await detached();
		await store.commands.update(id, (command) => ({ ...command, stderr: older }));
		if (more === undefined) says.lost = true;
		else says.end = { exitCode: 0, stdout: "", stderr: `${older}${more}`, timedOut: false };
		later();
		const command = await reader.getCommand(box.id, id);
		expect(command).toMatchObject({ state: "exited", truncated: cut });
		expect(command.stderr.startsWith(older)).toBe(true);
		if (more === undefined) expect((await from(id, "stderr", older.length)).content).toContain(LOST);
		else expect(command.stderr).toBe(older);
	});

	it("says why a command was killed after a full stream", async () => {
		const { says, box, runner, reader, detached } = await gateways();
		const id = await detached();
		says.stderr = "e".repeat(MiB);
		await reader.getCommand(box.id, id);
		await runner.stopSandbox(box.id, { keepMemory: true, wait: true });
		await runner.stopSandbox(box.id, { wait: true });
		const killed = await runner.getCommand(box.id, id);
		expect(killed.state).toBe("killed");
		expect(killed.stderr.startsWith(says.stderr)).toBe(true);
		expect(killed.stderr).toContain("let go of the memory it was paused with");
	});
});
