/**
 * The calls that read sandboxes and change what their records say, moving none between states: the list, one of them, the
 * shapes that may be asked for, an update, and why one's ports don't answer. It needs who may see a sandbox, its hosts
 * and its view, and keeps nothing.
 */
import { computeSchema, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import { withSnapshots, withSources } from "./next-step.ts";
import { portNotRunningText } from "./not-running.ts";
import { collectPage, encodeSeqCursor, parseSeqCursor } from "./paging.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import { LISTED_STATES, type SandboxRecords } from "./sandbox-records.ts";
import type { SandboxViews } from "./sandbox-view.ts";
import type { ComputeService } from "./service-types.ts";
import { microvmShapes } from "./shapes.ts";
import type { Snapshots } from "./snapshots/snapshots.ts";
import { type ComputeStore, type ListedSandbox, type StoredSandbox, UNLISTED_SANDBOX_FIELDS } from "./store.ts";
import { UPGRADE_IN_POOL } from "./upgrade-plan.ts";
import type { RateTable, Usage } from "./usage/usage.ts";
import { notFound, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type Sandbox = computeSchema.Sandbox;
type SandboxState = computeSchema.SandboxState;
type SandboxType = computeSchema.SandboxType;

export interface SandboxRoutesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Where the API's routes are served, for the call a stopped one's ports name. */
	readonly apiBasePath: string;
	/** The deployment's own prices; undefined where it has set none, as costs are then placeholders and shown nowhere. */
	readonly rates: RateTable | undefined;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
	readonly access: Pick<SandboxAccess, "canSeeEach" | "sandboxFor" | "settledFor">;
	readonly hosts: Pick<
		HostRegistry,
		"ensureHosts" | "hostReachableOf" | "hostsAskedFor" | "keptPool" | "mayShare" | "pinnableHost" | "poolOfSandbox"
	>;
	readonly makers: Pick<Makers, "withMakerNamed" | "withMakersNamed">;
	readonly snapshots: Pick<Snapshots, "checkAutoUpgradeFrom" | "poolOfSnapshot">;
	readonly usage: Pick<Usage, "catchUpUsage">;
	readonly views: SandboxViews;
	readonly once: Idempotency["once"];
}

export interface SandboxRoutes extends Pick<ComputeService, "portListed" | "portNotRunning"> {
	readonly handlers: Pick<
		RouteHandlers<SignedInComputeRoutes, Principal>,
		"getSandbox" | "getSandboxShapes" | "listSandboxes" | "updateSandbox"
	>;
	getSandbox(principal: Principal, sandboxId: string): Promise<Sandbox>;
}

export function createSandboxRoutes(options: SandboxRoutesOptions): SandboxRoutes {
	const { store, backend, now, apiBasePath, rates, once } = options;
	const { keepGoing } = options.work;
	const { patchSandbox } = options.records;
	const { canSeeEach, sandboxFor, settledFor } = options.access;
	const { ensureHosts, hostReachableOf, hostsAskedFor, keptPool, mayShare, pinnableHost, poolOfSandbox } =
		options.hosts;
	const { withMakerNamed, withMakersNamed } = options.makers;
	const { checkAutoUpgradeFrom, poolOfSnapshot } = options.snapshots;
	const { catchUpUsage } = options.usage;
	const { publicState, sandboxView } = options.views;

	/** `GET /sandboxes/{id}`. */
	async function getSandbox(principal: Principal, sandboxId: string): Promise<Sandbox> {
		let { sandbox } = await sandboxFor(principal, sandboxId, "sandboxes:read", true);
		if (backend.usageReports !== undefined && sandbox.state === "running" && (await catchUpUsage())) {
			sandbox = (await store.sandboxes.get(sandbox.id)) ?? sandbox;
		}
		const [view, { createdBy }] = await Promise.all([
			withSnapshots(store.snapshots, [sandbox]).then(([told = sandbox]) => sandboxView(told, principal)),
			withMakerNamed(sandbox),
		]);
		return { ...view, createdBy };
	}

	const handlers: SandboxRoutes["handlers"] = {
		listSandboxes: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const { size, beforeSeq, offset } = await parseSeqCursor(query.limit, query.cursor, (id) =>
				store.seqOf("sandboxes", id, { accountId: account.id }),
			);
			const active: readonly SandboxState[] = ["starting", "running", "stopping"];
			const onHost =
				query.host === undefined
					? undefined
					: pinnableHost(principal, account.id, await ensureHosts(), query.host, { revoked: true }).id;
			if (query.state === "deleted") return { items: [] };
			// Only the stored states that can satisfy the query (never `deleted`): `moving` is also answered for
			// `starting` or `running` sandboxes with a move under way (`publicState`).
			const states: readonly SandboxState[] =
				query.state === "moving"
					? ["moving", "starting", "running"]
					: query.state !== undefined
						? [query.state]
						: query.all === true
							? LISTED_STATES
							: active;
			const filter: Partial<StoredSandbox> = {
				...(query.mine === true ? { ownerUserId: principal.userId } : {}),
				...(query.name !== undefined ? { name: query.name } : {}),
				...(onHost !== undefined ? { hostId: onHost } : {}),
			};
			const hasFilter = Object.keys(filter).length > 0;
			const page = await collectPage({
				size,
				start: beforeSeq,
				offset,
				encode: encodeSeqCursor,
				fetch: async (limit, cursor) => {
					const batch = await store.sandboxes.listNewest(
						{ accountId: account.id },
						{
							limit,
							beforeSeq: cursor,
							anyOf: { state: states },
							...(hasFilter ? { filter } : {}),
							...(query.label === undefined ? {} : { labels: query.label }),
							without: UNLISTED_SANDBOX_FIELDS,
						},
					);
					return { items: batch.items, next: batch.nextBeforeSeq };
				},
				filterBatch: async (items) => {
					const wanted = (sandbox: ListedSandbox): boolean => {
						if (sandbox.state === "deleted") return false;
						if (onHost !== undefined && sandbox.hostId !== onHost) return false;
						if (query.name !== undefined && sandbox.name !== query.name) return false;
						if (query.mine === true && sandbox.ownerUserId !== principal.userId) return false;
						return query.state !== undefined
							? publicState(sandbox) === query.state
							: query.all === true || active.includes(sandbox.state);
					};
					const asked = items.filter(wanted);
					const visible = await canSeeEach(principal, asked, role);
					const shown = new Set(asked.filter((_, at) => visible[at]));
					return items.map((sandbox) => shown.has(sandbox));
				},
			});
			// Catch up the stub's synthetic ticks in the background only when this page actually shows a running sandbox,
			// so listing sandboxes never blocks on replaying ticks or querying hosts when none are needed.
			if (backend.usageReports !== undefined && page.items.some((sandbox) => sandbox.state === "running")) {
				keepGoing(catchUpUsage(), "usage-catch-up");
			}
			// What their records name, now they are known to be the caller's to see: each kind in one read, side by side.
			const reach = new Map<string, Promise<boolean | undefined>>();
			const hostIds = unique(page.items.flatMap(({ hostId }) => hostId ?? []));
			const [told, makers, records] = await Promise.all([
				withSnapshots(store.snapshots, page.items),
				withMakersNamed(page.items),
				store.hosts.list(undefined, { id: hostIds }),
				Promise.all(page.items.map((sandbox) => hostReachableOf(sandbox, reach))),
			]);
			const byId = new Map(records.map((host) => [host.id, host]));
			const hosts = new Map(hostIds.map((id) => [id, Promise.resolve(byId.get(id))]));
			const items = told.map((sandbox, at) =>
				sandboxView({ ...sandbox, createdBy: makers[at]?.createdBy ?? sandbox.createdBy }, principal, hosts, reach),
			);
			return { items: await Promise.all(items), nextCursor: page.nextCursor };
		},

		getSandboxShapes: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const read = backend.capabilities();
			const [records, capabilities, shared] = await Promise.all([ensureHosts(read), read, mayShare(principal)]);
			const byId = new Map(capabilities.hosts.map((host) => [host.id, host]));
			const asked = { host: query.host, pool: query.pool, hostLabels: query.hostLabel };
			const offering = await hostsAskedFor(principal, account.id, asked, records, shared);
			const usableFor = (type: SandboxType) =>
				offering(type).flatMap((id) => {
					const host = byId.get(id);
					return host === undefined ? [] : [host];
				});
			const microvm = microvmShapes(usableFor("microvm"), capabilities.sizes);
			// An isolate's memory is a hard limit only if it is wherever the isolate may go: every such host's runtime says so.
			const isolateHosts = usableFor("isolate");
			const enforced = isolateHosts.length > 0 && isolateHosts.every((host) => host.isolate?.memoryEnforced === true);
			return {
				isolate: { memoryMb: { ...computeSchema.ISOLATE_MEMORY_MB }, enforced },
				...(microvm === undefined ? {} : { microvm }),
				...(rates === undefined
					? {}
					: {
							rates: {
								currency: rates.currency,
								microvmPerVcpuHour: rates.microvmPerVcpuHour,
								microvmPerGbHour: rates.microvmPerGbHour,
								isolatePerGbHour: rates.isolatePerGbHour,
							},
						}),
			};
		},

		getSandbox: async (principal, { params }) => getSandbox(principal, params.sandboxId),

		updateSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			// `extendMinutes` and `autoStopMinutes` count from now: a retry with the key keeps the first call's stop time.
			return once(principal, "updateSandbox", { params, body, idempotencyKey }, async () => {
				const current = await settledFor(principal, sandbox.id, "sandboxes:write");
				if (body.visibility === "organisation") {
					const account = await store.accounts.get(current.accountId);
					if (account?.kind === "personal") {
						throw new KantelError("invalid", "A personal account's sandboxes are always private");
					}
				}
				if (typeof body.autoUpgradeFrom === "string") {
					if (current.type !== "isolate") {
						throw new KantelError("invalid", "autoUpgradeFrom is an isolate's: this sandbox is a microVM already");
					}
					await poolOfSnapshot(
						await checkAutoUpgradeFrom(principal, current.accountId, body.autoUpgradeFrom),
						await ensureHosts(),
						keptPool(await poolOfSandbox(current), UPGRADE_IN_POOL),
					);
				}
				const updated = await patchSandbox(current.id, (latest) => {
					let stopsAt = latest.stopsAt;
					if (body.autoStopMinutes !== undefined && latest.state === "running") {
						stopsAt = body.autoStopMinutes === null ? undefined : now() + body.autoStopMinutes * 60_000;
					}
					if (body.extendMinutes !== undefined) {
						if (latest.state !== "running") throw new KantelError("conflict", "Only a running sandbox has a stop time");
						stopsAt = now() + body.extendMinutes * 60_000;
					}
					return {
						...latest,
						name: body.name ?? latest.name,
						autoStopMinutes: body.autoStopMinutes === undefined ? latest.autoStopMinutes : body.autoStopMinutes,
						idleStopMinutes: body.idleStopMinutes === undefined ? latest.idleStopMinutes : body.idleStopMinutes,
						// A running sandbox's idle time counts from the change, as its auto-stop's does.
						...(body.idleStopMinutes !== undefined && latest.state === "running" ? { lastActiveAt: now() } : {}),
						visibility: body.visibility ?? latest.visibility,
						labels: body.labels === undefined ? latest.labels : { ...body.labels },
						autoUpgrade: body.autoUpgrade === undefined ? latest.autoUpgrade : body.autoUpgrade || undefined,
						autoUpgradeFrom:
							body.autoUpgradeFrom === undefined ? latest.autoUpgradeFrom : (body.autoUpgradeFrom ?? undefined),
						// Read as its host is lost (`settleLosing`): a change after that is for its next loss.
						onHostLost:
							body.onHostLost === undefined
								? latest.onHostLost
								: body.onHostLost === "recreate"
									? ("recreate" as const)
									: undefined,
						stopsAt,
					};
				});
				if (updated === undefined) throw notFound("sandbox");
				return sandboxView(updated, principal);
			});
		},
	};

	return {
		handlers,
		getSandbox,

		async portListed(sandboxId, port, isPublic) {
			const ports = await store.sandboxPorts(sandboxId);
			return ports.some((entry) => entry.port === port && (entry.public || !isPublic));
		},

		async portNotRunning(sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "running" || sandbox.state === "deleted") return undefined;
			const [told = sandbox] = await withSources(store.snapshots, [sandbox]);
			return portNotRunningText(told, apiBasePath);
		},
	};
}
