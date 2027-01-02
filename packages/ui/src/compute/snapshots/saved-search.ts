// The search over an account's saved snapshots.

import type { SavedSnapshot } from "../compute-model.ts";

/** A saved snapshot's labels as `key=value, …`, or undefined with none. */
export function labelsText(entry: Pick<SavedSnapshot, "labels">): string | undefined {
	const pairs = Object.entries(entry.labels ?? {})
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => `${key}=${value}`);
	return pairs.length === 0 ? undefined : pairs.join(", ");
}

/**
 * The snapshots with `search` in their name, their description, the name of the sandbox they were saved from or a label
 * (`team=web`, or a part of it), trimmed and case-blind. Empty leaves them all.
 */
export function savedMatching(entries: readonly SavedSnapshot[], search: string): readonly SavedSnapshot[] {
	const needle = search.trim().toLowerCase();
	if (needle === "") return entries;
	return entries.filter((entry) =>
		[
			entry.name,
			entry.description ?? "",
			entry.sandboxName,
			...Object.entries(entry.labels ?? {}).map(([key, value]) => `${key}=${value}`),
		].some((text) => text.toLowerCase().includes(needle)),
	);
}
