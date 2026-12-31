/** What the snapshot tests share: a stub backend whose snapshots have sizes, and saves as older gateways left them. */
import { KantelError } from "@kantel/contracts";
import type { SandboxBackend, SharedSnapshotBytes, TakenSnapshot } from "../src/backend.ts";
import type { ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

/** A snapshot's ref on its backend; fails the test when it has none. */
export async function refOf(store: ComputeStore, snapshotId: string): Promise<string> {
	const ref = (await store.snapshots.get(snapshotId))?.ref;
	if (ref === undefined) throw new Error(`no ref for ${snapshotId}`);
	return ref;
}

/**
 * The stub, its keeps and live saves `next.bytes` big (and with `next.unique`, that much their own and the files
 * `next.shared` names shared), recording the refs it deletes and counting live saves. `oldHost`: no `snapshot.keep`,
 * so a save shares its source's bytes. `failing.deletes`: a delete fails, as with its host away. `gate`: a live save
 * waits for it.
 */
export function sizedBackend(options: { oldHost?: boolean } = {}) {
	const stub = createStubBackend();
	const next: { bytes: number; unique?: number; shared: (ref: string) => SharedSnapshotBytes[] } = {
		bytes: 0,
		shared: () => [],
	};
	const released: string[] = [];
	const failing = { deletes: false };
	const takes = { count: 0, gate: undefined as Promise<void> | undefined };
	// What the host says each snapshot takes in full now (`snapshotSizes`), or that it can't answer.
	const measured = { sizes: undefined as Map<string, number> | undefined, offline: false };
	const sized = (taken: TakenSnapshot): TakenSnapshot => ({
		...taken,
		sizeBytes: next.bytes,
		...(next.unique === undefined ? {} : { uniqueBytes: next.unique, shared: next.shared(taken.ref) }),
	});
	const { keepSnapshot, ...withoutKeep } = stub;
	const backend: SandboxBackend = {
		...withoutKeep,
		...(options.oldHost === true || keepSnapshot === undefined
			? {}
			: { keepSnapshot: async (ref: string) => sized((await keepSnapshot(ref)) ?? { ref, sizeBytes: 0 }) }),
		takeSnapshot: async (sandboxId, taking) => {
			takes.count += 1;
			const taken = sized(await stub.takeSnapshot(sandboxId, taking));
			await takes.gate;
			return taken;
		},
		snapshotSizes: async () => {
			if (measured.offline) throw new KantelError("unavailable", "The host is away");
			return measured.sizes;
		},
		deleteSnapshot: async (ref) => {
			if (failing.deletes) throw new KantelError("unavailable", "The host is away");
			released.push(ref);
			await stub.deleteSnapshot(ref);
		},
	};
	return { backend, next, released, failing, takes, measured };
}

/**
 * A save of a stopped sandbox as an older control plane stored it: its pause's bytes (the pause's ref, shared), said to
 * hold no memory. Saves now keep their own ref (`keepSnapshot`), so the records sharing one are older ones.
 */
export async function asOlderSave(store: ReturnType<typeof createMemoryStore>, savedId: string): Promise<void> {
	const stored = await store.snapshots.get(savedId);
	if (stored?.sandboxId === undefined) throw new Error("no saved snapshot");
	const sandbox = await store.sandboxes.get(stored.sandboxId);
	const pause =
		sandbox?.latestSnapshotId === undefined ? undefined : await store.snapshots.get(sandbox.latestSnapshotId);
	if (pause?.ref === undefined) throw new Error("no pause");
	await store.snapshots.put({ ...stored, ref: pause.ref, memory: false });
}
