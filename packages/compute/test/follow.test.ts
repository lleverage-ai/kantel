// Held follows of commands (`followCommand`), through the compute API over a backend whose commands the test writes to and
// ends, with a fake clock: what wakes a held call, what it carries, and what it asks of the sandbox's host while held.
import type { computeSchema } from "@kantel/api";
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DetachedWaitEnded, type ExecResult, type SandboxBackend } from "../src/backend.ts";
import { FOLLOWS_PER_SANDBOX } from "../src/follow.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const BASE_URL = "https://kantel.test/v1";
const TOM = { userId: "usr_tom", name: "Tom", email: "tom@example.test" };

interface Process {
	stdout: string;
	stderr: string;
	ended?: ExecResult;
	readonly waiting: Set<() => void>;
}

/** A host's commands: each held `commandResult` answers at its command's end, as every host deployed does. */
function machine(how: { readonly ranges?: boolean } = {}) {
	const processes = new Map<string, Process>();
	const looks = { status: 0, held: 0, ranges: [] as { stream: string; offset: number }[] };
	/** Set: its host is out of reach. */
	const away = { now: false };
	const reach = () => {
		if (away.now) throw new KantelError("unavailable", "The host isn't connected");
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
			const process: Process = { stdout: "", stderr: "", waiting: new Set() };
			processes.set(request.commandId as string, process);
			while (process.ended === undefined) {
				await ended(process, 1_000_000, request.signal);
				if (request.signal?.aborted) throw new DetachedWaitEnded();
			}
			return process.ended;
		},
		async commandResult(_id, commandId, held) {
			reach();
			const process = get(commandId);
			if (held?.waitMs === undefined) looks.status++;
			else {
				looks.held++;
				if (process.ended === undefined) await ended(process, held.waitMs, held.signal);
			}
			return status(process);
		},
		async killCommand(_id, commandId) {
			end(commandId, { exitCode: 137 });
		},
		...(how.ranges === true
			? {
					async commandOutput(
						_id: string,
						commandId: string,
						stream: "stdout" | "stderr",
						range: { offset: number; length: number },
					) {
						reach();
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
	};
	function end(id: string, how: { readonly exitCode?: number } = {}) {
		const process = get(id);
		process.ended ??= { exitCode: how.exitCode ?? 0, stdout: process.stdout, stderr: process.stderr, timedOut: false };
		for (const wake of [...process.waiting]) wake();
	}
	const write = (id: string, text: string, stream: "stdout" | "stderr" = "stdout") => {
		get(id)[stream] += text;
	};
	return { backend, looks, away, end, write };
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
	const api = createComputeApi({ backend, store, authenticatePerson: async () => TOM });
	opened.push(api);
	const client = createKantelClient({
		baseUrl: BASE_URL,
		token: "tom",
		fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	return { api, store, client };
}

/** A gateway with a sandbox and a detached command running in it. */
async function running(host: ReturnType<typeof machine>, type: "isolate" | "microvm" = "microvm") {
	const made = gateway(host.backend);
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
