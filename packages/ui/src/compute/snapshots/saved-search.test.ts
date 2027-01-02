import { expect, it } from "vitest";
import type { SavedSnapshot } from "../compute-model.ts";
import { labelsText, savedMatching } from "./saved-search.ts";

const saved = (name: string, more: Partial<SavedSnapshot> = {}): SavedSnapshot => ({
	...{ id: name, name, accountId: "acc", sandboxName: "builder", kind: "microvm", createdAt: 0, sizeBytes: 1, uses: 0 },
	...more,
});

it("finds saved snapshots by name, description, source or label, whatever the case, in the order given", () => {
	const entries = [
		saved("ci-web", { labels: { commit: "c0ffee", team: "Web" } }),
		saved("node-base", { sandboxName: "web-dev" }),
		saved("python", { description: "Warm caches" }),
	];
	const found = (search: string) => savedMatching(entries, search).map(({ name }) => name);
	expect(found("  WEB ")).toEqual(["ci-web", "node-base"]);
	expect(found("team=web")).toEqual(["ci-web"]);
	expect(found("c0ff")).toEqual(["ci-web"]);
	expect(found("warm")).toEqual(["python"]);
	expect(found("builder")).toEqual(["ci-web", "python"]);
	expect(found("rust")).toEqual([]);
	expect(found(" ")).toEqual(["ci-web", "node-base", "python"]);
	// Two labels side by side aren't one text.
	expect(found("c0ffee, team")).toEqual([]);
	// Cached labelsText keeps keys sorted and omits empty label maps.
	expect(labelsText(entries[0]!)).toBe("commit=c0ffee, team=Web");
	expect(labelsText(entries[0]!)).toBe("commit=c0ffee, team=Web");
	expect(labelsText(saved("empty", { labels: {} }))).toBeUndefined();
});
