// A sandbox's snapshots, the saved ones, and the files in one.

import { KantelApiError, type Snapshot } from "@kantel/api/sdk";
import {
	FilesRefusedError,
	FileTooLargeError,
	heldElsewhere,
	SNAPSHOT_FILE_MAX_BYTES,
	type SnapshotsSource,
} from "@kantel/ui";
import { absolute, contentBytes, folderPages, refusedPath } from "./files.ts";
import { baseFieldOf } from "./images.ts";
import { actorName, after, type Context, historyPage, LIST_PAGE, pagedList } from "./shared.ts";

type UiSandboxSnapshot = Awaited<ReturnType<SnapshotsSource["history"]>>["items"][number];
type UiSnapshotReason = UiSandboxSnapshot["reason"];
type UiSavedSnapshot = Awaited<ReturnType<SnapshotsSource["saved"]>>[number];

/** How many sandboxes are asked for their names at once: what a browser sends one server side by side. */
const NAMES_AT_ONCE = 6;

/**
 * How many of a lost sandbox's saved snapshots each page asks for while looking for a copy another host holds, and how
 * many are asked for one by one, side by side, on an older gateway whose list omits hosts.
 */
const SURVIVORS = 100;
const SURVIVORS_ASKED = 6;

/** Why a snapshot was taken: a sandbox's own is never the API's `save`, and one that doesn't say was taken as it ran. */
function reasonOf(trigger: Snapshot["trigger"]): UiSnapshotReason {
	return trigger === "stop" || trigger === "manual" ? trigger : "periodic";
}

function sandboxSnapshotOf(snapshot: Snapshot, sandboxId: string): UiSandboxSnapshot {
	return {
		id: snapshot.id,
		sandboxId: snapshot.sandboxId ?? sandboxId,
		takenAt: snapshot.createdAt,
		reason: reasonOf(snapshot.trigger),
		// The API leaves the size out while it is unknown.
		sizeBytes: snapshot.sizeBytes ?? 0,
		...(snapshot.expiresAt === undefined ? {} : { expiresAt: snapshot.expiresAt }),
	};
}

function savedSnapshotOf(snapshot: Snapshot, sandboxName: string): UiSavedSnapshot {
	return {
		id: snapshot.id,
		// A saved snapshot always has a name; the ID stands in otherwise.
		name: snapshot.name ?? snapshot.id,
		accountId: snapshot.accountId,
		...(snapshot.sandboxId === undefined ? {} : { sandboxId: snapshot.sandboxId }),
		sandboxName,
		kind: snapshot.sandboxType,
		...(snapshot.description === undefined ? {} : { description: snapshot.description }),
		...(snapshot.labels === undefined ? {} : { labels: snapshot.labels }),
		createdAt: snapshot.createdAt,
		// One saved before the API kept who saved it doesn't say.
		...(snapshot.createdBy === undefined ? {} : { createdBy: actorName(snapshot.createdBy) }),
		// The API leaves the size out while it is unknown.
		sizeBytes: snapshot.sizeBytes ?? 0,
		// The sandboxes made from it; a gateway from before it counted them doesn't say.
		uses: snapshot.uses ?? 0,
		...baseFieldOf(snapshot),
		memory: snapshot.memory,
		...(snapshot.resources === undefined
			? {}
			: { machine: { vcpus: snapshot.resources.vcpus, memoryMb: snapshot.resources.memoryMb } }),
	};
}

export function snapshotsSource({ api, sandboxNames }: Context): SnapshotsSource {
	return {
		saved: async (accountId, show, signal) => {
			const request = signal === undefined ? {} : { signal };
			const view = (snapshot: Snapshot) => savedSnapshotOf(snapshot, snapshot.sandboxName ?? "");
			const { raw, mapped, flush } = await pagedList({
				read: (cursor) =>
					api.listSnapshots({ account: accountId, kind: "saved", limit: LIST_PAGE, ...after(cursor) }, request),
				view,
				show,
				signal,
			});
			// A gateway from before the list named their sandboxes: each is asked for its name, a few at a time, with the
			// snapshots on screen. One whose name can't be had does without.
			const unnamedIds = new Set<string>();
			for (const { sandboxId, sandboxName } of raw) {
				if (sandboxId !== undefined && sandboxName === undefined) unnamedIds.add(sandboxId);
			}
			const shown = mapped();
			if (unnamedIds.size === 0) return shown;
			flush();
			const names = new Map<string, string>();
			const unnamed = unnamedIds.values();
			const ask = async () => {
				for (const id of unnamed) {
					if (signal?.aborted) return;
					const sandbox = await api.getSandbox(id, request).catch(() => undefined);
					if (signal?.aborted) return;
					if (sandbox !== undefined) names.set(id, sandbox.name);
				}
			};
			await Promise.all(Array.from({ length: Math.min(NAMES_AT_ONCE, unnamedIds.size) }, ask));
			signal?.throwIfAborted();
			if (names.size === 0) return shown;
			return shown.map((entry, index) => {
				const snapshot = raw[index];
				if (snapshot === undefined || snapshot.sandboxName !== undefined || snapshot.sandboxId === undefined) {
					return entry;
				}
				const sandboxName = names.get(snapshot.sandboxId);
				return sandboxName === undefined ? entry : { ...entry, sandboxName };
			});
		},
		survivor: async ({ id, accountId, hostId }, signal) => {
			const request = signal === undefined ? {} : { signal };
			const seenCursors = new Set<string>();
			let cursor: string | undefined;
			let detailsAsked = 0;
			// Newest first, following every page until a copy on another host turns up or none is left.
			do {
				const { items, nextCursor } = await api.listSnapshots(
					{
						account: accountId,
						sandboxId: id,
						kind: "saved",
						hosts: true,
						limit: SURVIVORS,
						...after(cursor),
					},
					request,
				);
				if (items.length > 0) {
					// A gateway from before a list had their hosts: only a snapshot's details say.
					const listedWithHosts = items.some(({ hosts }) => hosts !== undefined);
					const read = listedWithHosts
						? items
						: await Promise.all(
								items
									.slice(0, Math.max(0, SURVIVORS_ASKED - detailsAsked))
									.map(({ id: snapshotId }) => api.getSnapshot(snapshotId, request)),
							);
					if (!listedWithHosts) detailsAsked += read.length;
					const left = read.find(({ hosts }) => heldElsewhere(hosts ?? [], hostId));
					if (left !== undefined) return savedSnapshotOf(left, "");
					if (read.some(({ state, hosts }) => state === "ready" && hosts === undefined)) {
						throw new Error("Saved snapshots couldn't be checked for copies on other hosts.");
					}
					// Whether an older one is left isn't known once the older-gateway detail cap is reached.
					if (
						!listedWithHosts &&
						(read.length < items.length || (nextCursor !== undefined && detailsAsked >= SURVIVORS_ASKED))
					) {
						throw new Error("Only the newest saved snapshots could be checked.");
					}
				}
				if (nextCursor !== undefined) {
					if (seenCursors.has(nextCursor)) throw new Error("Saved snapshots couldn't all be checked.");
					seenCursors.add(nextCursor);
				}
				cursor = nextCursor;
			} while (cursor !== undefined);
			return undefined;
		},
		history: async (sandboxId, accountId) => {
			// A list defaults to the person's own account, so it names the sandbox's.
			const account = accountId ?? (await api.getSandbox(sandboxId)).accountId;
			return historyPage(
				(cursor) => api.listSnapshots({ account, sandboxId, kind: "automatic", ...after(cursor) }),
				(snapshot) => sandboxSnapshotOf(snapshot, sandboxId),
			);
		},
		save: async (sandboxId, name, options) => {
			const snapshot = await api.saveSnapshot({
				name,
				sandboxId,
				...(options?.memory === true ? { memory: true } : {}),
			});
			// Prefer what the gateway answered or what the console already read of the sandbox, falling back to a lookup.
			const sandboxName =
				snapshot.sandboxName ??
				sandboxNames.get(sandboxId) ??
				(await api.getSandbox(sandboxId).catch(() => undefined))?.name ??
				"";
			return savedSnapshotOf(snapshot, sandboxName);
		},
		removeSaved: (id) => api.deleteSnapshot(id),
		removeSnapshot: (id) => api.deleteSnapshot(id),
		list: (snapshotId, path) => folderPages(path, (query) => api.listSnapshotFiles(snapshotId, query)),
		// A snapshot's file comes whole, up to the API's 1 MiB, however little the preview asks for. Nothing is kept: a
		// second look reads it again.
		maxFileBytes: SNAPSHOT_FILE_MAX_BYTES,
		read: async (snapshotId, path) => {
			try {
				const file = await api.readSnapshotFile(snapshotId, { path: absolute(path), encoding: "base64" });
				return { bytes: contentBytes(file), size: file.size };
			} catch (error) {
				if (error instanceof KantelApiError && error.reason === "file_too_large") throw new FileTooLargeError();
				// One that isn't there (any more), or is a link to a folder, is a refusal, not worth trying again.
				if (refusedPath(error)) throw new FilesRefusedError(error.message);
				throw error;
			}
		},
		// Where a link to a snapshot's files doesn't say, the API does: an isolate's start at /workspace.
		kindOf: async (snapshotId) => (await api.getSnapshot(snapshotId)).sandboxType,
		// Only a saved snapshot's details list them; a gateway from before them doesn't.
		hosts: async (snapshotId) =>
			(await api.getSnapshot(snapshotId)).hosts?.map((host) => ({
				...(host.hostId === undefined ? {} : { hostId: host.hostId }),
				...(host.hostName === undefined ? {} : { hostName: host.hostName }),
				state: host.state,
				memory: host.memory,
			})),
	};
}
