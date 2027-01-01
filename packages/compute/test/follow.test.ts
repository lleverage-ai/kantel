// Held follows of commands (`followCommand`), through the compute API over a backend whose commands the test writes to and
// ends, with a fake clock: what wakes a held call, what it carries, and what it asks of the sandbox's host while held.
import type { computeSchema } from "@kantel/api";
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BackendKeptCommands, DetachedWaitEnded, type ExecResult, type SandboxBackend } from "../src/backend.ts";
import { FOLLOWS_PER_SANDBOX } from "../src/follow.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import type { RequestTiming } from "../src/timing.ts";
import { keptCommands } from "./whole.ts";

const BASE_URL = "https://kantel.test/v1";
const TOM = { userId: "usr_tom", name: "Tom", email: "tom@example.test" };

interface Process {
	stdout: string;
	stderr: string;
	ended?: ExecResult;
	readonly waiting: Set<() => void>;
	/** Told how much output there is, on a held call of a host that says. */
	readonly told: Set<() => void>;
}

/**
 * A host's commands: each held `keptCommands.result` answers at its command's end, as every host deployed does, and with
 * `tells` says meanwhile how much output there is, as a current one does.
 */
function machine(how: { readonly ranges?: boolean; readonly tells?: boolean } = {}) {
	const processes = new Map<string, Process>();
	const claims = new Map<string, (sizes: { stdout: number; stderr: number }) => void>();
	const looks = { status: 0, held: 0, ranges: [] as { stream: string; offset: number }[] };
	/** Set: a held call is answered at once, as one that comes as its command starts is by a host from before. */
	const brief = { now: false, says: false };
	/** Set: its host is out of reach. */
	const away = { now: false };
	/** Set: its host is connected and answers nothing. `waiting` is how many calls still wait for it. */
	const stalled = { now: false, waiting: 0 };
	const reach = async (signal?: AbortSignal) => {
		if (away.now) throw new KantelError("unavailable", "The host isn't connected");
		if (!stalled.now) return;
		stalled.waiting++;
		await new Promise<void>((_resolve, reject) => {
			signal?.addEventListener("abort", () => {
				stalled.waiting--;
				reject(new KantelError("unavailable", "The call was aborted"));
			});
		});
	};
	const get = (id: string) => {
		const found = processes.get(id);
		if (found === undefined) throw new KantelError("not_found", "no such command");
		return found;
	};
	const status = (process: Process) =>
		process.ended ?? { running: true as const, stdout: process.stdout, stderr: process.stderr };
	const ended = (process: Process, waitMs: number, signal?: AbortSignal) =>
		new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				process.waiting.delete(done);
				resolve();
			};
			const timer = setTimeout(done, waitMs);
			process.waiting.add(done);
			signal?.addEventListener("abort", done, { once: true });
		});
	const backend: SandboxBackend = {
		...createStubBackend(),
		async exec(_id, request) {
			const process: Process = { stdout: "", stderr: "", waiting: new Set(), told: new Set() };
			processes.set(request.commandId as string, process);
			while (process.ended === undefined) {
				await ended(process, 1_000_000, request.signal);
				if (request.signal?.aborted) throw new DetachedWaitEnded();
			}
			return process.ended;
		},
		keptCommands: keptCommands({
			async result(_id, commandId, held) {
				// The wait the followers share outlives their calls, however they end.
				if (stalled.now && held?.waitMs !== undefined) return new Promise(() => undefined);
				await reach(held?.signal);
				const process = get(commandId);
				if (held?.waitMs === undefined) looks.status++;
				else {
					looks.held++;
					if (brief.now) {
						if (brief.says) held.onOutput?.({ stdout: process.stdout.length, stderr: 0 });
						return status(process);
					}
					const say = () =>
						held.onOutput?.({
							stdout: new TextEncoder().encode(process.stdout).byteLength,
							stderr: new TextEncoder().encode(process.stderr).byteLength,
						});
					if (held.onOutput !== undefined) claims.set(commandId, held.onOutput);
					if (how.tells === true && process.ended === undefined) {
						say();
						process.told.add(say);
					}
					if (process.ended === undefined) await ended(process, held.waitMs, held.signal);
					process.told.delete(say);
				}
				return status(process);
			},
			...(how.ranges === true
				? {
						async output(_id, commandId, stream, range, signal) {
							await reach(signal);
							const process = get(commandId);
							looks.ranges.push({ stream, offset: range.offset });
							const kept = new TextEncoder().encode(process[stream]);
							const offset = Math.min(range.offset, kept.byteLength);
							return {
								bytes: kept.subarray(offset, offset + range.length),
								offset,
								size: kept.byteLength,
								ended: process.ended !== undefined,
								truncated: false,
								limit: 64 * 1024 * 1024,
							};
						},
					}
				: {}),
		}),
		async killCommand(_id, commandId) {
			end(commandId, { exitCode: 137 });
		},
	};
	function end(id: string, how: { readonly exitCode?: number } = {}) {
		const process = get(id);
		process.ended ??= { exitCode: how.exitCode ?? 0, stdout: process.stdout, stderr: process.stderr, timedOut: false };
		for (const wake of [...process.waiting]) wake();
	}
	const write = (id: string, text: string, stream: "stdout" | "stderr" = "stdout") => {
		get(id)[stream] += text;
		for (const say of [...get(id).told]) say();
	};
	/** Its host no longer knows the command, as after a restart. */
	const forget = (id: string) => processes.delete(id);
	/** Its host says a stream has `bytes`, whatever it has. */
	const claim = (id: string, bytes: number) => claims.get(id)?.({ stdout: bytes, stderr: 0 });
	return { backend, processes, looks, brief, away, stalled, end, write, forget, claim };
}

const opened: ComputeApi[] = [];
beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(async () => {
	await Promise.all(opened.splice(0).map((api) => api.close()));
	vi.useRealTimers();
});

function gateway(backend: SandboxBackend, store: ComputeStore = createMemoryStore()) {
	/** Tom's sign-in, until it is ended; `stuck`, asking whether it is gets no answer, and `slowMs`, gets one so late. */
	const session = { live: true, stuck: false, slowMs: 0, asked: 0 };
	const api = createComputeApi({
		backend,
		store,
		authenticatePerson: async () => ({ ...TOM, session: "tom's" }),
		sessionLive: async () => {
			session.asked++;
			if (session.stuck) return new Promise<never>(() => undefined);
			if (session.slowMs > 0) await new Promise((resolve) => setTimeout(resolve, session.slowMs));
			return session.live;
		},
	});
	opened.push(api);
	const clientFor = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
	return { api, store, client: clientFor("tom"), clientFor, session };
}

/** A gateway with a sandbox and a detached command running in it. */
async function running(
	host: ReturnType<typeof machine>,
	type: "isolate" | "microvm" = "microvm",
	store?: ComputeStore,
) {
	const made = gateway(host.backend, store);
	const sandbox = await made.client.createSandbox({ type, wait: true });
	const command = await made.client.runCommand(sandbox.id, { command: "./build", detached: true });
	await vi.advanceTimersByTimeAsync(0);
	const follow = (query: object = { stdoutOffset: 0, stderrOffset: 0 }, client = made.client, signal?: AbortSignal) => {
		const from = Date.now();
		const answer = client.followCommand(sandbox.id, command.id, query, { signal });
		const settled = answer.then(
			(followed) => ({ followed, ms: Date.now() - from }),
			(error: unknown) => ({ error, ms: Date.now() - from }),
		);
		return settled as Promise<{ followed: Awaited<typeof answer>; error?: unknown; ms: number }>;
	};
	return { ...made, sandbox, id: command.id, follow };
}

const text = (part: computeSchema.CommandOutput | undefined) => (part === undefined ? undefined : atob(part.content));

describe("following a command", () => {
	it("holds until the command ends, and answers then with the output its follower hasn't had", async () => {
		const host = machine({ ranges: true });
		const { id, follow } = await running(host);
		host.write(id, "one\n");
		const first = follow();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(text((await first).followed.stdout)).toBe("one\n");
		expect((await first).followed.stderr).toBeUndefined();
		const held = follow({ stdoutOffset: 4, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(100);
		host.write(id, "two\n");
		host.write(id, "warned\n", "stderr");
		host.end(id, { exitCode: 3 });
		await vi.advanceTimersByTimeAsync(0);
		const { followed, ms } = await held;
		expect(ms).toBe(100);
		expect(followed.command).toMatchObject({ id, state: "exited", exitCode: 3 });
		expect(followed.command).not.toHaveProperty("stdout");
		expect(followed.stdout).toMatchObject({ content: btoa("two\n"), offset: 4, size: 8, ended: true });
		expect(text(followed.stderr)).toBe("warned\n");
	});

	it("shows output within about a second while it comes, and asks less of a quiet command's host", async () => {
		const host = machine();
		const { id, follow, client } = await running(host);
		let offset = 0;
		for (let line = 0; line < 20; line++) {
			await vi.advanceTimersByTimeAsync(700);
			host.write(id, "line\n");
			const held = follow({ stdoutOffset: offset, stderrOffset: 0 });
			await vi.advanceTimersByTimeAsync(1_000);
			const { followed, ms } = await held;
			expect(ms).toBeLessThanOrEqual(1_000);
			offset += text(followed.stdout)?.length ?? 0;
		}
		expect(offset).toBe(100);

		// Quiet for a minute, followed by calls each made as soon as the last is answered.
		await vi.advanceTimersByTimeAsync(10_000);
		host.looks.status = 0;
		let calls = 0;
		const until = Date.now() + 60_000;
		while (Date.now() < until) {
			calls++;
			const held = follow({ stdoutOffset: offset, stderrOffset: 0 });
			await vi.advanceTimersByTimeAsync(20_000);
			const { followed, ms } = await held;
			expect(ms).toBe(20_000);
			expect(followed).toMatchObject({ command: { state: "running" } });
			expect(followed.stdout).toBeUndefined();
		}
		expect(calls).toBe(3);
		expect(host.looks.status).toBeLessThanOrEqual(35);
		// Its output is in its record too, for whoever reads that.
		expect((await client.getCommand((await client.listSandboxes({})).items[0]?.id as string, id)).stdout).toHaveLength(
			100,
		);
	});

	it("reads large output by range, from where its follower has it", async () => {
		const host = machine({ ranges: true });
		const { id, follow } = await running(host);
		const large = "x".repeat(100_000);
		host.write(id, large);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(text((await follow()).followed.stdout)).toBe(large);
		host.looks.status = 0;
		const held = follow({ stdoutOffset: large.length, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(600);
		host.write(id, "more\n");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(text((await held).followed.stdout)).toBe("more\n");
		expect(host.looks.status).toBe(0);
		expect(new Set(host.looks.ranges.filter((read) => read.stream === "stdout").map((read) => read.offset))).toEqual(
			new Set([large.length]),
		);
	});

	it("shows output as its host says there is more, and hardly asks a quiet command's host", async () => {
		const host = machine({ ranges: true, tells: true });
		const { id, follow, client, sandbox } = await running(host);
		let offset = 0;
		// Past what is read whole, and past the end of a wait or two of the host's.
		for (let line = 0; line < 60; line++) {
			const held = follow({ stdoutOffset: offset, stderrOffset: 0 });
			await vi.advanceTimersByTimeAsync(1_100);
			host.write(id, "x".repeat(1_000));
			const from = Date.now();
			await vi.advanceTimersByTimeAsync(0);
			const { followed, ms } = await held;
			expect(ms).toBe(1_100);
			expect(Date.now()).toBe(from);
			offset += text(followed.stdout)?.length ?? 0;
			expect(offset).toBe((line + 1) * 1_000);
		}

		// The last of it is put in its record within the usual time, though nothing more is said.
		void follow({ stdoutOffset: offset, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(18_000);
		const { status, ranges } = host.looks;
		expect((await client.getCommand(sandbox.id, id)).stdout).toHaveLength(offset);
		expect(host.looks.status - status).toBeLessThanOrEqual(1);
		expect(ranges.length).toBeGreaterThan(0);

		// Quiet for three minutes, followed throughout: only the shared wait and a rare look.
		await vi.advanceTimersByTimeAsync(5_000);
		host.looks.status = host.looks.held = ranges.length = 0;
		for (let call = 0; call < 9; call++) {
			const held = follow({ stdoutOffset: offset, stderrOffset: 0 });
			await vi.advanceTimersByTimeAsync(20_000);
			expect((await held).followed.stdout).toBeUndefined();
		}
		expect(host.looks.held).toBeLessThanOrEqual(7);
		expect(host.looks.status + ranges.length / 2).toBeLessThanOrEqual(7);
		// Its end is still told at once.
		const last = follow({ stdoutOffset: offset, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(700);
		host.end(id);
		await vi.advanceTimersByTimeAsync(0);
		expect(await last).toMatchObject({ ms: 700, followed: { command: { state: "exited" } } });
	});

	it("asks a host again whose first answer came too soon to say anything", async () => {
		const host = machine({ tells: true });
		const { id, follow } = await running(host);
		host.brief.now = true;
		const first = follow({ stdoutOffset: 0 });
		await vi.advanceTimersByTimeAsync(1_000);
		host.brief.now = false;
		await vi.advanceTimersByTimeAsync(19_000);
		await first;
		host.looks.status = 0;
		const held = follow({ stdoutOffset: 0 });
		await vi.advanceTimersByTimeAsync(9_000);
		expect(host.looks.status).toBeLessThanOrEqual(1);
		host.write(id, "one\n");
		await vi.advanceTimersByTimeAsync(0);
		expect(await held).toMatchObject({ ms: 9_000 });
	});

	it("looks for itself while no wait of its host's is out to say anything", async () => {
		const host = machine({ tells: true });
		const { id, follow } = await running(host);
		host.write(id, "one\n");
		Object.assign(host.brief, { now: true, says: true });
		const first = follow({ stdoutOffset: 0 });
		await vi.advanceTimersByTimeAsync(300);
		expect(text((await first).followed.stdout)).toBe("one\n");
		const held = follow({ stdoutOffset: 4 });
		await vi.advanceTimersByTimeAsync(100);
		host.write(id, "two\n");
		await vi.advanceTimersByTimeAsync(6_000);
		expect((await held).ms).toBeLessThanOrEqual(1_100);
	});

	it("looks at the usual pace once its host's word doesn't reach it, and isn't hurried by a host that says too much", async () => {
		const host = machine({ ranges: true, tells: true });
		const { id, follow } = await running(host);
		host.write(id, "one\n");
		const first = follow();
		await vi.advanceTimersByTimeAsync(300);
		expect(text((await first).followed.stdout)).toBe("one\n");
		// A host that says there is more than it gives: looked at no more often than a quiet one that says nothing.
		const process = host.processes.get(id);
		host.looks.status = 0;
		const held = follow({ stdoutOffset: 4, stderrOffset: 0 });
		host.claim(id, 1_000_000);
		await vi.advanceTimersByTimeAsync(20_000);
		expect((await held).followed.stdout).toBeUndefined();
		expect(host.looks.status + host.looks.ranges.length / 2).toBeLessThanOrEqual(13);
		// Its link goes: the wait fails, and what it writes is found by looking, once it is back.
		host.away.now = true;
		for (const wake of [...(process?.waiting ?? [])]) wake();
		const after = follow({ stdoutOffset: 4, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(2_000);
		host.write(id, "two\n");
		host.away.now = false;
		await vi.advanceTimersByTimeAsync(5_000);
		expect(text((await after).followed.stdout)).toBe("two\n");
	});

	it("with no offsets waits for the end alone, asking its host nothing", async () => {
		const host = machine();
		const { id, follow } = await running(host);
		const held = follow({});
		await vi.advanceTimersByTimeAsync(3_000);
		host.write(id, "noise\n");
		await vi.advanceTimersByTimeAsync(9_000);
		expect(host.looks).toMatchObject({ status: 0, held: 0 });
		host.end(id);
		await vi.advanceTimersByTimeAsync(0);
		const { followed, ms } = await held;
		expect(ms).toBe(12_000);
		expect(followed).toEqual({ command: expect.objectContaining({ state: "exited" }) });
	});

	it("sees a command another gateway follows: its output, its end at once, and a kill made there", async () => {
		const host = machine();
		const { id, follow, store } = await running(host);
		const second = gateway(host.backend, store).client;
		host.write(id, "here\n");
		const shown = follow({ stdoutOffset: 0, stderrOffset: 0 }, second);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(text((await shown).followed.stdout)).toBe("here\n");
		// Many calls, one wait held by its host.
		const held = [follow({}, second), follow({ stdoutOffset: 5 }, second), follow({}, second)];
		await vi.advanceTimersByTimeAsync(8_300);
		expect(host.looks.held).toBe(1);
		host.end(id);
		await vi.advanceTimersByTimeAsync(0);
		for (const { followed, ms } of await Promise.all(held)) {
			expect(followed.command.state).toBe("exited");
			expect(ms).toBe(8_300);
		}

		const other = await running(host);
		const third = gateway(host.backend, other.store).client;
		// The kill reaches the record, and not its host.
		const killing = other.follow({}, third);
		await vi.advanceTimersByTimeAsync(1_000);
		host.away.now = true;
		await other.client.killCommand(other.sandbox.id, other.id);
		await vi.advanceTimersByTimeAsync(5_000);
		const killed = await killing;
		expect(killed.followed.command.state).toBe("killed");
		expect(killed.ms).toBeLessThanOrEqual(5_000);
	});

	it("holds on while the host is out of reach, asking it seldom, and shows its output once it is back", async () => {
		const host = machine();
		const { id, follow } = await running(host);
		host.write(id, "a\n");
		await vi.advanceTimersByTimeAsync(1_000);
		await follow();
		host.away.now = true;
		const held = follow({ stdoutOffset: 2, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(12_000);
		host.write(id, "b\n");
		host.away.now = false;
		await vi.advanceTimersByTimeAsync(5_000);
		const { followed, ms } = await held;
		expect(text(followed.stdout)).toBe("b\n");
		expect(ms).toBeGreaterThan(12_000);
	});

	it.each([{ ranges: false }, { ranges: true }])(
		"tells one that waits for nothing of a stream with nothing new from one that couldn't be read, by range: $ranges",
		async ({ ranges }) => {
			const host = machine({ ranges });
			const { id, follow } = await running(host);
			const written = ranges ? "x".repeat(100_000) : "a\n";
			host.write(id, written);
			await vi.advanceTimersByTimeAsync(1_000);
			const all = { stdoutOffset: 0, stderrOffset: 0, waitMs: 0 };
			const first = (await follow(all)).followed;
			expect(text(first.stdout)).toBe(written);
			expect(first.stderr).toMatchObject({ content: "", offset: 0, size: 0 });
			const none = (await follow({ ...all, stdoutOffset: written.length })).followed;
			expect(none.stdout).toMatchObject({ content: "", offset: written.length, size: written.length });
			host.away.now = true;
			const unread = (await follow(all)).followed;
			expect([unread.stdout, unread.stderr]).toEqual([undefined, undefined]);
		},
	);

	it("ends when its sandbox is stopped", async () => {
		const host = machine();
		const { sandbox, follow, client } = await running(host);
		const held = follow({});
		await vi.advanceTimersByTimeAsync(1_000);
		const stopping = client.stopSandbox(sandbox.id, { wait: true });
		await vi.advanceTimersByTimeAsync(100);
		await stopping;
		expect((await held).followed.command.state).toBe("killed");
		expect((await held).ms).toBeLessThanOrEqual(1_100);
	});

	it("refuses more than a sandbox's share, and lets a call go when its client does, or the gateway closes", async () => {
		const host = machine();
		const { api, follow } = await running(host);
		const clients = Array.from({ length: FOLLOWS_PER_SANDBOX }, () => new AbortController());
		const held = clients.map((client) => follow({}, undefined, client.signal));
		await vi.advanceTimersByTimeAsync(10);
		const { error } = await follow({});
		expect(error).toBeInstanceOf(KantelApiError);
		expect(error).toMatchObject({ status: 429, code: "exhausted" });
		clients[0]?.abort();
		await vi.advanceTimersByTimeAsync(10);
		const next = follow({});
		await vi.advanceTimersByTimeAsync(10);
		await api.close();
		const { followed, ms } = await next;
		expect(followed.command.state).toBe("running");
		expect(ms).toBeLessThanOrEqual(10);
		await Promise.all(held);
	});

	it("ends a held call whose caller may no longer see the sandbox", async () => {
		const host = machine();
		const { sandbox, store, follow } = await running(host);
		const held = follow({});
		await vi.advanceTimersByTimeAsync(1_000);
		await store.sandboxes.update(sandbox.id, (current) => ({
			...current,
			accountId: "acc_other",
			ownerUserId: "usr_x",
		}));
		await vi.advanceTimersByTimeAsync(5_000);
		expect((await held).error).toMatchObject({ status: 404 });
	});

	it.each([
		["its key is revoked", 401],
		["its key runs out", 401],
		["its key loses the scope", 403],
		["its key is held to other sandboxes", 404],
		["its token is revoked", 401],
		["its sign-in ends", 401],
	])("tells a caller nothing more once %s", async (what, status) => {
		const host = machine();
		const { id, store, follow, client, clientFor, session } = await running(host);
		const key = await client.createApiKey({ name: "ci", scopes: ["exec", "sandboxes:read"] });
		const token = await client.createPersonalToken({ name: "laptop" });
		const caller = what.startsWith("its key")
			? clientFor(key.secret)
			: what.startsWith("its token")
				? clientFor(token.secret)
				: client;
		// One whose credentials stay as they are is told, whichever kind they are.
		host.write(id, "early\n");
		const before = follow({ stdoutOffset: 0 }, caller);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(text((await before).followed.stdout)).toBe("early\n");
		const held = follow({ stdoutOffset: 6 }, caller);
		await vi.advanceTimersByTimeAsync(1_000);
		const [stored] = await store.apiKeys.list({});
		const change = (fields: object) =>
			store.apiKeys.update(stored?.id as string, (current) => ({ ...current, ...fields }));
		if (what === "its key is revoked") await change({ revokedAt: Date.now() });
		else if (what === "its key runs out") await change({ expiresAt: Date.now() });
		else if (what === "its key loses the scope") await change({ scopes: ["sandboxes:read"] });
		else if (what === "its key is held to other sandboxes") await change({ sandboxIds: ["sbx_other"] });
		else if (what === "its token is revoked") {
			const [kept] = await store.personalTokens.list({});
			await store.personalTokens.update(kept?.id as string, (current) => ({ ...current, revokedAt: Date.now() }));
		} else session.live = false;
		await vi.advanceTimersByTimeAsync(4_500);
		host.write(id, "late\n");
		await vi.advanceTimersByTimeAsync(2_000);
		expect((await held).error).toMatchObject({ status });
	});

	it.each(["output", "the command's end"] as const)(
		"holds back %s that came after its caller's key was revoked, however soon after",
		async (what) => {
			const host = machine();
			const { id, store, follow, client, clientFor } = await running(host);
			const key = await client.createApiKey({ name: "ci", scopes: ["exec", "sandboxes:read"] });
			const held = follow({ stdoutOffset: 0 }, clientFor(key.secret));
			// Held once its host has been looked at for it: signing in takes real time, whatever the fake clock says.
			const askedAt = Date.now();
			while (host.looks.status === 0) await vi.advanceTimersByTimeAsync(10);
			const heldAfter = Date.now() - askedAt;
			const [stored] = await store.apiKeys.list({});
			await store.apiKeys.update(stored?.id as string, (current) => ({ ...current, revokedAt: Date.now() }));
			host.write(id, "late\n");
			if (what === "the command's end") host.end(id);
			await vi.advanceTimersByTimeAsync(2_000);
			const { error, ms } = await held;
			expect(error).toMatchObject({ status: 401 });
			// Not for the check made now and then, which is due 5 s after it was held.
			expect(ms - heldAfter).toBeLessThan(5_000);
		},
	);

	it("says how long its request was held, which isn't slowness", async () => {
		const host = machine();
		const { store, id, sandbox } = await running(host);
		const timings: RequestTiming[] = [];
		const api = createComputeApi({
			backend: host.backend,
			store,
			authenticatePerson: async () => TOM,
			onRequest: (timing) => timings.push(timing),
		});
		opened.push(api);
		const path = `/sandboxes/${sandbox.id}/commands/${id}/follow?waitMs=20000`;
		const answer = api.fetch(new Request(`${BASE_URL}${path}`, { headers: { authorization: "Bearer tom" } }));
		await vi.advanceTimersByTimeAsync(25_000);
		expect((await answer)?.status).toBe(200);
		const [timing] = timings;
		expect(timing?.heldMs).toBeGreaterThan(15_000);
		expect((timing?.handlerMs ?? 0) - (timing?.heldMs ?? 0)).toBeLessThan(5_000);
	});

	it("ends one its host no longer knows, for a follower that asked for no output", async () => {
		const host = machine();
		const { id, follow, store } = await running(host);
		const second = gateway(host.backend, store).client;
		host.forget(id);
		// Not known, soon after its start: perhaps not started yet.
		const early = follow({ waitMs: 20_000 }, second);
		await vi.advanceTimersByTimeAsync(20_000);
		expect((await early).followed.command.state).toBe("running");
		await vi.advanceTimersByTimeAsync(35_000);
		const held = follow({ waitMs: 20_000 }, second);
		await vi.advanceTimersByTimeAsync(20_000);
		expect((await held).followed.command).toMatchObject({ state: "exited", exitCode: 1 });
		expect((await store.commands.get(id))?.stderr).toContain("no longer knows it");
	});

	it.each([true, false])(
		"lasts no longer than it may while its host answers nothing (by range: %s)",
		async (ranges) => {
			const host = machine({ ranges });
			const { api, id, follow } = await running(host);
			// More than is read whole, so the next looks are by range where they can be.
			host.write(id, "x".repeat(100_000));
			await vi.advanceTimersByTimeAsync(1_000);
			await follow();
			host.stalled.now = true;
			const past = { stdoutOffset: 100_000, stderrOffset: 0 };
			const all = Array.from({ length: FOLLOWS_PER_SANDBOX }, () => follow({ ...past, waitMs: 8_000 }));
			// A second past its time, for the look it was at.
			await vi.advanceTimersByTimeAsync(9_000);
			for (const { followed, ms } of await Promise.all(all)) {
				expect(followed).toEqual({ command: expect.objectContaining({ state: "running" }) });
				expect(ms).toBeGreaterThanOrEqual(8_000);
				expect(ms).toBeLessThanOrEqual(9_000);
			}
			// Their share is free again, and the host's calls were given up on with them.
			expect(host.stalled.waiting).toBe(0);
			const short = follow({ ...past, waitMs: 1_000 });
			await vi.advanceTimersByTimeAsync(2_000);
			expect((await short).ms).toBeLessThanOrEqual(2_000);
			const once = follow({ ...past, waitMs: 0 });
			await vi.advanceTimersByTimeAsync(5_000);
			expect((await once).followed.command.state).toBe("running");
			const client = new AbortController();
			const gone = follow({ ...past, waitMs: 20_000 }, undefined, client.signal);
			await vi.advanceTimersByTimeAsync(3_000);
			client.abort();
			await vi.advanceTimersByTimeAsync(0);
			expect((await gone).ms).toBe(3_000);
			const last = follow({ ...past, waitMs: 20_000 });
			await vi.advanceTimersByTimeAsync(3_000);
			await api.close();
			expect((await last).ms).toBe(3_000);
		},
	);

	it("lasts no longer than it may while its caller's access can't be read", async () => {
		const host = machine();
		const { session, follow } = await running(host);
		const held = Array.from({ length: FOLLOWS_PER_SANDBOX }, () => follow({ waitMs: 8_000 }));
		await vi.advanceTimersByTimeAsync(1_000);
		session.stuck = true;
		await vi.advanceTimersByTimeAsync(8_000);
		for (const { followed, ms } of await Promise.all(held)) {
			expect(followed).toEqual({ command: expect.objectContaining({ state: "running" }) });
			expect(ms).toBe(9_000);
		}
		// Their share is free again.
		session.stuck = false;
		const next = follow({ waitMs: 1_000 });
		await vi.advanceTimersByTimeAsync(1_000);
		expect((await next).error).toBeUndefined();
	});

	it("tells what it found as its time ran out, though its caller's access takes a while to read", async () => {
		const host = machine();
		const { id, session, follow } = await running(host);
		host.write(id, "one\n");
		const first = follow({ stdoutOffset: 0 });
		await vi.advanceTimersByTimeAsync(200);
		await first;
		// Looked at again a second after that found some.
		session.slowMs = 900;
		host.write(id, "here\n");
		const held = follow({ stdoutOffset: 4, waitMs: 1_500 });
		await vi.advanceTimersByTimeAsync(3_000);
		const { followed, ms } = await held;
		expect(text(followed.stdout)).toBe("here\n");
		expect(ms).toBeGreaterThan(1_500);
		expect(ms).toBeLessThanOrEqual(2_500);
		// And tells nothing of it to one whose sign-in ended meanwhile.
		host.write(id, "more\n");
		session.asked = 0;
		const refused = follow({ stdoutOffset: 9, waitMs: 1_500 });
		while (session.asked === 0) await vi.advanceTimersByTimeAsync(10);
		session.live = false;
		await vi.advanceTimersByTimeAsync(2_000);
		expect((await refused).error).toMatchObject({ status: 401 });
	});

	it("reads its caller's access once more for what it tells, and not at all to say there is nothing", async () => {
		const host = machine();
		const { id, session, follow } = await running(host);
		// Every 5 s it is held, and no more as its time runs out.
		const quiet = follow({});
		await vi.advanceTimersByTimeAsync(20_000);
		expect((await quiet).followed.command.state).toBe("running");
		expect(session.asked).toBe(3);
		session.asked = 0;
		const held = follow({ stdoutOffset: 0 });
		await vi.advanceTimersByTimeAsync(1_000);
		host.write(id, "done\n");
		host.end(id);
		await vi.advanceTimersByTimeAsync(0);
		expect(text((await held).followed.stdout)).toBe("done\n");
		expect(session.asked).toBe(1);
	});

	it("tells one who has left the sandbox's account nothing more, as if there were no such sandbox", async () => {
		const host = machine();
		const { id, sandbox, store, follow } = await running(host);
		const held = follow({ stdoutOffset: 0 });
		await vi.advanceTimersByTimeAsync(1_000);
		const [member] = await store.members.list({ accountId: sandbox.accountId });
		await store.members.delete(member?.id as string);
		await vi.advanceTimersByTimeAsync(4_500);
		host.write(id, "late\n");
		await vi.advanceTimersByTimeAsync(2_000);
		expect((await held).error).toMatchObject({ status: 404 });
	});

	it("checks a held call with three small reads, and never reads the command's output for it", async () => {
		const db = await nodeSqliteDatabase.open();
		await migrateComputeStore(db.driver);
		const reads: string[] = [];
		const driver: SqlDriver = {
			...db.driver,
			async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
				const rows = await db.driver.query<Row>(sql, params);
				reads.push(JSON.stringify(rows));
				return rows;
			},
		};
		const host = machine({ ranges: true, tells: true });
		const { id, follow, client, sandbox } = await running(host, "microvm", createSqlComputeStore(driver));
		host.write(id, "x".repeat(100_000));
		await client.getCommand(sandbox.id, id);
		const held = follow({ stdoutOffset: 100_000, stderrOffset: 0 });
		await vi.advanceTimersByTimeAsync(4_000);
		reads.length = 0;
		await vi.advanceTimersByTimeAsync(10_000);
		// At 5 s and 10 s: the caller's place in the account, the sandbox, and the command.
		expect(reads).toHaveLength(6);
		host.write(id, "more\n");
		await vi.advanceTimersByTimeAsync(0);
		expect(text((await held).followed.stdout)).toBe("more\n");
		expect(reads).toHaveLength(8);
		expect(Math.max(...reads.map((read) => read.length))).toBeLessThan(10_000);
		await opened.pop()?.close();
		await db.close();
	});

	it("counts as a use of its sandbox, written no more often than any other", async () => {
		const host = machine();
		const { sandbox, store, follow, client } = await running(host);
		await client.updateSandbox(sandbox.id, { idleStopMinutes: 30 });
		await vi.advanceTimersByTimeAsync(60_000);
		const update = vi.spyOn(store.sandboxes, "update");
		const from = Date.now();
		for (let call = 0; call < 3; call++) {
			const held = follow({});
			await vi.advanceTimersByTimeAsync(20_000);
			await held;
		}
		expect((await store.sandboxes.get(sandbox.id))?.lastActiveAt).toBeGreaterThan(from + 40_000);
		expect(update.mock.calls.length).toBeLessThanOrEqual(5);
	});
});

describe("a start held for its command's end", () => {
	/** A gateway with a microVM, and the commands its host was given, by the ID the test ends them with. */
	async function ready() {
		const host = machine();
		const ids: string[] = [];
		const exec = host.backend.exec;
		const made = gateway({
			...host.backend,
			exec: (id, request) => {
				ids.push(request.commandId as string);
				return exec(id, request);
			},
		});
		const sandbox = await made.client.createSandbox({ type: "microvm", wait: true });
		const start = (waitMs: number, options: { idempotencyKey?: string; signal?: AbortSignal } = {}) => {
			const from = Date.now();
			return made.client
				.runCommand(sandbox.id, { command: "echo hi", detached: true, waitMs }, options)
				.then((command) => ({ command, ms: Date.now() - from }));
		};
		return { ...made, host, ids, sandbox, start };
	}

	it("answers a short command whole, as it ends", async () => {
		const { host, ids, start } = await ready();
		const held = start(500);
		await vi.advanceTimersByTimeAsync(40);
		host.write(ids[0] as string, "hi\n");
		host.end(ids[0] as string, { exitCode: 3 });
		await vi.advanceTimersByTimeAsync(0);
		const { command, ms } = await held;
		expect(command).toMatchObject({ id: ids[0], state: "exited", exitCode: 3, stdout: "hi\n" });
		expect(ms).toBe(40);
	});

	it("answers a longer one running once its time is up, to be followed", async () => {
		const { ids, start } = await ready();
		const held = start(500);
		await vi.advanceTimersByTimeAsync(500);
		expect(await held).toMatchObject({ command: { id: ids[0], state: "running" }, ms: 500 });
	});

	it("waits for the same command when its caller asks again after its connection dropped", async () => {
		const { api, host, ids, start } = await ready();
		const dropped = new AbortController();
		const first = start(5_000, { idempotencyKey: "once", signal: dropped.signal }).catch(() => undefined);
		await vi.advanceTimersByTimeAsync(100);
		dropped.abort();
		await first;
		const again = start(5_000, { idempotencyKey: "once" });
		await vi.advanceTimersByTimeAsync(100);
		expect(ids).toHaveLength(1);
		host.end(ids[0] as string);
		await vi.advanceTimersByTimeAsync(0);
		expect((await again).command).toMatchObject({ id: ids[0], state: "exited" });
		await api.service.idle();
	});

	it("answers the start alone when too many calls are held already", async () => {
		const { client, ids, sandbox, start } = await ready();
		const other = await client.runCommand(sandbox.id, { command: "./serve", detached: true });
		for (let at = 0; at < FOLLOWS_PER_SANDBOX; at++) {
			client.followCommand(sandbox.id, other.id, {}).catch(() => undefined);
		}
		await vi.advanceTimersByTimeAsync(0);
		const held = start(500);
		await vi.advanceTimersByTimeAsync(0);
		expect(await held).toMatchObject({ command: { id: ids[1], state: "running" }, ms: 0 });
	});
});

describe("waiting for a command's end alone", () => {
	it("answers its output with its end, however much it wrote before, and looks at none meanwhile", async () => {
		const host = machine({ ranges: true });
		const { id, follow } = await running(host);
		host.write(id, "one\n");
		const held = follow({ stdoutOffset: 0, stderrOffset: 0, outputAtEnd: true });
		await vi.advanceTimersByTimeAsync(5_000);
		host.write(id, "two\n");
		expect(host.looks).toMatchObject({ status: 0, ranges: [] });
		await vi.advanceTimersByTimeAsync(5_000);
		host.end(id, { exitCode: 3 });
		await vi.advanceTimersByTimeAsync(1_000);
		const { followed } = await held;
		expect(followed.command).toMatchObject({ state: "exited", exitCode: 3 });
		expect(text(followed.stdout)).toBe("one\ntwo\n");
		expect(followed.stderr).toMatchObject({ content: "", ended: true });
	});

	it("answers one still running after its wait with none of it", async () => {
		const host = machine({ ranges: true });
		const { id, follow } = await running(host);
		host.write(id, "one\n");
		const held = follow({ stdoutOffset: 0, outputAtEnd: true, waitMs: 2_000 });
		await vi.advanceTimersByTimeAsync(2_000);
		const { followed } = await held;
		expect(followed).toMatchObject({ command: { state: "running" } });
		expect(followed.stdout).toBeUndefined();
	});
});

describe("reading a running command's output, and a list of them", () => {
	it("reads a microVM's from the sandbox alone, and the end of it with one call where it is short", async () => {
		const host = machine({ ranges: true });
		const { id, client, sandbox } = await running(host);
		host.write(id, "one\ntwo\n");
		const end = await client.readCommandOutput(sandbox.id, id, { last: 4 });
		expect(end).toMatchObject({ content: "two\n", offset: 4, size: 8, ended: false });
		expect(host.looks).toMatchObject({ status: 0, ranges: [{ offset: 0 }, { offset: 4 }] });
		host.looks.ranges.length = 0;
		// Whatever range comes with it, for a gateway from before it.
		const all = await client.readCommandOutput(sandbox.id, id, { last: 100, offset: 2, length: 1 });
		expect(all).toMatchObject({ content: "one\ntwo\n", offset: 0, size: 8 });
		expect(host.looks).toMatchObject({ status: 0, ranges: [{ offset: 0 }] });
	});

	it("reads the end of what its record holds where the sandbox keeps none", async () => {
		const host = machine();
		const { id, client, sandbox } = await running(host, "isolate");
		host.write(id, "one\ntwo\n");
		expect(await client.readCommandOutput(sandbox.id, id, { last: 4 })).toMatchObject({ content: "two\n", offset: 4 });
	});

	it("asks for a few commands at a time, their sandbox read once, and gives a host that says nothing 5 s", async () => {
		const host = machine({ ranges: true });
		const { client, sandbox, store, id } = await running(host);
		for (let more = 0; more < 29; more++) await client.runCommand(sandbox.id, { command: "./serve", detached: true });
		await vi.advanceTimersByTimeAsync(0);
		host.write(id, "here\n");
		const kept = host.backend.keptCommands;
		let [now, most] = [0, 0];
		const result: BackendKeptCommands["result"] = async (...args) => {
			most = Math.max(most, ++now);
			await new Promise((resolve) => setTimeout(resolve, 10));
			return kept!.result(...args).finally(() => now--);
		};
		const second = gateway({ ...host.backend, keptCommands: keptCommands({ ...kept, result }) }, store).client;
		const read = vi.spyOn(store.sandboxes, "get");
		const listing = second.listCommands(sandbox.id, {});
		await vi.advanceTimersByTimeAsync(1_000);
		const { items } = await listing;
		expect(items).toHaveLength(30);
		expect(items.find((item) => item.id === id)?.stdout).toBe("here\n");
		expect(read).toHaveBeenCalledTimes(1);
		expect(most).toBeLessThanOrEqual(8);

		host.stalled.now = true;
		const from = Date.now();
		const stalled = second.listCommands(sandbox.id, {}).then(({ items }) => [items.length, Date.now() - from]);
		await vi.advanceTimersByTimeAsync(5_100);
		expect(await Promise.race([stalled, "not yet"])).toEqual([30, 5_000]);
		expect(host.stalled.waiting).toBe(0);
	});

	it("asks only whether each has ended for a list without output, and records one that has", async () => {
		const host = machine({ ranges: true });
		const { client, sandbox, store, id } = await running(host);
		const other = await client.runCommand(sandbox.id, { command: "./serve", detached: true });
		await vi.advanceTimersByTimeAsync(0);
		const second = gateway(host.backend, store).client;
		host.looks.ranges.length = 0;
		const states = async (from: typeof client) =>
			Object.fromEntries(
				(await from.listCommands(sandbox.id, { outputBytes: 0 })).items.map((item) => [item.id, item.state]),
			);
		expect(await states(second)).toEqual({ [id]: "running", [other.id]: "running" });
		expect(host.looks.status).toBe(0);
		expect(host.looks.ranges).toHaveLength(2);
		// The gateway that waits for their ends asks for nothing.
		await states(client);
		expect(host.looks.ranges).toHaveLength(2);
		// Ended where nobody here waits for it.
		const process = host.processes.get(id)!;
		process.ended = { exitCode: 3, stdout: "", stderr: "", timedOut: false };
		expect(await states(second)).toEqual({ [id]: "exited", [other.id]: "running" });
		expect((await store.commands.get(id))?.exitCode).toBe(3);
	});
});
