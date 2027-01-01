/**
 * Cross-replica turn-taking for periodic background passes: the first gateway to claim a pass's `settings` row once
 * `everyMs` has elapsed runs it, and the rest skip.
 */
import type { ComputeStore, StoredSetting } from "./store.ts";

/**
 * Whether this gateway is to make the `id` pass now due every `everyMs`: the first to say so, by any gateway's last.
 * Preserves the setting's `value` and answers the claimed setting (undefined when another gateway made it recently).
 */
export async function takePass(
	store: Pick<ComputeStore, "settings">,
	id: StoredSetting["id"],
	everyMs: number,
	at: number,
): Promise<StoredSetting | undefined> {
	const turn: StoredSetting = { id, value: "", updatedAt: at, updatedBy: "gateway" };
	const last = await store.settings.get(id);
	if (last === undefined) return (await store.settings.insert(turn)) ? turn : undefined;
	// Either way, so a gateway whose clock was ahead holds none off for longer.
	const due = ({ updatedAt }: { readonly updatedAt: number }) => Math.abs(at - updatedAt) >= everyMs;
	if (!due(last)) return undefined;
	return store.settings.update(id, (latest) => (due(latest) ? { ...turn, value: latest.value } : undefined), last);
}
