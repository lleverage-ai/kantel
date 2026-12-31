/** Snapshots. */
import {
	FileContent,
	FileList,
	ListSnapshotsQuery,
	ReadSnapshotFileQuery,
	SandboxPath,
	SaveSnapshotBody,
	Snapshot,
	SnapshotFilesQuery,
	SnapshotPage,
	SnapshotPath,
	TakeSnapshotBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, lifecycleErrors, readErrors, scope } from "./common.ts";

export const listSnapshots = defineRoute({
	operationId: "listSnapshots",
	method: "GET",
	path: "/snapshots",
	tag: "snapshots",
	summary: "List snapshots",
	description: describe(
		"The account's snapshots, newest first: saved ones, one sandbox's history (`sandboxId`), or both.",
		scope("snapshots:read"),
	),
	query: ListSnapshotsQuery,
	answer: { status: 200, description: "A page of snapshots.", schema: SnapshotPage },
	errors: ["invalid", "forbidden"],
});

export const takeSnapshot = defineRoute({
	operationId: "takeSnapshot",
	method: "POST",
	path: "/sandboxes/{sandboxId}/snapshots",
	tag: "snapshots",
	summary: "Take a snapshot now",
	description: describe(
		"Adds a snapshot of the sandbox's disk to its history now, without stopping it. Kantel also takes them by itself.",
		scope("snapshots:write"),
	),
	params: SandboxPath,
	body: TakeSnapshotBody,
	idempotent: true,
	answer: { status: 201, description: "The snapshot, being taken.", schema: Snapshot },
	// `exhausted`: its host hasn't the disk free for it.
	errors: [...lifecycleErrors, "exhausted"],
});

export const saveSnapshot = defineRoute({
	operationId: "saveSnapshot",
	method: "POST",
	path: "/snapshots",
	tag: "snapshots",
	summary: "Save a snapshot",
	description: describe(
		"Keeps a sandbox's state now, or one snapshot of its history, under a name until it is deleted. New sandboxes",
		"start from it with `from: <name>`. A name in use is `conflict` unless `replace`.",
		scope("snapshots:write"),
	),
	body: SaveSnapshotBody,
	idempotent: true,
	answer: { status: 201, description: "The saved snapshot.", schema: Snapshot },
	errors: [...lifecycleErrors, "exhausted"],
});

export const getSnapshot = defineRoute({
	operationId: "getSnapshot",
	method: "GET",
	path: "/snapshots/{snapshotId}",
	tag: "snapshots",
	summary: "Get a snapshot",
	description: describe(scope("snapshots:read")),
	params: SnapshotPath,
	answer: { status: 200, description: "The snapshot.", schema: Snapshot },
	errors: readErrors,
});

export const listSnapshotFiles = defineRoute({
	operationId: "listSnapshotFiles",
	method: "GET",
	path: "/snapshots/{snapshotId}/files",
	tag: "snapshots",
	summary: "List a snapshot's files",
	description: describe("One directory of the snapshot's disk, for a file browser.", scope("snapshots:read")),
	params: SnapshotPath,
	query: SnapshotFilesQuery,
	answer: { status: 200, description: "The directory's entries.", schema: FileList },
	errors: [...readErrors, "not_supported"],
});

export const readSnapshotFile = defineRoute({
	operationId: "readSnapshotFile",
	method: "GET",
	path: "/snapshots/{snapshotId}/file",
	tag: "snapshots",
	summary: "Read a file from a snapshot",
	description: describe("A file of up to 1 MiB from the snapshot's disk.", scope("snapshots:read")),
	params: SnapshotPath,
	query: ReadSnapshotFileQuery,
	answer: { status: 200, description: "The file.", schema: FileContent },
	errors: [...readErrors, "not_supported"],
});

export const deleteSnapshot = defineRoute({
	operationId: "deleteSnapshot",
	method: "DELETE",
	path: "/snapshots/{snapshotId}",
	tag: "snapshots",
	summary: "Delete a snapshot",
	description: describe(
		"Deletes a saved snapshot, or one of a sandbox's history. A sandbox's newest snapshot, which a resume needs, is",
		"`conflict` while the sandbox is stopped.",
		scope("snapshots:write"),
	),
	params: SnapshotPath,
	answer: { status: 204, description: "Deleted." },
	errors: changeErrors,
});

export const snapshotRoutes = {
	listSnapshots,
	takeSnapshot,
	saveSnapshot,
	getSnapshot,
	listSnapshotFiles,
	readSnapshotFile,
	deleteSnapshot,
} as const;
