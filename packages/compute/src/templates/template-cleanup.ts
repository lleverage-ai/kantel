/**
 * How a template's cache entries go: set aside or thrown away, their bytes and copies deleted from their hosts, and
 * their records last, so no bytes are left with nothing pointing at them. It needs the entries' and copies' records and
 * the backend's delete, and keeps nothing: what is still to delete is on the records.
 */
import { isKantelError } from "@kantel/contracts";
import type { SandboxBackend } from "../backend.ts";
import { TEMPLATE_VERSION } from "../disks/disk-objects.ts";
import { pagesOf } from "../paging.ts";
import type { ComputeStore, StoredDiskHolder, StoredTemplateSnapshot } from "../store.ts";
import { live, TEMPLATE_BUILD_LEASE_MS, thrownAway } from "./template-records.ts";

/**
 * An entry thrown away: `deleting` while it may have bytes on a host (built, at `ref`; or its build begun there, which
 * may have made them under its ID however it ended, a timed-out one too, or may be making them still), else
 * `discarded` (never built, or `queued`: never begun, or refused by its host for want of room before it began,
 * `exhausted`). One still building leaves its bytes to its build's end (`buildLeaseEnds`).
 */
export const throwAway = (current: StoredTemplateSnapshot): StoredTemplateSnapshot => {
	if (current.ref === undefined && (current.hostId === undefined || current.state === "queued")) {
		return { ...current, state: "discarded" };
	}
	return {
		...current,
		state: "deleting",
		...(current.state === "building" ? { buildLeaseEnds: current.startedAt + TEMPLATE_BUILD_LEASE_MS } : {}),
	};
};

/** How many copies the clean-up reads at a time. */
const COPIES_PAGE = 500;

export interface TemplateCleanupOptions {
	readonly store: Pick<ComputeStore, "diskHolders" | "templateSnapshots" | "templates">;
	readonly backend: Pick<SandboxBackend, "deleteTemplateSnapshot">;
	readonly now: () => number;
}

export interface TemplateCleanup {
	/** Whether a template is still there (`live`). */
	stillThere(templateId: string): Promise<boolean>;
	/** The catalogue's copies of a template snapshot, on any host, in any state. */
	copiesOf(snapshotId: string): Promise<StoredDiskHolder[]>;
	/** Cleans up after an entry thrown away: its bytes, then its record. */
	cleanUp(entry: StoredTemplateSnapshot | undefined): Promise<void>;
	/** Throws an entry away while `when` holds of it, then cleans up after it. */
	discard(entry: StoredTemplateSnapshot, when?: (current: StoredTemplateSnapshot) => boolean): Promise<void>;
	/** Sets an entry aside for a rebuild: stale if it is usable, else thrown away. */
	setAside(entry: StoredTemplateSnapshot): Promise<void>;
	/** Lets a build's result go that nothing will use. */
	discardBuilt(entry: StoredTemplateSnapshot, built?: { ref: string }): Promise<void>;
	/** Tries every delete still owed again; answers whether any is left. */
	retryDeletions(): Promise<boolean>;
}

export function createTemplateCleanup(options: TemplateCleanupOptions): TemplateCleanup {
	const { store, backend, now } = options;

	/** Whether a template is still there (`live`): a build of one retired since it was claimed throws its result away. */
	const stillThere = async (templateId: string) => live(await store.templates.get(templateId)) !== undefined;

	/** The catalogue's copies of a template snapshot (`template` holders), on any host, in any state. */
	async function copiesOf(snapshotId: string): Promise<StoredDiskHolder[]> {
		return (await store.diskHolders.list({ objectId: snapshotId })).filter(
			(holder) => holder.kind === "template" && holder.version === TEMPLATE_VERSION,
		);
	}

	/**
	 * Cleans up after an entry thrown away, the one way any template snapshot's bytes go and the one way an entry's record
	 * goes. `deleting`, its bytes are deleted from its host (by `ref`, or by its ID there when it has none); done (or its
	 * host gone for good, `not_found`), it is `discarded`; failed, it stays `deleting`, and the next sweep
	 * (`reconcileAll`) tries again, so no bytes are left with nothing pointing at them. `discarded` (its bytes gone, or it
	 * never had any) with its template gone, its record goes. Each write is made only over the entry as it was read.
	 */
	async function cleanUp(entry: StoredTemplateSnapshot | undefined): Promise<void> {
		let cleaned = entry;
		if (cleaned?.state === "deleting") {
			// Its build may be running still, and deletes its bytes when it ends (`discardBuilt`); a host deletes none while
			// it does. Its lease lapsed, its gateway is taken to have died with it, and they are deleted here.
			if (cleaned.buildLeaseEnds !== undefined && cleaned.buildLeaseEnds > now()) return;
			const { id, ref, hostId, startedAt } = cleaned;
			if (hostId !== undefined) {
				try {
					await backend.deleteTemplateSnapshot({ snapshotId: id, hostId, ...(ref === undefined ? {} : { ref }) });
				} catch (error) {
					if (!isKantelError(error, "not_found")) return;
				}
			}
			// And its copies on its pool's other hosts, each forgotten once its bytes are gone.
			if (!(await deleteCopies(id, hostId))) return;
			cleaned = await store.templateSnapshots.update(id, (current) => {
				if (current.state !== "deleting" || current.ref !== ref || current.startedAt !== startedAt) return undefined;
				const { ref: _deleted, ...rest } = current;
				return { ...rest, state: "discarded" };
			});
		}
		// Checked after the write, so a retirement either sees it discarded (and cleans it up) or has begun before this.
		if (cleaned?.state !== "discarded" || (await stillThere(cleaned.templateId))) return;
		const { startedAt } = cleaned;
		await store.templateSnapshots.deleteIf(
			cleaned.id,
			(current) => current.state === "discarded" && current.startedAt === startedAt,
		);
	}

	/**
	 * Throws an entry away while `when` holds of it (by default, while it hasn't been), then cleans up after it
	 * (`cleanUp`), as it is now whether this threw it away or not.
	 */
	async function discard(
		entry: StoredTemplateSnapshot,
		when: (current: StoredTemplateSnapshot) => boolean = (current) => !thrownAway(current),
	): Promise<void> {
		const changed = await store.templateSnapshots.update(entry.id, (current) =>
			when(current) ? throwAway(current) : undefined,
		);
		await cleanUp(changed ?? (await store.templateSnapshots.get(entry.id)));
	}

	/**
	 * Sets an entry aside for a rebuild: a usable one (`ready`) goes stale, its bytes kept and still used until one of
	 * the rebuild's is ready for its runtime or host (`reconcileNow`); any other is thrown away (its bytes, if it may have
	 * any, deleted), a failed one too, so it is tried again, and one still building throws its result away when it
	 * finishes.
	 */
	async function setAside(entry: StoredTemplateSnapshot): Promise<void> {
		const changed = await store.templateSnapshots.update(entry.id, (current) =>
			thrownAway(current) || current.state === "stale"
				? undefined
				: current.state === "ready"
					? { ...current, state: "stale" }
					: throwAway(current),
		);
		if (changed !== undefined) await cleanUp(changed);
	}

	/**
	 * Lets a build's result go that nothing will use (a rebuild or a reconcile set its entry aside, or its template was
	 * retired, while it built): its entry, or one written again for it when the retirement took that, holds it `deleting`
	 * until its bytes are gone. A build that failed (`built` absent) is held the same way, by its ID on its host, which may
	 * have made them all the same (its answer timed out, say). No other build is ever given its entry's ID (`claim`), so
	 * whatever is under it on its host is this build's.
	 */
	async function discardBuilt(entry: StoredTemplateSnapshot, built?: { ref: string }): Promise<void> {
		// Its build has ended: nothing is left to wait for (`buildLeaseEnds`).
		const held = ({ buildLeaseEnds: _ended, ...current }: StoredTemplateSnapshot): StoredTemplateSnapshot => ({
			...current,
			state: "deleting",
			...(built === undefined ? {} : { ref: built.ref }),
		});
		const marked =
			(await store.templateSnapshots.update(entry.id, (current) =>
				current.startedAt === entry.startedAt &&
				(current.state === "building" ||
					current.state === "discarded" ||
					(current.state === "deleting" &&
						(current.buildLeaseEnds !== undefined || (built !== undefined && current.ref !== built.ref))))
					? held(current)
					: undefined,
			)) ??
			((await store.templateSnapshots.get(entry.id)) === undefined &&
			(await store.templateSnapshots.insert(held({ ...entry, state: "deleting" })))
				? held(entry)
				: undefined);
		if (marked !== undefined) await cleanUp(marked);
	}

	/**
	 * Deletes a template snapshot's copies from their hosts (any but `builtOn`, whose bytes its entry's own delete takes),
	 * forgetting each holder once its bytes are gone (or its host has none): whether all are.
	 */
	async function deleteCopies(snapshotId: string, builtOn: string | undefined): Promise<boolean> {
		let all = true;
		for (const copy of await copiesOf(snapshotId)) {
			if (copy.hostId !== builtOn) {
				try {
					await backend.deleteTemplateSnapshot({ snapshotId, hostId: copy.hostId });
				} catch (error) {
					if (!isKantelError(error, "not_found")) {
						all = false;
						continue;
					}
				}
			}
			await store.diskHolders.delete(copy.id);
		}
		return all;
	}

	/**
	 * Tries again to delete the bytes of every entry still `deleting` (`cleanUp`), of any template, gone or not; and
	 * deletes the copies of entries gone or `discarded` (a copy that finished after its entry was thrown away).
	 */
	async function retryDeletions(): Promise<boolean> {
		let pending = false;
		for (const entry of await store.templateSnapshots.list({ state: "deleting" })) {
			await cleanUp(entry);
			if ((await store.templateSnapshots.get(entry.id)) !== undefined) pending = true;
		}
		// Each template snapshot with a copy looked up once, however many hosts hold it, a page's together.
		const seen = new Set<string>();
		for await (const copies of pagesOf(
			store.diskHolders,
			{ kind: "template" },
			{ limit: COPIES_PAGE, without: ["cpu"] },
		)) {
			const copied = [...new Set(copies.map((copy) => copy.objectId))].filter((id) => !seen.has(id));
			for (const id of copied) seen.add(id);
			const entries = await store.templateSnapshots.list(undefined, { id: copied });
			const kept = new Set(entries.filter((entry) => entry.state !== "discarded").map((entry) => entry.id));
			for (const snapshotId of copied) {
				if (kept.has(snapshotId)) continue;
				pending = true;
				await deleteCopies(snapshotId, undefined);
			}
		}
		return pending;
	}

	return { stillThere, copiesOf, cleanUp, discard, setAside, discardBuilt, retryDeletions };
}
