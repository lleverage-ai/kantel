// Which host is given what is one sandbox's, in each state its record can be in: the one it is on or is booting on, and
// none once it is lost, or its host fenced off it, until it is placed again.
import { describe, expect, it } from "vitest";
import type { BackendScheduler } from "../src/backend.ts";
import {
	isHeardOf,
	isHeardOfSigning,
	isServedBy,
	ranOnBefore,
	SIGNED_AHEAD_MS,
	signedBefore,
} from "../src/hosts/serving-host.ts";
import { createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";
import { whole } from "./whole.ts";

type Recorded = Partial<StoredSandbox> & Pick<StoredSandbox, "state">;

const OWN = "host_own";
const NEXT = "host_next";
const losing: StoredSandbox["losing"] = {
	hostId: OWN,
	eventId: "evt_lost",
	previousState: "running",
	at: 1,
};
const deleteOwed = (previousState: StoredSandbox["state"]) => ({ deleteOwed: { at: 1, previousState } });
const moving = (phase: NonNullable<StoredSandbox["moving"]>["phase"], from: "running" | "stopped") =>
	({ moving: { operationId: "mov_1", at: 1, heartbeatAt: 1, phase, from, before: {} } }) as Partial<StoredSandbox>;
const upgrading = { upgrading: { operationId: "upg_1" } } as Partial<StoredSandbox>;

/** Whether `OWN` and `NEXT` are each given a sandbox recorded so, its backend's scheduler placing and fencing it so. */
async function served(sandbox: Recorded, { placed, fenced }: { placed?: string; fenced?: string } = {}) {
	const scheduler = whole<BackendScheduler>({
		placedOn: async () => placed,
		fencedOn: async (sandboxId) => (fenced === undefined ? undefined : { sandboxId, hostId: fenced }),
	});
	const backend = { scheduler };
	const stored = { id: "sbx_1", hostId: OWN, ...sandbox };
	return [await isServedBy(backend, OWN, stored), await isServedBy(backend, NEXT, stored)];
}

describe("the host a sandbox is served by", () => {
	it.each([
		["running", { state: "running" }, { placed: OWN }],
		["stopping", { state: "stopping" }, { placed: OWN }],
		["stopped", { state: "stopped" }, { placed: OWN }],
		["paused", { state: "paused" }, { placed: OWN }],
		["in error", { state: "error" }, { placed: OWN }],
		["being deleted", { state: "deleting", ...deleteOwed("running") }, { placed: OWN }],
		["owed a delete its host was away for", { state: "error", ...deleteOwed("running") }, { placed: OWN }],
		["booting where it was", { state: "starting" }, { placed: OWN }],
		["being copied as it runs, to move", { state: "running", ...moving("copying", "running") }, { placed: OWN }],
		[
			"stopped to move, its files being copied",
			{ state: "starting", ...moving("copying", "stopped") },
			{ placed: OWN },
		],
		["being made a microVM", { state: "starting", ...upgrading }, { placed: OWN }],
		["one whose host is away past the deadline, not fenced yet", { state: "running", losing }, { placed: OWN }],
	] as const)("is its own, %s", async (_name, sandbox, backend) => {
		expect(await served(sandbox, backend)).toEqual([true, false]);
	});

	it.each([
		["created there, its record naming no host yet", { state: "starting", hostId: undefined }],
		["started again there", { state: "starting" }],
		["moved, and starting there", { state: "starting", ...moving("starting", "running") }],
		["moved, and running there", { state: "running", hostId: NEXT }],
		["lost, and being made again there", { state: "starting", hostId: undefined, recreating: { hostId: OWN } }],
		["lost, and made again there", { state: "running", hostId: NEXT, recreating: { hostId: OWN } }],
	] as const)("is the one it was placed on since, %s", async (_name, sandbox) => {
		expect(await served(sandbox as unknown as Recorded, { placed: NEXT })).toEqual([false, true]);
	});

	it.each([
		["lost", { state: "lost" }, {}],
		["lost, its host back and its copy there not deleted yet", { state: "lost" }, { fenced: OWN }],
		["lost, and being deleted", { state: "deleting", ...deleteOwed("lost") }, {}],
		["lost, and its delete still owed", { state: "error", ...deleteOwed("lost") }, {}],
		["fenced, and not recorded lost yet", { state: "running", losing }, { fenced: OWN }],
		["fenced while stopped, and not recorded lost yet", { state: "stopped", losing }, { fenced: OWN }],
		["fenced as it booted", { state: "starting", losing }, { fenced: OWN }],
		["to be made again, and not placed yet", { state: "starting", hostId: undefined }, { fenced: OWN }],
		["running there by its record, which its host no longer has", { state: "running" }, {}],
		["in error for that", { state: "error", errorCause: "gone_from_host" }, {}],
		["stopped there, which its host no longer has", { state: "stopped" }, {}],
		["deleted", { state: "deleted" }, {}],
	] as const)("is none, %s", async (_name, sandbox, backend) => {
		expect(await served(sandbox, backend)).toEqual([false, false]);
	});

	it("is heard still of what one it no longer has did there, and given nothing of it", async () => {
		const backend = { scheduler: whole<BackendScheduler>({ placedOn: async () => undefined }) };
		for (const state of ["running", "error", "stopped"] as const) {
			const sandbox = { id: "sbx_1", hostId: OWN, state };
			expect(await isServedBy(backend, OWN, sandbox)).toBe(false);
			expect(await isHeardOf(backend, OWN, sandbox)).toBe(true);
			expect(await isHeardOfSigning(backend, OWN, sandbox)).toBe(true);
			expect(await isHeardOf(backend, NEXT, sandbox)).toBe(false);
		}
	});

	it("is none where a lost sandbox's delete fails, which stays owed", async () => {
		const memory = createMemoryStore();
		let away = false;
		const store = {
			...memory,
			unendedCommands: async (sandboxId: string) => {
				if (away) throw new Error("the store is away");
				return memory.unendedCommands(sandboxId);
			},
		};
		const stub = createStubBackend();
		const { api, tom } = setup(stub, { store });
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		const hostId = (await store.sandboxes.get(id))?.hostId ?? "";
		expect(await api.service.sandboxEnv(hostId, id)).toBeDefined();
		await store.sandboxes.update(id, (current) => ({ ...current, state: "lost" }));
		away = true;
		await failure(tom.deleteSandbox(id));
		away = false;
		expect(await store.sandboxes.get(id)).toMatchObject({ state: "error", deleteOwed: { previousState: "lost" } });
		expect(await api.service.sandboxEnv(hostId, id)).toBeUndefined();
		await api.service.sweep();
		await api.service.idle();
		expect((await store.sandboxes.get(id))?.state).toBe("deleted");
	});

	it("is the one heard of what a sandbox sent and signed, its placement asked of none that just runs", async () => {
		const memory = createMemoryStore();
		const recorded: { as?: Recorded } = {};
		const store = {
			...memory,
			sandboxesRead: async (ids: readonly string[]) =>
				(await memory.sandboxesRead(ids)).map((read) => ({ ...read, hostId: OWN, ...recorded.as })),
		};
		const stub = createStubBackend();
		const asked: string[] = [];
		const where: { placed?: string; fenced?: string } = {};
		const scheduler = whole<BackendScheduler>({
			placedOn: async () => {
				asked.push("placed");
				return where.placed;
			},
			fencedOn: async (sandboxId) => {
				asked.push("fenced");
				return where.fenced === undefined ? undefined : { sandboxId, hostId: where.fenced };
			},
		});
		const { api, tom } = setup({ ...stub, scheduler }, { store });
		const { id: sandboxId } = await tom.createSandbox({ type: "microvm", wait: true });
		const heard = async (hostId: string, record: Recorded, on: typeof where = {}) => {
			recorded.as = record;
			Object.assign(where, { placed: undefined, fenced: undefined }, on);
			const had = async () => ({
				sent: (await store.egress.list({ sandboxId })).length,
				signed: (await store.events.list({ sandboxId })).filter(({ type }) => type === "sandbox.git_signed").length,
			});
			const before = await had();
			asked.length = 0;
			const seen = { at: 1, sandboxId, allowed: true };
			const request = { method: "GET", host: "api.test", port: 443, swapped: [], inspected: false };
			await api.service.recordEgress(hostId, [{ ...seen, ...request, bytesUp: 1, bytesDown: 1 }]);
			await api.service.recordSigning(hostId, [{ ...seen, format: "ssh" }]);
			const after = await had();
			return { sent: after.sent - before.sent, signed: after.signed - before.signed, asked: [...asked] };
		};
		const taken = { sent: 1, signed: 1 };
		const dropped = { sent: 0, signed: 0 };
		for (const state of ["running", "stopping", "stopped", "error"] as const) {
			expect(await heard(OWN, { state }), state).toEqual({ ...taken, asked: [] });
			expect(await heard(NEXT, { state }), state).toEqual({ ...dropped, asked: [] });
		}
		// What it signed is heard of still, by the host its record last named, as its requests aren't.
		const late = { sent: 0, signed: 1 };
		expect(await heard(OWN, { state: "lost" })).toMatchObject(late);
		expect(await heard(NEXT, { state: "lost" })).toMatchObject(dropped);
		expect(await heard(OWN, { state: "deleted" })).toMatchObject(late);
		expect(await heard(OWN, { state: "error", ...deleteOwed("lost") })).toMatchObject(late);
		expect(await heard(OWN, { state: "running", losing }, { fenced: OWN })).toMatchObject(late);
		expect(await heard(OWN, { state: "running", losing })).toMatchObject(taken);
		// Starting on another host than the one it ran on before.
		expect(await heard(OWN, { state: "starting" }, { placed: NEXT })).toMatchObject(late);
		expect(await heard(NEXT, { state: "starting" }, { placed: NEXT })).toMatchObject(taken);
	});
});

describe("the hosts a sandbox ran on before", () => {
	it("are heard of until it moved off them, and one it was lost with of whenever", () => {
		const sandbox = { ...ranOnBefore(ranOnBefore({}, "host_lost"), OWN, 1_000) };
		expect(signedBefore(OWN, sandbox, 1_000 + SIGNED_AHEAD_MS)).toBe(true);
		expect(signedBefore(OWN, sandbox, 1_001 + SIGNED_AHEAD_MS)).toBe(false);
		expect(signedBefore("host_lost", sandbox, Number.MAX_SAFE_INTEGER)).toBe(true);
		expect(signedBefore(NEXT, sandbox, 1)).toBe(false);
		expect(signedBefore(OWN, {}, 1)).toBe(false);
	});

	it("are each kept once, as last left, the oldest let go", () => {
		const left = ["a", "b", "c", "a", "d", "e"].reduce<Pick<StoredSandbox, "servedBefore">>(
			(sandbox, hostId, at) => ranOnBefore(sandbox, hostId, at),
			{},
		);
		expect(left.servedBefore).toEqual([
			{ hostId: "e", until: 5 },
			{ hostId: "d", until: 4 },
			{ hostId: "a", until: 3 },
			{ hostId: "c", until: 2 },
		]);
		expect(ranOnBefore(left, undefined, 6)).toEqual({});
	});
});
