/**
 * What a host's capacity report says of the disk store: the objects it holds and is fetching, and the report's
 * fingerprint, by which one that says nothing new is told. Only reads what it is given.
 */
import type { SnapshotMadeOn } from "../backend.ts";

/** A host's report of the sticky disk versions it holds (`HostCapacity.stickyDisks`). */
export type StickyHoldingsReport = readonly {
	readonly diskId: string;
	readonly versions: readonly { readonly version: string }[];
}[];

/**
 * A host's report of the objects of one kind it holds (`HostCapacity.holdings`), each version with its map digest and
 * the pool the host made it in (built it, or began fetching it), as its welcome named it then.
 */
export type ObjectHoldingsReport = readonly {
	readonly objectId: string;
	readonly versions: readonly ({
		readonly version: string;
		readonly mapDigest: string;
		readonly pool?: string;
		/** A saved snapshot's copy its host fetched from a peer, not one it saved. */
		readonly copy?: boolean;
	} & SnapshotMadeOn)[];
}[];

/**
 * A host's report of the versions it is fetching from its peers (`HostCapacity.fetches`): those under way, waiting
 * their turn, or failed with their partials left to go on. Progress isn't kept in the catalogue, only that the host is
 * fetching each.
 */
export type FetchesReport = readonly { readonly kind: string; readonly objectId: string; readonly version: string }[];

/**
 * What one capacity report says a host holds, and is fetching: each absent says nothing of its kind (or of fetches), so
 * nothing of it is forgotten.
 */
export interface HoldingsReport {
	readonly stickyDisks?: StickyHoldingsReport;
	readonly objects?: {
		readonly rootfs?: ObjectHoldingsReport;
		readonly template?: ObjectHoldingsReport;
		readonly snapshot?: ObjectHoldingsReport;
	};
	readonly fetches?: FetchesReport;
}

/**
 * Canonical fingerprint of the synced parts of a report that `recordHoldings` acts on (excluding volatile fields such
 * as `allocatedBytes` and fetch byte progress), distinguishing an absent kind from an empty list.
 */
export function reportFingerprint(parts: {
	readonly sticky: StickyHoldingsReport | undefined;
	readonly rootfs: ObjectHoldingsReport | undefined;
	readonly template: ObjectHoldingsReport | undefined;
	readonly snapshot: ObjectHoldingsReport | undefined;
	readonly fetches: FetchesReport | undefined;
}): string {
	const sortObjects = (
		list: ObjectHoldingsReport | undefined,
		fields: (v: ObjectHoldingsReport[number]["versions"][number]) => unknown,
	) =>
		list === undefined
			? null
			: [...list]
					.map((o) => [
						o.objectId,
						[...o.versions]
							.sort((a, b) => a.version.localeCompare(b.version))
							.map((v) => [v.version, v.mapDigest, fields(v)]),
					])
					.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
	return JSON.stringify({
		s:
			parts.sticky === undefined
				? null
				: [...parts.sticky]
						.map((d) => [d.diskId, [...d.versions].map((v) => v.version).sort()])
						.sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
		r: sortObjects(parts.rootfs, (v) => v.pool ?? ""),
		t: sortObjects(parts.template, (v) => [v.pool ?? "", v.runtime ?? "", v.cpu ?? null]),
		n: sortObjects(parts.snapshot, (v) => v.copy === true),
		f:
			parts.fetches === undefined
				? null
				: [...new Set(parts.fetches.map((f) => `${f.kind}/${f.objectId}/${f.version}`))].sort(),
	});
}
