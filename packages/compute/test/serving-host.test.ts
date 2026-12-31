// Which host is given what is one sandbox's, in each state its record can be in: the one it is on or is booting on, and
// none once it is lost, or its host fenced off it, until it is placed again.
import { describe, expect, it } from "vitest";
import type { BackendScheduler } from "../src/backend.ts";
import { isServedBy } from "../src/serving-host.ts";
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
		["deleted", { state: "deleted" }, {}],
	] as const)("is none, %s", async (_name, sandbox, backend) => {
		expect(await served(sandbox, backend)).toEqual([false, false]);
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
});
