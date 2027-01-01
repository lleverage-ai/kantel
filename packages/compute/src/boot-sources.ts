/**
 * What a start or recovery boots a sandbox from, and where: the snapshot it is made from, the hosts it may boot on, and
 * its machine made afresh where no backend has it. The boot itself is `boots.ts`'s.
 */
import { KantelError, placementError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import type { BootOptions, Placement, SandboxBackend, SandboxSpec, SandboxTemplateBoot } from "./backend.ts";
import type { StickyDisks } from "./disks/sticky-disks.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import { pooled } from "./hosts/pools.ts";
import { neverPlaced } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import { hostRef, refHost } from "./snapshots/snapshot-refs.ts";
import type { Snapshots } from "./snapshots/snapshots.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";

/** A sandbox whose making from another failed, with nothing left to make it from. */
export const NEVER_MADE =
	"This sandbox was never made from its source, and there's no snapshot left to make it from; fork or create it again";

export interface BootSourcesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "poolOfSandbox" | "refusesNewVms" | "requireHosts">;
	readonly snapshots: Pick<Snapshots, "readyRef">;
	readonly snapshotBytes: Pick<SnapshotBytes, "snapshotCopiesOf">;
	readonly stickyDisks: Pick<StickyDisks, "stickySpecOf">;
}

export interface BootSources {
	/** Boots one its backend has with `booted`, or makes one that was never placed as its create would have. */
	bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement>;
	/** The hosts a start or recovery may boot it on. */
	hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]>;
	/** The snapshot a start or recovery makes it from, if any. */
	latestRef(sandbox: StoredSandbox): Promise<string | undefined>;
}

export function createBootSources(options: BootSourcesOptions): BootSources {
	const { store, backend } = options;
	const { ensureHosts, mayShare, poolOfSandbox, refusesNewVms, requireHosts } = options.hosts;
	const { readyRef } = options.snapshots;
	const { snapshotCopiesOf } = options.snapshotBytes;
	const { stickySpecOf } = options.stickyDisks;

	/**
	 * The snapshot a start or recovery makes the sandbox from:
	 *
	 * | Sandbox | Snapshot |
	 * | --- | --- |
	 * | has a snapshot of its own | its newest |
	 * | placed before, with none | none: its host has its disk |
	 * | never placed, a plain create | none: its image, as its create had |
	 * | never placed, made from a snapshot | that snapshot |
	 * | never placed, made from a running sandbox, or its source's snapshot has gone | refused, rather than started empty |
	 *
	 * A snapshot on an account's own host stays there: the boot is routed to that host, or refused while it is unreachable.
	 */
	async function latestRef(sandbox: StoredSandbox): Promise<string | undefined> {
		if (sandbox.latestSnapshotId !== undefined) {
			const latest = await store.snapshots.get(sandbox.latestSnapshotId);
			return latest === undefined ? undefined : hostRef(latest);
		}
		if (!neverPlaced(sandbox) || sandbox.source === undefined) return undefined;
		const from = sandbox.source.snapshotId;
		const source = from === undefined ? undefined : await store.snapshots.get(from);
		if (source === undefined || source.retiring?.settling) throw new KantelError("conflict", NEVER_MADE);
		return readyRef(source);
	}

	/**
	 * The hosts a start or recovery may boot the sandbox on: as for its create when it was never placed and isn't made
	 * from a snapshot (the account's own hosts first, online ones only), else any qualifying host, so a backend that
	 * holds its disk or snapshot finds its own host among them.
	 */
	async function hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]> {
		const affine = !neverPlaced(sandbox) || sandbox.source !== undefined;
		return requireHosts(await ensureHosts(), {
			accountId: sandbox.accountId,
			type: sandbox.type,
			labels: sandbox.hostLabels,
			affine,
			shared: await mayShare(principal),
			pin: sandbox.hostPin,
			// Placed afresh, in its pool again.
			pool: affine ? undefined : await poolOfSandbox(sandbox),
		});
	}

	/**
	 * Boots a sandbox for a start or recovery with `boot`: `booted` where a backend has it, or, when it was never placed
	 * (`neverPlaced`), made as its create would make it (from its source's snapshot, `latestRef`, or its image, or its
	 * template's base and setup as its create resolved them, booted fresh, at its own size and shape), placed as a create
	 * is, since no backend has it to start. `sandbox` is the record as the boot moved it (a restart's new size and shape
	 * included), and `boot` its sizing.
	 */
	async function bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement> {
		if (!neverPlaced(sandbox)) return booted(boot);
		const stored = sandbox.source === undefined ? sandbox.templateBoot : undefined;
		let template:
			| Omit<SandboxTemplateBoot, "snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages">
			| undefined;
		let eligibleHosts = boot.eligibleHosts;
		if (stored !== undefined) {
			const { holders, ...fresh } = stored;
			template = fresh;
			// A custom image boots only where it was built: on its holders the sandbox may still use.
			if (holders !== undefined) {
				eligibleHosts = holders.filter((hostId) => boot.eligibleHosts.includes(hostId));
				if (eligibleHosts.length === 0) {
					throw placementError(
						"unavailable",
						"host_unavailable",
						"No host this sandbox may use holds its template's image now; make a new sandbox from the template once it's built",
					);
				}
			}
		}
		// From a saved snapshot named by its ID alone: on its holders in its pool, or a host that fetches it, as its create.
		const source =
			sandbox.source?.snapshotId === undefined || boot.fromSnapshot === undefined
				? undefined
				: await store.snapshots.get(sandbox.source.snapshotId);
		let fromCopies: Pick<SandboxSpec, "fromSnapshot" | "snapshotCopies"> = {};
		// Either kind of ref: an older one names its host and is never fetched, but goes on a copy held under it too.
		if (source?.ref !== undefined && (refHost(source.ref) !== undefined || source.hostId !== undefined)) {
			const known = await ensureHosts();
			const poolId = sandbox.poolId ?? source.poolId;
			const copies = await snapshotCopiesOf(source, known, poolId);
			fromCopies = { fromSnapshot: source.ref, snapshotCopies: copies };
			// On a host that would fetch it, it is a new VM there.
			if (sandbox.type === "microvm") {
				const refusing = new Set(known.filter(refusesNewVms).map((host) => host.id));
				for (const holder of copies.holders) refusing.delete(holder.hostId);
				eligibleHosts = eligibleHosts.filter((hostId) => !refusing.has(hostId));
			}
			if (poolId !== undefined) {
				const inPool = new Set(known.filter((host) => host.poolId === poolId).map((host) => host.id));
				eligibleHosts = eligibleHosts.filter((hostId) => inPool.has(hostId));
			}
		}
		const placement = await backend.create({
			...boot,
			...fromCopies,
			// This attempt, as the boot moved it to starting.
			attempt: sandbox.lifecycle ?? 0,
			eligibleHosts,
			// Placed afresh (from its source's snapshot too): in its pool, kept to it as the host admits it.
			...pooled(sandbox.poolId),
			sandboxId: sandbox.id,
			accountId: sandbox.accountId,
			type: sandbox.type,
			subdomain: sandbox.subdomain,
			...(boot.shape === undefined ? {} : { shape: boot.shape }),
			...(sandbox.image === undefined ? {} : { image: sandbox.image }),
			...(template === undefined ? {} : { template: { ...template } }),
			...(await stickySpecOf(sandbox)),
		});
		// Made again from its template's base, its setup run: no longer the snapshot its create was to start from.
		return template === undefined || sandbox.template?.start !== "snapshot"
			? placement
			: { ...placement, bootedFresh: true };
	}

	return { bootAgain, hostsToBoot, latestRef };
}
