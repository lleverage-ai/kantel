/**
 * What a create or a fork comes to, before anything of it is stored: what it is made from, the hosts it may go on and
 * its machine, with every refusal on the way. It is given nothing to store a sandbox with: `creates.ts` makes the record
 * of what is planned here, stores it and boots it. (Reading the hosts brings their own records up to date, as always.)
 */
import type { computeSchema, DeepReadonly } from "@kantel/api";
import { KantelError, MOUNTS_OFF, type PlacementReason, placementError, placementReasonOf } from "@kantel/contracts";
import { type Acting, type Principal, requireScope } from "./auth.ts";
import {
	type BackendCapabilities,
	type BackendHost,
	type BackendShape,
	LIVE_FORKS_FEATURE,
	type SandboxBackend,
	type SandboxSpec,
} from "./backend.ts";
import type { Egress } from "./egress.ts";
import { newPlaceholder, normaliseGrants, refuseReserved } from "./environment-forms.ts";
import { composeEnv } from "./environment-resolution.ts";
import type { Environments } from "./environments.ts";
import type { HostRegistry } from "./host-registry.ts";
import {
	type AskedMachine,
	copiedOn,
	copiedResources,
	grownDisk,
	memoryOf,
	recordedMachine,
	recordsMachine,
	requireMinMemory,
	restoreAsked,
	type SandboxMachine,
	sandboxMachine,
} from "./machine.ts";
import type { Mounts } from "./mounts-service.ts";
import { movingConflict } from "./moves.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import { checkDisk, requireMaker, shapeFor, withoutDisk } from "./shapes.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import type { Snapshots } from "./snapshots.ts";
import type { StickyDisks } from "./sticky-disks.ts";
import type {
	ComputeStore,
	StoredAccount,
	StoredEnvironment,
	StoredHost,
	StoredSandbox,
	StoredSnapshot,
	StoredTemplate,
} from "./store.ts";
import { DEFAULT_TEMPLATE_RESOURCES, type TemplateService } from "./templates.ts";
import { UPGRADE_IN_POOL } from "./upgrades.ts";
import { notFound } from "./util.ts";

/** How many of a call's forks are made at once, at most. */
const FORKS_AT_ONCE = 8;

/** The calls' bodies, as their routes give them. */
export type CreateBody = DeepReadonly<computeSchema.CreateSandboxBody>;
export type ForkBody = DeepReadonly<computeSchema.ForkSandboxBody>;
type SandboxType = computeSchema.SandboxType;

/** The hosts as one plan reads them, once: the backend's, their records, and whether the caller may use shared ones. */
interface Fleet {
	readonly capabilities: BackendCapabilities;
	readonly hosts: readonly StoredHost[];
	readonly shared: boolean;
}

/** What a create is made from: a snapshot, a template or neither. */
interface Origin {
	readonly from: StoredSnapshot | undefined;
	readonly template: StoredTemplate | undefined;
}

/** What a create is given beside its machine. */
interface Attached {
	readonly mounts: computeSchema.SandboxMount[] | undefined;
	readonly stickyDisks: computeSchema.SandboxStickyDisk[] | undefined;
}

/** What its commands see and may reach. */
interface PlannedEnv {
	readonly environments: readonly StoredEnvironment[];
	readonly envLayers: NonNullable<StoredSandbox["envLayers"]>;
	readonly env: StoredSandbox["env"];
	readonly placeholders: NonNullable<StoredSandbox["placeholders"]>;
	readonly grants: NonNullable<StoredSandbox["grants"]>;
	readonly egressRevision: number;
}

/** Which hosts and pools it was asked, or is bound, to go on, before its type and shape choose among them. */
interface Place {
	readonly hostPin: string | undefined;
	readonly pool: Awaited<ReturnType<HostRegistry["placementPool"]>> | undefined;
	readonly stickyPool: Awaited<ReturnType<StickyDisks["poolOfStickyDisks"]>>;
	readonly snapshotPool: string | undefined;
	readonly snapshotCopies: SandboxSpec["snapshotCopies"];
}

/** The hosts it may go on, and the pool they are in. */
interface Placed {
	/** Those its checks are of: from a snapshot, wherever the account may use, as the snapshot's own host is found among them. */
	readonly eligible: readonly string[];
	/** Those it is placed among: from a snapshot, only its pool's. */
	readonly placeOn: readonly string[];
	readonly poolId: string | undefined;
}

export interface CreatePlan extends PlannedEnv, Attached {
	readonly body: CreateBody;
	readonly account: StoredAccount;
	readonly type: SandboxType;
	readonly from: StoredSnapshot | undefined;
	readonly hostPin: string | undefined;
	readonly poolId: string | undefined;
	/** A microVM's. */
	readonly machine: SandboxMachine | undefined;
	/** An isolate's, which is what it asked for: its host has no say. */
	readonly isolateShape: BackendShape | undefined;
	readonly image: string | undefined;
	/** How its template starts it. */
	readonly start: Awaited<ReturnType<TemplateService["startFor"]>> | undefined;
	readonly eligibleHosts: readonly string[];
	readonly snapshotCopies: SandboxSpec["snapshotCopies"];
	/** The hosts' records as read for it. */
	readonly hosts: readonly StoredHost[];
}

export interface ForkPlan {
	readonly body: ForkBody;
	readonly account: StoredAccount | undefined;
	/** The sandbox forked, as it is now. */
	readonly source: StoredSandbox;
	readonly count: number;
	/** How many of them are made at once. */
	readonly atOnce: number;
	/** The snapshot they are made from; none, forked live. */
	readonly snapshot: StoredSnapshot | undefined;
	readonly ref: string | undefined;
	readonly type: SandboxType;
	readonly poolId: string | undefined;
	readonly machine: SandboxMachine | undefined;
	readonly resources: StoredSandbox["resources"];
	readonly eligibleHosts: readonly string[];
}

export interface CreatePlansOptions {
	readonly store: {
		readonly accounts: Pick<ComputeStore["accounts"], "get">;
		readonly snapshots: Pick<ComputeStore["snapshots"], "get">;
	};
	readonly backend: Pick<SandboxBackend, "capabilities">;
	readonly now: () => number;
	readonly hosts: Pick<
		HostRegistry,
		| "ensureHosts"
		| "hostsAskedFor"
		| "keptPool"
		| "mayKnowHost"
		| "mayShare"
		| "pinnableHost"
		| "placementPool"
		| "poolChoiceOf"
		| "requireHosts"
	>;
	readonly access: Pick<SandboxAccess, "settledFor">;
	readonly snapshots: Pick<Snapshots, "checkAutoUpgradeFrom" | "poolOfSnapshot" | "readyRef" | "snapshotFrom">;
	readonly snapshotBytes: Pick<SnapshotBytes, "holdsMemory" | "hostOfSnapshot" | "snapshotCopiesOf">;
	readonly stickyDisks: Pick<
		StickyDisks,
		"poolOfStickyDisks" | "requireSticky" | "stickyDisksFor" | "stickyPoolRefusal"
	>;
	readonly templates: Pick<TemplateService, "startFor" | "templateIn">;
	/** Absent with mounts off. */
	readonly mounts?: Pick<Mounts, "checkCreate">;
	readonly environments: Pick<Environments, "environmentsNamed" | "refuseProtectedClashes">;
	readonly egress: Pick<Egress, "resolved">;
	/** Refuses with `exhausted` where the account may not run `adding` more sandboxes. */
	readonly requireCapacity: (accountId: string, adding: number) => Promise<void>;
}

export interface CreatePlans {
	planCreate(principal: Principal, acting: Pick<Acting, "account" | "role">, body: CreateBody): Promise<CreatePlan>;
	planFork(principal: Principal, sandboxId: string, body: ForkBody): Promise<ForkPlan>;
}

/** Whether a create names something only a microVM has, so one of type `auto` can only mean that. */
const namesMicrovm = ({ size, image, resources, mounts, stickyDisks }: CreateBody): boolean =>
	size !== undefined ||
	image !== undefined ||
	resources?.vcpus !== undefined ||
	resources?.diskGb !== undefined ||
	(mounts?.length ?? 0) > 0 ||
	(stickyDisks?.length ?? 0) > 0;

function refuseSharedPersonal(
	account: StoredAccount | undefined,
	visibility: computeSchema.SandboxVisibility | undefined,
): void {
	if (account?.kind === "personal" && visibility === "organisation") {
		throw new KantelError("invalid", "A personal account's sandboxes are always private");
	}
}

export function createCreatePlans(options: CreatePlansOptions): CreatePlans {
	const { store, backend, now, mounts, requireCapacity } = options;
	const {
		ensureHosts,
		hostsAskedFor,
		keptPool,
		mayKnowHost,
		mayShare,
		pinnableHost,
		placementPool,
		poolChoiceOf,
		requireHosts,
	} = options.hosts;
	const { settledFor } = options.access;
	const { checkAutoUpgradeFrom, poolOfSnapshot, readyRef, snapshotFrom } = options.snapshots;
	const { holdsMemory, hostOfSnapshot, snapshotCopiesOf } = options.snapshotBytes;
	const { poolOfStickyDisks, requireSticky, stickyDisksFor, stickyPoolRefusal } = options.stickyDisks;
	const { startFor, templateIn } = options.templates;
	const { environmentsNamed, refuseProtectedClashes } = options.environments;
	const { resolved } = options.egress;

	/** The backend's hosts are read once, for the checks and the host records alike, and all of it in one round trip. */
	async function readFleet(principal: Principal): Promise<Fleet> {
		const read = backend.capabilities();
		const [capabilities, hosts, shared] = await Promise.all([read, ensureHosts(read), mayShare(principal)]);
		return { capabilities, hosts, shared };
	}

	async function originOf(
		principal: Principal,
		{ account, role }: Pick<Acting, "account" | "role">,
		body: CreateBody,
	): Promise<Origin> {
		const from = body.from === undefined ? undefined : await snapshotFrom(principal, account.id, body.from);
		const template = body.template === undefined ? undefined : await templateIn(account.id, body.template);
		if (template !== undefined) {
			if (from !== undefined)
				throw new KantelError("invalid", "Make a sandbox from a template or a snapshot, not both");
			if (body.image !== undefined) throw new KantelError("invalid", "A template names its own image; leave image out");
			if (body.type === "isolate") throw new KantelError("invalid", "A template makes microVMs, not isolates");
			// Its setup runs as root with the env this call chooses (a shell reads functions from it) whenever it boots
			// fresh, which a host may do whatever snapshot it is given: only a caller that may run commands may have it run.
			if (template.spec.setup !== undefined) requireScope(principal, "exec", role);
		}
		return { from, template };
	}

	/**
	 * What it is: what it says, else what it is made from is. Of type `auto`, a microVM where one of the hosts it may go
	 * on runs them, as those hosts are read for its placement, or where only a microVM has what it names.
	 */
	async function typeOf(
		principal: Principal,
		accountId: string,
		body: CreateBody,
		{ from, template }: Origin,
		fleet: () => Promise<Fleet>,
	): Promise<SandboxType> {
		if (body.type !== undefined && body.type !== "auto") return body.type;
		if (from !== undefined) return from.sandboxType;
		if (template !== undefined) return "microvm";
		if (body.type === undefined) return "isolate";
		if (namesMicrovm(body)) return "microvm";
		const { hosts, shared } = await fleet();
		const offering = await hostsAskedFor(principal, accountId, body, hosts, shared);
		return offering("microvm").length > 0 ? "microvm" : "isolate";
	}

	async function attachedTo(accountId: string, type: SandboxType, body: CreateBody): Promise<Attached> {
		if (body.mounts !== undefined && body.mounts.length > 0 && mounts === undefined) {
			throw new KantelError("not_supported", MOUNTS_OFF);
		}
		const mounted = await mounts?.checkCreate(accountId, type, body.mounts);
		if (body.stickyDisks === undefined || body.stickyDisks.length === 0) {
			return { mounts: mounted, stickyDisks: undefined };
		}
		requireSticky();
		if (type !== "microvm") throw new KantelError("invalid", "Sticky disks are a microVM's");
		const paths = (body.mounts ?? []).map((mount) => mount.path);
		return { mounts: mounted, stickyDisks: await stickyDisksFor(accountId, body.stickyDisks, paths) };
	}

	async function envOf(
		principal: Principal,
		{ account, role }: Pick<Acting, "account" | "role">,
		body: CreateBody,
		template: StoredTemplate | undefined,
	): Promise<PlannedEnv> {
		const environments = await environmentsNamed(account.id, body.environment, body.environments);
		// Their repositories are cloned with a command that runs with the env this call chooses (a shell reads functions
		// from it): only a caller that may run commands may have them cloned.
		if (environments.some((environment) => environment.repos.length > 0)) requireScope(principal, "exec", role);
		const resolution = resolved(environments);
		for (const name of Object.keys(body.env ?? {})) refuseReserved(name);
		refuseProtectedClashes(body.env ?? {}, resolution, environments.length);
		// The sandbox's own placeholder for each protected variable, minted now and never changed (a rotation changes
		// the value it stands for). Its env: its template's variables, its environments' plain variables and
		// placeholders in order, then its own.
		const envLayers = { base: { ...template?.spec.env }, own: { ...body.env } };
		const { env, placeholders } = composeEnv(envLayers, resolution, {}, newPlaceholder);
		return {
			environments,
			envLayers,
			env,
			placeholders,
			// Its own grants: its template's, if it has one.
			grants: template === undefined ? [] : normaliseGrants(template.spec.network?.grants ?? []),
			egressRevision: now(),
		};
	}

	async function placeOf(
		principal: Principal,
		accountId: string,
		body: CreateBody,
		from: StoredSnapshot | undefined,
		stickyDisks: Attached["stickyDisks"],
		{ hosts, shared }: Fleet,
	): Promise<Place> {
		// The host it was asked to go on, resolved first: a host the caller may not name is `not_found` whatever the
		// fleet runs.
		const hostPin = body.host === undefined ? undefined : pinnableHost(principal, accountId, hosts, body.host).id;
		// The pool it goes in, by name or the default (`placementPool`): one it named that the caller has none of is
		// `not_found`. Made from a snapshot, or on a host it named, it goes there, in a pool it named only.
		// From a snapshot, the snapshot's pool (below). With sticky disks that have a pool, theirs (`poolOfStickyDisks`),
		// naming none.
		const stickyPool = stickyDisks === undefined ? undefined : await poolOfStickyDisks(stickyDisks, hosts);
		const pool =
			body.pool !== undefined
				? await placementPool(accountId, body.pool, hosts, shared)
				: from !== undefined
					? undefined
					: stickyPool !== undefined
						? await poolChoiceOf(stickyPool.poolId)
						: hostPin !== undefined
							? undefined
							: await placementPool(accountId, undefined, hosts, shared);
		const named = body.pool === undefined ? undefined : (pool?.own ?? pool?.shared);
		// From a snapshot, the snapshot's pool (`poolOfSnapshot`: refused where its host has since gone to another), which
		// must be the pool it named: one whose pool can't be told (from before pools, its host's ref opaque and its
		// sandbox gone) can't be, and isn't guessed.
		const snapshotPool =
			from === undefined
				? undefined
				: await poolOfSnapshot(
						from,
						hosts,
						named === undefined ? undefined : { id: named, name: body.pool ?? named, instead: "name no pool" },
					);
		if (stickyPool !== undefined && named !== undefined && named !== stickyPool.poolId) {
			throw await stickyPoolRefusal(stickyPool.disk, stickyPool.poolId, named);
		}
		// Where a sandbox made from the snapshot can start: its holders, or a host that fetches it first.
		const copies = from === undefined ? undefined : await snapshotCopiesOf(from, hosts, snapshotPool);
		// From a snapshot that can't be fetched, a pin can only be a host that holds it: refused now, before anything is
		// stored, rather than left as a sandbox that can never start.
		if (hostPin !== undefined && copies !== undefined && !copies.fetch) {
			const holder = hosts.find((host) => host.id === copies.holders[0]?.hostId);
			if (holder !== undefined && !copies.holders.some((each) => each.hostId === hostPin)) {
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The snapshot is on another host (${mayKnowHost(principal, holder, accountId) ? holder.name : "not one you can name"}), and can't be fetched from it here: a sandbox made from it runs only there`,
				);
			}
		}
		return { hostPin, pool, stickyPool, snapshotPool, snapshotCopies: copies };
	}

	/** Refuses a type no host runs, saying why as `requireHosts` would: of the hosts the caller may use. */
	function requireType(
		accountId: string,
		type: SandboxType,
		body: CreateBody,
		affine: boolean,
		{ hostPin, pool }: Place,
		{ capabilities, hosts, shared }: Fleet,
	): void {
		if (capabilities.types.includes(type)) return;
		let reason: PlacementReason = "no_host_for_type";
		try {
			requireHosts(hosts, { accountId, type, labels: body.hostLabels ?? {}, affine, shared, pin: hostPin, pool });
		} catch (error) {
			reason = placementReasonOf(error) ?? reason;
		}
		throw placementError("unavailable", reason, `No host runs ${type} sandboxes`);
	}

	/**
	 * Refuses a size and resources that don't go with its type, each other or what the hosts name. Answers the disk its
	 * snapshot's is grown to, where it asks for one: never smaller, and not where it holds memory (`grownDisk`). That is
	 * given to the machine the rest of the create makes as a disk asked for alone is, so vCPUs and memory beside it are
	 * still checked as a shape.
	 */
	async function checkSizing(
		type: SandboxType,
		body: CreateBody,
		from: StoredSnapshot | undefined,
		{ capabilities }: Fleet,
	): Promise<number | undefined> {
		// A size takes a disk beside it (`resources.diskGb` alone), but not vCPUs or memory.
		if (
			body.size !== undefined &&
			body.resources !== undefined &&
			(body.resources.vcpus !== undefined || body.resources.memoryMb !== undefined)
		) {
			throw new KantelError("invalid", "Give resources or a size, not both");
		}
		let grown: number | undefined;
		if (from !== undefined && body.resources?.diskGb !== undefined) {
			const diskGb = checkDisk(type, body.resources.diskGb);
			if (diskGb !== undefined) grown = grownDisk({ ...from, memory: await holdsMemory(from) }, diskGb);
		}
		// A snapshot's own size is its machine, whatever the hosts name now (`restoreAsked` decides a snapshot's).
		if (
			body.size !== undefined &&
			body.size !== from?.size &&
			!capabilities.sizes.some((size) => size.name === body.size)
		) {
			throw placementError(
				"not_supported",
				"no_host_offers_size",
				`This deployment doesn't offer the size ${body.size}`,
			);
		}
		return grown;
	}

	async function hostsOf(
		accountId: string,
		type: SandboxType,
		body: CreateBody,
		from: StoredSnapshot | undefined,
		autoUpgradeFrom: StoredSnapshot | undefined,
		{ hostPin, pool, stickyPool, snapshotPool, snapshotCopies }: Place,
		{ hosts, shared }: Fleet,
	): Promise<Placed> {
		const eligible = requireHosts(hosts, {
			accountId,
			type,
			labels: body.hostLabels ?? {},
			affine: from !== undefined && (snapshotCopies?.holders.map((holder) => holder.hostId) ?? []),
			shared,
			pin: hostPin,
			pool,
		});
		// From a snapshot, placed in its pool, where a copy of it may be fetched as well as on its holders. None there
		// now: the create is kept, and fails as it boots, to be made again once one is.
		const inSnapshotPool = new Set(hosts.filter((host) => host.poolId === snapshotPool).map((host) => host.id));
		const placeOn =
			from === undefined || snapshotPool === undefined
				? eligible
				: eligible.filter((hostId) => inSnapshotPool.has(hostId));
		// The pool it is placed in: its eligible hosts' (one pool, as chosen), or from a snapshot the snapshot's.
		const poolId = from === undefined ? hosts.find((host) => host.id === eligible[0])?.poolId : snapshotPool;
		// What its automatic upgrade is to start from, in the pool it is placed in, as its upgrade will check it.
		if (autoUpgradeFrom !== undefined) {
			await poolOfSnapshot(
				autoUpgradeFrom,
				hosts,
				keptPool(poolId === undefined ? undefined : await poolChoiceOf(poolId), UPGRADE_IN_POOL),
			);
		}
		// Its sticky disks are in its pool (those with none yet are given it just before it is stored).
		if (stickyPool !== undefined && poolId !== stickyPool.poolId) {
			throw await stickyPoolRefusal(stickyPool.disk, stickyPool.poolId, poolId);
		}
		return { eligible, placeOn, poolId };
	}

	/**
	 * Its shape, checked against the hosts it may go to (`eligible`), as placement will choose among them: what it asks
	 * for, else its template's resources (unless it names a size), which a template snapshot was built as. A microVM's
	 * comes to its machine, as every create and fork decides it (`sandboxMachine`).
	 */
	async function machineOf(
		type: SandboxType,
		body: CreateBody,
		{ from, template }: Origin,
		grown: number | undefined,
		eligible: readonly BackendHost[],
		{ capabilities }: Fleet,
	): Promise<Pick<CreatePlan, "machine" | "isolateShape">> {
		// A disk asked for alone goes to the machine its size, template or the default gives.
		// A grown snapshot's disk goes the same way, whatever else it asks for.
		const shapeAsked = grown === undefined ? body.resources : withoutDisk(body.resources);
		const diskAlone =
			grown ??
			(body.resources !== undefined && body.resources.vcpus === undefined && body.resources.memoryMb === undefined
				? checkDisk(type, body.resources.diskGb)
				: undefined);
		const asked =
			(grown !== undefined ? shapeAsked : diskAlone === undefined ? body.resources : undefined) ??
			(template !== undefined && body.size === undefined ? template.spec.resources : undefined);
		const shape = shapeFor(type, asked, eligible, capabilities.sizes, from === undefined);
		if (type !== "microvm") return { machine: undefined, isolateShape: shape };
		const presets = eligible.flatMap((host) => host.sizes ?? capabilities.sizes);
		// From a snapshot that holds memory: its own machine, and nothing else (`restoreAsked`), refused here rather than
		// by its host once the sandbox is stored.
		const wanted: AskedMachine = {
			...(body.size === undefined ? {} : { size: body.size }),
			...(shape === undefined ? {} : { shape }),
			...(diskAlone === undefined ? {} : { diskGb: diskAlone }),
		};
		const machineAsked =
			from === undefined ? wanted : restoreAsked({ ...from, memory: await holdsMemory(from) }, wanted);
		// The shape asked for, its template's, that of the sandbox its snapshot was taken of, or its size's; a shape named
		// by the preset it matches, so a host restores that size's template snapshot rather than booting it.
		// A snapshot's disk is on the host its sandbox is on: another size or shape is that host's.
		// Named by its ref, else its sandbox's (`hostOfSnapshot`), so still known once that sandbox is deleted.
		const fromHostId = from === undefined ? undefined : await hostOfSnapshot(from);
		const fromOn =
			from === undefined
				? undefined
				: copiedOn(
						capabilities.hosts.find((host) => host.id === fromHostId),
						capabilities.sizes,
					);
		const machine = sandboxMachine(
			template !== undefined
				? { template: template.spec.resources ?? DEFAULT_TEMPLATE_RESOURCES }
				: from === undefined
					? undefined
					: { copies: from, on: fromOn },
			machineAsked,
			presets,
		);
		if (machine === undefined) {
			throw placementError(
				"not_supported",
				"no_host_offers_size",
				`No host this sandbox may use offers the size ${body.size ?? "default"}`,
			);
		}
		// Not less memory than its snapshot's save asked for (`minMemoryMb`), refused before anything is stored.
		if (from !== undefined) requireMinMemory(from, memoryOf(machine, fromOn?.presets ?? presets, from));
		// A disk asked for alone, on the machine it went to: some host must give it, as `shapeFor` checks a whole shape.
		if (diskAlone !== undefined && machine.shape !== undefined) {
			requireMaker(eligible, capabilities.sizes, machine.shape);
		}
		return { machine, isolateShape: undefined };
	}

	async function planCreate(
		principal: Principal,
		acting: Pick<Acting, "account" | "role">,
		body: CreateBody,
	): Promise<CreatePlan> {
		const { account } = acting;
		let reading: Promise<Fleet> | undefined;
		const readOnce = () => {
			reading ??= readFleet(principal);
			return reading;
		};
		const origin = await originOf(principal, acting, body);
		const { from, template } = origin;
		const type = await typeOf(principal, account.id, body, origin, readOnce);
		const attached = await attachedTo(account.id, type, body);
		const env = await envOf(principal, acting, body, template);
		const fleet = await readOnce();
		const { capabilities, hosts } = fleet;
		const place = await placeOf(principal, account.id, body, from, attached.stickyDisks, fleet);
		requireType(account.id, type, body, from !== undefined, place, fleet);
		if (type === "isolate" && body.size !== undefined) throw new KantelError("invalid", "Isolates have no size");
		let autoUpgradeFrom: StoredSnapshot | undefined;
		if (body.autoUpgradeFrom !== undefined) {
			if (type !== "isolate")
				throw new KantelError("invalid", "autoUpgradeFrom is an isolate's: a microVM isn't upgraded");
			autoUpgradeFrom = await checkAutoUpgradeFrom(principal, account.id, body.autoUpgradeFrom);
		}
		const grown = await checkSizing(type, body, from, fleet);
		refuseSharedPersonal(account, body.visibility);
		const { eligible, placeOn, poolId } = await hostsOf(account.id, type, body, from, autoUpgradeFrom, place, fleet);
		const eligibleNow = capabilities.hosts.filter((host) => eligible.includes(host.id));
		const { machine, isolateShape } = await machineOf(type, body, origin, grown, eligibleNow, fleet);
		// From the template's newest ready snapshot built as that machine, on its host, or a fresh boot.
		const start =
			template === undefined || machine?.shape === undefined
				? undefined
				: await startFor(template, {
						shape: machine.shape,
						eligibleHosts: eligible,
						hostPools: new Map(hosts.map((host) => [host.id, host.poolId])),
						// A copy of its snapshot on another host is restored only where its memory restores.
						hostFingerprints: new Map(hosts.map((host) => [host.id, host])),
						// A disk asked for is given from a template snapshot only by hosts that say their disk limits (this
						// kantel-host and later), which grow the snapshot's disk to it or boot fresh where it is bigger.
						restoreOn: eligibleNow.filter((host) => host.disk !== undefined).map((host) => host.id),
					});
		return {
			body,
			account,
			type,
			from,
			...attached,
			...env,
			hostPin: place.hostPin,
			poolId,
			machine,
			isolateShape,
			image: type === "microvm" ? (start?.image ?? body.image ?? capabilities.defaultImage) : undefined,
			start,
			eligibleHosts: start?.eligibleHosts ?? placeOn,
			snapshotCopies: place.snapshotCopies,
			hosts,
		};
	}

	/** The snapshot forks are made from: the one named, else a stopped source's newest. None: a running source, live. */
	async function forkedFrom(source: StoredSandbox, body: ForkBody): Promise<StoredSnapshot | undefined> {
		if (body.snapshotId !== undefined) {
			const named = await store.snapshots.get(body.snapshotId);
			if (named === undefined || named.sandboxId !== source.id) throw notFound("snapshot of this sandbox");
			return named;
		}
		if (source.state !== "running") {
			const latest =
				source.latestSnapshotId === undefined ? undefined : await store.snapshots.get(source.latestSnapshotId);
			if (latest === undefined) throw new KantelError("conflict", "The sandbox has no snapshot to fork from");
			return latest;
		}
		// Forked live, its forks go on its host, which it is leaving, and copy a machine about to stop there.
		if (source.moving !== undefined) throw movingConflict();
		return undefined;
	}

	/**
	 * Forks' machine, as every create decides it (`sandboxMachine`): from a snapshot, that of the sandbox it was taken of
	 * (`copies`: the source's now, for one from before snapshots kept it) unless `size` names another. Forked live, the
	 * source's own, whatever `size` says: a host copies the running machine as it is.
	 */
	async function forkMachine(
		capabilities: BackendCapabilities,
		source: StoredSandbox,
		snapshot: StoredSnapshot | undefined,
		copies: StoredSandbox | StoredSnapshot,
		body: ForkBody,
	): Promise<SandboxMachine | undefined> {
		if (snapshot === undefined) return sandboxMachine({ copies: source }, {}, []);
		// Its snapshot is on the source's host, which another size is then made as: its preset, keeping a copied disk
		// bigger than the preset's own.
		const on = copiedOn(
			capabilities.hosts.find((host) => host.id === source.hostId),
			capabilities.sizes,
		);
		// From a snapshot holding memory, only its own machine (`restoreAsked`), refused before any fork is stored.
		const asked = restoreAsked(
			{ id: snapshot.id, memory: await holdsMemory(snapshot), ...recordedMachine(snapshot) },
			body.size === undefined ? {} : { size: body.size },
		);
		return sandboxMachine({ copies, on }, asked, []);
	}

	/**
	 * How many of a source's forks are made at once. Forked live, each has a snapshot of its own taken of the source, one
	 * after another, and a host may drop one still in use as it takes the next: in turn, unless it says it doesn't (a
	 * microVM's), or its backend has no such hosts (the stub).
	 */
	function forksAtOnce(
		{ hosts }: BackendCapabilities,
		source: StoredSandbox,
		snapshot: StoredSnapshot | undefined,
		count: number,
	): number {
		if (snapshot !== undefined || count === 1) return FORKS_AT_ONCE;
		const features = hosts.find((host) => host.id === source.hostId)?.features;
		const beside = source.type === "microvm" && features?.includes(LIVE_FORKS_FEATURE) === true;
		return features === undefined || beside ? FORKS_AT_ONCE : 1;
	}

	async function planFork(principal: Principal, sandboxId: string, body: ForkBody): Promise<ForkPlan> {
		const source = await settledFor(principal, sandboxId);
		const count = body.count ?? 1;
		const snapshot = await forkedFrom(source, body);
		const ref = snapshot === undefined ? undefined : readyRef(snapshot);
		// What they are: what the snapshot was taken of (an upgraded sandbox's snapshots from before are an isolate's),
		// or forked live, what the source is now.
		const type = snapshot?.sandboxType ?? source.type;
		if (type === "isolate" && body.size !== undefined) throw new KantelError("invalid", "Isolates have no size");
		const account = await store.accounts.get(source.accountId);
		refuseSharedPersonal(account, body.visibility);
		await requireCapacity(source.accountId, count);
		const read = backend.capabilities();
		const [capabilities, known] = await Promise.all([read, ensureHosts(read)]);
		// Their pool: from a snapshot, the snapshot's (refused where its host has since gone to another), else the
		// source's, whose host they stay on.
		const poolId = snapshot === undefined ? source.poolId : ((await poolOfSnapshot(snapshot, known)) ?? source.poolId);
		const eligibleHosts = requireHosts(known, {
			accountId: source.accountId,
			type,
			labels: source.hostLabels,
			affine: true,
			shared: await mayShare(principal),
			pin: source.hostPin,
		});
		const copies = snapshot !== undefined && recordsMachine(snapshot) ? snapshot : source;
		const machine = type === "microvm" ? await forkMachine(capabilities, source, snapshot, copies, body) : undefined;
		return {
			body,
			account,
			source,
			count,
			atOnce: forksAtOnce(capabilities, source, snapshot, count),
			snapshot,
			ref,
			type,
			poolId,
			machine,
			// What they will be given, where that is the machine they copy: on their records from the start, so a fork never
			// reads as having no machine (shown as the smallest size) while it starts. Their placements then say what they got.
			resources: type === "microvm" ? copiedResources(copies, machine) : undefined,
			eligibleHosts,
		};
	}

	return { planCreate, planFork };
}
