// A sandbox's snapshots, the saved ones, and the files in one.

import type { Snapshot } from "@kantel/api/sdk";
import { FilesRefusedError, FileTooLargeError, heldElsewhere, type SnapshotsSource } from "@kantel/ui";
import { absolute, contentBytes, entryOf, foldersFirst, refusedPath, refusing } from "./files.ts";
import { baseFieldOf } from "./images.ts";
import { actorName, after, allPages, type Context, firstPages, historyPage, isCode } from "./shared.ts";

type UiSandboxSnapshot = Awaited<ReturnType<SnapshotsSource["history"]>>["items"][number];
type UiSnapshotReason = UiSandboxSnapshot["reason"];
type UiSavedSnapshot = Awaited<ReturnType<SnapshotsSource["saved"]>>[number];

/** How many sandboxes are asked for their names at once: what a browser sends one server side by side. */
const NAMES_AT_ONCE = 6;

/** How many of a lost sandbox's saved snapshots are looked at together, and in all, for one another host holds. */
const SURVIVORS_AT_ONCE = 3;
const SURVIVORS = 100;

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

export function snapshotsSource({ api }: Context): SnapshotsSource {
	return {
		saved: async (accountId, show) => {
			const names = new Map<string, string>();
			const view = (snapshot: Snapshot) =>
				savedSnapshotOf(snapshot, snapshot.sandboxName ?? names.get(snapshot.sandboxId ?? "") ?? "");
			const read: Snapshot[] = [];
			await allPages(
				(cursor) => api.listSnapshots({ account: accountId, kind: "saved", ...after(cursor) }),
				(page) => {
					read.push(...page);
					show?.(read.map(view));
				},
			);
			// A gateway from before the list named their sandboxes: each is asked for its name, a few at a time, with the
			// snapshots on screen. One whose name can't be had does without.
			const unnamed = new Set(
				read.flatMap(({ sandboxId, sandboxName }) =>
					sandboxId === undefined || sandboxName !== undefined ? [] : [sandboxId],
				),
			).values();
			const ask = async () => {
				for (const id of unnamed) {
					const sandbox = await api.getSandbox(id).catch(() => undefined);
					if (sandbox !== undefined) names.set(id, sandbox.name);
				}
			};
			await Promise.all(Array.from({ length: NAMES_AT_ONCE }, ask));
			return read.map(view);
		},
		survivor: async ({ id, accountId, hostId }) => {
			// Newest first. Only a snapshot's details say which hosts hold it.
			const { items } = await api.listSnapshots({ account: accountId, sandboxId: id, kind: "saved", limit: SURVIVORS });
			const failed: unknown[] = [];
			for (let from = 0; from < items.length; from += SURVIVORS_AT_ONCE) {
				const read = await Promise.all(
					items.slice(from, from + SURVIVORS_AT_ONCE).map(({ id }) =>
						api.getSnapshot(id).catch((error: unknown) => {
							failed.push(error);
							return undefined;
						}),
					),
				);
				const left = read.find((snapshot) => heldElsewhere(snapshot?.hosts ?? [], hostId));
				if (left !== undefined) return savedSnapshotOf(left, "");
			}
			// None that could be read: whether one is left isn't known.
			if (failed.length > 0) throw failed[0];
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
			const [snapshot, sandbox] = await Promise.all([
				api.saveSnapshot({ name, sandboxId, ...(options?.memory === true ? { memory: true } : {}) }),
				// Only for its name: it is saved without.
				api.getSandbox(sandboxId).catch(() => undefined),
			]);
			return savedSnapshotOf(snapshot, sandbox?.name ?? "");
		},
		removeSaved: (id) => api.deleteSnapshot(id),
		removeSnapshot: (id) => api.deleteSnapshot(id),
		list: (snapshotId, path) =>
			refusing(async () => {
				const { items, more } = await firstPages((cursor) =>
					api.listSnapshotFiles(snapshotId, { path: absolute(path), ...after(cursor) }),
				);
				return { entries: items.map(entryOf).sort(foldersFirst), more };
			}),
		// A snapshot's file comes whole, up to the API's 1 MiB, however little the preview asks for; a larger one is
		// `invalid`, and shows with its name and size only. Nothing is kept: a second look reads it again.
		read: async (snapshotId, path) => {
			try {
				const file = await api.readSnapshotFile(snapshotId, { path: absolute(path), encoding: "base64" });
				return { bytes: contentBytes(file), size: file.size };
			} catch (error) {
				if (isCode(error, "invalid")) throw new FileTooLargeError();
				// One that isn't there (any more) is a refusal, not worth trying again.
				if (refusedPath(error)) throw new FilesRefusedError(error.message);
				throw error;
			}
		},
		// The API has no download route, and a link can't carry the bearer a read needs: no Download.
		downloadUrl: () => undefined,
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
