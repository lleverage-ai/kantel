/**
 * The template routes: who may call each, what it writes, and a template as the API answers it. It needs the records,
 * the checks of a spec and its base, the cache its changes are reconciled by, and the service's idempotency and makers,
 * and keeps nothing.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes, templateRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope, roleIn } from "../auth.ts";
import {
	type ComputeStore,
	type StoredTemplate,
	type StoredTemplateBase,
	type StoredTemplateSnapshot,
	type StoredTemplateVersion,
	UniqueViolation,
} from "../store.ts";
import { randomId } from "../util.ts";
import { baseChannelView, type TemplateBases } from "./template-bases.ts";
import type { TemplateCache } from "./template-cache.ts";
import type { TemplateCleanup } from "./template-cleanup.ts";
import type { TemplateFleet } from "./template-fleet.ts";
import {
	cacheEpochOf,
	DEFAULT_TEMPLATE_BASE,
	KEPT_ENTRY_STATES,
	live,
	newestFirst,
	templateBaseId,
	templateVersionId,
} from "./template-records.ts";
import { copySpec, specKey, type TemplateSpecs } from "./template-specs.ts";

export type Actor = StoredTemplate["createdBy"];

/** A base channel keeps this many digests in its history. */
export const MAX_TEMPLATE_BASE_HISTORY = 100;
/** What `KANTEL_TEMPLATES` being off answers. */
export const TEMPLATES_OFF = "Templates are off on this deployment (KANTEL_TEMPLATES)";

/** A template snapshot as the API answers it: without its account or its bytes' reference. */
export const templateSnapshotView = (entry: StoredTemplateSnapshot): computeSchema.TemplateSnapshot => ({
	id: entry.id,
	templateId: entry.templateId,
	version: entry.version,
	key: { ...entry.key },
	keyHash: entry.keyHash,
	// Its bytes not yet deleted from its host is the cache's business: thrown away all the same.
	state: entry.state === "deleting" ? "discarded" : entry.state,
	...(entry.hostId === undefined ? {} : { hostId: entry.hostId }),
	builtFrom: { ...entry.builtFrom },
	startedAt: entry.startedAt,
	...(entry.readyAt === undefined ? {} : { readyAt: entry.readyAt }),
	...(entry.error === undefined ? {} : { error: entry.error }),
	...(entry.sizeBytes === undefined ? {} : { sizeBytes: entry.sizeBytes }),
});

/** The handlers of the template routes. */
export type TemplateHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, keyof typeof templateRoutes>;

export interface TemplateRoutesOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** `KANTEL_TEMPLATES=experimental`. Off, every template route and a create naming a template answer `not_supported`. */
	readonly enabled: boolean;
	readonly actorOf: (principal: Principal) => Actor;
	/** Does `work` once for the call's `Idempotency-Key` and request, answering a retry the first answer (`idempotency.ts`). */
	readonly once: <T>(
		principal: Principal,
		operation: string,
		input: { readonly params?: unknown; readonly body?: unknown; readonly idempotencyKey?: string },
		work: () => Promise<T>,
	) => Promise<T>;
	readonly fleet: Pick<TemplateFleet, "fleet">;
	readonly specs: TemplateSpecs;
	readonly bases: Pick<TemplateBases, "behindOf" | "channelsOf" | "checkBase">;
	readonly cleanup: Pick<TemplateCleanup, "setAside">;
	readonly cache: Pick<TemplateCache, "markDirty" | "reconcile" | "retire">;
}

export interface TemplateRoutes {
	readonly handlers: TemplateHandlers;
	/** Refuses with `not_supported` while templates are off. */
	requireTemplates(): void;
	/** The template a create names in an account, by ID or name: `not_found` when there's none. */
	templateIn(accountId: string, ref: string): Promise<StoredTemplate>;
	/** Makes `digest` a base channel's current one, and rebuilds the templates following it. */
	publishTemplateBase(input: computeSchema.PublishTemplateBaseBody): Promise<computeSchema.TemplateBaseChannel>;
}

export function createTemplateRoutes(options: TemplateRoutesOptions): TemplateRoutes {
	const { store, now } = options;
	const { fleet } = options.fleet;
	const { normaliseSpec } = options.specs;
	const { behindOf, channelsOf, checkBase } = options.bases;
	const { setAside } = options.cleanup;
	const { markDirty, reconcile, retire } = options.cache;

	const requireTemplates = () => {
		if (!options.enabled) throw new KantelError("not_supported", TEMPLATES_OFF);
	};

	const nameTaken = (name: string) => new KantelError("conflict", `The account has a template named ${name}`);

	/**
	 * Makes a write that may give a template `name`. The store refuses one that would give a second template of the
	 * account the name (`UniqueViolation`, a unique index in SQL), in the write itself, so a create or rename on any
	 * gateway never commits a name another holds. The refusal is `conflict`.
	 */
	async function naming<T>(name: string, write: () => Promise<T>): Promise<T> {
		try {
			return await write();
		} catch (error) {
			if (error instanceof UniqueViolation) throw nameTaken(name);
			throw error;
		}
	}

	/** A template's build as the API answers it, from `entries`, its own that aren't thrown away. */
	function buildStatus(
		template: StoredTemplate,
		entries: readonly StoredTemplateSnapshot[],
		channels: readonly StoredTemplateBase[],
	): computeSchema.TemplateBuildStatus {
		const byStart = (entry: StoredTemplateSnapshot) => entry.startedAt;
		const usable = newestFirst(
			entries.filter((entry) => entry.state === "ready" || entry.state === "stale"),
			(entry) => entry.readyAt ?? entry.startedAt,
		);
		const ready = usable.find((entry) => entry.state === "ready") ?? usable[0];
		const [inProgress] = newestFirst(
			entries.filter((entry) => entry.state === "queued" || entry.state === "building"),
			byStart,
		);
		const [failed] = newestFirst(
			entries.filter((entry) => entry.state === "failed"),
			byStart,
		);
		const failedLast = failed !== undefined && (ready === undefined || failed.startedAt > ready.startedAt);
		const state: computeSchema.TemplateBuildStatus["state"] =
			inProgress !== undefined
				? "building"
				: failedLast
					? "failed"
					: ready === undefined
						? "none"
						: ready.state === "ready"
							? "ready"
							: "stale";
		const behind = behindOf(template.spec, channels);
		return {
			state,
			...(ready === undefined ? {} : { ready: templateSnapshotView(ready) }),
			...(inProgress === undefined ? {} : { building: templateSnapshotView(inProgress) }),
			...(failedLast && failed?.error !== undefined ? { error: failed.error } : {}),
			...(behind === undefined ? {} : { behind }),
		};
	}

	/** Templates of one account as the API answers them; `listed` are its entries not thrown away, if read already. */
	async function templateViews(
		templates: readonly StoredTemplate[],
		listed?: readonly StoredTemplateSnapshot[],
	): Promise<computeSchema.Template[]> {
		const [first] = templates;
		if (first === undefined) return [];
		const [entries, channels, sandboxes] = await Promise.all([
			listed ?? store.templateSnapshots.list({ accountId: first.accountId }, { state: KEPT_ENTRY_STATES }),
			channelsOf(templates.map((template) => template.spec)),
			store.sandboxesUsing(first.accountId, "template"),
		]);
		return templates.map((template) => ({
			id: template.id,
			accountId: template.accountId,
			name: template.name,
			...(template.description === undefined ? {} : { description: template.description }),
			version: template.version,
			spec: copySpec(template.spec),
			build: buildStatus(
				template,
				entries.filter((entry) => entry.templateId === template.id),
				channels,
			),
			sandboxCount: sandboxes.filter((sandbox) => sandbox.template?.id === template.id).length,
			createdAt: template.createdAt,
			updatedAt: template.updatedAt,
			createdBy: { ...template.createdBy },
		}));
	}
	async function templateView(template: StoredTemplate): Promise<computeSchema.Template> {
		const entries = await store.templateSnapshots.list({ templateId: template.id }, { state: KEPT_ENTRY_STATES });
		return (await templateViews([template], entries))[0]!;
	}

	/** A template the caller may act on with `scope`; `not_found` when it doesn't exist or isn't in their accounts. */
	async function templateFor(
		principal: Principal,
		templateId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredTemplate> {
		requireTemplates();
		const template = live(await store.templates.get(templateId));
		const role = template === undefined ? undefined : await roleIn(store, principal, template.accountId);
		if (template === undefined || role === undefined) throw new KantelError("not_found", "No such template");
		requireScope(principal, scope, role);
		return template;
	}

	async function templateIn(accountId: string, ref: string): Promise<StoredTemplate> {
		requireTemplates();
		const byId = live(await store.templates.get(ref));
		if (byId !== undefined && byId.accountId === accountId) return byId;
		const [byName] = (await store.templates.list({ accountId, name: ref })).filter((each) => live(each) !== undefined);
		if (byName === undefined) throw new KantelError("not_found", `No such template ${ref}`);
		return byName;
	}

	async function publishTemplateBase(
		input: computeSchema.PublishTemplateBaseBody,
	): Promise<computeSchema.TemplateBaseChannel> {
		requireTemplates();
		const id = templateBaseId(input.image, input.channel);
		let published: StoredTemplateBase | undefined;
		for (;;) {
			const at = now();
			const existing = await store.templateBases.get(id);
			if (existing === undefined) {
				const made: StoredTemplateBase = {
					id,
					image: input.image,
					channel: input.channel,
					digest: input.digest,
					publishedAt: at,
					history: [{ digest: input.digest, publishedAt: at }],
				};
				if (await store.templateBases.insert(made)) published = made;
				else continue;
			} else if (existing.digest === input.digest) {
				return baseChannelView(existing);
			} else {
				published = await store.templateBases.update(id, (current) =>
					current.digest === input.digest
						? undefined
						: {
								...current,
								digest: input.digest,
								publishedAt: at,
								history: [
									{ digest: input.digest, publishedAt: at },
									...current.history.filter((release) => release.digest !== input.digest),
								].slice(0, MAX_TEMPLATE_BASE_HISTORY),
							},
				);
				if (published === undefined) continue;
			}
			break;
		}
		// Every template following the channel has a new key now: their rebuilds start in the background.
		markDirty();
		const all = await fleet();
		for (const template of await store.templates.list()) {
			const base = template.spec.base ?? DEFAULT_TEMPLATE_BASE;
			if ("channel" in base && base.image === input.image && base.channel === input.channel) {
				await reconcile(template.id, all);
			}
		}
		return baseChannelView(published);
	}

	const handlers: TemplateHandlers = {
		listTemplates: async (principal, { query }) => {
			requireTemplates();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const templates = (await store.templates.list({ accountId: account.id })).filter(
				(template) => live(template) !== undefined,
			);
			const digest = query.baseDigest;
			if (digest === undefined) return { items: await templateViews(templates) };
			const entries = await store.templateSnapshots.list({ accountId: account.id }, { state: KEPT_ENTRY_STATES });
			const built = new Set(
				entries.filter((entry) => entry.builtFrom.baseDigest === digest).map((entry) => entry.templateId),
			);
			const onDigest = templates.filter((template) => {
				const base = template.spec.base;
				return built.has(template.id) || (base !== undefined && "digest" in base && base.digest === digest);
			});
			return { items: await templateViews(onDigest, entries) };
		},

		createTemplate: async (principal, { body, idempotencyKey }) => {
			requireTemplates();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			// Its name is the account's only once: a retry would be `conflict`, though the first call made it.
			return options.once(principal, "createTemplate", { body, idempotencyKey }, async () => {
				const spec = normaliseSpec(body.spec);
				await checkBase(spec.base ?? DEFAULT_TEMPLATE_BASE);
				const at = now();
				const id = randomId("tpl", 8);
				const createdBy = options.actorOf(principal);
				const template: StoredTemplate = {
					id,
					accountId: account.id,
					name: body.name,
					...(body.description === undefined || body.description === "" ? {} : { description: body.description }),
					version: 1,
					spec,
					cacheEpoch: 0,
					ownerUserId: principal.userId,
					createdAt: at,
					updatedAt: at,
					createdBy,
				};
				const version: StoredTemplateVersion = {
					id: templateVersionId(id, 1),
					templateId: id,
					version: 1,
					spec: copySpec(spec),
					createdAt: at,
					createdBy,
				};
				if (!(await naming(body.name, () => store.templateWrites.insert(template, version)))) {
					throw new KantelError("conflict", "A template with that ID exists");
				}
				markDirty();
				await reconcile(id);
				return templateView(template);
			});
		},

		getTemplate: async (principal, { params }) =>
			templateView(await templateFor(principal, params.templateId, "account:read")),

		updateTemplate: async (principal, { params, body }) => {
			const template = await templateFor(principal, params.templateId, "account:admin");
			const spec = body.spec === undefined ? undefined : normaliseSpec(body.spec);
			// A base it already has stays allowed, a pinned digest its channels' histories have since dropped too.
			const base = spec?.base ?? DEFAULT_TEMPLATE_BASE;
			if (spec !== undefined && JSON.stringify(base) !== JSON.stringify(template.spec.base ?? DEFAULT_TEMPLATE_BASE)) {
				await checkBase(base);
			}
			const at = now();
			const createdBy = options.actorOf(principal);
			let versioned = false;
			// A new spec makes a version, written with the template (`templateWrites`); an unchanged one makes none.
			const changed = await naming(body.name ?? template.name, () =>
				store.templateWrites.update(template.id, (current) => {
					if (current.retiredAt !== undefined) return undefined;
					const { description: _kept, ...rest } = current;
					const description = body.description === undefined ? current.description : body.description;
					versioned = spec !== undefined && specKey(spec) !== specKey(current.spec);
					const next: StoredTemplate = {
						...rest,
						name: body.name ?? current.name,
						...(description === undefined || description === "" ? {} : { description }),
						...(versioned && spec !== undefined ? { version: current.version + 1, spec } : {}),
						updatedAt: Math.max(at, current.updatedAt + 1),
					};
					if (!versioned) return { template: next };
					const version: StoredTemplateVersion = {
						id: templateVersionId(next.id, next.version),
						templateId: next.id,
						version: next.version,
						spec: copySpec(next.spec),
						createdAt: at,
						createdBy,
					};
					return { template: next, version };
				}),
			);
			if (changed === undefined) throw new KantelError("not_found", "No such template");
			if (versioned) {
				markDirty();
				await reconcile(changed.id);
			}
			return templateView(changed);
		},

		deleteTemplate: async (principal, { params }) => {
			const template = await templateFor(principal, params.templateId, "account:admin");
			markDirty();
			await retire(template);
			return undefined;
		},

		listTemplateVersions: async (principal, { params }) => {
			const template = await templateFor(principal, params.templateId, "account:read");
			const versions = await store.templateVersions.list({ templateId: template.id });
			return {
				items: newestFirst(versions, (version) => version.version).map((version) => ({
					version: version.version,
					spec: copySpec(version.spec),
					createdAt: version.createdAt,
					createdBy: { ...version.createdBy },
				})),
			};
		},

		listTemplateSnapshots: async (principal, { params }) => {
			const template = await templateFor(principal, params.templateId, "account:read");
			const entries = await store.templateSnapshots.list({ templateId: template.id });
			return { items: newestFirst(entries, (entry) => entry.startedAt).map(templateSnapshotView) };
		},

		rebuildTemplate: async (principal, { params, idempotencyKey }) => {
			const template = await templateFor(principal, params.templateId, "account:admin");
			// A retry would start another epoch, setting aside the builds the first one started: with the key it answers that.
			return options.once(principal, "rebuildTemplate", { params, idempotencyKey }, async () => {
				// A new epoch first, so the builds it starts are new entries, never the ones set aside.
				const bumped = await store.templates.update(template.id, (current) =>
					current.retiredAt === undefined ? { ...current, cacheEpoch: current.cacheEpoch + 1 } : undefined,
				);
				if (bumped === undefined) throw new KantelError("not_found", "No such template");
				// Its ready snapshots stay usable, stale, until the rebuild's replace them; the rest are thrown away.
				for (const entry of await store.templateSnapshots.list({ templateId: template.id })) {
					// One of the new epoch's (or a later one's), claimed meanwhile by another reconcile, is the rebuild's own.
					if (cacheEpochOf(entry.id) < bumped.cacheEpoch) await setAside(entry);
				}
				markDirty();
				await reconcile(template.id);
				return templateView(bumped);
			});
		},

		listTemplateBases: async () => {
			requireTemplates();
			return { items: (await store.templateBases.list()).map(baseChannelView) };
		},

		publishTemplateBase: async (principal, { body }) => {
			requireTemplates();
			requireScope(principal, "hosts:admin");
			return publishTemplateBase(body);
		},
	};

	return { handlers, requireTemplates, templateIn, publishTemplateBase };
}
