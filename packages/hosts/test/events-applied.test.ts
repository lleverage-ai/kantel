// What waits for a sandbox's events to be applied waits for those still to be, and for no trace of the others: however many
// its host said while the store stalled, those that a newer one replaced are done with at once.
import { expect, it } from "vitest";
import type { HostSandbox } from "../src/protocol.ts";
import { createSandboxReports } from "../src/sandbox-reports.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { heldStore, turn } from "./barrier.ts";

const ID = "sbx-events";
const sandbox = { id: ID, tier: "microvm", size: "default", state: "running", createdAt: 1 } as HostSandbox;

async function setup() {
	const registry = createMemoryHostStore();
	const { store, hold, quiet } = heldStore(registry);
	/** What the compute plane was told of the sandbox's guest. */
	const health: unknown[] = [];
	const reports = createSandboxReports({
		store,
		onHost: () => Promise.reject(new Error("not asked")),
		applyReport: async () => true,
		forgetPlacement: async () => true,
		compute: {
			link: {
				secrets: async () => undefined,
				recordEgress: async () => undefined,
				reportHealth: async (_host, _sandbox, said) => void health.push(said),
			},
		},
		linkOf: () => undefined,
		stillHolds: () => async () => true,
		closing: new AbortController(),
		pauseUnlessClosed: async () => undefined,
		clock: { now: Date.now },
		log: () => undefined,
		report: (work) => void work.catch(() => undefined),
	});
	// Its events are of a connection, as all are: a newer one replaces those of the same one that wait.
	reports.onHello("host_1");
	const says = (more: Partial<HostSandbox> = {}) =>
		reports.onEvent("host_1", { kind: "sandbox", at: 1, sandbox: { ...sandbox, ...more } });
	return { registry, reports, hold, quiet, says, health };
}

/** How many turns of the microtask queue a wait takes from when a stalled store answers, `events` said meanwhile. */
async function waited(events: number) {
	const { reports, hold, says } = await setup();
	const stalled = hold("getPlacement");
	says();
	await stalled.entered;
	for (let each = 0; each < events; each++) says();
	await turn();
	let over = false;
	void reports.eventsApplied(ID)?.then(() => {
		over = true;
	});
	stalled.open();
	let turns = 0;
	for (; !over; turns++) await Promise.resolve();
	return turns;
}

it("a wait for them takes as long after a thousand said while the store stalled as after ten", async () => {
	expect(await waited(1_000)).toBe(await waited(10));
});

it("a wait is for all that came before it, the one being written and the newest, and for none that come after", async () => {
	const { reports, hold, quiet, says } = await setup();
	expect(reports.eventsApplied(ID)).toBeUndefined();
	const first = hold("getPlacement");
	says();
	await first.entered;
	says();
	const over: string[] = [];
	const wait = (name: string) => void reports.eventsApplied(ID)?.then(() => over.push(name));
	wait("two");
	const second = hold("getPlacement");
	first.open();
	await second.entered;
	await turn();
	expect(over).toEqual([]);
	// One that comes now isn't waited for by the earlier wait, which has its own to come.
	says();
	wait("three");
	const third = hold("getPlacement");
	second.open();
	await third.entered;
	await turn();
	expect(over).toEqual(["two"]);
	third.open();
	await quiet();
	expect(over).toEqual(["two", "three"]);
	expect(reports.eventsApplied(ID)).toBeUndefined();
});

it("a wait is for an earlier attempt's event too, which another made under the same ID doesn't hold up", async () => {
	const { reports, hold, quiet, says } = await setup();
	const earlier = hold("getPlacement");
	says({ admission: "adm_1" });
	await earlier.entered;
	says({ admission: "adm_2" });
	let over = false;
	void reports.eventsApplied(ID)?.then(() => {
		over = true;
	});
	await turn();
	expect(over).toBe(false);
	earlier.open();
	await quiet();
	expect(over).toBe(true);
});

it("how its guest is isn't told by an event that the host has said more since", async () => {
	const { registry, hold, quiet, says, health } = await setup();
	const placement = { sandboxId: ID, hostId: "host_1", tier: "microvm", size: "default", state: "running" } as const;
	await registry.putPlacement({ ...placement, vcpus: 2, memoryMiB: 2048, diskGiB: 20, createdAt: 1, updatedAt: 1 });
	const first = hold("getPlacement");
	says({ health: "unresponsive" });
	await first.entered;
	says({ health: "ok" });
	first.open();
	await quiet();
	expect(health).toEqual(["ok"]);
});
