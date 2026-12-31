/** Snapshots. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";
import { SandboxBase } from "./base-images.ts";
import { accountQuery, cursor, id, limit, nextCursor } from "./common.ts";
import { SandboxResources, SandboxSizeName, SandboxType } from "./sandbox-shapes.ts";
import { CreatedBy } from "./sandboxes.ts";

export const SnapshotKind = Type.Union([Type.Literal("automatic"), Type.Literal("saved")], {
	title: "SnapshotKind",
	description:
		"`automatic`: one of a sandbox's own history, taken at each stop or pause and when asked for; the newest is what " +
		"a resume, or a fork of a stopped sandbox, uses, and older ones expire. `saved`: kept under a name until " +
		"deleted, and usable as a template for new sandboxes, even after its sandbox is deleted.",
});

export const SnapshotState = Type.Union(
	[Type.Literal("creating"), Type.Literal("ready"), Type.Literal("failed"), Type.Literal("deleting")],
	{ title: "SnapshotState" },
);

/**
 * A snapshot's own labels, given when it is taken or saved: what Kantel can't know about the files it holds, such as
 * the commit a checkout in it is at, for a client to read back.
 */
const snapshotLabels = Type.Record(Type.String(), Type.String({ maxLength: 500 }), {
	maxProperties: 20,
	description:
		"Your own key-value pairs (at most 20, values up to 500 characters), such as `git.base` for the commit a checkout in it is at. Kantel keeps them as given.",
});

export const SnapshotHost = Type.Object(
	{
		hostId: Type.Optional(
			Type.String({ description: "The host; absent where the caller may not be told it (a shared host)." }),
		),
		hostName: Type.Optional(Type.String({ description: "Its name, where `hostId` is given." })),
		state: Type.Union([Type.Literal("held"), Type.Literal("fetching")], {
			description: "`held`: the host has the snapshot's disk. `fetching`: it is copying it from another host.",
		}),
		memory: Type.Boolean({
			description:
				"Whether a sandbox made from it there restores its memory: on the host it was taken on, or a copy whose " +
				"memory came too, which a host fetches only where it restores. Always false for a snapshot without memory.",
		}),
	},
	{ title: "SnapshotHost", description: "A host a saved snapshot is on (`Snapshot.hosts`)." },
);

export const Snapshot = Type.Object(
	{
		id: id("The snapshot's ID, such as `snap_2h8d6f`."),
		accountId: Type.String(),
		kind: SnapshotKind,
		name: Type.Optional(Type.String({ description: "A saved snapshot's name, unique in its account." })),
		description: Type.Optional(Type.String()),
		labels: Type.Optional(snapshotLabels),
		sandboxId: Type.Optional(Type.String({ description: "The sandbox it was taken of; absent once that is deleted." })),
		sandboxName: Type.Optional(
			Type.String({
				description:
					"Only on a saved snapshot in a list (`listSnapshots`) that has a `sandboxId`: that sandbox's name, empty where " +
					"the caller may not read the sandbox. Absent from a gateway before it.",
			}),
		),
		sandboxType: SandboxType,
		state: SnapshotState,
		trigger: Type.Optional(
			Type.Union([Type.Literal("periodic"), Type.Literal("stop"), Type.Literal("manual"), Type.Literal("save")], {
				description:
					"What took it: `stop` a stop or a pause, `manual` someone who asked, `save` a saved snapshot. `periodic` is one taken as it ran, which Kantel doesn't do now.",
			}),
		),
		memory: Type.Boolean({ description: "Whether it holds the sandbox's memory as well as its disk (a pause)." }),
		// The machine of the microVM it was taken of (a template's may differ from its size's): a sandbox made or forked
		// from it gets it, unless it asks for another size.
		size: Type.Optional(SandboxSizeName),
		resources: Type.Optional(SandboxResources),
		minMemoryMb: Type.Optional(
			Type.Integer({
				minimum: 1,
				description:
					"A saved microVM snapshot's least memory, in MB, as its save gave it (`SaveSnapshotBody.minMemoryMb`): a create or fork from it with less is refused (`invalid`) before anything is made, rather than started on a machine its work can't run in. Absent: any.",
			}),
		),
		sizeBytes: Type.Optional(
			Type.Integer({
				description:
					"The space it takes on its host's disk now, kept up to date from what the host measures: the blocks its files have allocated, each file linked into several snapshots counted once, for one of them (a saved snapshot before an automatic one, then the oldest). So a saved snapshot kept from a sandbox's history counts the files it shares with its source, and its source only what is its own; a size can change when a snapshot it shares files with is deleted. A copy that shares disk blocks without sharing the file (a reflinked copy) counts in full. Memory not yet written to the disk counts nothing. Absent while it is unknown.",
			}),
		),
		uses: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"How many sandboxes were made or forked from it, or upgraded into it, deleted ones included. Absent from a gateway before it.",
			}),
		),
		createdAt: Timestamp,
		takenAt: Type.Optional(
			Type.Integer({
				description:
					"When the state it holds was taken, in milliseconds. `createdAt` (when it was taken or saved), except for a saved snapshot copied from an earlier one (a stopped sandbox's newest, or `snapshotId` from its history), which keeps that one's time. Absent for a saved snapshot from before this was kept.",
			}),
		),
		// Who saved or took it: absent for an automatic one, and for one saved before this was kept.
		createdBy: Type.Optional(CreatedBy),
		expiresAt: Type.Optional(Timestamp),
		base: Type.Optional(SandboxBase),
		poolId: Type.Optional(
			Type.String({
				description:
					"The pool it belongs to (`Pool`): its host's when it was taken. A sandbox made or forked from it goes only in " +
					"that pool. Absent for one taken before pools, which is in the pool of the host holding it.",
			}),
		),
		hosts: Type.Optional(
			Type.Array(SnapshotHost, {
				description:
					"Only in a saved snapshot's details (`getSnapshot`), and in a list asked for them (`listSnapshots` with `hosts`): the hosts it is on, the one it was taken on first, then " +
					"each with a copy, or fetching one, as they last reported: none until its host has reported it, usually within a minute of the save. An isolate's is listed on the host it was taken on. Kantel keeps a saved snapshot on two hosts of " +
					"its pool where the account's `snapshotCopies` is on and the pool has two or more that can hold it.",
			}),
		),
	},
	{ title: "Snapshot" },
);

export const SnapshotPage = Type.Object({ items: Type.Array(Snapshot), nextCursor }, { title: "SnapshotPage" });

export const SnapshotPath = Type.Object({ snapshotId: id("The snapshot's ID.") }, { title: "SnapshotPath" });

export const ListSnapshotsQuery = Type.Object(
	{
		account: accountQuery,
		kind: Type.Optional(SnapshotKind),
		sandboxId: Type.Optional(Type.String()),
		hosts: Type.Optional(
			Type.Boolean({
				description:
					"Give each saved snapshot its `hosts`, as its details have them. A gateway from before this leaves them out.",
			}),
		),
		limit,
		cursor,
	},
	{ title: "ListSnapshotsQuery" },
);

/** A live snapshot's choice to keep a microVM's memory as well as its disk. */
const keepMemory = Type.Optional(
	Type.Boolean({
		description:
			"Keep the running microVM's memory as well as its disk, so a sandbox made from the snapshot carries on where " +
			"it left off instead of booting, on the same machine size only. Default false: the disk alone, which is " +
			"several GB smaller and makes sandboxes of any size.",
	}),
);

export const TakeSnapshotBody = Type.Object(
	{
		description: Type.Optional(Type.String({ maxLength: 500 })),
		labels: Type.Optional(snapshotLabels),
		memory: keepMemory,
	},
	{ title: "TakeSnapshotBody" },
);

export const SaveSnapshotBody = Type.Object(
	{
		name: Type.String({ minLength: 1, maxLength: 63, pattern: "^[a-z0-9][a-z0-9-_.]*$" }),
		sandboxId: Type.String({ description: "The sandbox to save, running or stopped." }),
		snapshotId: Type.Optional(
			Type.String({ description: "Save this snapshot of the sandbox's history. Default: its state now." }),
		),
		description: Type.Optional(Type.String({ maxLength: 500 })),
		labels: Type.Optional(snapshotLabels),
		replace: Type.Optional(Type.Boolean({ description: "Replace a saved snapshot of the same name." })),
		minMemoryMb: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: 4_194_304,
				description:
					"The least memory, in MB, a sandbox made or forked from this snapshot may have, such as 16384 for a monorepo whose type-check needs 13 GB: a create or fork asking for less, by size or `resources`, is refused (`invalid`) before anything is made. A microVM's only. Default: a replace keeps the least of the snapshot it replaces, else none; 0 is none.",
			}),
		),
		memory: Type.Optional(
			Type.Boolean({
				description:
					"Saving a running microVM: keep its memory as well as its disk, so a sandbox made from the snapshot " +
					"carries on where it left off instead of booting, on the same machine size only. Default false: the " +
					"disk alone, which is several GB smaller and makes sandboxes of any size. A stopped sandbox or a " +
					"snapshot of its history is saved as that snapshot is.",
			}),
		),
	},
	{ title: "SaveSnapshotBody" },
);

export const SnapshotFilesQuery = Type.Object(
	{
		path: Type.Optional(
			Type.String({ description: "A directory; default a microVM's `/home/user` or an isolate's `/workspace`." }),
		),
		limit,
		cursor,
	},
	{ title: "SnapshotFilesQuery" },
);

export type Snapshot = Static<typeof Snapshot>;
export type SnapshotHost = Static<typeof SnapshotHost>;
export type SnapshotKind = Static<typeof SnapshotKind>;
