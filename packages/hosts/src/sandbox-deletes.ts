/** A sandbox's delete, where it is placed: with nothing left of it on a host, and no host's word taken for another's. */
import { isKantelError, KantelError } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { ReliableHub } from "./host-calls.ts";
import { unanswered } from "./host-errors.ts";
import type { LeftCopies } from "./left-copies.ts";
import { moveLiveVersion } from "./move-records.ts";
import { type PlacementRecords, samePlacement } from "./placement-records.ts";
import { HostMethods } from "./protocol.ts";
import type { SandboxReports } from "./sandbox-reports.ts";
import type { HostsService } from "./service.ts";
import { type HostRecord, type HostStore, isLeftover, type PlacementRecord } from "./store.ts";

/** What a host is asked to delete: the sandbox, and only as it was last booted when the delete was made (`revision`). */
interface AskedOfHost {
	readonly sandboxId: string;
	readonly revision?: number;
}

export function createSandboxDeletes({
	store,
	hub,
	onHost,
	placementOf,
	copies,
	reports,
	log,
}: {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly placementOf: PlacementRecords["placementOf"];
	readonly copies: Pick<LeftCopies, "letGo" | "forgetPlacement">;
	readonly reports: Pick<SandboxReports, "eventsApplied">;
	readonly log: (message: string) => void;
}): HostsService["sandboxes"]["delete"] {
	/** Deletes a sandbox with no placement on `hostId`, where the compute plane's record has it. */
	async function deleteUnplaced(asked: AskedOfHost, hostId: string): Promise<void> {
		const { sandboxId } = asked;
		// No placement, while the compute plane's record has it on this host: its host deleted it and its placement
		// went (its `deleted` event came before the delete's answer, which was lost), or it was never recorded. The
		// host is asked again, so nothing of it is left there; a revoked one never answers, and it is written off.
		const host = await store.getHost(hostId);
		if (host === undefined || host.revoked) {
			log(`[hosts] sandbox ${sandboxId} written off: it has no placement, and its host ${hostId} is revoked`);
			return;
		}
		try {
			await onHost(hostId, HostMethods.delete, asked, undefined, host);
		} catch (error) {
			if (!(error instanceof KantelError && error.code === "not_found")) throw error;
		}
		log(`[hosts] sandbox ${sandboxId} deleted on host ${hostId}, where it had no placement`);
	}

	/** Undoes a move under way as its sandbox is deleted, and answers the placement as it is then. */
	async function undoMove(placed: PlacementRecord): Promise<PlacementRecord> {
		const { sandboxId } = placed;
		let placement = placed;
		// A move under way leaves nothing on its target. It is fenced first, in the store (its rollback begun, so it
		// never switches from here), then its copy there cancelled, and the delete goes on against the placement as it
		// is then: on the target, if the move switched before the fence. While the target can't be told, the delete
		// fails and the move stays fenced on the placement, so a retry, or its rollback, still knows where the copy is.
		if (placement.move !== undefined) {
			const fenced = await store.updatePlacement(sandboxId, (latest) =>
				latest.move === undefined || latest.move.rollingBack === true
					? undefined
					: { ...latest, move: { ...latest.move, rollingBack: true } },
			);
			placement = fenced ?? (await placementOf(sandboxId));
		}
		const moving = placement.move;
		if (moving !== undefined) {
			// A running sandbox's first copy, staged there, too.
			const versions =
				moving.live === true ? [moving.operationId, moveLiveVersion(moving.operationId)] : [moving.operationId];
			const cancels = versions.map((version) => ({ sandboxId, version }));
			await dropCopy(moving.target, "moved to", HostMethods.sandboxImportCancel, cancels);
		}
		return placement;
	}

	/**
	 * Undoes an upgrade copying to another host as its sandbox is deleted, as `undoMove` does a move: fenced first, then
	 * the microVM deleted there, by the copy's own name. One the isolate's own host does goes with the isolate.
	 */
	async function undoUpgrade(placed: PlacementRecord): Promise<PlacementRecord> {
		const { sandboxId } = placed;
		if (placed.upgrade?.phase !== "copy") return placed;
		const fenced = await store.updatePlacement(sandboxId, (latest) =>
			latest.upgrade?.phase !== "copy" || latest.upgrade.rollingBack === true
				? undefined
				: { ...latest, upgrade: { ...latest.upgrade, rollingBack: true } },
		);
		const placement = fenced ?? (await placementOf(sandboxId));
		if (placement.upgrade?.phase === "copy") {
			const { target, admission } = placement.upgrade;
			const copy = { sandboxId, ...(admission === undefined ? {} : { admission }) };
			await dropCopy(target, "made a microVM on", HostMethods.delete, [copy]);
		}
		return placement;
	}

	/** Has the host a sandbox was `being` copied to drop what it has of it. A revoked one never connects again. */
	async function dropCopy(
		targetId: string,
		being: "moved to" | "made a microVM on",
		method: string,
		calls: readonly object[],
	): Promise<void> {
		const target = await store.getHost(targetId);
		if (target === undefined || target.revoked) return;
		for (const params of calls) {
			try {
				await onHost(targetId, method, params);
			} catch (error) {
				if (!(isKantelError(error) && error.code === "not_found")) {
					throw new KantelError(
						"unavailable",
						`The sandbox is being ${being} host ${target.name}, which can't be told to drop its copy yet (${error instanceof Error ? error.message : String(error)}); try the delete again`,
					);
				}
			}
		}
	}

	/**
	 * Asks a sandbox's host to delete it: it deleted it, or it had none (`not_found`). "forgotten": its host said it
	 * deleted it (its `deleted` event, which a host sends before its answer, forgot the placement), and then its link
	 * dropped before the answer: done, not failed. Failing it would leave the sandbox in error with no placement, which only its
	 * host's word can settle. A `deleted` event that arrived before the link dropped is applied first: its placement's
	 * removal may still be on its way to the store. (One a host sent to another gateway replica isn't seen here: the
	 * delete fails, and deleting it again settles it by its host, `deleteOptions.hostId`.)
	 */
	const askHost = async (asked: AskedOfHost, hostId: string): Promise<"deleted" | "none" | "forgotten"> => {
		const { sandboxId } = asked;
		try {
			await onHost(hostId, HostMethods.delete, asked);
			return "deleted";
		} catch (error) {
			// Gone on the host already is gone.
			if (error instanceof KantelError && error.code === "not_found") return "none";
			if (unanswered(error)) await reports.eventsApplied(sandboxId);
			if (unanswered(error) && (await store.getPlacement(sandboxId)) === undefined) {
				log(`[hosts] sandbox ${sandboxId} deleted: its host said so before its answer was lost`);
				return "forgotten";
			}
			throw error;
		}
	};

	/**
	 * Deletes a sandbox on its host, and forgets its placement, only as placed where it was deleted: what a deleted
	 * event left of it elsewhere meanwhile stays, and so does a placement made on that host since (a late copy, fenced
	 * there, `fenceOrphan`). Its host's word that it deleted it ends it for that placement. Its word that it had none
	 * ends it only while the placement is as it was read: a create (or fork) not answered yet may make it on its host
	 * after that word, and its answer, recorded on the placement meanwhile (`settleAdmitted`), means it is there now,
	 * so the host is asked again (LLE-19700). An answer that comes after the placement went is fenced on its host
	 * instead, so its fence deletes it.
	 */
	async function deletePlaced(asked: AskedOfHost, placed: PlacementRecord, host: HostRecord): Promise<void> {
		const { sandboxId } = placed;
		let placement = placed;
		for (let tries = 1; ; tries += 1) {
			const said = await askHost(asked, placement.hostId);
			if (said === "forgotten") return;
			const read = placement;
			const ours = (latest: PlacementRecord) => samePlacement(latest, read);
			const ended = (latest: PlacementRecord) => ours(latest) && (said === "deleted" || latest.state === read.state);
			if (await copies.forgetPlacement(sandboxId, ended)) return;
			const latest = await store.getPlacement(sandboxId);
			if (said === "deleted" || latest === undefined || isLeftover(latest) || !ours(latest)) return;
			if (tries >= 3) {
				throw new KantelError(
					"unavailable",
					`The sandbox kept changing on host ${host.name} as it was deleted; try the delete again`,
				);
			}
			log(`[hosts] sandbox ${sandboxId} changed on host ${read.hostId} as it was deleted: asked again`);
			placement = latest;
		}
	}

	return async (sandboxId, deleteOptions) => {
		// One attempt's only, while its sandbox may be made again: never by a call that names the sandbox alone.
		if (deleteOptions?.attempt !== undefined) return copies.letGo(sandboxId, deleteOptions.attempt);
		const revision = deleteOptions?.egressRevision;
		const asked: AskedOfHost = { sandboxId, ...(revision === undefined ? {} : { revision }) };
		const placed = await store.getPlacement(sandboxId);
		if (placed === undefined) {
			const hostId = deleteOptions?.hostId;
			if (hostId === undefined) throw new KantelError("not_found", "No such sandbox");
			return deleteUnplaced(asked, hostId);
		}
		// Lost with its host: deleted there by its fence when the host is back, so nothing waits for it now. One whose
		// host is connected (its fence under way, or not done yet) is deleted there now, as any is.
		if (placed.fenced !== undefined && !hub.connected(placed.hostId)) {
			log(`[hosts] sandbox ${sandboxId} deleted: its host ${placed.hostId} was lost, and deletes it when it's back`);
			return;
		}
		const placement = await undoUpgrade(await undoMove(placed));
		const host = await store.getHost(placement.hostId);
		if (host === undefined || host.revoked) {
			// Its host was revoked (or removed) by an operator: it never connects again to say, so deleting the sandbox
			// writes off its placement. That is the operator's decision; nothing here claims the machine is gone.
			log(`[hosts] sandbox ${sandboxId} written off: its host ${placement.hostId} is revoked`);
			await copies.forgetPlacement(sandboxId, (latest) => latest.hostId === placement.hostId);
			return;
		}
		await deletePlaced(asked, placement, host);
	};
}
