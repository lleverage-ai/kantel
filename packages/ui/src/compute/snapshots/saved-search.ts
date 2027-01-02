// The search over an account's saved snapshots.

import type { SavedSnapshot } from "../compute-model.ts";

/** One collator for every label comparison, avoiding per-call collator setup across thousands of rows. */
const byText = new Intl.Collator();

const labelsCache = new WeakMap<object, string | undefined>();
const searchHaystackCache = new WeakMap<SavedSnapshot, string>();

/** A saved snapshot's labels as `key=value, …`, or undefined with none. */
export function labelsText(entry: Pick<SavedSnapshot, "labels">): string | undefined {
	const { labels } = entry;
	if (labels === undefined) return undefined;
	if (labelsCache.has(labels)) return labelsCache.get(labels);
	const pairs = Object.entries(labels)
		.sort(([a], [b]) => byText.compare(a, b))
		.map(([key, value]) => `${key}=${value}`);
	const text = pairs.length === 0 ? undefined : pairs.join(", ");
	labelsCache.set(labels, text);
	return text;
}

/**
 * Lowercased searchable fields joined by NUL and cached per snapshot so typing in search does one substring check per
 * row without allocating, while fields never run together across a separator.
 */
function haystackOf(entry: SavedSnapshot): string {
	let haystack = searchHaystackCache.get(entry);
	if (haystack === undefined) {
		const parts: string[] = [entry.name];
		if (entry.description !== undefined && entry.description !== "") parts.push(entry.description);
		if (entry.sandboxName !== "") parts.push(entry.sandboxName);
		if (entry.labels !== undefined) {
			for (const [key, value] of Object.entries(entry.labels)) {
				parts.push(`${key}=${value}`);
			}
		}
		haystack = parts.join("\0").toLowerCase();
		searchHaystackCache.set(entry, haystack);
	}
	return haystack;
}

/**
 * The snapshots with `search` in their name, their description, the name of the sandbox they were saved from or a label
 * (`team=web`, or a part of it), trimmed and case-blind. Empty leaves them all.
 */
export function savedMatching(entries: readonly SavedSnapshot[], search: string): readonly SavedSnapshot[] {
	const needle = search.trim().toLowerCase();
	if (needle === "") return entries;
	// A literal NUL in the query would otherwise match our field separator.
	if (needle.includes("\0")) {
		return entries.filter((entry) =>
			haystackOf(entry)
				.split("\0")
				.some((part) => part.includes(needle)),
		);
	}
	return entries.filter((entry) => haystackOf(entry).includes(needle));
}
