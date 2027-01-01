/** An account's bundles: their tars, kept in the deployment's one bundle store, and the records that own them. */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import { isServedBy } from "../hosts/serving-host.ts";
import type { StoredBundle, StoredSandbox } from "../store.ts";
import { randomId } from "../util.ts";
import { type MountSources, mountsOfSource } from "./mount-sources.ts";
import { DEFAULT_MAX_BUNDLE_BYTES, type StagedBlob, type StoredBlob } from "./mounts.ts";
import type { MountHandlers, MountsDeps } from "./mounts-service.ts";

/**
 * A generation for an upload's bytes (`StoredBundle.generation`): random, from 1 to 2^52, so uploads on any gateway
 * draw their own without asking each other. (Should two ever draw the same for one digest, `dropUnpublished` still
 * leaves bytes a record owns.)
 */
function freshGeneration(): number {
	const [high = 0, low = 0] = crypto.getRandomValues(new Uint32Array(2));
	return (high & 0xfffff) * 2 ** 32 + low + 1;
}

/** A bundle record's ID: an account has a digest once. */
export const bundleKey = (accountId: string, digest: string) => `${accountId}/${digest}`;

const bundleMatches = (digest: string) => (source: computeSchema.MountSource) =>
	source.kind === "bundle" && source.digest === digest;

/** The generation of its digest a bundle record's bytes are kept as, which it alone owns. */
const generationOf = (bundle: StoredBundle) => bundle.generation ?? 0;

export function createBundles(
	deps: Pick<MountsDeps, "store" | "backend" | "options" | "now" | "accountOpen">,
	{ mountedBy, deleteUnlessMounted }: Pick<MountSources, "mountedBy" | "deleteUnlessMounted">,
) {
	const { store, backend, options, now } = deps;
	const maxBundleBytes = options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;

	/**
	 * Resolves once this gateway's bundle store is known to be the deployment's: the one holding the mark the
	 * deployment's records name (`StoredSetting` `bundleStore`), the first gateway to need it leaving it. Gateways over
	 * one database share bundle records, so one whose own store isn't theirs (a replica with a volume of its own, or a
	 * store in memory that a restart emptied) refuses to keep, serve or remove bundles' bytes rather than answering for
	 * bytes it can't reach: a re-upload taken as kept, a host told a bundle is missing, another store's bytes left
	 * behind by a delete. Answered once found; asked again after a refusal, so a fixed store is seen.
	 */
	let storeChecked: Promise<void> | undefined;
	const refuseStore = () =>
		new KantelError(
			"unavailable",
			"This gateway's bundle store isn't the one the deployment's bundles are kept in: every gateway over one database must share one bundle store (KANTEL_BUNDLES_DIR)",
		);
	async function checkStore(): Promise<void> {
		const named = await store.settings.get("bundleStore");
		if (named !== undefined) {
			if (!(await options.bundles.marked(named.value))) throw refuseStore();
			return;
		}
		// The first: its mark, then the record naming it, so a record never names a mark no store has. Of two at once,
		// one record goes in; the other's mark is spare, and its store is checked for the one that won.
		const mark = randomId("bst", 16);
		await options.bundles.mark(mark);
		const at = now();
		if (await store.settings.insert({ id: "bundleStore", value: mark, updatedAt: at, updatedBy: "gateway" })) return;
		const won = await store.settings.get("bundleStore");
		if (won === undefined || !(await options.bundles.marked(won.value))) throw refuseStore();
	}
	function bundleStore(): Promise<void> {
		storeChecked ??= checkStore().catch((error: unknown) => {
			storeChecked = undefined;
			throw error;
		});
		return storeChecked;
	}

	const bundleView = async (
		bundle: StoredBundle,
		listed?: readonly Pick<StoredSandbox, "mounts">[],
	): Promise<computeSchema.Bundle> => ({
		digest: bundle.digest,
		accountId: bundle.accountId,
		sizeBytes: bundle.sizeBytes,
		mountedBy: await mountedBy(bundle.accountId, bundleMatches(bundle.digest), listed),
		createdAt: bundle.createdAt,
	});

	async function bundleFor(
		principal: Principal,
		account: string | undefined,
		digest: string,
		scope: computeSchema.ApiKeyScope,
	) {
		const { account: acting, role } = await actingAccount(store, principal, account);
		requireScope(principal, scope, role);
		const bundle = await store.bundles.get(bundleKey(acting.id, digest));
		if (bundle === undefined) throw new KantelError("not_found", "No such bundle");
		return bundle;
	}

	/**
	 * Publishes an upload's record with bytes of its own: kept as a fresh generation first, so the record is never without
	 * them, and removed again unless the record is published. Nothing else ever reads or removes that generation, so no
	 * other upload or delete, however it interleaves or stalls, can take bytes from a record. Answers whether the record
	 * was new; when the account had the digest already, the copy goes and that record stays as it was.
	 */
	/** Publishes an upload's bytes as `record`, unless the account has the digest already: the generation it kept, if so. */
	async function publishBundle(staged: StagedBlob, record: StoredBundle): Promise<number | undefined> {
		if ((await store.bundles.get(record.id)) !== undefined) return undefined;
		const generation = freshGeneration();
		await staged.keep(generation);
		const mine = { ...record, generation };
		let inserted: boolean | undefined;
		try {
			inserted = await store.bundles.insert(mine);
			return inserted ? generation : undefined;
		} finally {
			if (inserted !== true) await dropUnpublished(record.id, record.digest, generation);
		}
	}

	/**
	 * Removes a generation an upload kept but didn't publish, unless a record owns it after all: an insert that threw may
	 * still have gone in, and, however unlikely, another upload may have drawn the same generation. Left when the record
	 * can't be read, since bytes kept spare cost only space.
	 */
	async function dropUnpublished(id: string, digest: string, generation: number): Promise<void> {
		const current = await store.bundles.get(id).catch(() => null);
		if (current === null || (current !== undefined && generationOf(current) === generation)) return;
		await options.bundles.delete(digest, generation).catch(loggedAs("deleting a bundle's bytes", digest));
	}

	const handlers: Pick<MountHandlers, "uploadBundle" | "listBundles" | "getBundle" | "deleteBundle"> = {
		uploadBundle: async (principal, { query }, request) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:write", role);
			if (request.body === null) throw new KantelError("invalid", "Send the bundle's tar as the request's body");
			if (!(await deps.accountOpen(account.id))) throw new KantelError("conflict", "This account is being deleted");
			await bundleStore();
			const staged = await options.bundles.put(request.body, {
				maxBytes: maxBundleBytes,
				...(query.digest === undefined ? {} : { expectDigest: query.digest }),
			});
			const record: StoredBundle = {
				id: bundleKey(account.id, staged.digest),
				accountId: account.id,
				digest: staged.digest,
				sizeBytes: staged.sizeBytes,
				createdAt: now(),
				...(principal.userId === undefined ? {} : { createdBy: principal.userId }),
			};
			let published: number | undefined;
			try {
				published = await publishBundle(staged, record);
			} finally {
				await staged.discard().catch(() => undefined);
			}
			if (published !== undefined && !(await deps.accountOpen(account.id))) {
				// Its account closed as it uploaded: the upload undoes itself, its own generation only, bytes before record, so
				// should the bytes not go the record stays to say what is left. A record of another upload is never touched.
				await options.bundles.delete(record.digest, published);
				await store.bundles.deleteIf(record.id, (current) => generationOf(current) === published);
				throw new KantelError("conflict", "This account is being deleted");
			}
			if (published !== undefined) return bundleView({ ...record, generation: published });
			// Uploaded again: the bundle it has already, as it was, with 200 rather than 201.
			const kept = await bundleView((await store.bundles.get(record.id)) ?? record);
			return new Response(JSON.stringify(kept), {
				status: 200,
				headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
			});
		},

		listBundles: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const bundles = await store.bundles.list({ accountId: account.id });
			bundles.sort((a, b) => b.createdAt - a.createdAt);
			const sandboxes = bundles.length === 0 ? [] : await store.sandboxesUsing(account.id, "mounts");
			return { items: await Promise.all(bundles.map((bundle) => bundleView(bundle, sandboxes))) };
		},

		getBundle: async (principal, { params, query }) =>
			bundleView(await bundleFor(principal, query.account, params.digest, "sandboxes:read")),

		deleteBundle: async (principal, { params, query }) => {
			const bundle = await bundleFor(principal, query.account, params.digest, "sandboxes:write");
			// Not the record without its bytes: another store's would be left there for good.
			await bundleStore();
			const removed = await deleteUnlessMounted(
				store.bundles,
				bundle,
				() => mountedBy(bundle.accountId, bundleMatches(bundle.digest)),
				"bundle",
			);
			// The record it removed is gone, so its bytes, which no other record reads, go too: that record's, which are
			// another upload's than `bundle`'s should the bundle have been deleted and uploaded again since it was read.
			// Should that fail, they are only spare.
			await options.bundles
				.delete(removed.digest, generationOf(removed))
				.catch(loggedAs("deleting a bundle's bytes", removed.digest));
			return undefined;
		},
	};

	return {
		handlers,

		/**
		 * Removes a bundle of an account that is being deleted: its bytes, then its record, only while that record is still
		 * the same upload's. A failed byte delete throws and leaves the record, so the deletion tries again.
		 */
		async forgetBundle(bundle: StoredBundle): Promise<void> {
			// The deployment's own bundle store, as `deleteBundle` checks: a gateway with another refuses, before anything goes.
			await bundleStore();
			await options.bundles.delete(bundle.digest, generationOf(bundle));
			await store.bundles.deleteIf(bundle.id, (current) => generationOf(current) === generationOf(bundle));
		},

		async bundleForHost(hostId: string, sandboxId: string, digest: string): Promise<StoredBlob | undefined> {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || !(await isServedBy(backend, hostId, sandbox))) return undefined;
			if (!mountsOfSource(sandbox, bundleMatches(digest))) return undefined;
			const bundle = await store.bundles.get(bundleKey(sandbox.accountId, digest));
			if (bundle === undefined) return undefined;
			// Refused, not missing, when its bytes are in a store this gateway hasn't.
			await bundleStore();
			return options.bundles.open(digest, generationOf(bundle));
		},
	};
}
