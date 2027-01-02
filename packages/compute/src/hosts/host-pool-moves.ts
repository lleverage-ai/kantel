/**
 * A drained host moved to another of its owner's pools, once it holds no sandbox.
 */
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { SandboxBackend } from "../backend.ts";
import type { ComputeStore, StoredHost, StoredPool } from "../store.ts";
import { UNDELETED_SANDBOX_STATES } from "../store.ts";
import type { TemplateChanges } from "../templates/template-changes.ts";

/** States in which a sandbox still belongs to its host for pool-move checks (`holdsSandboxes`). */
const HOST_HELD_SANDBOX_STATES = UNDELETED_SANDBOX_STATES.filter((state) => state !== "moving");

export interface HostPoolMovesOptions {
	readonly store: Pick<ComputeStore, "hosts" | "sandboxes" | "listUnattributedSandboxes">;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Told as hosts change: templates' snapshots are reconciled against them. */
	readonly templates: Pick<TemplateChanges, "markDirty">;
}

export interface HostPoolMoves {
	moveHost(host: StoredHost, into: StoredPool): Promise<StoredHost>;
}

export function createHostPoolMoves(options: HostPoolMovesOptions): HostPoolMoves {
	const { store, backend, now, templates } = options;

	/**
	 * Whether a host holds a sandbox. Its backend's scheduler says first where it can (`holds`: a placement, one
	 * being made included, which a drained host takes no more of). Then the records here: a create, fork or upgrade that
	 * doesn't name the host yet (starting, or `error` from a call never answered, which the host may still have made),
	 * found by where its backend placed it, as `strandOn` finds them; and one whose record names the host, in any state
	 * but `deleted`. Read in that order, so one that comes to name it between the reads is found by the last.
	 */
	async function holdsSandboxes(hostId: string): Promise<boolean> {
		const { scheduler } = backend;
		if (scheduler !== undefined) {
			if (await scheduler.holds(hostId)) return true;
			// A scheduler exposing `placedIdsOn` already checked every active placement, move, upgrade and cleanup on
			// `hostId` inside `holds(hostId)`; only one without it (a test fake) falls back to checking unattributed
			// `starting` and `error` IDs via `placedOn`.
			if (!("placedIdsOn" in scheduler && scheduler.placedIdsOn !== undefined)) {
				const unnamed = await store.listUnattributedSandboxes({ states: ["starting", "error"] });
				for (const sandbox of unnamed) {
					if ((await scheduler.placedOn(sandbox.id)) === hostId) return true;
				}
			}
		}
		// Seek the positive states in `compute_api_records_sandboxes_by_host_state` so deleted sandbox history is never scanned.
		return store.sandboxes.hasAny({ hostId }, { anyOf: { state: HOST_HELD_SANDBOX_STATES } });
	}

	/**
	 * Moves a drained host with no sandboxes to another of its owner's pools: one conditional write, made only while the
	 * host is still draining and in the pool it was read in, so a host undrained or moved meanwhile isn't moved. A draining
	 * host takes no new sandbox (here or in the registry, whose scheduler refuses one too), so none can land after the
	 * check. Then the registry is told, which a later read tells again should that fail (`tellPool`). It stays draining:
	 * whoever moved it undrains it.
	 */
	async function moveHost(host: StoredHost, into: StoredPool): Promise<StoredHost> {
		if (into.id === host.poolId) return host;
		if (host.state !== "draining") {
			throw new KantelError(
				"conflict",
				"Drain the host before moving it to another pool, and move it once it has no sandboxes",
			);
		}
		if (await holdsSandboxes(host.id)) {
			throw new KantelError("conflict", "The host still has sandboxes: move it once they are deleted");
		}
		const from = host.poolId;
		const drain = host.drainEpoch;
		let refused: string | undefined;
		const moved = await store.hosts.update(host.id, (current) => {
			refused =
				current.state === "revoked"
					? "The host is revoked"
					: current.state !== "draining" || current.drainEpoch !== drain
						? "The host was undrained meanwhile: drain it again to move it"
						: current.poolId !== from
							? "The host was moved meanwhile"
							: undefined;
			return refused === undefined ? { ...current, poolId: into.id, poolSince: now() } : undefined;
		});
		if (refused !== undefined) throw new KantelError("conflict", refused);
		if (moved === undefined) throw new KantelError("not_found", "No such host");
		templates.markDirty();
		await backend.joinedHosts?.update(host.id, { poolId: into.id }).catch(loggedAs("telling a host its pool", host.id));
		return moved;
	}

	return { moveHost };
}
