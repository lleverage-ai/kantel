/**
 * What a bundle and a bucket source share as the sources of mounts: the sandboxes that mount one, and its delete, which
 * no create slips past.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Collection, ComputeStore, DeleteClaim, StoredSandbox } from "./store.ts";
import { randomSlug } from "./util.ts";

/**
 * How long a delete's claim on a source holds off creates, should the delete never finish because its gateway went
 * away. A delete takes far less.
 */
const DELETE_CLAIM_MS = 60_000;

const mounts = (
	sandbox: Pick<StoredSandbox, "mounts">,
	matches: (source: computeSchema.MountSource) => boolean,
): boolean => (sandbox.mounts ?? []).some((mount) => matches(mount.source));

export const mountsOfSource = (sandbox: StoredSandbox, matches: (source: computeSchema.MountSource) => boolean) =>
	sandbox.state !== "deleted" && mounts(sandbox, matches);

export type MountSources = ReturnType<typeof createMountSources>;

export function createMountSources({ store, now }: { readonly store: ComputeStore; readonly now: () => number }) {
	/** How many of an account's sandboxes mount a source; a list passes its sandboxes, read once for all its items. */
	async function mountedBy(
		accountId: string,
		matches: (source: computeSchema.MountSource) => boolean,
		listed?: readonly Pick<StoredSandbox, "mounts">[],
	) {
		const sandboxes = listed ?? (await store.sandboxesUsing(accountId, "mounts"));
		return sandboxes.filter((sandbox) => mounts(sandbox, matches)).length;
	}

	const claimed = (record: { readonly deleting?: DeleteClaim }) =>
		record.deleting !== undefined && now() - record.deleting.at < DELETE_CLAIM_MS;

	/**
	 * Deletes a source (a bundle record, a bucket source) unless a sandbox mounts it, without a create slipping in
	 * between: the delete first claims the record, then counts the sandboxes mounting it, while a create stores its
	 * sandbox first, then looks for a claim (`holdSources`). Whichever goes second sees the other, so either the delete
	 * counts the sandbox, or the create sees the claim and refuses. A create that finds the claim lapsed clears it before
	 * going on (`holdRecord`), and the delete removes the record only while its own claim is still on it, so a delete
	 * slow enough for its claim to lapse can't remove a source a create has since taken.
	 *
	 * Answers the record it removed, as it claimed it: that may not be `record`, which was read before, should `record`
	 * have been deleted and another made with its ID since. Only the record it claimed carries its claim, so that is the
	 * one removed.
	 */
	async function deleteUnlessMounted<T extends { readonly id: string; readonly deleting?: DeleteClaim }>(
		collection: Collection<T>,
		record: T,
		using: () => Promise<number>,
		kind: string,
	): Promise<T> {
		const token = randomSlug(12);
		const started = now();
		const marked = await collection.update(record.id, (current) => {
			// Another delete's claim, still fresh: that one decides.
			if (claimed(current)) return undefined;
			return { ...current, deleting: { token, at: started } };
		});
		if (marked === undefined) {
			if ((await collection.get(record.id)) === undefined) throw new KantelError("not_found", `No such ${kind}`);
			throw new KantelError("conflict", `This ${kind} is being deleted already`);
		}
		const count = await using().catch(async (error: unknown) => {
			await unclaim(collection, record.id, token);
			throw error;
		});
		// A claim lapses (`claimed`) so a delete that died can't hold its record for ever; one this slow may have lapsed,
		// letting a create through uncounted, so it doesn't go on.
		if (now() - started > DELETE_CLAIM_MS / 2) {
			await unclaim(collection, record.id, token);
			throw new KantelError("unavailable", `Deleting this ${kind} took too long; try again`);
		}
		if (count > 0) {
			await unclaim(collection, record.id, token);
			throw new KantelError(
				"conflict",
				`${count} of the account's sandboxes mount this ${kind}; delete them first (a stopped one counts, as it mounts it again when it starts)`,
			);
		}
		if (!(await collection.deleteIf(record.id, (current) => current.deleting?.token === token))) {
			// Its claim lapsed and a create took the record over (or another delete went first): it stays.
			if ((await collection.get(record.id)) === undefined) throw new KantelError("not_found", `No such ${kind}`);
			throw new KantelError("unavailable", `Deleting this ${kind} took too long; try again`);
		}
		return marked;
	}

	/**
	 * A source as a sandbox now holding it sees it: `undefined` when it is gone or a delete's claim on it is fresh. A
	 * lapsed claim is cleared first, with nothing written between, so the delete that made it, should it still be going,
	 * finds its claim gone and leaves the record (`deleteUnlessMounted`).
	 */
	async function holdRecord<T extends { readonly id: string; readonly deleting?: DeleteClaim }>(
		collection: Collection<T>,
		id: string,
	): Promise<T | undefined> {
		const current = await collection.get(id);
		if (current === undefined || claimed(current)) return undefined;
		if (current.deleting === undefined) return current;
		return collection.update(id, (latest) => {
			if (claimed(latest)) return undefined;
			const { deleting: _lapsed, ...rest } = latest;
			return rest as T;
		});
	}

	async function unclaim<T extends { readonly id: string; readonly deleting?: DeleteClaim }>(
		collection: Collection<T>,
		id: string,
		token: string,
	): Promise<void> {
		await collection
			.update(id, (current) => {
				if (current.deleting?.token !== token) return undefined;
				const { deleting: _claim, ...rest } = current;
				return rest as T;
			})
			.catch(() => undefined);
	}

	return { mountedBy, claimed, deleteUnlessMounted, holdRecord };
}
