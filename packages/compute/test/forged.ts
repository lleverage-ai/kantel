import type { ComputeStore, StoredSandbox } from "../src/store.ts";

/**
 * Changes a stored sandbox to what this version never writes, such as an older gateway's record: put, which isn't held
 * to the rules (`sandbox-checks.ts`).
 */
export async function forged(
	store: Pick<ComputeStore, "sandboxes">,
	id: string,
	change: (current: StoredSandbox) => StoredSandbox,
): Promise<void> {
	const current = await store.sandboxes.get(id);
	if (current === undefined) throw new Error(`There is no sandbox ${id}`);
	await store.sandboxes.put(change(current));
}
