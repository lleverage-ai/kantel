/**
 * Holders reconciled from each capacity report a host sends: what it holds now recorded, what it no longer does let go,
 * and copies of saved snapshots the catalogue has no record of deleted from it. It keeps the last report it applied of
 * each host, so one that says nothing new asks nothing of the store.
 */

import { loggedAs } from "@kantel/contracts/failure-log";
import { type ComputeStore, diskHolderId, type StoredDiskHolder, type StoredHost } from "../store.ts";
import type { DiskFetches } from "./disk-fetches.ts";
import { versionKey } from "./disk-objects.ts";
import type { DiskSnapshotRecords } from "./disk-snapshot-records.ts";
import type { DiskKind } from "./grants.ts";
import {
	type CopyOutcome,
	objectCopies,
	type ReportedCopy,
	rootfsOutcome,
	type SnapshotRead,
	snapshotOutcome,
	stickyCopies,
	stickyOutcome,
	templateOutcome,
	unreportedOutcome,
} from "./holdings-outcomes.ts";
import { type HoldingsReport, reportFingerprint } from "./holdings-report.ts";

/**
 * How often an unchanged holdings report is reconciled against the store anyway, so holders written or removed by
 * another gateway are caught up even while a host's own report stays equal.
 */
export const HOLDINGS_RECONCILE_MS = 5 * 60_000;

/** A delete's error that says there was nothing to delete: a backend's `not_found`, or a host's. */
export function goneAlready(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "not_found";
}

export interface DiskHoldingsOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "diskHolderWrites" | "stickyDiskVersions" | "templateSnapshots">;
	/** Sticky disks are on: their versions are synced. */
	readonly stickyDisks: boolean;
	/** Templates are on: their root filesystems and snapshots are synced. */
	readonly templates: boolean;
	/** Every host the compute plane knows, revoked ones too, with its state and pool. */
	readonly hosts: () => Promise<readonly StoredHost[]>;
	/** How long before a report a holder must have been recorded for the report to say the host doesn't hold it. */
	readonly reportGraceMs: number;
	/**
	 * Deletes a host's copy of a saved snapshot the catalogue has no record of (`snapshot.delete`), best effort: a report
	 * that still lists it asks again a grace later.
	 */
	readonly deleteSnapshotCopy?: (hostId: string, objectId: string) => Promise<void>;
	/** Saved snapshots are synced: sticky disks or templates on. */
	readonly snapshots: boolean;
	/** Whether a kind's copies are synced here. */
	readonly synced: (kind: string) => kind is DiskKind;
	readonly snapshotRecords: DiskSnapshotRecords;
	readonly fetching: DiskFetches["fetching"];
}

export interface DiskHoldings {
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
}

/** The parts of a report of what is synced here. */
type SyncedReport = Parameters<typeof reportFingerprint>[0];

/** What a report comes to: what is written, then what its host is told to delete and who is told of what it holds. */
interface Changes {
	readonly hold: StoredDiskHolder[];
	readonly release: StoredDiskHolder[];
	/** Saved snapshots the host holds that the catalogue has no record of, to delete from it. */
	readonly orphans: Set<string>;
	/** The refs of saved snapshots whose disk the host holds now and didn't. */
	readonly nowHeld: Set<string>;
	/** The host's next report is looked at even if it says the same (`CopyOutcome.unsettled`). */
	unsettled: boolean;
	/** The soonest a holder spared by a grace period falls due to be let go. */
	dueAt: number;
}

export function createDiskHoldings(options: DiskHoldingsOptions): DiskHoldings {
	const { store, stickyDisks, templates, snapshots, reportGraceMs, synced, fetching } = options;
	const { savedSnapshot, anyRecord } = options.snapshotRecords;

	/**
	 * Last holdings report applied per host on this gateway, and when an identical report must be reconciled again
	 * (at most `HOLDINGS_RECONCILE_MS`, or sooner if a holder is waiting out `reportGraceMs`).
	 */
	const lastApplied = new Map<string, { readonly fingerprint: string; readonly retryAt: number }>();

	const syncedPartsOf = (report: HoldingsReport): SyncedReport => ({
		sticky: stickyDisks ? report.stickyDisks : undefined,
		rootfs: templates ? report.objects?.rootfs : undefined,
		template: templates ? report.objects?.template : undefined,
		snapshot: snapshots ? report.objects?.snapshot : undefined,
		fetches: report.fetches?.filter((fetch) => synced(fetch.kind)),
	});

	/** Reads what the catalogue has of a saved snapshot `hostId` reports, each looked for once whatever its versions. */
	function snapshotReader(hostId: string): (objectId: string) => Promise<SnapshotRead> {
		const looked = new Map<
			string,
			{
				readonly holders: readonly StoredDiskHolder[];
				readonly found: Awaited<ReturnType<typeof savedSnapshot>>;
			}
		>();
		return async (objectId) => {
			let its = looked.get(objectId);
			if (its === undefined) {
				const holders = (await store.diskHolders.list({ objectId })).filter((each) => each.kind === "snapshot");
				// By a ref naming this host (it saved it) or another of its holders (this is a copy).
				its = { holders, found: await savedSnapshot(objectId, holders, hostId, "being saved") };
				looked.set(objectId, its);
			}
			if (its.found !== undefined) return its.found;
			return (await anyRecord(objectId, its.holders, hostId)) ? "another record" : "no record";
		};
	}

	/** What a report comes to, against the holders its host has (`current`). It only reads. */
	async function changesOf(
		hostId: string,
		at: number,
		{ sticky, rootfs, template, snapshot, fetches }: SyncedReport,
		current: readonly StoredDiskHolder[],
	): Promise<Changes> {
		const changes: Changes = {
			hold: [],
			release: [],
			orphans: new Set(),
			nowHeld: new Set(),
			unsettled: false,
			dueAt: Number.POSITIVE_INFINITY,
		};
		/** The reporting host, read once for every kind, and only where one needs it. */
		let reading: Promise<StoredHost | undefined> | undefined;
		const reporter = () => {
			reading ??= options.hosts().then((hosts) => hosts.find((host) => host.id === hostId));
			return reading;
		};

		const fetched = new Set(
			fetches?.flatMap((fetch) => (fetch.kind === "snapshot" ? versionKey(fetch.objectId, fetch.version) : [])),
		);

		/** Sets one kind's holders against its copies in the report: what `outcomeOf` says of each, and the rest let go. */
		async function reconcile<Copy extends ReportedCopy>(
			kind: DiskKind,
			copies: ReadonlyMap<string, Copy>,
			outcomeOf: (copy: Copy, holder: StoredDiskHolder | undefined) => Promise<CopyOutcome>,
		): Promise<void> {
			const mine = new Map(
				current
					.filter((holder) => holder.kind === kind)
					.map((holder) => [versionKey(holder.objectId, holder.version), holder]),
			);
			for (const [key, copy] of copies) {
				const { objectId, version } = copy;
				const holder = mine.get(key);
				const { record, deleted, nowHeld, unsettled } = await outcomeOf(copy, holder);
				if (record !== undefined) {
					const { state, ...facts } = record;
					if (holder !== undefined) changes.release.push(holder);
					const id = diskHolderId(kind, objectId, version, hostId);
					changes.hold.push({ id, kind, objectId, version, hostId, state, since: at, ...facts });
				}
				if (deleted) changes.orphans.add(objectId);
				if (nowHeld !== undefined) changes.nowHeld.add(nowHeld);
				if (unsettled) changes.unsettled = true;
			}
			for (const [key, holder] of mine) {
				if (copies.has(key)) continue;
				// A copy it is to delete that it fetches still: its parts are there to delete.
				if (holder.state === "deleting" && fetched.has(key)) continue;
				const outcome = unreportedOutcome(holder, at, reportGraceMs);
				if (outcome === "let go") changes.release.push(holder);
				else if (outcome !== "left") changes.dueAt = Math.min(changes.dueAt, outcome.dueAt);
			}
		}

		if (sticky !== undefined) {
			await reconcile("sticky", stickyCopies(sticky), async ({ objectId, version }, holder) => {
				const outcome = stickyOutcome(holder);
				if (typeof outcome !== "function") return outcome;
				const found = await store.stickyDiskVersions.get(version);
				const recorded = found?.diskId === objectId ? found : undefined;
				return outcome({ recorded, host: recorded === undefined ? undefined : await reporter() });
			});
		}
		if (rootfs !== undefined) {
			await reconcile("rootfs", objectCopies("rootfs", rootfs), async (copy, holder) =>
				rootfsOutcome(copy, holder, await reporter()),
			);
		}
		if (template !== undefined) {
			await reconcile("template", objectCopies("template", template), async (copy, holder) => {
				const outcome = templateOutcome(copy, holder, await reporter());
				return typeof outcome === "function" ? outcome(await store.templateSnapshots.get(copy.objectId)) : outcome;
			});
		}
		if (snapshot !== undefined) {
			const read = snapshotReader(hostId);
			await reconcile("snapshot", objectCopies("snapshot", snapshot), async (copy, holder) => {
				const outcome = snapshotOutcome(copy, holder, await reporter(), at);
				return typeof outcome === "function" ? outcome(await read(copy.objectId)) : outcome;
			});
		}
		if (fetches !== undefined) {
			const dueAt = await fetching(hostId, at, fetches, current, changes, reporter);
			changes.dueAt = Math.min(changes.dueAt, dueAt);
		}
		return changes;
	}

	return {
		forgetHost(hostId) {
			lastApplied.delete(hostId);
		},
		async recordHoldings(hostId, at, report, snapshotHeld) {
			const parts = syncedPartsOf(report);
			if (Object.values(parts).every((part) => part === undefined)) return false;
			const fingerprint = reportFingerprint(parts);
			const prior = lastApplied.get(hostId);
			if (prior !== undefined && prior.fingerprint === fingerprint && at < prior.retryAt) return false;
			// The newest report wins: one older than a report already taken, here or on another gateway, changes nothing.
			if (!(await store.diskHolderWrites.claim(hostId, at))) return false;
			const current = await store.diskHolders.list({ hostId });
			const { hold, release, orphans, nowHeld, unsettled, dueAt } = await changesOf(hostId, at, parts, current);
			const changed = hold.length > 0 || release.length > 0;
			if (changed) await store.diskHolderWrites.reconcile(hostId, at, { hold, release });
			for (const objectId of orphans)
				await options
					.deleteSnapshotCopy?.(hostId, objectId)
					.catch(loggedAs("deleting a spare snapshot copy", objectId));
			for (const ref of nowHeld) snapshotHeld(ref);
			if (unsettled) lastApplied.delete(hostId);
			else lastApplied.set(hostId, { fingerprint, retryAt: Math.min(at + HOLDINGS_RECONCILE_MS, dueAt) });
			return changed;
		},
	};
}
