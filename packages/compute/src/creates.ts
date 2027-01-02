/**
 * Making a sandbox, new or a fork: planned (`create-plan.ts`, where every check that can refuse it unstored is), made a
 * record of, stored and held, then booted. The API's handlers and the GitHub runner broker call the same functions.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { isKantelError, KantelError, sandboxNameEnding } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { AccountFence } from "./accounts/account-fence.ts";
import { actingAccount, encodeGrantee, type Principal, requireScope } from "./auth.ts";
import type { SandboxBackend, SandboxTemplateBoot } from "./backend.ts";
import type { Boots } from "./boots.ts";
import type { SandboxClaims } from "./claims.ts";
import {
	type CreateBody,
	type CreatePlan,
	type CreatePlansOptions,
	createCreatePlans,
	type ForkBody,
	type ForkPlan,
} from "./create-plan.ts";
import type { StickyDisks } from "./disks/sticky-disks.ts";
import type { Egress } from "./egress/egress.ts";
import { copyGrant, newPlaceholder } from "./environments/environment-forms.ts";
import { environmentFields, environmentIdsOf } from "./environments/environment-resolution.ts";
import type { EnvironmentSetup } from "./environments/environment-setup.ts";
import { pendingWithout, workFor } from "./environments/pending-set-up.ts";
import type { Events } from "./events.ts";
import type { GuestCalls } from "./guest-calls.ts";
import { pooled } from "./hosts/pools.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import { backendMounts, pendingMounts } from "./mounts/mount-statuses.ts";
import type { Mounts } from "./mounts/mounts-service.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import type { ComputeStore, StoredHost, StoredSandbox, StoredSnapshot } from "./store.ts";
import { inTurns, randomId, randomSlug, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;
type Sandbox = computeSchema.Sandbox;

const DEFAULT_AUTO_STOP_MINUTES = 60;
/** How many of a call's forks have their records read or written at once. */
const RECORDS_AT_ONCE = 8;

/**
 * An isolate's until its host says what its runtime has (the placement's capabilities): no `node` or `python` yet,
 * which a host from before kantel-isolate never has.
 */
const ISOLATE_CAPABILITIES: computeSchema.SandboxCapabilities = {
	exec: true,
	files: true,
	javascript: false,
	python: false,
	ssh: false,
	desktop: false,
	browser: false,
	ports: true,
	docker: false,
	kvm: false,
	pause: false,
};
const MICROVM_CAPABILITIES: computeSchema.SandboxCapabilities = {
	exec: true,
	files: true,
	javascript: true,
	python: true,
	ssh: true,
	desktop: true,
	browser: true,
	ports: true,
	docker: true,
	kvm: true,
	pause: true,
};

const ADJECTIVES = ["brave", "calm", "eager", "fond", "gentle", "keen", "lucky", "merry", "quick", "quiet", "swift"];
const ANIMALS = ["otter", "heron", "badger", "lynx", "marten", "puffin", "wren", "hare", "stoat", "newt", "plover"];
const pick = (items: readonly string[]): string => items[Math.floor(Math.random() * items.length)] ?? "sandbox";
const generatedName = () => `${pick(ADJECTIVES)}-${pick(ANIMALS)}`;

function subdomainFor(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `${slug === "" ? "sandbox" : slug}-${randomSlug(6)}`;
}

/** A template's boot as a sandbox keeps it for a retry of its create (`templateBoot`): its base and setup, no snapshot. */
const freshBoot = ({
	snapshot: _cached,
	snapshotHosts: _copies,
	hostSnapshots: _byHost,
	hostSnapshotImages: _imagesByHost,
	...fresh
}: SandboxTemplateBoot): Omit<
	SandboxTemplateBoot,
	"snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages"
> => fresh;

export interface CreatesOptions extends Omit<CreatePlansOptions, "egress" | "mounts" | "stickyDisks"> {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox" | "patchSandbox">;
	readonly claims: Pick<SandboxClaims, "keep">;
	readonly access: Pick<SandboxAccess, "mayUse" | "sandboxFor" | "settledFrom">;
	readonly snapshotBytes: CreatePlansOptions["snapshotBytes"] & Pick<SnapshotBytes, "adopt" | "deletedMeanwhile">;
	readonly stickyDisks: StickyDisks;
	/** Absent with mounts off. */
	readonly mounts?: Pick<Mounts, "checkCreate" | "holdSources">;
	readonly egress: Pick<Egress, "bootEgressFor" | "resolved">;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision" | "provisionedAgain">;
	readonly guestCalls: Pick<GuestCalls, "copyPorts">;
	readonly boots: Pick<Boots, "boot">;
	readonly fence: Pick<AccountFence, "holdAccount">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly once: Idempotency["once"];
	readonly saying: Events["saying"];
	/** Stores new sandboxes, all or none of them, refusing with `exhausted` past what the account may run. */
	readonly insertWithinCapacity: (sandboxes: readonly StoredSandbox[], accountId: string) => Promise<void>;
	/** The sandbox as the API answers it to a caller. */
	readonly sandboxView: (
		sandbox: StoredSandbox,
		principal: Principal,
		hosts?: Map<string, Promise<StoredHost | undefined>>,
	) => Promise<Sandbox>;
}

export interface Creates {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "createSandbox" | "forkSandbox">;
	/** `POST /sandboxes`. */
	createSandbox(principal: Principal, body: CreateBody, idempotencyKey?: string): Promise<Sandbox>;
	/** `POST /sandboxes/{id}/fork`. */
	forkSandbox(
		principal: Principal,
		sandboxId: string,
		body: ForkBody,
		idempotencyKey?: string,
	): Promise<{ items: Sandbox[] }>;
}

/** A new sandbox's host's record, for its answer, from those read to place it: not read again. */
const hostsRead = ({ hosts }: Pick<CreatePlan, "hosts">) =>
	new Map(hosts.map((host) => [host.id, Promise.resolve<StoredHost | undefined>(host)]));

type BootEgress = Awaited<ReturnType<Egress["bootEgressFor"]>>;

export function createCreates(options: CreatesOptions): Creates {
	const { store, backend, now, claims, mounts, once, saying, insertWithinCapacity, sandboxView } = options;
	const { keepGoing, track } = options.work;
	const { mustGetSandbox, patchSandbox } = options.records;
	const { mayUse, sandboxFor, settledFrom } = options.access;
	const { adopt, deletedMeanwhile } = options.snapshotBytes;
	const { bindStickyDisks, stickySpecOf } = options.stickyDisks;
	const { bootEgressFor } = options.egress;
	const { provision, provisionedAgain } = options.environmentSetup;
	const { copyPorts } = options.guestCalls;
	const { boot } = options.boots;
	const { holdAccount } = options.fence;
	const { actorOf } = options.makers;
	const { planCreate, planFork } = createCreatePlans(options);

	// What a create and a fork share.

	/**
	 * What every new sandbox's record starts with: `starting`, under this gateway's lease (`booting`), kept until its boot
	 * ends, so one whose gateway stops, wherever it had got to, is settled by the sweep (`settleLostCreate`).
	 */
	const newRecord = (principal: Principal, accountId: string, name: string) => ({
		id: randomId("sbx"),
		accountId,
		name,
		subdomain: subdomainFor(name),
		state: "starting" as const,
		booting: { heartbeatAt: now() },
		createdBy: actorOf(principal),
		createdOwed: true as const,
		createdAt: now(),
		ownerUserId: principal.userId,
		runs: [],
		samples: [],
		ports: [],
	});

	/**
	 * Stores new sandboxes, all or none, within what the account may run (atomically, so racing creates can't exceed it),
	 * depending on the snapshot they are made from, and holds their account: undone and refused where the snapshot or the
	 * account went meanwhile, or that can't be told. Answers what forgets them again, which leaves any whose event has been
	 * said: someone who saw it changed it meanwhile (deleted it, say), so it stands, as they and its events have it.
	 */
	async function storeHeld(
		principal: Principal,
		accountId: string,
		sandboxes: readonly StoredSandbox[],
		from: StoredSnapshot | undefined,
	): Promise<() => Promise<void>> {
		const put = () => insertWithinCapacity(sandboxes, accountId);
		const forget = async () => {
			await store.withdrawSandboxes(sandboxes.map((sandbox) => sandbox.id));
		};
		if (from === undefined) await put();
		else if (!(await adopt(from.id, put, forget))) throw deletedMeanwhile();
		// It forgets them itself where it refuses, but not where it couldn't ask.
		await holdAccount(principal, accountId, forget).catch(async (error: unknown) => {
			await forget().catch(() => undefined);
			throw error;
		});
		return forget;
	}

	/**
	 * Says a new sandbox was created, once nothing can refuse it any more. Answers its record as that left it. One that
	 * couldn't be said is owed still (`createdOwed`), and goes with what its boot says: no reason to take back what stands.
	 */
	async function announce(sandbox: StoredSandbox): Promise<StoredSandbox> {
		const said = await store.sandboxes
			.update(
				sandbox.id,
				(current) => (current.createdOwed === undefined ? undefined : { ...current, createdOwed: undefined }),
				sandbox,
				saying(() => []),
			)
			.catch(() => undefined);
		return said ?? sandbox;
	}

	/**
	 * Takes environments deleted since a create or fork read them off the sandboxes it has just stored: the delete looked
	 * for its sandboxes before these were there. Looked up once, after the last was stored, as a call's forks have the
	 * same ones. Nothing was given its host yet, so only the records change.
	 */
	async function dropDeleted(sandboxes: readonly StoredSandbox[]): Promise<readonly StoredSandbox[]> {
		const ids = unique(sandboxes.flatMap(environmentIdsOf));
		if (ids.length === 0) return sandboxes;
		const existing = await store.existingEnvironmentIds(ids);
		const missing = new Set(ids.filter((id) => !existing.has(id)));
		if (missing.size === 0) return sandboxes;
		return inTurns(sandboxes, RECORDS_AT_ONCE, async (sandbox) => {
			const updated = await patchSandbox(sandbox.id, (current) => {
				let pending: Pick<StoredSandbox, "pendingProvision"> = current;
				for (const id of missing) pending = pendingWithout(pending, id);
				return {
					...current,
					...environmentFields(environmentIdsOf(current).filter((id) => !missing.has(id))),
					pendingProvision: pending.pendingProvision,
				};
			});
			return updated ?? sandbox;
		});
	}

	// Creates.

	function recordOf(principal: Principal, plan: CreatePlan): StoredSandbox {
		const { account, body, environments, from, isolateShape, machine, start, type } = plan;
		return {
			...newRecord(principal, account.id, body.name ?? generatedName()),
			type,
			size: machine?.size,
			...(machine?.shape === undefined ? {} : { shape: machine.shape }),
			// An isolate's memory is what it asked for (its host has no say); a microVM's is what its host gives it.
			...(isolateShape === undefined
				? {}
				: { shape: isolateShape, resources: { vcpus: 0, memoryMb: isolateShape.memoryMb, diskGb: 0 } }),
			image: plan.image,
			visibility: account.kind === "personal" ? "private" : (body.visibility ?? account.defaultVisibility),
			capabilities: type === "microvm" ? MICROVM_CAPABILITIES : ISOLATE_CAPABILITIES,
			labels: { ...body.labels },
			autoStopMinutes: body.autoStopMinutes === undefined ? DEFAULT_AUTO_STOP_MINUTES : body.autoStopMinutes,
			idleStopMinutes: body.idleStopMinutes ?? null,
			...(body.autoUpgrade === true ? { autoUpgrade: true } : {}),
			...(body.autoUpgradeFrom === undefined ? {} : { autoUpgradeFrom: body.autoUpgradeFrom }),
			...(body.onHostLost === "recreate" ? { onHostLost: "recreate" as const } : {}),
			source: from === undefined ? undefined : { snapshotId: from.id },
			env: plan.env,
			envLayers: plan.envLayers,
			// Its environments' set-up, done once it runs (and, if its boot fails, by its next start).
			...(environments.some((environment) => workFor(environment).length > 0)
				? { pendingProvision: environments.flatMap(workFor) }
				: {}),
			...environmentFields(environments.map((environment) => environment.id)),
			...(start === undefined
				? {}
				: {
						template: start.record,
						templateBoot: {
							...freshBoot(start.boot),
							// A custom image's holders, which a retry of the create keeps to.
							...(start.boot.rootfsKey === undefined ? {} : { holders: [...start.eligibleHosts] }),
						},
					}),
			grants: plan.grants,
			placeholders: plan.placeholders,
			egressRevision: plan.egressRevision,
			hostLabels: { ...body.hostLabels },
			...(plan.hostPin === undefined ? {} : { hostPin: plan.hostPin }),
			...pooled(plan.poolId),
			...(plan.mounts === undefined ? {} : { mounts: plan.mounts }),
			...(plan.stickyDisks === undefined ? {} : { stickyDisks: plan.stickyDisks }),
		};
	}

	/** Stores a planned create, or refuses it leaving nothing stored. Answers its record and the egress its boot is sent. */
	async function storeCreate(
		principal: Principal,
		plan: CreatePlan,
		sandbox: StoredSandbox,
	): Promise<{ readonly stored: StoredSandbox; readonly egress: BootEgress }> {
		const forget = await storeHeld(principal, sandbox.accountId, [sandbox], plan.from);
		const refused = async (error: unknown): Promise<never> => {
			await forget().catch(() => undefined);
			throw error;
		};
		const [kept = sandbox] = await dropDeleted([sandbox]).catch(refused);
		// Its mounts' sources, still there now it is stored (so a delete from now on counts it): one deleted meanwhile
		// refuses the create, which forgets the sandbox before anything else saw it.
		if (kept.mounts !== undefined && mounts !== undefined) await mounts.holdSources(kept).catch(refused);
		// Last of all that can refuse it, so a create refused never gives a disk its pool: its sticky disks with no pool
		// yet get its own. Of two in different pools at once, the one refused is forgotten too.
		if (kept.stickyDisks !== undefined && kept.poolId !== undefined) {
			await bindStickyDisks(kept.stickyDisks, kept.poolId).catch(refused);
		}
		// Its egress is read once it is stored: a change to its environment or the proxy settings from then on moves its
		// revision on (and its boot reconciles), which one read before couldn't promise.
		const [egress, stored] = await Promise.all([bootEgressFor(kept.accountId, kept), announce(kept)]);
		return { stored, egress };
	}

	function bootCreated(
		plan: CreatePlan,
		sandbox: StoredSandbox,
		egress: BootEgress,
	): Promise<StoredSandbox | undefined> {
		return track([sandbox.id], async () => {
			const booted = await boot(
				sandbox,
				// Its sticky disks read in the boot, so a disk deleted since (or a read that fails) ends it in `error`, said
				// so, rather than leave it `starting` for good.
				async () =>
					backend.create({
						sandboxId: sandbox.id,
						attempt: sandbox.lifecycle ?? 0,
						accountId: sandbox.accountId,
						type: sandbox.type,
						subdomain: sandbox.subdomain,
						size: sandbox.size,
						...(sandbox.shape === undefined ? {} : { shape: sandbox.shape }),
						image: sandbox.image,
						env: sandbox.env,
						eligibleHosts: plan.eligibleHosts,
						// Kept to its pool as the host admits it, from a snapshot too (its host's pool, as recorded).
						...pooled(sandbox.poolId),
						fromSnapshot: plan.from?.ref,
						...(plan.snapshotCopies === undefined ? {} : { snapshotCopies: plan.snapshotCopies }),
						...(plan.start === undefined ? {} : { template: plan.start.boot }),
						...egress.spec(),
						...(sandbox.mounts === undefined ? {} : { mounts: backendMounts(sandbox.mounts) }),
						...(await stickySpecOf(sandbox)),
					}),
				{ sent: { egressRevision: plan.egressRevision, ...egress.signing }, written: sandbox },
			);
			// Queued with the boot, so a call after the create (an exec, a stop) finds the files and repositories there.
			if (booted?.state === "running" && plan.environments.length > 0) {
				// As read when the call was authorised, not as they may be now.
				await provision(booted.id, plan.environments);
			}
			return booted;
		});
	}

	async function createSandbox(principal: Principal, body: CreateBody, idempotencyKey?: string): Promise<Sandbox> {
		const acting = await actingAccount(store, principal, body.account);
		requireScope(principal, "sandboxes:write", acting.role);
		return once(principal, "createSandbox", { body, idempotencyKey }, async () => {
			const plan = await planCreate(principal, acting, body);
			const sandbox = recordOf(principal, plan);
			const { stored, egress } = await storeCreate(principal, plan, sandbox);
			const work = claims.keep("booting", stored).over(() => bootCreated(plan, stored, egress));
			const placedOn = hostsRead(plan);
			if (body.wait !== true) {
				keepGoing(work, "create");
				// As written, with none of its environments that went meanwhile: it is starting.
				return sandboxView(stored, principal, placedOn);
			}
			// As the boot wrote it (`running` or `error`), unless something else moved it meanwhile, such as a delete.
			const booted = await work;
			return sandboxView(booted ?? (await mustGetSandbox(sandbox.id)), principal, placedOn);
		});
	}

	// Forks.

	function forkRecords(principal: Principal, plan: ForkPlan): StoredSandbox[] {
		const { account, body, count, machine, resources, snapshot, source, type } = plan;
		const sameType = type === source.type;
		// One for them all, as their egress is read once for them all.
		const egressRevision = now();
		return Array.from({ length: count }, (_, index): StoredSandbox => {
			// Fresh placeholders: the parent's may be on the copied disk, and they stand for nothing in the fork.
			const placeholders: { [name: string]: string } = {};
			const env: { [name: string]: string } = { ...source.env };
			for (const [variable, parent] of Object.entries(source.placeholders ?? {})) {
				const own = newPlaceholder();
				placeholders[variable] = own;
				if (env[variable] === parent) env[variable] = own;
			}
			const name =
				body.name === undefined
					? sandboxNameEnding(source.name, `-fork-${randomSlug(4)}`)
					: count === 1
						? body.name
						: sandboxNameEnding(body.name, `-${index + 1}`);
			return {
				...newRecord(principal, source.accountId, name),
				type,
				size: machine?.size,
				...(machine?.shape === undefined ? {} : { shape: { ...machine.shape } }),
				...(resources === undefined ? {} : { resources: { ...resources } }),
				// An isolate asks for its source's memory, where its source is one; from an isolate's snapshot of a sandbox
				// since upgraded, the memory that isolate had, as its snapshot recorded it.
				...(type === "isolate" && sameType && source.shape !== undefined ? { shape: { ...source.shape } } : {}),
				...(type === "isolate" && sameType && source.resources !== undefined ? { resources: source.resources } : {}),
				...(type === "isolate" && !sameType && snapshot?.resources !== undefined
					? {
							shape: { vcpus: 0, memoryMb: snapshot.resources.memoryMb },
							resources: { ...snapshot.resources },
						}
					: {}),
				// An isolate has no image: not the microVM's its source became.
				image: sameType ? source.image : undefined,
				visibility: account?.kind === "personal" ? "private" : (body.visibility ?? source.visibility),
				capabilities: sameType ? source.capabilities : ISOLATE_CAPABILITIES,
				labels: body.labels === undefined ? { ...source.labels } : { ...body.labels },
				autoStopMinutes: source.autoStopMinutes,
				idleStopMinutes: source.idleStopMinutes ?? null,
				source: { sandboxId: source.id, snapshotId: snapshot?.id },
				env,
				...environmentFields(environmentIdsOf(source)),
				...(source.envLayers === undefined ? {} : { envLayers: source.envLayers }),
				...(source.secretsFloor === undefined ? {} : { secretsFloor: source.secretsFloor }),
				...(source.signingFloor === undefined ? {} : { signingFloor: source.signingFloor }),
				...(source.pendingProvision === undefined ? {} : { pendingProvision: [...source.pendingProvision] }),
				grants: (source.grants ?? []).map(copyGrant),
				placeholders,
				egressRevision,
				hostLabels: { ...source.hostLabels },
				...(source.hostPin === undefined ? {} : { hostPin: source.hostPin }),
				...pooled(plan.poolId),
				// A fork keeps its source's mounts, put in place afresh on its own machine.
				...(source.mounts === undefined ? {} : { mounts: pendingMounts(source.mounts), mountsAt: undefined }),
			};
		});
	}

	/** Stores planned forks, or refuses them leaving none stored. Answers their records and the egress their boots are sent. */
	async function storeForks(
		principal: Principal,
		plan: ForkPlan,
		forks: readonly StoredSandbox[],
	): Promise<{ readonly stored: readonly StoredSandbox[]; readonly egress: BootEgress }> {
		const forget = await storeHeld(principal, plan.source.accountId, forks, plan.snapshot);
		// Each fork holds its own reference to the source's mounts' sources: checked once they are all stored, as a
		// create's are, so the source's delete (and the sources' deletes) can't leave one mounting what is gone.
		const first = forks[0];
		let kept: readonly StoredSandbox[];
		try {
			if (mounts !== undefined && first?.mounts !== undefined) await mounts.holdSources(first);
			kept = await dropDeleted(forks);
		} catch (error) {
			await forget().catch(() => undefined);
			throw error;
		}
		const stored = await inTurns(kept, RECORDS_AT_ONCE, announce);
		// The forks' egress is alike: their placeholders differ, but not the variables they stand for.
		const egress = await bootEgressFor(plan.source.accountId, stored[0] ?? plan.source);
		return { stored, egress };
	}

	/**
	 * Boots stored forks, queued behind the source too, so it isn't stopped while its live disk is copied: `atOnce` side by
	 * side, each asked of the backend by itself and its placement recorded as it lands, whatever becomes of the others.
	 */
	function bootForks(
		principal: Principal,
		role: MemberRole,
		{ atOnce, eligibleHosts, ref, source }: ForkPlan,
		forks: readonly StoredSandbox[],
		egress: BootEgress,
	): Promise<void> {
		// The source's exposed ports, as they are now: each fork gets them once it runs (`copyPorts`).
		// Only for a caller who may open them (`access`): a port is exposed as its caller, and stops working once they
		// may not (`stillAllowed`), so one copied for a key without the scope would be listed but refuse everyone. Such a
		// key still forks; its forks get no ports.
		const ports = mayUse(principal, "access", role) ? source.ports.map((port) => ({ ...port })) : [];
		const grantee = encodeGrantee(principal);
		const making = new Set<Promise<unknown>>();
		/**
		 * `make`, again each time it is refused for want of room while others are being made: a host holds more for a
		 * machine it is making than the machine then takes, so what doesn't fit beside them may after them.
		 */
		const inRoom = async <T>(make: () => Promise<T>): Promise<T> => {
			for (;;) {
				const made = make();
				making.add(made);
				try {
					return await made;
				} catch (error) {
					making.delete(made);
					if (!isKantelError(error, "exhausted") || making.size === 0) throw error;
					await Promise.race(making).catch(() => undefined);
				} finally {
					making.delete(made);
				}
			}
		};
		const bootFork = async (fork: StoredSandbox): Promise<void> => {
			const booted = await boot(
				fork,
				() =>
					inRoom(async () => {
						const [placement] = await backend.fork(
							{ sandboxId: source.id, ...(ref === undefined ? {} : { snapshot: ref }) },
							[
								{
									sandboxId: fork.id,
									attempt: fork.lifecycle ?? 0,
									accountId: fork.accountId,
									type: fork.type,
									subdomain: fork.subdomain,
									size: fork.size,
									...(fork.shape === undefined ? {} : { shape: fork.shape }),
									image: fork.image,
									env: fork.env,
									eligibleHosts,
									// Its pool, which its source's host (or its snapshot's) admits it only while in.
									...pooled(fork.poolId),
									...egress.spec(),
									...(fork.mounts === undefined ? {} : { mounts: backendMounts(fork.mounts) }),
								},
							],
						);
						if (placement === undefined) throw new KantelError("unavailable", "The fork was not placed");
						return placement;
					}),
				{ sent: { egressRevision: fork.egressRevision, ...egress.signing }, written: fork },
			);
			if (booted?.state !== "running") return;
			// An environment attached to its source while stopped: its files and repositories, which the copied disk
			// never had.
			if ((booted.pendingProvision?.length ?? 0) > 0) {
				const provisioning = await provisionedAgain(principal, role, booted, true).catch(
					loggedAs("environment set-up", booted.id),
				);
				if (provisioning !== undefined) await provision(booted.id, provisioning.environments);
			}
			// Best effort, as each port is: a failure here (its records' store down, say) leaves this fork running without
			// them.
			if (fork.capabilities.ports) await copyPorts(booted, ports, grantee).catch(loggedAs("copying ports", booted.id));
		};
		const leased = forks.map((fork) => ({ fork, lease: claims.keep("booting", fork) }));
		return track([source.id, ...forks.map((fork) => fork.id)], async () => {
			// Each to its end, whatever becomes of another.
			const ended = await inTurns(leased, atOnce, async ({ fork, lease }) =>
				Promise.allSettled([lease.over(() => bootFork(fork))]),
			);
			for (const [end] of ended) if (end.status === "rejected") throw end.reason;
		});
	}

	async function forkSandbox(
		principal: Principal,
		sandboxId: string,
		body: ForkBody,
		idempotencyKey?: string,
	): Promise<{ items: Sandbox[] }> {
		const { sandbox, role } = await sandboxFor(principal, sandboxId, "sandboxes:write");
		return once(principal, "forkSandbox", { params: { sandboxId }, body, idempotencyKey }, async () => {
			const plan = await planFork(principal, await settledFrom(principal, sandbox, "sandboxes:write"), body);
			const forks = forkRecords(principal, plan);
			const { stored, egress } = await storeForks(principal, plan, forks);
			const work = bootForks(principal, role, plan, stored, egress);
			if (body.wait === true) await work;
			else keepGoing(work, "fork");
			const hosts = hostsRead(plan);
			// As written while they start, without the environments that went meanwhile. Waited for, each is read once all have
			// booted: one may have been stopped or deleted while the others did.
			const items = await inTurns(stored, RECORDS_AT_ONCE, async (fork) =>
				sandboxView(body.wait === true ? await mustGetSandbox(fork.id) : fork, principal, hosts),
			);
			return { items };
		});
	}

	const handlers: Creates["handlers"] = {
		createSandbox: async (principal, { body, idempotencyKey }) => createSandbox(principal, body, idempotencyKey),

		forkSandbox: async (principal, { params, body, idempotencyKey }) =>
			forkSandbox(principal, params.sandboxId, body, idempotencyKey),
	};

	return { handlers, createSandbox, forkSandbox };
}
