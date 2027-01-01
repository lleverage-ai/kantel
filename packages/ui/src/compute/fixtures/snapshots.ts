// Snapshots: those each sandbox took, those saved with a name, and the hosts a saved one is on.

import { AUTOMATIC_SNAPSHOT_TTL_MS } from "@kantel/contracts";
import { DAY, HOUR } from "../../primitives/format.ts";
import type {
	Sandbox,
	SandboxKind,
	SandboxSnapshot,
	SavedSnapshot,
	SnapshotHost,
	SnapshotsSource,
} from "../compute-model.ts";
import { heldElsewhere, SNAPSHOT_FILE_MAX_BYTES } from "../compute-model.ts";
import { LLEVERAGE, PERSONAL, VIEWER } from "./accounts.ts";
import { sampleFolder, samplePart } from "./files.ts";
import { nextId } from "./ids.ts";
import { BROWSER_IMAGE_LATEST, movedBase, onBase, SANDBOX_IMAGE_LATEST } from "./images.ts";
import { sampleSpec } from "./machines.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { API_SERVER, BROWSER_AGENT, DEV_STACK, PERSONAL_OLD, RENDER } from "./sandbox-samples.ts";
import { type FixtureClock, type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

export const SAVED: readonly SavedSnapshot[] = [
	{
		id: "ssn_node22_base",
		name: "node22-base",
		accountId: LLEVERAGE.id,
		sandboxName: "base-builder",
		kind: "microvm",
		createdAt: FIXTURE_NOW - 12 * DAY,
		createdBy: "Alex Kemp",
		sizeBytes: 3.4 * 1024 ** 3,
		uses: 214,
		base: onBase("sandbox", SANDBOX_IMAGE_LATEST, "2026.10.22.802", { days: 13, versions: 10 }),
	},
	{
		id: "ssn_dev_stack_warm",
		name: "dev-stack-warm",
		accountId: LLEVERAGE.id,
		sandboxId: DEV_STACK.id,
		sandboxName: DEV_STACK.name,
		kind: "microvm",
		description: "Dev stack built, Turbo cache warm",
		labels: { "git.base": "9540593c" },
		createdAt: FIXTURE_NOW - 2 * DAY,
		createdBy: "Tom Davies",
		sizeBytes: 11.8 * 1024 ** 3,
		uses: 37,
		memory: true,
		machine: { vcpus: 16, memoryMb: 32_768 },
	},
	{
		id: "ssn_playwright",
		name: "playwright-chrome",
		accountId: LLEVERAGE.id,
		sandboxId: BROWSER_AGENT.id,
		sandboxName: BROWSER_AGENT.name,
		kind: "microvm",
		createdAt: FIXTURE_NOW - 8 * HOUR,
		createdBy: "Bethan Price",
		sizeBytes: 5.1 * 1024 ** 3,
		uses: 9,
		base: onBase("browser", BROWSER_IMAGE_LATEST, BROWSER_IMAGE_LATEST.version),
	},
	{
		id: "ssn_py_tools",
		name: "python-tools",
		accountId: LLEVERAGE.id,
		sandboxName: "scratch-py",
		kind: "isolate",
		createdAt: FIXTURE_NOW - 30 * DAY,
		createdBy: "Dean Smit",
		sizeBytes: 86 * 1024 ** 2,
		uses: 1_032,
	},
	{
		id: "ssn_wine",
		name: "wine-paint-net",
		accountId: PERSONAL.id,
		sandboxId: PERSONAL_OLD.id,
		sandboxName: PERSONAL_OLD.name,
		kind: "microvm",
		createdAt: FIXTURE_NOW - 5 * DAY,
		createdBy: "Tom Davies",
		sizeBytes: 7.2 * 1024 ** 3,
		uses: 2,
	},
];

/**
 * The hosts each saved snapshot is on, as a super-admin sees them: most on two, the one saved with memory restoring it
 * on both, one with its copy still on its way, and an isolate on its own host.
 */
export const SAVED_HOSTS: Readonly<Record<string, readonly SnapshotHost[]>> = {
	ssn_node22_base: [
		{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "held", memory: false },
		{ hostId: "hst_hetzner_2", hostName: "hetzner-fsn1-02", state: "held", memory: false },
	],
	ssn_dev_stack_warm: [
		{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "held", memory: true },
		{ hostId: "hst_hetzner_2", hostName: "hetzner-fsn1-02", state: "held", memory: true },
	],
	ssn_playwright: [
		{ hostId: "hst_hetzner_2", hostName: "hetzner-fsn1-02", state: "held", memory: false },
		{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "fetching", memory: false },
	],
	ssn_py_tools: [{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "held", memory: false }],
	ssn_wine: [
		{ hostId: "hst_home", hostName: "home-server", state: "held", memory: false },
		{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "held", memory: false },
	],
};

/** A sandbox's snapshot as the API takes one: on a stop or a pause, or when asked. */
const snapshotOf = (box: Sandbox, id: string, takenAt: number, reason: "stop" | "manual"): SandboxSnapshot => ({
	id,
	sandboxId: box.id,
	takenAt,
	reason,
	sizeBytes: Math.round((sampleSpec(box).diskGb * 1024 ** 3 * 0.09) / 1024) * 1024,
	expiresAt: takenAt + AUTOMATIC_SNAPSHOT_TTL_MS,
});

/** What some sandboxes had taken before their newest, by how long before it. */
const EARLIER: Readonly<Record<string, readonly (readonly ["stop" | "manual", number])[]>> = {
	[API_SERVER.id]: [
		["stop", HOUR],
		["manual", 2 * HOUR],
		["stop", 3 * HOUR],
	],
	[DEV_STACK.id]: [["stop", 24 * HOUR]],
	[RENDER.id]: [
		["stop", 22 * HOUR],
		["stop", 49 * HOUR],
	],
	[BROWSER_AGENT.id]: [["stop", 5 * HOUR]],
};

/** Each sandbox's history, newest first: none for one that never stopped. api-server's newest was asked for. */
function historyFor(box: Sandbox): readonly SandboxSnapshot[] {
	const { snapshot } = box;
	if (snapshot === undefined) return [];
	const newest = snapshot.takenAt ?? box.createdAt;
	return [
		snapshotOf(box, snapshot.id, newest, box.id === API_SERVER.id ? "manual" : "stop"),
		...(EARLIER[box.id] ?? []).map(([reason, before], at) =>
			snapshotOf(box, `${snapshot.id}_${at + 1}`, newest - before, reason),
		),
	];
}

/** The saved snapshots a source starts with. */
export const seedSaved = (options: ComputeFixtureOptions, { at, moved }: FixtureClock): Map<string, SavedSnapshot> =>
	new Map((options.empty === true ? [] : SAVED).map((entry) => [entry.id, movedBase(moved(entry, ["createdAt"]), at)]));

/** What each of the sandboxes a source starts with has taken. */
export const seedHistory = (sandboxes: FixtureState["sandboxes"]): Map<string, SandboxSnapshot[]> =>
	new Map([...sandboxes.values()].map((box) => [box.id, [...historyFor(box)]]));

/** Its state now, as a stop or a pause takes it, first in its history and its newest. */
export const snapshotNow = ({ history, now }: FixtureState, box: Sandbox): Pick<Sandbox, "snapshot"> => {
	const snap = snapshotOf(box, nextId("snp"), now(), "stop");
	history.set(box.id, [snap, ...(history.get(box.id) ?? [])]);
	return { snapshot: { id: snap.id, takenAt: snap.takenAt } };
};

export function createSnapshotFixtures({ sandboxes, history, saved, gate, now, moved }: FixtureState): SnapshotsSource {
	/** The kind of sandbox a snapshot is of: a saved one's own, or its sandbox's. */
	const snapshotKind = (snapshotId: string): SandboxKind | undefined => {
		const named = saved.get(snapshotId);
		if (named !== undefined) return named.kind;
		for (const box of sandboxes.values()) {
			if (box.snapshot?.id === snapshotId || history.get(box.id)?.some((snap) => snap.id === snapshotId)) {
				return box.kind;
			}
		}
		return undefined;
	};
	return {
		saved: (accountId) =>
			gate(() =>
				[...saved.values()].filter((entry) => entry.accountId === accountId).sort((a, b) => b.createdAt - a.createdAt),
			),
		history: (sandboxId) => gate(() => ({ items: [...(history.get(sandboxId) ?? [])] })),
		save: (sandboxId, name, options) =>
			gate(() => {
				const box = find(sandboxes, sandboxId, "sandbox");
				if ([...saved.values()].some((entry) => entry.accountId === box.accountId && entry.name === name)) {
					throw new Error(`There's already a saved snapshot called ${name}.`);
				}
				const entry: SavedSnapshot = {
					id: nextId("ssn"),
					name,
					accountId: box.accountId,
					sandboxId: box.id,
					sandboxName: box.name,
					kind: box.kind,
					createdAt: now(),
					createdBy: VIEWER.name,
					sizeBytes: Math.round(sampleSpec(box).diskGb * 1024 ** 3 * 0.1),
					uses: 0,
					...(options?.memory === true ? { memory: true } : {}),
					// Saved on the base the sandbox is on now.
					...(box.base === undefined ? {} : { base: box.base }),
				};
				saved.set(entry.id, entry);
				return entry;
			}),
		removeSaved: (id) =>
			gate(() => {
				saved.delete(id);
			}),
		removeSnapshot: (id) =>
			gate(() => {
				for (const [sandboxId, list] of history) {
					history.set(
						sandboxId,
						list.filter((snap) => snap.id !== id),
					);
				}
			}),
		list: (snapshotId, path) =>
			gate(() => ({
				items: sampleFolder(snapshotKind(snapshotId), path).map((entry) => moved(entry, ["modifiedAt"])),
			})),
		kindOf: (snapshotId) => gate(() => snapshotKind(snapshotId) ?? "microvm"),
		survivor: ({ id, hostId }) =>
			gate(() =>
				[...saved.values()]
					.filter((entry) => entry.sandboxId === id && heldElsewhere(SAVED_HOSTS[entry.id] ?? [], hostId))
					.sort((a, b) => b.createdAt - a.createdAt)
					.at(0),
			),
		// One saved here is on the sandbox's host alone until a copy is asked for.
		hosts: (snapshotId) =>
			gate(() => {
				const entry = saved.get(snapshotId);
				if (entry === undefined) throw new Error(`No saved snapshot ${snapshotId}.`);
				return (
					SAVED_HOSTS[snapshotId] ?? [
						{ hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01", state: "held", memory: entry.memory === true },
					]
				);
			}),
		read: (_snapshotId, path, range) => gate(() => samplePart(path, range)),
		maxFileBytes: SNAPSHOT_FILE_MAX_BYTES,
	};
}
