// What a boot leaves where its host's answer, or its sandbox, isn't what the boot began with: the ways one can end that
// the tests of creates, starts, moves, upgrades and lost hosts don't come to.
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { bootDroppedMemory, type SandboxBackend, startOutcomeUnknown } from "../src/backend.ts";
import { createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { forged } from "./forged.ts";
import { setup } from "./service-fixture.ts";
import { policyUpdates } from "./whole.ts";

const away = () => new KantelError("unavailable", "its host didn't answer");

/** A gateway over a stub backend with `hooks`, whose every destroy is recorded. */
function gateway(hooks: (stub: SandboxBackend) => Partial<SandboxBackend>, store = createMemoryStore()) {
	const stub = createStubBackend();
	const destroyed: string[] = [];
	const backend: SandboxBackend = {
		...stub,
		destroy: async (id, options) => {
			destroyed.push(id);
			return stub.destroy(id, options);
		},
		...hooks(stub),
	};
	return { ...setup(backend, { store }), store, destroyed };
}

describe("a start that failed", () => {
	/** A stopped sandbox started again: its record changed by `meanwhile` as its host is at it, and then `error`. */
	async function started(meanwhile: Partial<StoredSandbox>, error: KantelError) {
		const { api, tom, store } = gateway(() => ({
			start: async (id) => {
				await forged(store, id, (current) => ({ ...current, ...meanwhile }));
				throw error;
			},
		}));
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(id, { wait: true });
		await tom.startSandbox(id).catch(() => undefined);
		await api.service.idle();
		return await store.sandboxes.get(id);
	}

	it("is left starting where its host never answered, for the sweep to ask", async () => {
		expect((await started({}, startOutcomeUnknown(away())))?.state).toBe("starting");
	});

	it("is in error where its host never answered and it has no lease, which no sweep would settle", async () => {
		const failed = await started({ booting: undefined }, startOutcomeUnknown(away()));
		expect(failed).toMatchObject({ state: "error", reason: "its host didn't answer" });
	});

	it("changes nothing of a later start's, its memory let go or not", async () => {
		for (const error of [away(), bootDroppedMemory(away())]) {
			const later = await started({ lifecycle: 99 }, error);
			expect(later).toMatchObject({ state: "starting", lifecycle: 99 });
			expect(later?.memoryDropped).toBeUndefined();
		}
	});
});

describe("a boot whose sandbox moved on as it was made", () => {
	it("leaves its machine be where its own attempt is recorded otherwise, for that record's delete to take", async () => {
		const { api, tom, store, destroyed } = gateway((stub) => ({
			create: async (spec) => {
				const placed = await stub.create(spec);
				await store.sandboxes.update(spec.sandboxId, (current) => ({
					...current,
					state: "error",
					booting: undefined,
				}));
				return placed;
			},
		}));
		const { id } = await tom.createSandbox({ type: "microvm" });
		await api.service.idle();
		expect((await store.sandboxes.get(id))?.state).toBe("error");
		expect(destroyed).toEqual([]);
	});
});

describe("a boot whose rounds of sending what changed are spent", () => {
	it("is stopped for its Git signing where that is what keeps changing", async () => {
		const { api, tom, store } = gateway((stub) => ({
			create: async (spec) => {
				await store.sandboxes.update(spec.sandboxId, (current) => ({ ...current, signingFloor: 1_900_000_000_000 }));
				return stub.create(spec);
			},
			policyUpdates: policyUpdates({
				signing: async (id) => {
					await store.sandboxes.update(id, (current) => ({
						...current,
						signingFloor: (current.signingFloor ?? 0) + 1,
					}));
				},
			}),
		}));
		const { id } = await tom.createSandbox({ type: "microvm" });
		await api.service.idle();
		expect(await store.sandboxes.get(id)).toMatchObject({
			state: "stopped",
			reason: "Its Git signing configuration couldn't be applied to it while it started",
		});
	});

	it("is stopped for what its egress is by then where it changes as it is being stopped", async () => {
		const store = createMemoryStore();
		const moveOn = (current: StoredSandbox) => ({ ...current, egressRevision: (current.egressRevision ?? 0) + 1 });
		const update = store.sandboxes.update.bind(store.sandboxes);
		let refused = 0;
		store.sandboxes.update = async (id, change, ...rest) => {
			const read = await store.sandboxes.get(id);
			// Changed once more between the boot's last read of it and the write that makes it due to stop.
			if (refused === 0 && read?.stopFor === undefined && read !== undefined && change(read)?.stopFor !== undefined) {
				refused++;
				await update(id, moveOn);
			}
			return update(id, change, ...rest);
		};
		const { api, tom } = gateway(
			(stub) => ({
				create: async (spec) => {
					await update(spec.sandboxId, moveOn);
					return stub.create(spec);
				},
				policyUpdates: policyUpdates({
					egress: async (id) => {
						await update(id, moveOn);
					},
				}),
			}),
			store,
		);
		const { id } = await tom.createSandbox({ type: "microvm" });
		await api.service.idle();
		expect(refused).toBe(1);
		expect(await store.sandboxes.get(id)).toMatchObject({
			state: "stopped",
			reason: "Its egress couldn't be applied to it while it started",
		});
	});
});

describe("a boot whose environments' signing versions can't be read as it is published", () => {
	it("runs, and its host is sent its Git signing as it is now", async () => {
		const store = createMemoryStore();
		const signed: string[] = [];
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const { api, tom } = gateway(
			(stub) => ({
				create: async (spec) => {
					// Committed to the environment, and not yet marked on its sandboxes, as this one is made.
					await store.environments.update(environment.id, (current) => ({ ...current, signingVersion: 7 }));
					return stub.create(spec);
				},
				policyUpdates: policyUpdates({ signing: async (id) => void signed.push(id) }),
			}),
			{
				...store,
				environmentSigning: async () => {
					throw new Error("the store didn't answer");
				},
			},
		);
		const environment = await tom.createEnvironment({ name: "work" });
		const { id, state } = await tom.createSandbox({ type: "microvm", environment: environment.id, wait: true });
		await api.service.idle();
		expect(state).toBe("running");
		expect(signed).toEqual([id]);
		expect((await store.sandboxes.get(id))?.signingAppliedState).toContain(`${environment.id}=7`);
		expect(logged.mock.calls.flat().join("\n")).toContain('background work "signing-versions" failed');
		logged.mockRestore();
	});
});
