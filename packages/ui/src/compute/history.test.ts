import { describe, expect, it } from "vitest";
import type { HistoryPage } from "./compute-model.ts";
import { joinHistory } from "./history.tsx";
import { historiesShown, sandboxTimeline } from "./sandbox-logs.tsx";

const page = (ids: string, more = true): HistoryPage<{ readonly id: string }> => ({
	items: [...ids].map((id) => ({ id })),
	...(more ? { more: async () => page("") } : {}),
});
const ids = (history: HistoryPage<{ readonly id: string }>) => history.items.map((item) => item.id).join("");

describe("a history read again", () => {
	it("keeps what was read past its newest page, takes in what's new and drops what was deleted", () => {
		const read = page("cbaXYZ", false);
		const joined = joinHistory(page("edca"), read);
		expect(ids(joined)).toBe("edcaXYZ");
		// Where it had ended, it still has.
		expect(joined.more).toBeUndefined();
	});

	it("starts over where the two have nothing in common, so another sandbox's isn't added to it", () => {
		expect(ids(joinHistory(page("fed"), page("cba")))).toBe("fed");
		expect(ids(joinHistory(page("fed"), undefined))).toBe("fed");
	});
});

describe("a sandbox's timeline read in parts", () => {
	it("shows nothing from before the time both its commands and its snapshots are read back to", () => {
		const command = (at: number) => ({
			...{ id: `cmd_${at}`, command: "true", startedAt: at, by: "", state: "exited" as const },
			...{ stdout: "", stderr: "", outputCut: false },
		});
		const snapshot = (at: number) => ({
			id: `snap_${at}`,
			sandboxId: "sbx_1",
			takenAt: at,
			reason: "periodic" as const,
			sizeBytes: 1,
			expiresAt: 100,
		});
		const box = { id: "sbx_1", createdAt: 1, createdBy: "Tom" };
		const at = (from?: number) =>
			sandboxTimeline(box, [command(30), command(20)], [snapshot(25), snapshot(5)], [], from).map((entry) => entry.at);
		expect(at(20)).toEqual([30, 25, 20]);
		expect(at()).toEqual([30, 25, 20, 5, 1]);
	});
});

describe("what each of a sandbox's Logs' filters is read back to", () => {
	const history = <T>(value: readonly T[], more?: () => void) => ({
		state: { status: "ready" as const, value },
		reload: () => {},
		pending: false,
		reading: false,
		...(more === undefined ? {} : { more }),
	});
	const none = history<{ at: number }>([]);
	const commands = [{ startedAt: 9 }, { startedAt: 3 }];
	const snapshots = [{ takenAt: 30 }, { takenAt: 20 }];

	it("goes by its own history, so a page of recent snapshots hides no command read, nor commands a snapshot", () => {
		const pressed: string[] = [];
		const ran = history(commands, () => pressed.push("commands"));
		const taken = history(snapshots, () => pressed.push("snapshots"));
		expect(historiesShown("commands", ran, taken, none).from).toBe(3);
		expect(historiesShown("events", ran, taken, none).from).toBe(20);
		expect(historiesShown("all", ran, taken, none).from).toBe(20);
		historiesShown("commands", ran, taken, none).more?.();
		historiesShown("events", ran, taken, none).more?.();
		// Together, the one that is read back less far.
		historiesShown("all", ran, taken, none).more?.();
		expect(pressed).toEqual(["commands", "snapshots", "snapshots"]);
	});

	it("has no more to read, nor a failure to say, of a history it doesn't show", () => {
		const ran = history(commands);
		const taken = { ...history(snapshots, () => {}), reading: true, failed: new Error("no") };
		expect(historiesShown("commands", ran, taken, none)).toEqual({ from: 0, reading: false });
		expect(historiesShown("events", ran, taken, none)).toMatchObject({
			from: 20,
			reading: true,
			failed: new Error("no"),
		});
	});
});
