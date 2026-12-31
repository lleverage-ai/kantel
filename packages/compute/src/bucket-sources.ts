/** An account's bucket sources: the buckets its sandboxes may mount, and the sealed credentials that read them. */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope, roleIn } from "./auth.ts";
import { type MountSources, mountsOfSource } from "./mount-sources.ts";
import type { ResolvedBucketSource } from "./mounts.ts";
import type { MountHandlers, MountsDeps } from "./mounts-service.ts";
import { sealedAt } from "./secrets.ts";
import { isServedBy } from "./serving-host.ts";
import { type StoredBucketSource, type StoredSandbox, UNDELETED_SANDBOX_STATES } from "./store.ts";
import { randomId } from "./util.ts";

const credentialsAad = (id: string) => sealedAt("bucketSources", id, "credentials");

/**
 * Refuses credentials a bucket source of `provider` can't take: a service account key or an access token that isn't
 * for Cloud Storage, a key that isn't JSON, or credentials that have already expired.
 */
function checkCredentials(
	provider: computeSchema.BucketProvider,
	credentials: computeSchema.BucketCredentials,
	at: number,
) {
	if ("serviceAccountKey" in credentials) {
		if (provider !== "gcs") {
			throw new KantelError("invalid", "An S3 bucket source takes an access key, not a service account key");
		}
		try {
			JSON.parse(credentials.serviceAccountKey);
		} catch {
			throw new KantelError("invalid", "serviceAccountKey must be the service account's JSON key");
		}
	}
	if ("accessToken" in credentials && provider !== "gcs") {
		throw new KantelError("invalid", "An access token reads only a gcs bucket source: give S3 an access key");
	}
	if ("expiresAt" in credentials && credentials.expiresAt !== undefined && credentials.expiresAt <= at) {
		throw new KantelError("invalid", "These credentials have already expired (expiresAt)");
	}
}

/** A bucket or manifest mount of the bucket source: either reads it with its credentials. */
const bucketMatches = (id: string) => (source: computeSchema.MountSource) =>
	(source.kind === "bucket" || source.kind === "manifest") && source.bucketSourceId === id;

export function createBucketSources(
	deps: Pick<MountsDeps, "store" | "backend" | "now" | "sealer" | "once">,
	{ mountedBy, deleteUnlessMounted }: Pick<MountSources, "mountedBy" | "deleteUnlessMounted">,
) {
	const { store, backend, now } = deps;

	const bucketView = async (
		source: StoredBucketSource,
		listed?: readonly StoredSandbox[],
	): Promise<computeSchema.BucketSource> => ({
		id: source.id,
		accountId: source.accountId,
		name: source.name,
		provider: source.provider,
		bucket: source.bucket,
		...(source.endpoint === undefined ? {} : { endpoint: source.endpoint }),
		...(source.region === undefined ? {} : { region: source.region }),
		hasCredentials: source.credentials !== undefined,
		mountedBy: await mountedBy(source.accountId, bucketMatches(source.id), listed),
		createdAt: source.createdAt,
	});

	async function bucketSourceFor(principal: Principal, id: string, scope: computeSchema.ApiKeyScope) {
		const source = await store.bucketSources.get(id);
		if (source === undefined) throw new KantelError("not_found", "No such bucket source");
		const role = await roleIn(store, principal, source.accountId);
		if (role === undefined) throw new KantelError("not_found", "No such bucket source");
		requireScope(principal, scope, role);
		return source;
	}

	const handlers: Pick<
		MountHandlers,
		"createBucketSource" | "listBucketSources" | "getBucketSource" | "setBucketSourceCredentials" | "deleteBucketSource"
	> = {
		createBucketSource: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			// Each call makes another source (names needn't differ): a retry with the key answers the first.
			return deps.once(principal, "createBucketSource", { body, idempotencyKey }, async () => {
				if (body.endpoint !== undefined) {
					let url: URL | undefined;
					try {
						url = new URL(body.endpoint);
					} catch {
						url = undefined;
					}
					if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) {
						throw new KantelError("invalid", "endpoint must be an http(s) URL");
					}
				}
				if (body.credentials !== undefined) checkCredentials(body.provider, body.credentials, now());
				const id = randomId("bks", 8);
				const credentials =
					body.credentials === undefined
						? undefined
						: await deps.sealer().seal(JSON.stringify(body.credentials), credentialsAad(id));
				const source: StoredBucketSource = {
					id,
					accountId: account.id,
					name: body.name,
					provider: body.provider,
					bucket: body.bucket,
					...(body.endpoint === undefined ? {} : { endpoint: body.endpoint }),
					...(body.region === undefined ? {} : { region: body.region }),
					...(credentials === undefined ? {} : { credentials }),
					createdAt: now(),
				};
				await store.bucketSources.put(source);
				return bucketView(source);
			});
		},

		listBucketSources: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const sources = await store.bucketSources.list({ accountId: account.id });
			const sandboxes =
				sources.length === 0
					? []
					: await store.sandboxes.list({ accountId: account.id }, { state: UNDELETED_SANDBOX_STATES });
			return { items: await Promise.all(sources.map((source) => bucketView(source, sandboxes))) };
		},

		getBucketSource: async (principal, { params }) =>
			bucketView(await bucketSourceFor(principal, params.bucketSourceId, "account:read")),

		setBucketSourceCredentials: async (principal, { params, body }) => {
			const source = await bucketSourceFor(principal, params.bucketSourceId, "account:admin");
			checkCredentials(source.provider, body.credentials, now());
			const credentials = await deps.sealer().seal(JSON.stringify(body.credentials), credentialsAad(source.id));
			// Only the credentials: a delete's claim, and everything else, stay as they are.
			const updated = await store.bucketSources.update(source.id, (current) => ({ ...current, credentials }));
			if (updated === undefined) throw new KantelError("not_found", "No such bucket source");
			return bucketView(updated);
		},

		deleteBucketSource: async (principal, { params }) => {
			const source = await bucketSourceFor(principal, params.bucketSourceId, "account:admin");
			await deleteUnlessMounted(
				store.bucketSources,
				source,
				() => mountedBy(source.accountId, bucketMatches(source.id)),
				"bucket source",
			);
			return undefined;
		},
	};

	return {
		handlers,

		async bucketSourceForHost(
			hostId: string,
			sandboxId: string,
			bucketSourceId: string,
		): Promise<ResolvedBucketSource | undefined> {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || !(await isServedBy(backend, hostId, sandbox))) return undefined;
			if (!mountsOfSource(sandbox, bucketMatches(bucketSourceId))) return undefined;
			const source = await store.bucketSources.get(bucketSourceId);
			if (source === undefined || source.accountId !== sandbox.accountId) return undefined;
			let credentials: ResolvedBucketSource["credentials"];
			if (source.credentials !== undefined) {
				const text = await deps.sealer().openText(source.credentials, credentialsAad(source.id));
				credentials = JSON.parse(text) as ResolvedBucketSource["credentials"];
			}
			return {
				id: source.id,
				provider: source.provider,
				bucket: source.bucket,
				...(source.endpoint === undefined ? {} : { endpoint: source.endpoint }),
				...(source.region === undefined ? {} : { region: source.region }),
				...(credentials === undefined ? {} : { credentials }),
			};
		},
	};
}
