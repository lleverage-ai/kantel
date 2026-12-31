/**
 * The disk store's catalogue of copies (docs/design/disk-store.md, 2c): which hosts hold which versions of each object
 * (`StoredDiskHolder`), and the answer to a host that wants a version (`disk.locate`): its block map's digest, the hosts
 * in its own pool that hold it, and a grant to fetch it from them, signed with the control plane's grant key.
 *
 * Holders are reconciled from each capacity report a host sends (`recordHoldings`), so they are the copies hosts say
 * they have. Four kinds so far:
 *
 * - `sticky`: a sticky disk's versions, each in the catalogue (`StoredStickyDiskVersion`) with its map digest; a host
 *   holds only versions the catalogue has, of an account whose data it may have.
 * - `rootfs`: a template's root filesystem (`images/templates/<key>.ext4` on a host), its ID the key and its one version
 *   `1`. No record of its own: each holder carries the map digest its host reported, as two hosts that each built one
 *   before they synced may hold different bytes under one key, and the pool its host made it in, as the host stamped it
 *   (`HostWelcome.poolId` when it built it or began fetching it). It is offered only in that pool, and only while its
 *   host is there too.
 *   `disk.locate` answers the digest most of the asker's pool's holders of its architecture have, and only those
 *   holders.
 * - `template`: a template snapshot (`template-snapshots/<id>` on a host), its ID the snapshot's and its one version
 *   `1`, with its record in `templateSnapshots`. A copy is a host's own build of the entry or one it fetched, so each
 *   holder carries its host's map digest, pool stamp, and what its memory was made on (its CPU and runtime), and a host
 *   holds only copies of an account whose data it may have. `disk.locate` answers only holders whose copy restores on
 *   the asker (`memoryRestoresOn`), of a snapshot still in use, in the asker's pool, with the digest most of them have.
 * - `snapshot`: a saved snapshot (`snapshots/<id>/` on a host), its ID the host's snapshot ID (a ref's, `{hostId}/{id}`,
 *   or the whole of one naming no host), a version for each of its block-mapped files: `disk` and `memory`, and the
 *   files on its machine's drives (`sticky<k>`, `bundle<i>`), which a copy fetches before its memory. Its record is the snapshot's (`StoredSnapshot`, by its ID alone or a ref naming one of its holders and the ID): a
 *   host holds a version only of a saved snapshot
 *   the catalogue has, of an account whose data it may have, and is offered it only in the snapshot's pool, of its
 *   architecture. Each holder carries the map digest its host reported. Synced wherever there is a grant key (sticky
 *   disks or templates on): its hosts fetch it from each other over the same mesh.
 *
 * The grant key is one Ed25519 key per control plane, made by the first gateway that needs it and kept sealed with the
 * deployment's secrets key (`StoredSetting` `grantKey`), so every gateway over one database signs with it. Without a
 * secrets key over a persistent store, nothing can be sealed, so there is no grant key: hosts' welcomes carry none and
 * `disk.locate` is refused, as protected values are.
 *
 * The grant key is rotated by an operator (`rotate`) in one conditional write: the new key is published to hosts at
 * once and signs from `GRANT_KEY_PUBLISH_MS` on, so every host has it before a grant it signed reaches one, and the old
 * key is accepted for `GRANT_KEY_OVERLAP_MS` after that, so grants it signed stay good for their lifetime. A gateway
 * that can't open the key that signs (sealed with a secrets key the deployment no longer has) replaces it as it signs,
 * the new key signing at once, as nothing else can sign. Hosts are given every key they accept (`keys`). Nothing is
 * cached across calls but the opened private key: every gateway reads the setting for each grant and welcome, so all
 * sign with the same key. Only signing replaces a key that can't be opened, never a welcome.
 */
import { KantelError } from "@kantel/contracts";
import { memoryRestoresOn, type SnapshotMadeOn } from "./backend.ts";
import {
	createGrantKey,
	DISK_KINDS,
	type DiskGrant,
	type DiskKind,
	GRANT_TTL_MS,
	type GrantKey,
	grantKeyFrom,
	grantKeyId,
} from "./grants.ts";
import { type SealedValue, type Sealer, sealedAt } from "./secrets.ts";
import {
	type ComputeStore,
	diskHolderId,
	type StoredDiskHolder,
	type StoredHost,
	type StoredSetting,
	type StoredSnapshot,
} from "./store.ts";

/** A host's request for a version of an object (`disk.locate`). */
export interface DiskLocateRequest {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
}

/** The answer to `disk.locate`. */
export interface DiskLocation {
	/** The version's block map digest, once the catalogue has it. */
	readonly mapDigest?: string;
	/** The online hosts in the asker's pool that hold it, with their mesh addresses; none, possibly. */
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	/** A signed grant (`grants.ts`) to fetch it from `holders`; absent when there are none. */
	readonly grant?: string;
}

/**
 * A grant key a host accepts grants from: its ID and public key; for one rotated out, until when; for one a rotation
 * published, from when it signs.
 */
export interface GrantKeyView {
	readonly id: string;
	readonly publicKey: string;
	/** When a retired key stops being accepted, in milliseconds since the epoch. */
	readonly until?: number;
	/** When a key a rotation published begins signing, in milliseconds since the epoch. */
	readonly from?: number;
}

/**
 * The control plane's grant keys: the one it signs with and since when, the one a rotation published that signs from
 * `from`, and the retired ones still accepted.
 */
export interface GrantKeyring {
	readonly current: GrantKeyView;
	/** When the current key began signing. */
	readonly since: number;
	readonly next?: GrantKeyView & { readonly from: number };
	readonly retired: readonly (GrantKeyView & { readonly until: number })[];
}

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

/** The one version of a template's root filesystem. */
export const ROOTFS_VERSION = "1";

/** A root filesystem's key: 64 hex digits, as a host names `images/templates/<key>.ext4`. */
const ROOTFS_KEY = /^[0-9a-f]{64}$/;

/** The one version of a template snapshot. */
export const TEMPLATE_VERSION = "1";

/** A template snapshot's ID (`templateSnapshotId`). */
const TEMPLATE_SNAPSHOT_ID = /^tsn_[0-9a-f]{24}(?:_\d+)?(?:_a\d+)?$/;

/**
 * How long a saved snapshot a host reports holding, and saved itself, may have no record in the catalogue before it is
 * deleted from the host: a save's record has its ref once the host answers, and a save or keep is given 30 minutes
 * (`DISK_COPY_TIMEOUT_MS`), so 2 hours spares any under way. A copy fetched from a peer has no such wait.
 */
export const SNAPSHOT_ORPHAN_GRACE_MS = 2 * 60 * 60_000;

/** A saved snapshot's versions (the host's `SnapshotDiskVersion` and `SnapshotMemoryVersion`): its disk, and its memory. */
export const SNAPSHOT_VERSIONS: readonly string[] = ["disk", "memory"];

/**
 * A saved snapshot's drive versions (the host's `SnapshotBundleVersion` and `SnapshotStickyVersion`): the bundle image
 * on bundle drive `i` of its machine (`bundle<i>`), and its clone of the sticky disk on sticky drive `k` (`sticky<k>`).
 */
const SNAPSHOT_DRIVE_VERSION = /^(?:bundle|sticky)(?:0|[1-9][0-9]?)$/;

/** Whether `version` names one of a saved snapshot's versions: its disk, its memory, or the file on one of its drives. */
function snapshotVersion(version: string): boolean {
	return SNAPSHOT_VERSIONS.includes(version) || SNAPSHOT_DRIVE_VERSION.test(version);
}

/** A snapshot's ID on its host, as a ref names it (`snap_` and 16 hex digits, and any the host's own `validID` takes). */
const SNAPSHOT_ID = /^[A-Za-z0-9_-]{1,100}$/;

/** A map digest: `sha256:` and 64 hex digits. */
const MAP_DIGEST = /^sha256:[0-9a-f]{64}$/;

/**
 * How often an unchanged holdings report is reconciled against the store anyway, so holders written or removed by
 * another gateway are caught up even while a host's own report stays equal.
 */
export const HOLDINGS_RECONCILE_MS = 5 * 60_000;

export interface DiskHolders {
	/**
	 * Reconciles `hostId`'s holders with what it reported holding at `at`, kind by kind, for each kind the report speaks
	 * of: a version it holds becomes `held` there (a sticky disk's only when the catalogue has it; a root filesystem's
	 * with the map digest reported, replacing one with another; a saved snapshot's only when the catalogue has the
	 * snapshot, with its digest), and one it no longer reports is let go, unless it is being fetched or its holder is
	 * newer than the report could know (`reportGraceMs`). With the report's fetches, a version it is fetching and neither
	 * holds nor has a holder for becomes `fetching` there (by the same rules as one held), and a `fetching` holder it
	 * neither reports fetching nor holding is let go. Nothing of sticky disks with them off, nor of root filesystems or
	 * template snapshots with templates off, nor of saved snapshots with both off. Answers whether any holder changed.
	 *
	 * `snapshotHeld` is told of each saved snapshot's disk the report has the host hold that it didn't (its save mapped, or a
	 * copy fetched), by the ref the holder was recorded with, once the report is recorded, so its copies can be counted
	 * (`snapshot-copies.ts`).
	 */
	recordHoldings(
		hostId: string,
		at: number,
		report: HoldingsReport,
		snapshotHeld: (ref: string) => void,
	): Promise<boolean>;
	/** Forgets this gateway's cached last-applied holdings report for `hostId` (on reconnect or disconnect). */
	forgetHost(hostId: string): void;
	/** A version just committed on `hostId`: the host it was made on holds it. */
	recordCommit(kind: DiskKind, objectId: string, version: string, hostId: string): Promise<void>;
	/**
	 * `hostId` is to be told to fetch a saved snapshot's version, a copy of `ref`: it is `fetching` there until its
	 * reports say it holds it, or the snapshot is deleted, so deleting the snapshot reaches it at once. A fast path only:
	 * nothing depends on it, as a copy of a snapshot the catalogue has no record of is deleted from whichever host
	 * reports it (`recordHoldings`). Nothing when it holds it already. Answers the holder's ID when it wrote one.
	 */
	recordSnapshotFetch(objectId: string, version: string, hostId: string, ref: string): Promise<string | undefined>;
	/** Answers `disk.locate` from `hostId`. */
	locate(hostId: string, request: DiskLocateRequest): Promise<DiskLocation>;
	/**
	 * Signs a grant whose holders the caller knows (a move's export, kind `sandbox`, which the host registry tracks), for
	 * `GRANT_TTL_MS`. `not_supported` while there can be no grant key.
	 */
	grant(grant: Omit<DiskGrant, "exp" | "kid">): Promise<string>;
	/**
	 * The grant keys, made on first use; undefined while there can be none (no secrets key over a persistent store). A
	 * key that can't be opened here is answered as it is, and replaced by the next grant signed.
	 */
	keys(): Promise<GrantKeyring | undefined>;
	/**
	 * Rotates the grant key: a new one is published to hosts now and signs from `GRANT_KEY_PUBLISH_MS` on, and the one it
	 * replaces is accepted for `GRANT_KEY_OVERLAP_MS` after that. `by` is who asked. `not_supported` while there can be
	 * none.
	 */
	rotate(by: string): Promise<GrantKeyring>;
	/** The holders of an object's versions, by version. */
	holdersOf(kind: DiskKind, objectId: string): Promise<Map<string, StoredDiskHolder[]>>;
	/** Whether saved snapshots are synced here (sticky disks or templates on, and a grant key): hosts fetch them. */
	readonly syncsSnapshots: boolean;
	/** Forgets every holder of an object, or of one of its versions. */
	forget(kind: DiskKind, objectId: string, version?: string): Promise<void>;
	/**
	 * Forgets holders of sticky versions the catalogue no longer has (a forgotten version, a deleted disk's) and holders,
	 * of any kind, on revoked hosts, each older than `reportGraceMs` at `at`.
	 */
	sweep(at: number): Promise<void>;
}

/** The setting the grant key is kept in, and where its private key is sealed. */
const GRANT_KEY = "grantKey";
const GRANT_KEY_AAD = sealedAt("settings", GRANT_KEY, "privateKey");

/**
 * How long a retired grant key is still accepted after it is rotated out: a grant's lifetime, and a minute for a grant
 * a gateway signed with it as another rotated it, and for clocks that differ.
 */
export const GRANT_KEY_OVERLAP_MS = GRANT_TTL_MS + 60_000;

/**
 * How long after a rotation the new key begins signing: until then it is only published, so every connected host has it
 * (told at once, or on a heartbeat's check within a minute) before a grant it signed reaches one.
 */
export const GRANT_KEY_PUBLISH_MS = 3 * 60_000;

/**
 * How long a key must have been signing before a gateway that can't open it replaces it: one made by a gateway with
 * another secrets key only just now is left, so gateways whose secrets keys differ while one is changed don't replace
 * each other's keys on every grant.
 */
export const GRANT_KEY_REPLACE_AFTER_MS = 5 * 60_000;

/** The key that signs at a time, with its sealed private key and since when. */
interface Signing {
	readonly publicKey: string;
	readonly sealed?: SealedValue;
	readonly since: number;
}

/** The kept grant keys at `at`: the one that signs, the one published that doesn't yet, and the retired ones still accepted. */
function keyringAt(
	kept: StoredSetting,
	at: number,
): {
	readonly signing: Signing;
	readonly next?: { readonly publicKey: string; readonly from: number };
	readonly retired: readonly { readonly publicKey: string; readonly until: number }[];
} {
	const live = (kept.retired ?? []).filter((key) => key.until > at);
	const since = kept.since ?? kept.updatedAt;
	if (kept.next !== undefined && kept.next.from <= at) {
		const { publicKey, sealed, from } = kept.next;
		// The published key signs now; the one it replaced is retired from then.
		const retired = [...live, { publicKey: kept.value, until: from + GRANT_KEY_OVERLAP_MS }].filter(
			(key) => key.publicKey !== publicKey && key.until > at,
		);
		return { signing: { publicKey, sealed, since: from }, retired };
	}
	const signing = { publicKey: kept.value, ...(kept.sealed === undefined ? {} : { sealed: kept.sealed }), since };
	const retired = live.filter((key) => key.publicKey !== kept.value);
	return kept.next === undefined
		? { signing, retired }
		: { signing, next: { publicKey: kept.next.publicKey, from: kept.next.from }, retired };
}

/** The kept grant key as it is at `at`: a published key whose time has come signing, and retired keys past theirs gone. */
function settle(kept: StoredSetting, at: number): StoredSetting {
	const { signing, next, retired } = keyringAt(kept, at);
	return {
		id: kept.id,
		value: signing.publicKey,
		...(signing.sealed === undefined ? {} : { sealed: signing.sealed }),
		since: signing.since,
		...(next === undefined || kept.next === undefined ? {} : { next: kept.next }),
		retired,
		updatedAt: kept.updatedAt,
		updatedBy: kept.updatedBy,
	};
}

/**
 * A published key a write replaces, as retired: it may have begun signing on another gateway just before the write
 * landed, so it is accepted for a grant's lifetime after its time came.
 */
const publishedRetired = (settled: StoredSetting): { readonly publicKey: string; readonly until: number }[] =>
	settled.next === undefined
		? []
		: [{ publicKey: settled.next.publicKey, until: settled.next.from + GRANT_KEY_OVERLAP_MS }];

/** What a gateway that couldn't open the kept key saw of it, to replace it only if it is still that. */
const keyOf = (kept: StoredSetting) => JSON.stringify([kept.value, kept.sealed, kept.next]);

/** What `disk.locate` is told while there is no grant key. */
export const GRANT_KEY_UNAVAILABLE =
	"Kantel can't sign fetch grants here: the deployment has no secrets key (KANTEL_SECRETS_KEY) to keep its grant key";

export function createDiskHolders(options: {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** Sticky disks are on: their versions are synced. */
	readonly stickyDisks: boolean;
	/** Templates are on: their root filesystems and snapshots are synced. */
	readonly templates: boolean;
	/** Seals the grant key; absent when nothing can be sealed (a persistent store without a secrets key). */
	readonly sealer: Sealer | undefined;
	/** Every host the compute plane knows, revoked ones too, with its state and pool. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/** A host's mesh address, when it has one. */
	readonly meshAddress: (hostId: string) => string | undefined;
	/** How long before a report a holder must have been recorded for the report to say the host doesn't hold it. */
	readonly reportGraceMs: number;
	/** The grant keys changed here (a rotation, or a key that couldn't be opened replaced): hosts are told them. */
	readonly keysChanged?: () => void;
	/**
	 * Deletes a host's copy of a saved snapshot the catalogue has no record of (`snapshot.delete`), best effort: a report
	 * that still lists it asks again a grace later.
	 */
	readonly deleteSnapshotCopy?: (hostId: string, objectId: string) => Promise<void>;
}): DiskHolders {
	const { store, now, sealer } = options;
	/** Saved snapshots are synced where there is a grant key: sticky disks or templates on. */
	const snapshots = options.stickyDisks || options.templates;

	/** The private key last opened, by its public key and sealed value: opened again only when they change. */
	let opened: { readonly publicKey: string; readonly ct: string; readonly key: Promise<GrantKey> } | undefined;
	function open(seal: Sealer, signing: Signing): Promise<GrantKey> {
		const { publicKey, sealed } = signing;
		if (opened !== undefined && opened.publicKey === publicKey && opened.ct === sealed?.ct) return opened.key;
		const key =
			sealed === undefined
				? Promise.reject(new KantelError("unavailable", "The grant key isn't kept in a form this reads"))
				: seal.open(sealed, GRANT_KEY_AAD).then((privateKey) => grantKeyFrom(publicKey, privateKey));
		opened = { publicKey, ct: sealed?.ct ?? "", key };
		key.catch(() => {
			if (opened?.key === key) opened = undefined;
		});
		return key;
	}

	/** A new key, its private key sealed. */
	async function made(seal: Sealer): Promise<{ readonly key: GrantKey; readonly sealed: SealedValue }> {
		const { key, privateKey } = await createGrantKey();
		return { key, sealed: await seal.seal(privateKey, GRANT_KEY_AAD) };
	}

	/**
	 * Writes `change` over the kept grant key, as it is then, in one conditional write (`update`), and tells hosts when it
	 * wrote: the setting written, or undefined when `change` wrote nothing.
	 */
	async function write(change: (current: StoredSetting) => StoredSetting | undefined) {
		const written = await store.settings.update(GRANT_KEY, change);
		if (written !== undefined) options.keysChanged?.();
		return written;
	}

	/**
	 * The grant key as kept now, made and claimed when there is none (of two gateways making one, the first claim wins),
	 * and the key that signs at `at` opened: replaced when it can't be opened here, sealed with a secrets key the
	 * deployment no longer has (of two gateways replacing it, the first write wins and the other opens that).
	 */
	async function signer(seal: Sealer): Promise<GrantKey> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const kept = await store.settings.get(GRANT_KEY);
			if (kept === undefined) {
				const { key, sealed } = await made(seal);
				const at = now();
				const record: StoredSetting = {
					id: GRANT_KEY,
					value: key.publicKey,
					sealed,
					since: at,
					updatedAt: at,
					updatedBy: "gateway",
				};
				if (await store.settings.insert(record)) {
					opened = { publicKey: key.publicKey, ct: sealed.ct, key: Promise.resolve(key) };
					return key;
				}
				continue;
			}
			const at = now();
			const signing = keyringAt(kept, at).signing;
			try {
				return await open(seal, signing);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "unavailable")) throw error;
				// One a gateway made only just now isn't replaced: gateways whose secrets keys differ (one being changed)
				// would replace each other's in turn. Those with the other key can't sign until they have this one.
				if (signing.since > at - GRANT_KEY_REPLACE_AFTER_MS) throw error;
			}
			const replacement = await made(seal);
			const written = await write((current) => {
				if (keyOf(current) !== keyOf(kept)) return undefined;
				const at = now();
				const settled = settle(current, at);
				// The key that signed until now, and one published that may begin signing before this write lands, are each
				// accepted for a grant's lifetime after they could last have signed.
				const lastSigned = Math.max(at, settled.next?.from ?? at);
				return {
					id: GRANT_KEY,
					value: replacement.key.publicKey,
					sealed: replacement.sealed,
					since: at,
					updatedAt: at,
					updatedBy: "gateway",
					retired: [
						...(settled.retired ?? []).filter((key) => key.publicKey !== settled.value),
						{ publicKey: settled.value, until: lastSigned + GRANT_KEY_OVERLAP_MS },
						...publishedRetired(settled),
					],
				};
			});
			if (written?.value === replacement.key.publicKey) {
				opened = { publicKey: written.value, ct: replacement.sealed.ct, key: Promise.resolve(replacement.key) };
				return replacement.key;
			}
		}
		throw new KantelError("unavailable", "The grant key kept changing as it was read; try again");
	}

	/** The grant keys as kept now, made when there are none; public keys only, so nothing is opened. */
	async function kept(seal: Sealer): Promise<StoredSetting> {
		const found = await store.settings.get(GRANT_KEY);
		if (found !== undefined) return found;
		await signer(seal);
		const made = await store.settings.get(GRANT_KEY);
		if (made === undefined) throw new KantelError("unavailable", "The grant key couldn't be read; try again");
		return made;
	}

	/** The keyring a kept setting holds at `at`, as hosts and the API are given it. */
	async function viewOf(record: StoredSetting, at: number): Promise<GrantKeyring> {
		const { signing, next, retired } = keyringAt(record, at);
		return {
			// While a key is published, the one that signs is accepted until a grant's lifetime after it stops, so a host
			// told of the rotation stops accepting it then even if it hears nothing more.
			current: {
				id: await grantKeyId(signing.publicKey),
				publicKey: signing.publicKey,
				...(next === undefined ? {} : { until: next.from + GRANT_KEY_OVERLAP_MS }),
			},
			since: signing.since,
			...(next === undefined
				? {}
				: { next: { id: await grantKeyId(next.publicKey), publicKey: next.publicKey, from: next.from } }),
			retired: await Promise.all(
				retired.map(async (key) => ({
					id: await grantKeyId(key.publicKey),
					publicKey: key.publicKey,
					until: key.until,
				})),
			),
		};
	}

	const versionKey = (objectId: string, version: string) => `${objectId}/${version}`;

	/**
	 * `disk.locate` for a template's root filesystem: the holders in the asker's pool (which made or fetched their copy
	 * there) of its architecture that hold the map digest most of them hold (of two as many, the one held longest), and
	 * that digest, with a grant naming the pool's owner. None, and no digest, when no other such host holds it.
	 */
	async function locateRootfs(hostId: string, request: DiskLocateRequest): Promise<DiskLocation> {
		if (!options.templates) throw new KantelError("not_supported", "Templates are off here");
		if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
		if (!ROOTFS_KEY.test(request.objectId) || request.version !== ROOTFS_VERSION) {
			throw new KantelError("not_found", "No such template root filesystem");
		}
		const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
		const asker = hosts.get(hostId);
		if (asker === undefined || asker.state === "revoked" || asker.poolId === undefined) {
			throw new KantelError("not_found", "No such template root filesystem");
		}
		const byDigest = new Map<string, { hostId: string; address: string; since: number }[]>();
		for (const holder of await store.diskHolders.list({ objectId: request.objectId })) {
			if (holder.kind !== "rootfs" || holder.version !== ROOTFS_VERSION || holder.state !== "held") continue;
			if (holder.hostId === hostId || holder.mapDigest === undefined) continue;
			const host = hosts.get(holder.hostId);
			// Online (a draining host still serves), and in the asker's pool, where it made or fetched the copy: pools never
			// share data.
			if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
			if (host.poolId !== asker.poolId || holder.poolId !== asker.poolId) continue;
			// Of the asker's architecture: a base's digest, or an image reference, names one image for each.
			if (host.arch !== asker.arch) continue;
			const address = options.meshAddress(host.id);
			if (address === undefined) continue;
			byDigest.set(holder.mapDigest, [
				...(byDigest.get(holder.mapDigest) ?? []),
				{ hostId: host.id, address, since: holder.since },
			]);
		}
		const pool = await store.pools.get(asker.poolId);
		return granted("rootfs", request, hostId, asker.accountId ?? pool?.owner ?? "", byDigest);
	}

	/**
	 * The holders with the map digest most of them hold (of two as many, the one held longest), that digest, and a grant
	 * to fetch the version from them signed for `accountId`. None, and no digest, when there are none.
	 */
	async function granted(
		kind: DiskKind,
		request: DiskLocateRequest,
		hostId: string,
		accountId: string,
		byDigest: ReadonlyMap<string, readonly { hostId: string; address: string; since: number }[]>,
	): Promise<DiskLocation> {
		let best: { mapDigest: string; holders: readonly { hostId: string; address: string; since: number }[] } | undefined;
		const oldest = (list: readonly { readonly since: number }[]) => Math.min(...list.map((each) => each.since));
		for (const [mapDigest, holders] of byDigest) {
			if (
				best === undefined ||
				holders.length > best.holders.length ||
				(holders.length === best.holders.length && oldest(holders) < oldest(best.holders))
			) {
				best = { mapDigest, holders };
			}
		}
		if (best === undefined || sealer === undefined) return { holders: [] };
		const signing = await signer(sealer);
		const holders = best.holders.map(({ hostId, address }) => ({ hostId, address }));
		const grant = await signing.sign({
			kind,
			objectId: request.objectId,
			version: request.version,
			accountId,
			from: holders.map((holder) => holder.hostId),
			to: hostId,
			exp: now() + GRANT_TTL_MS,
		});
		return { mapDigest: best.mapDigest, holders, grant };
	}

	/**
	 * `disk.locate` for a template snapshot: the online holders in the asker's pool (which built or fetched their copy
	 * there) whose copy's memory restores on the asker (`memoryRestoresOn`), with the map digest most of them hold, and a
	 * grant naming the snapshot's account. Only of a snapshot still in use (`ready` or `stale`), of the asker's pool, to
	 * a host that may have the account's data. None, and no digest, when no other such host holds one: the asker builds
	 * its own.
	 */
	async function locateTemplate(hostId: string, request: DiskLocateRequest): Promise<DiskLocation> {
		if (!options.templates) throw new KantelError("not_supported", "Templates are off here");
		if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
		const missing = () => new KantelError("not_found", "No such template snapshot");
		if (!TEMPLATE_SNAPSHOT_ID.test(request.objectId) || request.version !== TEMPLATE_VERSION) throw missing();
		const entry = await store.templateSnapshots.get(request.objectId);
		if (entry === undefined || (entry.state !== "ready" && entry.state !== "stale")) throw missing();
		const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
		const asker = hosts.get(hostId);
		if (
			asker === undefined ||
			asker.state === "revoked" ||
			asker.poolId === undefined ||
			(asker.accountId !== undefined && asker.accountId !== entry.accountId) ||
			(entry.key.poolId !== undefined && entry.key.poolId !== asker.poolId)
		) {
			throw missing();
		}
		const byDigest = new Map<string, { hostId: string; address: string; since: number }[]>();
		for (const holder of await store.diskHolders.list({ objectId: request.objectId })) {
			if (holder.kind !== "template" || holder.version !== TEMPLATE_VERSION || holder.state !== "held") continue;
			if (holder.hostId === hostId || holder.mapDigest === undefined) continue;
			const host = hosts.get(holder.hostId);
			// Online (a draining host still serves), and in the asker's pool, where it built or fetched the copy.
			if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
			if (host.poolId !== asker.poolId || holder.poolId !== asker.poolId) continue;
			// Its memory made on the asker's CPU and one of its runtimes: no other copy restores there.
			if (!memoryRestoresOn(asker, holder)) continue;
			const address = options.meshAddress(host.id);
			if (address === undefined) continue;
			byDigest.set(holder.mapDigest, [
				...(byDigest.get(holder.mapDigest) ?? []),
				{ hostId: host.id, address, since: holder.since },
			]);
		}
		return granted("template", request, hostId, entry.accountId, byDigest);
	}

	/**
	 * The saved snapshot a host's snapshot ID is: the one whose ref is the ID alone (a saved snapshot's, unique across
	 * hosts), else one with a ref naming `hostId` (the host reporting it, which saved it) and the ID, else the ref its
	 * holders were recorded with, else a ref naming one of them. With the host it was taken on (its ref's, or its record's
	 * for a ref naming none), whose pool it is in when it records none (taken before pools). Undefined when the catalogue
	 * has none ready. An older host's snapshot ID is its own choice, so two refs may share one: each copy is held as the
	 * ref it was recorded with.
	 */
	async function savedSnapshot(
		objectId: string,
		holders: readonly StoredDiskHolder[],
		hostId: string,
	): Promise<{ readonly record: StoredSnapshot; readonly hostId?: string; readonly ref: string } | undefined> {
		for (const ref of recordRefs(objectId, holders, hostId)) {
			const [refHost, refId] = ref.includes("/") ? ref.split("/") : [undefined, ref];
			if (refId !== objectId) continue;
			for (const record of await store.snapshots.list({ ref })) {
				if (record.kind === "saved" && record.state === "ready") {
					const taken = refHost ?? record.hostId;
					return { record, ...(taken === undefined ? {} : { hostId: taken }), ref };
				}
			}
		}
		return undefined;
	}

	/** The refs a host's snapshot ID may be recorded by (`savedSnapshot`): the ID alone first, then those naming a host. */
	function recordRefs(objectId: string, holders: readonly StoredDiskHolder[], hostId: string): Set<string> {
		const refs = new Set<string>([objectId, `${hostId}/${objectId}`]);
		for (const holder of holders) if (holder.ref !== undefined) refs.add(holder.ref);
		for (const holder of holders) refs.add(`${holder.hostId}/${objectId}`);
		return refs;
	}

	/**
	 * Whether the catalogue has any record, of any kind or state, of a host's snapshot ID, by the refs `savedSnapshot`
	 * looks for: an automatic snapshot's bytes are a saved snapshot on its host too, and one being deleted is the
	 * delete's to remove.
	 */
	async function anyRecord(objectId: string, holders: readonly StoredDiskHolder[], hostId: string): Promise<boolean> {
		for (const ref of recordRefs(objectId, holders, hostId)) {
			if ((await store.snapshots.list({ ref })).length > 0) return true;
		}
		return false;
	}

	/**
	 * `disk.locate` for a saved snapshot's version: the holders, in the snapshot's pool and of the asker's architecture,
	 * that hold the map digest most of them hold, with a grant naming the snapshot's account. Only to a host in that
	 * pool that may have the account's data; none, and no digest, when no other such host holds it.
	 */
	async function locateSnapshot(hostId: string, request: DiskLocateRequest): Promise<DiskLocation> {
		if (!snapshots)
			throw new KantelError("not_supported", "Sticky disks and templates are off here, so hosts sync no snapshots");
		if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
		const missing = () => new KantelError("not_found", "No such saved snapshot");
		if (!SNAPSHOT_ID.test(request.objectId) || !snapshotVersion(request.version)) throw missing();
		const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
		const asker = hosts.get(hostId);
		if (asker === undefined || asker.state === "revoked" || asker.poolId === undefined) throw missing();
		const held = (await store.diskHolders.list({ objectId: request.objectId })).filter(
			(holder) => holder.kind === "snapshot",
		);
		const found = await savedSnapshot(request.objectId, held, hostId);
		// None the catalogue has: deleted (a host fetching it then drops its copy), or never reported by its host.
		if (found === undefined) throw missing();
		const { record } = found;
		const poolId = record.poolId ?? (found.hostId === undefined ? undefined : hosts.get(found.hostId)?.poolId);
		// A host an account added may have only that account's data; and a snapshot is only its pool's hosts'.
		if ((asker.accountId !== undefined && asker.accountId !== record.accountId) || poolId !== asker.poolId) {
			throw missing();
		}
		const byDigest = new Map<string, { hostId: string; address: string; since: number }[]>();
		for (const holder of held) {
			if (holder.version !== request.version || holder.state !== "held" || holder.mapDigest === undefined) continue;
			// A copy of this snapshot, not of another ref that shares its ID.
			if (holder.ref !== found.ref) continue;
			if (holder.hostId === hostId) continue;
			const host = hosts.get(holder.hostId);
			// Online (a draining host still serves), in the snapshot's pool, and of the asker's architecture.
			if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
			if (host.poolId !== poolId || host.arch !== asker.arch) continue;
			const address = options.meshAddress(host.id);
			if (address === undefined) continue;
			byDigest.set(holder.mapDigest, [
				...(byDigest.get(holder.mapDigest) ?? []),
				{ hostId: host.id, address, since: holder.since },
			]);
		}
		return granted("snapshot", request, hostId, record.accountId, byDigest);
	}

	/**
	 * Whether a kind's copies are synced here: sticky disks' with them on, root filesystems' and templates' with
	 * templates, saved snapshots' with either.
	 */
	const synced = (kind: string): kind is DiskKind =>
		kind === "sticky"
			? options.stickyDisks
			: kind === "rootfs" || kind === "template"
				? options.templates
				: kind === "snapshot" && snapshots;

	/**
	 * Adds to `changes` what a report's fetches make of `hostId`'s holders (`current`, as read before `changes` were
	 * made): a version it is fetching, of a kind synced here, that it has no holder for (or one `changes` let go) and that
	 * `changes` don't make it hold, is recorded `fetching` from `at`, if it is one the host could hold: a sticky disk's
	 * version the catalogue has, of an account whose data the host may have; a root filesystem's key; a template
	 * snapshot the catalogue has, of an account whose data the host may have; a saved snapshot's version the catalogue
	 * has ready (`savedSnapshot`), of an account whose data the host may have, as a copy of its ref. A `fetching` holder
	 * it no longer reports fetching is let go, unless `changes` already release it (it holds it now) or it is newer than
	 * the report could know (`reportGraceMs`: one `recordSnapshotFetch` wrote as the host was told). Its digest, pool and
	 * what it was made on come once it is held: a `fetching` holder is never offered to fetch from.
	 */
	/**
	 * Canonical fingerprint of the synced parts of a report that `recordHoldings` acts on (excluding volatile fields such
	 * as `allocatedBytes` and fetch byte progress), distinguishing an absent kind from an empty list.
	 */
	function reportFingerprint(parts: {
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

	/**
	 * Last holdings report applied per host on this gateway, and when an identical report must be reconciled again
	 * (at most `HOLDINGS_RECONCILE_MS`, or sooner if a holder is waiting out `reportGraceMs` or `SNAPSHOT_ORPHAN_GRACE_MS`).
	 */
	const lastApplied = new Map<string, { readonly fingerprint: string; readonly retryAt: number }>();

	async function fetching(
		hostId: string,
		at: number,
		fetches: FetchesReport,
		current: readonly StoredDiskHolder[],
		changes: { readonly hold: StoredDiskHolder[]; readonly release: StoredDiskHolder[] },
		host: () => Promise<StoredHost | undefined>,
	): Promise<number> {
		const known = new Map(current.map((holder) => [holder.id, holder]));
		const holding = new Set(changes.hold.map((holder) => holder.id));
		const released = new Set(changes.release.map((holder) => holder.id));
		const reported = new Set<string>();
		const mayHold = async (accountId: string) => {
			const found = await host();
			return (
				found !== undefined &&
				found.state !== "revoked" &&
				(found.accountId === undefined || found.accountId === accountId)
			);
		};
		for (const fetch of fetches) {
			if (!synced(fetch.kind)) continue;
			const id = diskHolderId(fetch.kind, fetch.objectId, fetch.version, hostId);
			reported.add(id);
			// One with a holder already stays as it is, unless `changes` let it go (it no longer holds it): it is fetching it
			// again.
			if (holding.has(id) || (known.has(id) && !released.has(id))) continue;
			let ref: string | undefined;
			if (fetch.kind === "sticky") {
				const recorded = await store.stickyDiskVersions.get(fetch.version);
				if (recorded === undefined || recorded.diskId !== fetch.objectId || !(await mayHold(recorded.accountId)))
					continue;
			} else if (fetch.kind === "rootfs") {
				if (!ROOTFS_KEY.test(fetch.objectId) || fetch.version !== ROOTFS_VERSION) continue;
				const found = await host();
				if (found === undefined || found.state === "revoked") continue;
			} else if (fetch.kind === "template") {
				if (!TEMPLATE_SNAPSHOT_ID.test(fetch.objectId) || fetch.version !== TEMPLATE_VERSION) continue;
				const entry = await store.templateSnapshots.get(fetch.objectId);
				if (entry === undefined || !(await mayHold(entry.accountId))) continue;
			} else {
				if (!SNAPSHOT_ID.test(fetch.objectId) || !snapshotVersion(fetch.version)) continue;
				const others = (await store.diskHolders.list({ objectId: fetch.objectId })).filter(
					(each) => each.kind === "snapshot",
				);
				const found = await savedSnapshot(fetch.objectId, others, hostId);
				if (found === undefined || !(await mayHold(found.record.accountId))) continue;
				ref = found.ref;
			}
			holding.add(id);
			changes.hold.push({
				id,
				kind: fetch.kind,
				objectId: fetch.objectId,
				version: fetch.version,
				hostId,
				state: "fetching",
				since: at,
				...(ref === undefined ? {} : { ref }),
			});
		}
		let earliestDeferred = Number.POSITIVE_INFINITY;
		for (const holder of current) {
			if (holder.state !== "fetching" || !synced(holder.kind)) continue;
			if (reported.has(holder.id) || released.has(holder.id)) continue;
			if (holder.since > at - options.reportGraceMs) {
				earliestDeferred = Math.min(earliestDeferred, holder.since + options.reportGraceMs);
				continue;
			}
			changes.release.push(holder);
		}
		return earliestDeferred;
	}

	return {
		syncsSnapshots: snapshots && sealer !== undefined,
		forgetHost(hostId) {
			lastApplied.delete(hostId);
		},
		async recordHoldings(hostId, at, report, snapshotHeld) {
			const sticky = options.stickyDisks ? report.stickyDisks : undefined;
			const rootfs = options.templates ? report.objects?.rootfs : undefined;
			const template = options.templates ? report.objects?.template : undefined;
			const snapshot = snapshots ? report.objects?.snapshot : undefined;
			const fetches = report.fetches?.filter((fetch) => synced(fetch.kind));
			if (
				sticky === undefined &&
				rootfs === undefined &&
				template === undefined &&
				snapshot === undefined &&
				fetches === undefined
			)
				return false;
			const fingerprint = reportFingerprint({ sticky, rootfs, template, snapshot, fetches });
			const prior = lastApplied.get(hostId);
			if (prior !== undefined && prior.fingerprint === fingerprint && at < prior.retryAt) return false;
			// The newest report wins: one older than a report already taken, here or on another gateway, changes nothing.
			if (!(await store.diskHolderWrites.claim(hostId, at))) return false;
			const current = await store.diskHolders.list({ hostId });
			const hold: StoredDiskHolder[] = [];
			const release: StoredDiskHolder[] = [];
			/** Saved snapshots the host holds that the catalogue has no record of, to delete from it. */
			const orphans = new Set<string>();
			/** The refs of saved snapshots whose disk the host holds now and didn't. */
			const nowHeld = new Set<string>();
			/** Soonest time a holder spared by a grace period will fall due for release or deletion. */
			let earliestDeferred = Number.POSITIVE_INFINITY;
			/**
			 * Set when a reported object has no matching catalogue record yet (e.g., an in-flight save or orphan in
			 * `deleting`): don't suppress the next report, since the catalogue record may land before the host changes.
			 */
			let unstable = false;
			/** Shared lazy lookup of the reporting host across all kinds in this report. */
			let reporterPromise: Promise<StoredHost | undefined> | undefined;
			const reporterHost = () => {
				reporterPromise ??= options.hosts().then((hosts) => hosts.find((host) => host.id === hostId));
				return reporterPromise;
			};
			// Let go: what it no longer reports, unless it is still fetching it, or its holder may be newer than the report.
			const letGo = (holders: readonly StoredDiskHolder[], reported: ReadonlySet<string>) => {
				for (const holder of holders) {
					if (reported.has(versionKey(holder.objectId, holder.version))) continue;
					if (holder.state === "fetching") continue;
					if (holder.since > at - options.reportGraceMs) {
						earliestDeferred = Math.min(earliestDeferred, holder.since + options.reportGraceMs);
						continue;
					}
					release.push(holder);
				}
			};
			if (sticky !== undefined) {
				const reported = new Map<string, { readonly diskId: string; readonly version: string }>();
				for (const disk of sticky) {
					for (const held of disk.versions) {
						reported.set(versionKey(disk.diskId, held.version), { diskId: disk.diskId, version: held.version });
					}
				}
				const mine = current.filter((holder) => holder.kind === "sticky");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				// Whether the host may hold an account's data: a shared host any account's, an account's own host only its own.
				const mayHold = async (accountId: string) => {
					const host = await reporterHost();
					return (
						host !== undefined &&
						host.state !== "revoked" &&
						(host.accountId === undefined || host.accountId === accountId)
					);
				};
				for (const [key, { diskId, version }] of reported) {
					const holder = known.get(key);
					if (holder !== undefined && holder.state !== "fetching") continue;
					// Only a version the catalogue has (one it never recorded, or forgot, isn't a copy of anything), of an
					// account whose data the host may have.
					const recorded = await store.stickyDiskVersions.get(version);
					if (recorded === undefined || recorded.diskId !== diskId || !(await mayHold(recorded.accountId))) continue;
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("sticky", diskId, version, hostId),
						kind: "sticky",
						objectId: diskId,
						version,
						hostId,
						state: "held",
						since: at,
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (rootfs !== undefined) {
				// Only what is shaped as a root filesystem: its key, its one version and a map digest. It is no account's
				// record, so a host can't claim another pool's: holders are offered only to their own pool's hosts.
				const reported = new Map<
					string,
					{ readonly objectId: string; readonly mapDigest: string; readonly pool?: string }
				>();
				for (const object of rootfs) {
					if (!ROOTFS_KEY.test(object.objectId)) continue;
					for (const held of object.versions) {
						if (held.version !== ROOTFS_VERSION || !MAP_DIGEST.test(held.mapDigest)) continue;
						reported.set(versionKey(object.objectId, held.version), {
							objectId: object.objectId,
							mapDigest: held.mapDigest,
							...(held.pool === undefined ? {} : { pool: held.pool }),
						});
					}
				}
				const mine = current.filter((holder) => holder.kind === "rootfs");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				const reporter = reported.size === 0 ? undefined : await reporterHost();
				const hostPool = reporter?.state === "revoked" ? undefined : reporter?.poolId;
				for (const [key, { objectId, mapDigest, pool }] of reported) {
					const holder = known.get(key);
					// The pool the copy was made in, as its host stamped it when it built it or began fetching it, whenever
					// it reports it (its map may be made long after). One with no stamp (made before stamps) is its host's
					// pool's only while the host has never moved pools; else it is no pool's, and not recorded.
					const poolId = pool ?? (reporter?.poolSince === undefined ? hostPool : undefined);
					if (poolId === undefined) continue;
					// Unchanged. A copy made again, or in another pool, even with the same bytes, replaces it.
					if (holder?.state === "held" && holder.mapDigest === mapDigest && holder.poolId === poolId) continue;
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("rootfs", objectId, ROOTFS_VERSION, hostId),
						kind: "rootfs",
						objectId,
						version: ROOTFS_VERSION,
						hostId,
						state: "held",
						since: at,
						mapDigest,
						poolId,
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (template !== undefined) {
				// Only what is shaped as a template snapshot: its ID, its one version and a map digest. A copy of a snapshot
				// the catalogue no longer has, or has thrown away, is recorded too, so its bytes are deleted from its host
				// (`TemplateService`); one of an account whose data the host may not have isn't.
				const reported = new Map<
					string,
					{ readonly objectId: string; readonly version: ObjectHoldingsReport[number]["versions"][number] }
				>();
				for (const object of template) {
					if (!TEMPLATE_SNAPSHOT_ID.test(object.objectId)) continue;
					for (const held of object.versions) {
						if (held.version !== TEMPLATE_VERSION || !MAP_DIGEST.test(held.mapDigest)) continue;
						reported.set(versionKey(object.objectId, held.version), { objectId: object.objectId, version: held });
					}
				}
				const mine = current.filter((holder) => holder.kind === "template");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				const reporter = reported.size === 0 ? undefined : await reporterHost();
				const hostPool = reporter?.state === "revoked" ? undefined : reporter?.poolId;
				for (const [key, { objectId, version: held }] of reported) {
					const holder = known.get(key);
					// The pool the copy was made in, as for a root filesystem.
					const poolId = held.pool ?? (reporter?.poolSince === undefined ? hostPool : undefined);
					if (poolId === undefined || reporter === undefined || reporter.state === "revoked") continue;
					const runtime = held.runtime === undefined || held.runtime === "" ? undefined : held.runtime;
					if (
						holder?.state === "held" &&
						holder.mapDigest === held.mapDigest &&
						holder.poolId === poolId &&
						holder.runtime === runtime &&
						JSON.stringify(holder.cpu) === JSON.stringify(held.cpu)
					) {
						continue;
					}
					const entry = await store.templateSnapshots.get(objectId);
					if (entry !== undefined && reporter.accountId !== undefined && reporter.accountId !== entry.accountId)
						continue;
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("template", objectId, TEMPLATE_VERSION, hostId),
						kind: "template",
						objectId,
						version: TEMPLATE_VERSION,
						hostId,
						state: "held",
						since: at,
						mapDigest: held.mapDigest,
						poolId,
						...(held.cpu === undefined ? {} : { cpu: { ...held.cpu } }),
						...(runtime === undefined ? {} : { runtime }),
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (snapshot !== undefined) {
				// Only a version of a saved snapshot the catalogue has, of an account whose data the host may have.
				const reported = new Map<
					string,
					{
						readonly objectId: string;
						readonly version: string;
						readonly mapDigest: string;
						readonly copy: boolean;
					}
				>();
				for (const object of snapshot) {
					if (!SNAPSHOT_ID.test(object.objectId)) continue;
					for (const held of object.versions) {
						if (!snapshotVersion(held.version) || !MAP_DIGEST.test(held.mapDigest)) continue;
						reported.set(versionKey(object.objectId, held.version), {
							objectId: object.objectId,
							version: held.version,
							mapDigest: held.mapDigest,
							copy: held.copy === true,
						});
					}
				}
				const mine = current.filter((holder) => holder.kind === "snapshot");
				const known = new Map(mine.map((holder) => [versionKey(holder.objectId, holder.version), holder]));
				const reporter = reported.size === 0 ? undefined : await reporterHost();
				const records = new Map<string, { readonly record: StoredSnapshot; readonly ref: string } | undefined>();
				const others = new Map<string, readonly StoredDiskHolder[]>();
				const holdersOf = async (objectId: string) => {
					let list = others.get(objectId);
					if (list === undefined) {
						list = (await store.diskHolders.list({ objectId })).filter((each) => each.kind === "snapshot");
						others.set(objectId, list);
					}
					return list;
				};
				for (const [key, { objectId, version, mapDigest, copy }] of reported) {
					const holder = known.get(key);
					if (holder?.state === "held" && holder.mapDigest === mapDigest) continue;
					if (reporter === undefined || reporter.state === "revoked") continue;
					// By a ref naming this host (it saved it) or another of its holders (this is a copy).
					if (!records.has(objectId)) {
						records.set(objectId, await savedSnapshot(objectId, await holdersOf(objectId), hostId));
					}
					const found = records.get(objectId);
					if (found === undefined) {
						unstable = true;
						// A snapshot the catalogue has no record of at all, by any ref it could be found by, is deleted from the
						// host: at once for a copy, after SNAPSHOT_ORPHAN_GRACE_MS for one the host saved, as its save may be under
						// way (its record has its ref once the save is answered). A row in `deleting` keeps when it was found so,
						// and when it was last told, so it is told again a grace later while it reports it.
						if (await anyRecord(objectId, await holdersOf(objectId), hostId)) continue;
						const marked = holder?.state === "deleting" ? holder : undefined;
						const due = marked === undefined ? copy : marked.since <= at - SNAPSHOT_ORPHAN_GRACE_MS;
						if (marked !== undefined && !due) {
							earliestDeferred = Math.min(earliestDeferred, marked.since + SNAPSHOT_ORPHAN_GRACE_MS);
							continue;
						}
						if (holder !== undefined) release.push(holder);
						hold.push({
							id: diskHolderId("snapshot", objectId, version, hostId),
							kind: "snapshot",
							objectId,
							version,
							hostId,
							state: "deleting",
							since: at,
						});
						earliestDeferred = Math.min(earliestDeferred, at + SNAPSHOT_ORPHAN_GRACE_MS);
						if (due) orphans.add(objectId);
						continue;
					}
					if (reporter.accountId !== undefined && reporter.accountId !== found.record.accountId) continue;
					if (version === "disk" && holder?.state !== "held") nowHeld.add(found.ref);
					if (holder !== undefined) release.push(holder);
					hold.push({
						id: diskHolderId("snapshot", objectId, version, hostId),
						kind: "snapshot",
						objectId,
						version,
						hostId,
						state: "held",
						since: at,
						mapDigest,
						ref: found.ref,
					});
				}
				letGo(mine, new Set(reported.keys()));
			}
			if (fetches !== undefined) {
				earliestDeferred = Math.min(
					earliestDeferred,
					await fetching(hostId, at, fetches, current, { hold, release }, reporterHost),
				);
			}
			const changed = hold.length > 0 || release.length > 0;
			if (changed) await store.diskHolderWrites.reconcile(hostId, at, { hold, release });
			for (const objectId of orphans) await options.deleteSnapshotCopy?.(hostId, objectId).catch(() => undefined);
			for (const ref of nowHeld) snapshotHeld(ref);
			if (unstable || orphans.size > 0) lastApplied.delete(hostId);
			else lastApplied.set(hostId, { fingerprint, retryAt: Math.min(at + HOLDINGS_RECONCILE_MS, earliestDeferred) });
			return changed;
		},
		async recordSnapshotFetch(objectId, version, hostId, ref) {
			const id = diskHolderId("snapshot", objectId, version, hostId);
			if ((await store.diskHolders.get(id))?.state === "held") return undefined;
			await store.diskHolders.put({
				id,
				kind: "snapshot",
				objectId,
				version,
				hostId,
				state: "fetching",
				since: now(),
				ref,
			});
			lastApplied.delete(hostId);
			return id;
		},
		async recordCommit(kind, objectId, version, hostId) {
			const holder: StoredDiskHolder = {
				id: diskHolderId(kind, objectId, version, hostId),
				kind,
				objectId,
				version,
				hostId,
				state: "held",
				since: now(),
			};
			await store.diskHolders.put(holder);
			lastApplied.delete(hostId);
		},

		async locate(hostId, request) {
			if (!(DISK_KINDS as readonly string[]).includes(request.kind)) {
				throw new KantelError("invalid", `There is no kind of disk ${JSON.stringify(request.kind)}`);
			}
			if (request.kind === "rootfs") return locateRootfs(hostId, request);
			if (request.kind === "template") return locateTemplate(hostId, request);
			if (request.kind === "snapshot") return locateSnapshot(hostId, request);
			if (request.kind !== "sticky") {
				throw new KantelError("not_supported", `Kantel keeps no copies of ${request.kind} objects yet`);
			}
			if (!options.stickyDisks) throw new KantelError("not_supported", "Sticky disks are off here");
			if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			const missing = () => new KantelError("not_found", "No such version of that sticky disk");
			const version = await store.stickyDiskVersions.get(request.version);
			if (version === undefined || version.diskId !== request.objectId) throw missing();
			const disk = await store.stickyDisks.get(version.diskId);
			if (disk === undefined || disk.deletedAt !== undefined) throw missing();
			const hosts = new Map((await options.hosts()).map((host) => [host.id, host]));
			const asker = hosts.get(hostId);
			// A host an account added may have only that account's data; a shared host may have any account's. A disk with a
			// pool is only its pool's hosts'.
			if (
				asker === undefined ||
				asker.state === "revoked" ||
				asker.poolId === undefined ||
				(asker.accountId !== undefined && asker.accountId !== version.accountId) ||
				(disk.poolId !== undefined && disk.poolId !== asker.poolId)
			) {
				throw missing();
			}
			const holders: { hostId: string; address: string }[] = [];
			for (const holder of await store.diskHolders.list({ objectId: version.diskId })) {
				if (holder.kind !== "sticky" || holder.version !== version.id || holder.state !== "held") continue;
				if (holder.hostId === hostId) continue;
				const host = hosts.get(holder.hostId);
				// Online (a draining host still serves), and in the asker's pool: pools never share data.
				if (host === undefined || (host.state !== "online" && host.state !== "draining")) continue;
				if (host.poolId !== asker.poolId) continue;
				const address = options.meshAddress(host.id);
				if (address === undefined) continue;
				holders.push({ hostId: host.id, address });
			}
			const mapDigest = version.mapDigest === undefined ? {} : { mapDigest: version.mapDigest };
			if (holders.length === 0) return { ...mapDigest, holders };
			const signing = await signer(sealer);
			const grant = await signing.sign({
				kind: "sticky",
				objectId: version.diskId,
				version: version.id,
				accountId: version.accountId,
				from: holders.map((holder) => holder.hostId),
				to: hostId,
				exp: now() + GRANT_TTL_MS,
			});
			return { ...mapDigest, holders, grant };
		},

		async grant(grant) {
			// A move's grant needs a grant key only, whichever of the catalogue's kinds are on.
			if (sealer === undefined) {
				throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			}
			const signing = await signer(sealer);
			return signing.sign({ ...grant, exp: now() + GRANT_TTL_MS });
		},

		async keys() {
			// Wherever a grant can be signed (a move's, at least), so hosts can check it.
			if (sealer === undefined) return undefined;
			// Public keys only, so nothing is opened: a key that can't be opened here is replaced when a grant is signed, not
			// on a welcome, so gateways whose secrets keys differ don't replace it for each other's welcomes.
			return viewOf(await kept(sealer), now());
		},

		async rotate(by) {
			if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			// Made first if there is none, so there is one to rotate; a rotation then always writes.
			await kept(sealer);
			const next = await made(sealer);
			// The new key is published now and signs once hosts have had time to be told it. One published and not yet
			// signing is replaced, but still accepted as retired: it may begin signing on another gateway before this lands.
			const written = await write((current) => {
				const at = now();
				const settled = settle(current, at);
				return {
					...settled,
					next: { publicKey: next.key.publicKey, sealed: next.sealed, from: at + GRANT_KEY_PUBLISH_MS },
					retired: [...(settled.retired ?? []), ...publishedRetired(settled)],
					updatedAt: at,
					updatedBy: by,
				};
			});
			if (written === undefined) throw new KantelError("unavailable", "The grant key couldn't be rotated; try again");
			return viewOf(written, now());
		},

		async holdersOf(kind, objectId) {
			const byVersion = new Map<string, StoredDiskHolder[]>();
			for (const holder of await store.diskHolders.list({ objectId })) {
				if (holder.kind !== kind) continue;
				byVersion.set(holder.version, [...(byVersion.get(holder.version) ?? []), holder]);
			}
			return byVersion;
		},

		async forget(kind, objectId, version) {
			for (const holder of await store.diskHolders.list({ objectId })) {
				if (holder.kind !== kind || (version !== undefined && holder.version !== version)) continue;
				await store.diskHolders.delete(holder.id);
				lastApplied.delete(holder.hostId);
			}
		},

		async sweep(at) {
			const holders = (await store.diskHolders.list()).filter((holder) => holder.since <= at - options.reportGraceMs);
			if (holders.length === 0) return;
			const revoked = new Set(
				(await options.hosts()).filter((host) => host.state === "revoked").map((host) => host.id),
			);
			const versions = holders.some((holder) => holder.kind === "sticky")
				? new Set((await store.stickyDiskVersions.list()).map((version) => versionKey(version.diskId, version.id)))
				: new Set<string>();
			// A saved snapshot's holder must still have its record (by its ref): forgotten, the host's next report finds the
			// copy unknown and has it deleted. However its record went, its copies go.
			const refs = new Map<string, boolean>();
			const hasRecord = async (ref: string | undefined) => {
				if (ref === undefined) return false;
				let has = refs.get(ref);
				if (has === undefined) {
					has = (await store.snapshots.list({ ref })).length > 0;
					refs.set(ref, has);
				}
				return has;
			};
			for (const holder of holders) {
				// A sticky holder's version must still be in the catalogue; a root filesystem or template snapshot has no
				// record here to check.
				let recorded = holder.kind !== "sticky" || versions.has(versionKey(holder.objectId, holder.version));
				if (holder.kind === "snapshot" && holder.state !== "deleting") recorded = await hasRecord(holder.ref);
				if (recorded && !revoked.has(holder.hostId)) continue;
				await store.diskHolders.delete(holder.id);
				lastApplied.delete(holder.hostId);
			}
		},
	};
}
