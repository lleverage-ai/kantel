// The hosts a saved snapshot is on, and when its state is from, one row each.
import { describe, expect, it } from "vitest";
import { heldOn, viewOf } from "../src/snapshots/snapshot-views.ts";
import type { StoredDiskHolder, StoredSnapshot } from "../src/store.ts";

type Holder = Pick<StoredDiskHolder, "hostId" | "version" | "state">;
const disk = (hostId: string, state: Holder["state"] = "held") => ({ hostId, version: "disk", state }) as Holder;
const memory = (hostId: string, state: Holder["state"] = "held") => ({ hostId, version: "memory", state }) as Holder;
const held = (hostId: string, withMemory: boolean) => ({ hostId, state: "held", memory: withMemory });
const fetching = (hostId: string) => ({ hostId, state: "fetching", memory: false });

describe("the hosts a saved snapshot is on", () => {
	it.each([
		["the one it was taken on first", {}, [disk("b"), disk("a")], [held("a", true), held("b", false)]],
		[
			"with memory where a copy's is there too",
			{},
			[disk("a"), disk("b"), memory("b")],
			[held("a", true), held("b", true)],
		],
		["without it where that is on its way", {}, [disk("b"), memory("b", "fetching")], [held("b", false)]],
		[
			"with none where it holds none",
			{ memory: false },
			[disk("a"), memory("b"), disk("b")],
			[held("a", false), held("b", false)],
		],
		["those fetching it", {}, [disk("a"), disk("b", "fetching"), memory("b")], [held("a", true), fetching("b")]],
		["not those deleting it", {}, [disk("a", "deleting"), disk("b")], [held("b", false)]],
		["none, no host holding it", {}, [], []],
		["the one its ref names, which reports none", { ref: "a/snap" }, [], [held("a", true)]],
		["those that report it, of a ref naming one", { ref: "a/snap" }, [disk("b")], [held("b", false)]],
		[
			"an isolate's own, whatever is reported",
			{ sandboxType: "isolate", memory: false },
			[disk("b")],
			[held("a", false)],
		],
	] as const)("are %s", (_name, over, holders, hosts) => {
		const snapshot = { ref: "snap", sandboxType: "microvm", memory: true, ...over } as const;
		expect(heldOn(snapshot, "a", holders)).toEqual(hosts);
	});

	it("are none of one whose host isn't known and that none reports", () => {
		expect(heldOn({ ref: "a/snap", sandboxType: "microvm", memory: true }, undefined, [])).toEqual([]);
	});
});

describe("a snapshot's state", () => {
	it.each([
		["when it was taken", { kind: "saved", takenAt: 3 }, 3],
		["when an automatic one was made, where that isn't kept", { kind: "automatic" }, 5],
		["not known of a saved one, where that isn't kept", { kind: "saved" }, undefined],
	] as const)("is from %s", (_name, over, takenAt) => {
		const snapshot = { id: "snap", createdAt: 5, ...over } as unknown as StoredSnapshot;
		expect(viewOf(snapshot, 2, undefined)).toMatchObject({ id: "snap", uses: 2, createdAt: 5 });
		expect(viewOf(snapshot, 2, undefined).takenAt).toBe(takenAt);
	});
});
