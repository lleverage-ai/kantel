// What a gateway that goes, or a second one, leaves of the work under way on a sandbox: a delete cut off is finished by
// whichever gateway sweeps once its claim has run out, never while it is still renewed; and a move, upgrade, start or
// making again that its gateway renews between a sweep's two reads of it is left to that gateway.
import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { STOP_LEASE_MS, UPGRADE_STALE_MS } from "../src/due.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { UPGRADE_HEARTBEAT_MS } from "../src/service.ts";
import { type ComputeStore, createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"root-token": { userId: "usr_root", name: "Root", email: "root@example.com", superAdmin: true },
};
const opened: ComputeApi[] = [];
/** What lets go of each delete a test holds, so a failed test's gateways still close. */
const held: (() => void)[] = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const release of held.splice(0)) release();
	for (const api of opened.splice(0)) await api.close();
});

/** Gateways over one store and one stub, on a clock the test moves; each may have its own `destroy`. */
function gateways() {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const store = createMemoryStore();
	const stub = createStubBackend({ now: () => clock.at });
	const gateway = (over: Partial<SandboxBackend> = {}, seen: ComputeStore = store) => {
		const api = createComputeApi({
			backend: { ...stub, ...over },
			store: seen,
			now: () => clock.at,
			authenticatePerson: async (request) =>
				PEOPLE[request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""],
			fetch: async () => new Response(null, { status: 204 }),
		});
		opened.push(api);
		const client = (token: string) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const sweep = async () => {
			await api.service.sweep();
			await api.service.idle();
		};
		return { api, tom: client("tom-token"), root: client("root-token"), sweep };
	};
	const stored = async (id: string): Promise<StoredSandbox> => {
		const sandbox = await store.sandboxes.get(id);
		if (sandbox === undefined) throw new Error(`no sandbox ${id}`);
		return sandbox;
	};
	const deletedEvents = async () => (await store.events.list({ type: "sandbox.deleted" })).map((event) => event.data);
	return { clock, store, stub, gateway, stored, deletedEvents };
}

/** A host's delete that answers only as the test says. */
function heldDestroy(stub: SandboxBackend) {
	let answer: (error?: Error) => void = () => undefined;
	const asked = vi.fn();
	const destroy: SandboxBackend["destroy"] = async (sandboxId, options) => {
		asked(sandboxId);
		await new Promise<void>((resolve, reject) => {
			answer = (error) => (error === undefined ? resolve() : reject(error));
			held.push(resolve);
		});
		await stub.destroy(sandboxId, options);
	};
	return { destroy, asked, answer: (error?: Error) => answer(error) };
}

describe("a delete whose gateway goes", () => {
	it("is finished by another once its claim has run out, as whoever asked for it asked", async () => {
		const { clock, stub, gateway, stored, deletedEvents } = gateways();
		const slow = heldDestroy(stub);
		const first = gateway({ destroy: slow.destroy });
		const second = gateway();
		const { id } = await first.tom.createSandbox({ wait: true, autoStopMinutes: null });
		const deleting = first.tom.deleteSandbox(id);
		await vi.waitFor(() => expect(slow.asked).toHaveBeenCalled());

		clock.at += STOP_LEASE_MS - 1;
		await second.sweep();
		expect((await stored(id)).state).toBe("deleting");
		clock.at += 1;
		await second.sweep();
		expect((await stored(id)).state).toBe("deleted");

		// The first gateway back at it, its host failing it: the sandbox stays deleted, and is said to be once.
		slow.answer(new KantelError("unavailable", "Host is not connected"));
		expect((await deleting).state).toBe("deleted");
		expect(await deletedEvents()).toEqual([
			expect.objectContaining({
				previousState: "running",
				actor: { kind: "user", id: "usr_tom", name: "Tom" },
			}),
		]);
	});

	it("keeps its claim for as long as it is at it", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const { clock, stub, gateway, stored, deletedEvents } = gateways();
		const slow = heldDestroy(stub);
		const first = gateway({ destroy: slow.destroy });
		const others = vi.fn(stub.destroy);
		const second = gateway({ destroy: others });
		const { id } = await first.tom.createSandbox({ wait: true, autoStopMinutes: null });
		const deleting = first.tom.deleteSandbox(id);
		await vi.waitFor(() => expect(slow.asked).toHaveBeenCalled());
		for (let past = 0; past < 2 * STOP_LEASE_MS; past += UPGRADE_HEARTBEAT_MS) {
			clock.at += UPGRADE_HEARTBEAT_MS;
			await vi.advanceTimersByTimeAsync(UPGRADE_HEARTBEAT_MS);
		}
		await second.sweep();
		expect(others).not.toHaveBeenCalled();
		expect((await second.tom.getSandbox(id)).state).toBe("deleting");
		slow.answer();
		await deleting;
		expect((await stored(id)).state).toBe("deleted");
		expect(await deletedEvents()).toHaveLength(1);
	});

	it("isn't put in error by the gateway it was taken over from, while another is at it", async () => {
		const { clock, stub, gateway, stored } = gateways();
		const slow = heldDestroy(stub);
		const taken = heldDestroy(stub);
		const first = gateway({ destroy: slow.destroy });
		const second = gateway({ destroy: taken.destroy });
		const { id } = await first.tom.createSandbox({ wait: true, autoStopMinutes: null });
		const deleting = first.tom.deleteSandbox(id);
		await vi.waitFor(() => expect(slow.asked).toHaveBeenCalled());
		clock.at += STOP_LEASE_MS;
		await second.api.service.sweep();
		await vi.waitFor(() => expect(taken.asked).toHaveBeenCalled());
		slow.answer(new KantelError("unavailable", "Host is not connected"));
		// Still being deleted, and that is what its caller is told, not that it failed.
		expect((await deleting).state).toBe("deleting");
		expect((await stored(id)).state).toBe("deleting");
		taken.answer();
		await second.api.service.idle();
		expect((await stored(id)).state).toBe("deleted");
	});

	it("is finished too where a gateway from before began it, once it has had a claim's time", async () => {
		const { clock, store, gateway, stored, deletedEvents } = gateways();
		const { tom, sweep } = gateway();
		const { id } = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		await store.sandboxes.update(id, (current) => ({ ...current, state: "deleting" }));
		await sweep();
		expect((await stored(id)).state).toBe("deleting");
		clock.at += STOP_LEASE_MS;
		await sweep();
		expect((await stored(id)).state).toBe("deleted");
		// Who asked, and what it was, went with that gateway.
		const [event, ...more] = await deletedEvents();
		expect(more).toEqual([]);
		expect(event).toMatchObject({ previousState: "deleting" });
		expect(event).not.toHaveProperty("actor");
	});

	it("is finished without its host for one lost with it", async () => {
		const { clock, store, stub, gateway, stored } = gateways();
		const slow = heldDestroy(stub);
		const first = gateway({ destroy: slow.destroy });
		const second = gateway({
			hostConnected: async () => false,
			destroy: async () => {
				throw new KantelError("unavailable", "Host is not connected");
			},
		});
		const { id } = await first.tom.createSandbox({ wait: true, autoStopMinutes: null });
		await store.sandboxes.update(id, (current) => ({ ...current, state: "lost" }));
		void first.tom.deleteSandbox(id).catch(() => undefined);
		await vi.waitFor(() => expect(slow.asked).toHaveBeenCalled());
		clock.at += STOP_LEASE_MS;
		await second.sweep();
		expect((await stored(id)).state).toBe("deleted");
	});

	it("isn't tried again once its host has refused it: whoever asked was told", async () => {
		const { clock, gateway, stored } = gateways();
		const destroy = vi.fn(async () => {
			throw new KantelError("conflict", "The host refused");
		});
		const { tom, sweep } = gateway({ destroy });
		const { id } = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		await expect(tom.deleteSandbox(id)).rejects.toThrow("The host refused");
		clock.at += STOP_LEASE_MS;
		await sweep();
		expect(destroy).toHaveBeenCalledTimes(1);
		expect(await stored(id)).toMatchObject({ state: "error", reason: "The host refused" });
	});
});

describe("work its gateway renews between a sweep's two reads of it", () => {
	const work = { operationId: "op_1", at: 0, from: "running" as const, before: {} };
	const kinds: readonly {
		readonly name: string;
		/** The sandbox with that work under way, last renewed `heartbeatAt`. */
		readonly under: (sandbox: StoredSandbox, heartbeatAt: number) => StoredSandbox;
	}[] = [
		{
			name: "a move",
			under: (sandbox, heartbeatAt) => ({ ...sandbox, moving: { ...work, phase: "copying", heartbeatAt } }),
		},
		{
			name: "an upgrade",
			under: (sandbox, heartbeatAt) => ({
				...sandbox,
				state: "starting",
				upgrading: { ...work, heartbeatAt, before: { runs: sandbox.runs } },
			}),
		},
		{
			name: "a start",
			under: (sandbox, heartbeatAt) => ({ ...sandbox, state: "starting", booting: { heartbeatAt } }),
		},
		{
			name: "a making again on another host",
			under: ({ hostId: _host, latestSnapshotId: _snapshot, ...sandbox }, heartbeatAt) => ({
				...sandbox,
				state: "starting",
				recreating: {
					hostId: "host_lost",
					eventId: "evt_1",
					previousState: "running",
					snapshotId: "snap_1",
					heartbeatAt,
				},
			}),
		},
	];

	it.each(kinds)("$name is left to it, and settled once it has gone quiet again", async ({ under }) => {
		const { clock, store, gateway, stored } = gateways();
		const { id } = await gateway().tom.createSandbox({ wait: true, autoStopMinutes: null });
		const base = await stored(id);
		await store.sandboxes.put(under(base, clock.at));
		clock.at += UPGRADE_STALE_MS;
		let renew = true;
		const settled = vi.fn();
		const { sweep } = gateway(
			{
				settleMove: async () => {
					settled();
					return { state: "failed" };
				},
				settleUpgrade: async () => {
					settled();
					return { state: "failed" };
				},
				settleStart: async () => {
					settled();
					return { state: "ended", hostState: "error", memory: "unknown", reason: "It isn't there" };
				},
				createAdmitted: async () => {
					settled();
					return false;
				},
			},
			{
				...store,
				listSandboxesForSweep: async () => {
					const summaries = await store.listSandboxesForSweep();
					// The other gateway's heartbeat, once this sweep has read it as quiet.
					if (renew) await store.sandboxes.put(under(base, clock.at));
					return summaries;
				},
			},
		);
		await sweep();
		expect(settled).not.toHaveBeenCalled();
		expect(await stored(id)).toEqual(under(base, clock.at));

		renew = false;
		clock.at += UPGRADE_STALE_MS;
		await sweep();
		expect(settled).toHaveBeenCalledTimes(1);
	});
});
