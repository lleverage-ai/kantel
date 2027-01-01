/**
 * Snapshots as the API answers them: a record as its view, the hosts each saved one is on, and what a list and a single
 * read add to it. Nothing here writes.
 */
import type { computeSchema } from "@kantel/api";
import type { Acting, Principal } from "../auth.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import { pooled } from "../hosts/pools.ts";
import { recordedMachine } from "../machine.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { ComputeStore, StoredDiskHolder, StoredSnapshot } from "../store.ts";
import { unique } from "../util.ts";
import { recordedHost, refHost, refId } from "./snapshot-refs.ts";

/** A record as the API answers it, made into `uses` sandboxes, on `base` where that is known. */
export function viewOf(
	snapshot: StoredSnapshot,
	uses: number,
	base: computeSchema.SandboxBase | undefined,
): computeSchema.Snapshot {
	return {
		id: snapshot.id,
		accountId: snapshot.accountId,
		kind: snapshot.kind,
		name: snapshot.name,
		description: snapshot.description,
		...(snapshot.labels === undefined ? {} : { labels: snapshot.labels }),
		sandboxId: snapshot.sandboxId,
		sandboxType: snapshot.sandboxType,
		state: snapshot.state,
		trigger: snapshot.trigger,
		memory: snapshot.memory,
		...recordedMachine(snapshot),
		...(snapshot.minMemoryMb === undefined ? {} : { minMemoryMb: snapshot.minMemoryMb }),
		sizeBytes: snapshot.sizeBytes,
		uses,
		createdAt: snapshot.createdAt,
		// An automatic snapshot's state is from when it was taken; a saved one's only where it was kept, since one saved
		// before then may be a copy of an older snapshot.
		...(snapshot.takenAt !== undefined
			? { takenAt: snapshot.takenAt }
			: snapshot.kind === "automatic"
				? { takenAt: snapshot.createdAt }
				: {}),
		createdBy: snapshot.createdBy,
		expiresAt: snapshot.expiresAt,
		base,
		...pooled(snapshot.poolId),
	};
}

/** A host a saved snapshot is on, and whether a sandbox made from it there restores its memory. */
export interface HeldOn {
	readonly hostId: string;
	readonly state: "held" | "fetching";
	readonly memory: boolean;
}

/**
 * The hosts a saved snapshot is on, as their hosts report them: the catalogue's holders of its disk under its ref
 * (`holders`, its `snapshot` holders), held or being fetched, the host it was taken on (`origin`) first, each with
 * whether a sandbox made from it there restores its memory (its own host, or a copy whose memory is held there too). One
 * rule for every snapshot whose holdings are reported. Those that aren't, an isolate's (only the microVM tier reports
 * snapshots) and a ref naming its host with no holder (its host may be from before hosts reported them), are listed on
 * the host they were taken on, as their save said, the only word there is.
 */
export function heldOn(
	snapshot: Pick<StoredSnapshot, "sandboxType" | "memory"> & { readonly ref: string },
	origin: string | undefined,
	holders: readonly Pick<StoredDiskHolder, "hostId" | "version" | "state">[],
): readonly HeldOn[] {
	const disks = holders.filter((holder) => holder.version === "disk" && holder.state !== "deleting");
	if (snapshot.sandboxType === "isolate" || (refHost(snapshot.ref) !== undefined && disks.length === 0)) {
		return origin === undefined ? [] : [{ hostId: origin, state: "held", memory: snapshot.memory }];
	}
	const withMemory = new Set(
		holders.filter((holder) => holder.version === "memory" && holder.state === "held").map((holder) => holder.hostId),
	);
	return disks
		.map((holder) => {
			const held = holder.state === "held";
			const memory = snapshot.memory && held && (holder.hostId === origin || withMemory.has(holder.hostId));
			return { hostId: holder.hostId, state: held ? ("held" as const) : ("fetching" as const), memory };
		})
		.sort((a, b) => Number(b.hostId === origin) - Number(a.hostId === origin));
}

export interface SnapshotViewsOptions {
	readonly store: ComputeStore;
	readonly access: Pick<SandboxAccess, "readableOf">;
	readonly hosts: Pick<HostRegistry, "mayKnowHost">;
	/** How far behind a recorded base is, where image patching knows it. */
	readonly baseView: (base: string | undefined) => computeSchema.SandboxBase | undefined;
}

export interface SnapshotViews {
	/** A snapshot just made, which nothing has been made from. */
	newView(snapshot: StoredSnapshot): computeSchema.Snapshot;
	/** One snapshot, with the hosts it is on. */
	oneView(principal: Principal, snapshot: StoredSnapshot): Promise<computeSchema.Snapshot>;
	/** A page of an account's, `withHosts` each with the hosts it is on. */
	pageView(
		principal: Principal,
		acting: Acting,
		page: readonly StoredSnapshot[],
		withHosts: boolean,
	): Promise<computeSchema.Snapshot[]>;
}

export function createSnapshotViews(options: SnapshotViewsOptions): SnapshotViews {
	const { store, baseView } = options;
	const { readableOf } = options.access;
	const { mayKnowHost } = options.hosts;

	/**
	 * The hosts each saved snapshot is on (`Snapshot.hosts`, `heldOn`), by its ID. A revoked host holds nothing. Each is
	 * named only to a caller who may be told of it (`mayKnowHost`). None for an automatic snapshot, or one not yet ready.
	 * The holders and the hosts are each read once for them all, beside `withMemory`'s read of the same snapshots.
	 */
	async function snapshotHostsView(
		principal: Principal,
		snapshots: readonly StoredSnapshot[],
		reading: Promise<readonly StoredSnapshot[]>,
	): Promise<Map<string, computeSchema.SnapshotHost[]>> {
		const saved = snapshots.filter(({ kind, ref }) => kind === "saved" && ref !== undefined);
		if (saved.length === 0) return new Map();
		const [holders, sandboxHosts, told] = await Promise.all([
			store.diskHolders.list(
				{},
				{ objectId: unique(saved.flatMap(({ ref }) => (ref === undefined ? [] : [refId(ref)]))) },
			),
			sandboxHostsOf(saved),
			reading,
		]);
		const placed = told.flatMap((snapshot) => {
			const { kind, ref, sandboxId = "" } = snapshot;
			if (kind !== "saved" || ref === undefined) return [];
			const origin = recordedHost(snapshot) ?? sandboxHosts.get(sandboxId);
			const on = holders.filter((holder) => holder.kind === "snapshot" && holder.ref === ref);
			return [{ snapshot, entries: heldOn({ ...snapshot, ref }, origin, on) }];
		});
		const hostIds = unique(placed.flatMap(({ entries }) => entries.map(({ hostId }) => hostId)));
		const hosts = new Map(
			hostIds.length === 0 ? [] : (await store.hosts.list(undefined, { id: hostIds })).map((host) => [host.id, host]),
		);
		return new Map(
			placed.map(({ snapshot, entries }) => [
				snapshot.id,
				entries.flatMap(({ hostId, state, memory }) => {
					const host = hosts.get(hostId);
					if (host?.state === "revoked") return [];
					const named = host !== undefined && mayKnowHost(principal, host, snapshot.accountId);
					return [{ ...(named ? { hostId: host.id, hostName: host.name } : {}), state, memory }];
				}),
			]),
		);
	}

	/** The host each of these's sandbox is on, for those whose record names none (`hostOfSnapshot`), by the sandbox's ID. */
	async function sandboxHostsOf(
		snapshots: readonly StoredSnapshot[],
	): Promise<ReadonlyMap<string, string | undefined>> {
		const unsaid = snapshots.filter((snapshot) => recordedHost(snapshot) === undefined);
		const ids = unique(unsaid.flatMap(({ sandboxId }) => sandboxId ?? []));
		return new Map(ids.length === 0 ? [] : (await store.sandboxesRead(ids)).map(({ id, hostId }) => [id, hostId]));
	}

	/** Those of a page that hold memory: by their own say, or that of another snapshot of the same bytes (`holdsMemory`). */
	async function withMemory(page: readonly StoredSnapshot[]): Promise<readonly StoredSnapshot[]> {
		const unsaid = unique(page.flatMap(({ memory, ref }) => (!memory && ref ? [ref] : [])));
		if (unsaid.length === 0) return page;
		const said = new Set((await store.snapshots.list({ memory: true }, { ref: unsaid })).map(({ ref }) => ref));
		return page.map((snapshot) => ({
			...snapshot,
			memory: snapshot.memory || (snapshot.ref !== undefined && said.has(snapshot.ref)),
		}));
	}

	return {
		newView: (snapshot) => viewOf(snapshot, 0, baseView(snapshot.base)),

		async oneView(principal, read) {
			const reading = withMemory([read]);
			const [uses, [snapshot = read], hostsOf] = await Promise.all([
				store.snapshotUses(read.accountId, [read.id]),
				reading,
				snapshotHostsView(principal, [read], reading),
			]);
			const hosts = hostsOf.get(read.id);
			return {
				...viewOf(snapshot, uses.get(read.id) ?? 0, baseView(snapshot.base)),
				...(hosts === undefined ? {} : { hosts }),
			};
		},

		async pageView(principal, acting, page, withHosts) {
			if (page.length === 0) return [];
			// A saved snapshot is listed whoever may see its sandbox, whose name only those who may read it are told.
			const savedOf = ({ kind, sandboxId }: StoredSnapshot) => (kind === "saved" ? sandboxId : undefined);
			const sources = unique(page.flatMap((snapshot) => savedOf(snapshot) ?? []));
			const ids = page.map(({ id }) => id);
			const reading = withMemory(page);
			const [uses, told, readable, hostsOf] = await Promise.all([
				store.snapshotUses(acting.account.id, ids),
				reading,
				sources.length === 0 ? undefined : readableOf(principal, sources, "sandboxes:read", acting),
				withHosts ? snapshotHostsView(principal, page, reading) : undefined,
			]);
			return told.map((snapshot) => {
				const source = savedOf(snapshot);
				const hosts = hostsOf?.get(snapshot.id);
				return {
					...viewOf(snapshot, uses.get(snapshot.id) ?? 0, baseView(snapshot.base)),
					...(hosts === undefined ? {} : { hosts }),
					...(source === undefined ? {} : { sandboxName: readable?.get(source)?.name ?? "" }),
				};
			});
		},
	};
}
