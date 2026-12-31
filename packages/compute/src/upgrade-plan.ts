/**
 * What an isolate's upgrade comes to, before anything of it is stored or sent: the machine it becomes, the snapshot that
 * starts from and the hosts it may go on, with every refusal on the way. It is given nothing to change a sandbox with:
 * `upgrades.ts` begins, sends and settles what is planned here. (Reading the hosts brings their own records up to date,
 * as always.)
 */
import type { computeSchema, DeepReadonly } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import type { BackendCapabilities, SandboxBackend } from "./backend.ts";
import type { Boots } from "./boots.ts";
import type { HostRegistry } from "./host-registry.ts";
import { type AskedMachine, copiedOn, restoreAsked, type SandboxMachine } from "./machine.ts";
import { diskAskedAlone, refuseSizeAndShape, requireMachine, requireSizeOffered, shapeFor } from "./shapes.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { hostRef, refHost } from "./snapshot-refs.ts";
import type { Snapshots } from "./snapshots.ts";
import type { StoredSandbox, StoredSnapshot } from "./store.ts";

/** What an upgrade is refused with where no backend upgrades isolates. */
export const UPGRADE_UNSUPPORTED =
	"This deployment's hosts don't upgrade isolates to microVMs; make a microVM and copy the files across";

/** What an upgrade into a snapshot whose pool can't be told is told to do instead (`poolOfSnapshot`). */
export const UPGRADE_IN_POOL = "upgrade into a snapshot saved in the sandbox's pool";

export type UpgradeBody = DeepReadonly<computeSchema.UpgradeSandboxBody>;

export interface UpgradePlan {
	/** The isolate, as the plan read it: the upgrade begins only while it is still that. */
	readonly isolate: StoredSandbox;
	/** The backend's upgrade, which some have none of. */
	readonly upgrade: NonNullable<SandboxBackend["upgrade"]>;
	readonly machine: SandboxMachine;
	readonly image: string | undefined;
	readonly eligibleHosts: readonly string[];
	/** The microVM's snapshot to start from, and its ref on its host. */
	readonly from: StoredSnapshot | undefined;
	readonly intoSnapshot: string | undefined;
	/** A stopped isolate's files, for a backend that keeps them in its stop's snapshot (the stub); a host keeps them. */
	readonly fromSnapshot: string | undefined;
}

/** What begins an upgrade, beside its plan: its operation, and what the isolate is priced at and sent as it begins. */
export interface UpgradeBegun {
	readonly operationId: string;
	readonly at: number;
	readonly isolateRate: number;
	readonly egressRevision: number;
}

/** An isolate's record (`latest`) as its upgrade begins: `starting`, with what puts it back where that doesn't happen. */
export function upgradingRecord(
	latest: StoredSandbox,
	{ machine, image, from }: Pick<UpgradePlan, "machine" | "image" | "from">,
	{ operationId, at, isolateRate, egressRevision }: UpgradeBegun,
): StoredSandbox {
	return {
		...latest,
		state: "starting",
		lifecycle: (latest.lifecycle ?? 0) + 1,
		// Its egress is read afresh for the microVM: an update read before it is older, and loses.
		egressRevision,
		// Its time as an isolate ends now, and every run it had is priced as an isolate's, so none is billed at the
		// microVM's rate once it is one.
		runs: latest.runs.map((run) => ({ ...run, to: run.to ?? at, ratePerHour: run.ratePerHour ?? isolateRate })),
		upgrading: {
			operationId,
			at,
			heartbeatAt: at,
			from: latest.state === "stopped" ? "stopped" : "running",
			before: {
				runs: latest.runs,
				...(latest.stopsAt === undefined ? {} : { stopsAt: latest.stopsAt }),
				...(latest.startedAt === undefined ? {} : { startedAt: latest.startedAt }),
				...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
				...(latest.lastActiveAt === undefined ? {} : { lastActiveAt: latest.lastActiveAt }),
				// Whether the isolate's host had its egress as it was (an update not yet delivered, it hadn't).
				egressInSync:
					latest.egressRevision === undefined ||
					(latest.egressApplied ?? Number.NEGATIVE_INFINITY) >= latest.egressRevision,
			},
			...(machine.size === undefined ? {} : { size: machine.size }),
			...(machine.shape === undefined ? {} : { shape: machine.shape }),
			...(image === undefined ? {} : { image }),
			...(from === undefined ? {} : { snapshotId: from.id }),
			egressRevision,
			...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
		},
	};
}

export interface UpgradePlansOptions {
	readonly backend: Pick<SandboxBackend, "capabilities" | "upgrade">;
	readonly hosts: Pick<
		HostRegistry,
		"ensureHosts" | "keptPool" | "mayKnowHost" | "mayShare" | "poolOfSandbox" | "requireHosts"
	>;
	readonly snapshots: Pick<Snapshots, "poolOfSnapshot" | "requireMicrovmSnapshot" | "snapshotFrom">;
	readonly snapshotBytes: Pick<SnapshotBytes, "holdsMemory">;
	readonly boots: Pick<Boots, "latestRef">;
}

export interface UpgradePlans {
	planUpgrade(principal: Principal, isolate: StoredSandbox, body: UpgradeBody): Promise<UpgradePlan>;
}

export function createUpgradePlans(options: UpgradePlansOptions): UpgradePlans {
	const { backend } = options;
	const { ensureHosts, keptPool, mayKnowHost, mayShare, poolOfSandbox, requireHosts } = options.hosts;
	const { poolOfSnapshot, requireMicrovmSnapshot, snapshotFrom } = options.snapshots;
	const { holdsMemory } = options.snapshotBytes;
	const { latestRef } = options.boots;

	/** The microVM's snapshot to start from, as a create from it takes one, with what is asked beside it. */
	async function originOf(
		principal: Principal,
		isolate: StoredSandbox,
		body: UpgradeBody,
	): Promise<StoredSnapshot | undefined> {
		const from = body.from === undefined ? undefined : await snapshotFrom(principal, isolate.accountId, body.from);
		if (from !== undefined) requireMicrovmSnapshot(from);
		refuseSizeAndShape(body);
		if (from !== undefined && body.resources?.diskGb !== undefined) {
			throw new KantelError("invalid", "A sandbox made from a snapshot keeps the snapshot's disk; leave out diskGb");
		}
		return from;
	}

	/**
	 * The hosts its microVM may go on, as a create of one would choose: its labels, pin and pool kept. From a snapshot, as
	 * a create from it: its host draining too, where only that host holds it (`holder`). Refused now, the isolate
	 * untouched, where that host isn't one the sandbox may use.
	 */
	async function hostsOf(
		principal: Principal,
		isolate: StoredSandbox,
		from: StoredSnapshot | undefined,
		holder: string | undefined,
		known: ReturnType<HostRegistry["ensureHosts"]>,
	): Promise<readonly string[]> {
		const { accountId } = isolate;
		const pool = await poolOfSandbox(isolate);
		const hosts = requireHosts(await known, {
			accountId,
			type: "microvm",
			labels: isolate.hostLabels,
			affine: from !== undefined,
			shared: await mayShare(principal),
			pin: isolate.hostPin,
			pool,
		});
		// From a snapshot, in the pool the sandbox is kept to, as a create naming that pool takes one (`poolOfSnapshot`).
		if (from !== undefined) await poolOfSnapshot(from, await known, keptPool(pool, UPGRADE_IN_POOL));
		if (holder !== undefined && !hosts.includes(holder)) {
			const named = (await known).find((host) => host.id === holder);
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The snapshot is on a host this sandbox can't use now (${named !== undefined && mayKnowHost(principal, named, accountId) ? named.name : "not one you can name"}): it is offline, or outside the sandbox's host labels or pin`,
			);
		}
		return hosts;
	}

	/** Its machine as a create decides it: from a snapshot that holds memory, which it restores, that machine. */
	async function machineOf(
		body: UpgradeBody,
		from: StoredSnapshot | undefined,
		holder: string | undefined,
		eligibleHosts: readonly string[],
		{ hosts, sizes }: BackendCapabilities,
	): Promise<SandboxMachine> {
		const eligible = hosts.filter((host) => eligibleHosts.includes(host.id));
		const diskGb = diskAskedAlone("microvm", body.resources);
		const asked = diskGb === undefined ? body.resources : undefined;
		const shape = shapeFor("microvm", asked, eligible, sizes, from === undefined);
		const wanted: AskedMachine = {
			...(body.size === undefined ? {} : { size: body.size }),
			...(shape === undefined ? {} : { shape }),
			...(diskGb === undefined ? {} : { diskGb }),
		};
		const checked = { from, wanted, hosts: eligible, deploymentSizes: sizes };
		if (from === undefined) return requireMachine({ ...checked, source: undefined, asked: wanted });
		const on = copiedOn(
			hosts.find((host) => host.id === holder),
			sizes,
		);
		return requireMachine({
			...checked,
			source: { copies: from, on },
			asked: restoreAsked({ ...from, memory: await holdsMemory(from) }, wanted),
		});
	}

	async function planUpgrade(principal: Principal, isolate: StoredSandbox, body: UpgradeBody): Promise<UpgradePlan> {
		if (isolate.state !== "running" && isolate.state !== "stopped") {
			throw new KantelError(
				"conflict",
				`The sandbox is ${isolate.state}: an isolate is upgraded while it is running or stopped`,
			);
		}
		const { upgrade } = backend;
		if (upgrade === undefined) throw new KantelError("not_supported", UPGRADE_UNSUPPORTED);
		const from = await originOf(principal, isolate, body);
		const read = backend.capabilities();
		const known = ensureHosts(read);
		known.catch(() => undefined);
		const capabilities = await read;
		if (!capabilities.types.includes("microvm")) {
			throw placementError("unavailable", "no_host_for_type", "No host runs microvm sandboxes");
		}
		requireSizeOffered(body, from, capabilities.sizes);
		const intoSnapshot = from === undefined ? undefined : hostRef(from);
		const holder = intoSnapshot === undefined ? undefined : refHost(intoSnapshot);
		const eligibleHosts = await hostsOf(principal, isolate, from, holder, known);
		const machine = await machineOf(body, from, holder, eligibleHosts, capabilities);
		return {
			isolate,
			upgrade,
			machine,
			image: body.image ?? capabilities.defaultImage,
			eligibleHosts,
			from,
			intoSnapshot,
			fromSnapshot: isolate.state === "stopped" ? await latestRef(isolate) : undefined,
		};
	}

	return { planUpgrade };
}
