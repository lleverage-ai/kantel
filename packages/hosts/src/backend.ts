/**
 * The compute API's `SandboxBackend` over the hosts that joined: each call is placed by the scheduler or relayed to the
 * sandbox's host over its WebSocket. The compute API keeps every record; this keeps only placements (the registry's).
 *
 * A snapshot's `ref` is `{hostId}/{snapshotId}`, or a saved snapshot's ID alone (`snapshot-refs.ts`). A sandbox made
 * from one goes on a host holding it with room (`SandboxSpec.snapshotCopies`), else on another eligible host that
 * fetches it first; a sandbox forked or upgraded from one goes on the host its ref names. A template snapshot's `ref`
 * is `{hostId}/{snapshotId}`, and a sandbox made from it goes on its host, or any other with a copy of it
 * (`SandboxTemplateBoot.snapshotHosts`), or boots the template fresh elsewhere when those are full. Desktops, browsers and SSH are reached through tunnel URLs
 * with tickets (`tunnel.ts`): the desktop's Selkies stream at a page on the gateway (`desktop.ts`), view-only enforced
 * there when the ticket says so, Chromium's DevTools WebSocket passed through for `connectOverCDP`, and sshd as raw TCP for an `ssh -o ProxyCommand=…`. Exposed ports
 * are offered when the gateway has a wildcard name for them (`ports.ts`), token-gated unless exposed `public`.
 *
 * Mounts go to a host with every create, start, resume, fork and recover, but only those its features say it can do
 * (`mountHandoff`); the others are answered `failed`. Large files stream over `sandbox.files.open` on a host that
 * reports `file-streams`; on one that doesn't, `not_supported` sends the compute service back to `readFile` and
 * `writeFile`.
 *
 * Its parts, each a subject's calls: `backend-settings.ts` (what a sandbox runs with), `backend-commands.ts`,
 * `backend-files.ts` and `backend-access.ts` (its use). They ask hosts through `backend-calls.ts`, and placements are
 * answered through `backend-placements.ts`.
 */
import {
	type BackendCapabilities,
	type BackendDiskUsage,
	type BackendHost,
	type BackendSize,
	type BootOptions,
	type BuiltTemplate,
	bootDroppedMemory,
	type CreateOutcome,
	createOutcomeUnknown,
	type Placement,
	type SandboxBackend,
	type SandboxSpec,
	type SandboxTemplateBoot,
	type SnapshotCopies,
	type SnapshotMadeOn,
	type StartOutcome,
	startOutcomeUnknown,
	type TakenSnapshot,
	type TemplateRuntime,
	type UpgradedPlacement,
} from "@kantel/compute";
import { isKantelError, KantelError, placementError } from "@kantel/contracts";
import { createBackendAccess } from "./backend-access.ts";
import { createBackendCalls, fromBase64, mayUse, pause } from "./backend-calls.ts";
import { createBackendCommands } from "./backend-commands.ts";
import { createBackendFiles, fileEntry, type HostFileEntry } from "./backend-files.ts";
import { createBackendPlacements } from "./backend-placements.ts";
import { createBackendSettings, mountsOf } from "./backend-settings.ts";
import { DISK_COPY_TIMEOUT_MS } from "./checked-calls.ts";
import { cpuFingerprint, isMapDigest, withoutAdmission } from "./facts.ts";
import { hostWasAway, kantelErrorFromHost, memoryDroppedOnHost, unanswered } from "./host-errors.ts";
import { mountHandoff } from "./mount-handoff.ts";
import type { CreateSandboxInput } from "./placing.ts";
import type { PortRouter } from "./ports.ts";
import {
	HOST_FEATURES,
	type HostDiskUsage,
	HostMethods,
	type HostSandbox,
	type HostSandboxMemory,
	type HostSnapshotKeep,
	type HostStickyCommitResult,
	type HostTemplateBoot,
	type SandboxTier,
	SNAPSHOT_VERSIONS,
} from "./protocol.ts";
import type { HostsService } from "./service.ts";
import { parseSnapshotRef, savedSnapshotId, snapshotRef } from "./snapshot-refs.ts";
import type { TunnelTickets } from "./tunnel.ts";

export { BROWSER_DISPLAY_RECORD, BROWSER_PORT, BROWSER_SURFACE_MARK, SSH_PORT } from "./backend-access.ts";
export {
	EXEC_WAIT_MS,
	FOREGROUND_RECONNECT_GRACE_MS,
	OLD_HOST_DETACHED,
	OLD_HOST_KILL,
	OLD_HOST_RECONNECT,
	SUSPENDED_COMMAND,
	SUSPENDED_COMMAND_LOST,
} from "./backend-commands.ts";
export { fileStreamEnd } from "./backend-files.ts";
export { capabilitiesOf } from "./backend-placements.ts";
export { hostEgress, hostMount } from "./backend-settings.ts";
export { BROWSER_STREAM_PORT, DESKTOP_PORT } from "./desktop.ts";

/** What a create whose answer was lost is failed with once its host reconnects without it (`settleCreate`). */
export const CREATE_LOST =
	"Its host's connection dropped before it answered the create, and on reconnecting the host didn't have it: start it to make it again";
/** What a create whose answer was lost is failed with when its host made it and it ended since (`settleCreate`). */
const CREATE_ENDED =
	"Its host's connection dropped before it answered the create, and the sandbox it made has ended since";
/** What a start whose gateway went quiet begins with when its host has it ended (`settleStart`). */
export const START_ENDED = "Its start was never seen through (its gateway went, or its host's answer was lost)";

/** How long a stop whose host is away waits for it to connect again before it fails (`whileHostAway`). */
export const STOP_RECONNECT_WAIT_MS = 120_000;
/** How many times a stop may reach its host (sent, and never answered) while the host comes and goes. */
const STOP_ATTEMPTS = 3;
/**
 * How long a stop that failed `unavailable`, with nothing saying its host was away, waits before asking whether the host
 * is connected: past a gateway cluster's heartbeat, so a replica's view of a host another one held is current.
 */
const HOST_SETTLE_MS = 3_000;
/** How long a stop waiting for its host waits between looks, and between sends. */
const HOST_RECONNECT_POLL_MS = 1_000;
/**
 * How long a create waits for the host it chose to fetch the snapshot it starts from: its disk's blocks over the pool's
 * mesh, and the root image it is over first where the host lacks it (a host images release, a template's root
 * filesystem from a peer).
 */
export const SNAPSHOT_FETCH_TIMEOUT_MS = 15 * 60_000;
/** How many hosts a create fetches its snapshot on at most, each one that had no room once it had it passed over. */
const SNAPSHOT_FETCH_TRIES = 3;
/** How often a create waiting for a snapshot's fetch reads whether its host has reported it. */
const SNAPSHOT_FETCH_POLL_MS = 1_000;

const SIZE_NAMES = new Set(["small", "default", "large", "xlarge"]);

export interface HostBackendOptions {
	readonly hosts: HostsService;
	/** Where clients reach the gateway, for tunnel URLs: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/** Issues tunnel tickets, kept where every gateway replica's upgrade handler checks them (`createTunnelTickets`). */
	readonly tickets: TunnelTickets;
	/**
	 * Signs the Kantel-Sandbox and Kantel-Account headers hosts add for an account whose proxy settings ask for
	 * attribution, so its upstream can trust them. Absent, they go unsigned.
	 */
	readonly attributionKey?: string;
	/** Serves exposed ports on the gateway's wildcard name; without it, microVMs expose none. */
	readonly ports?: PortRouter;
	readonly now?: () => number;
	/** Where it warns of what it works around (a host too old for a call); default `console.warn`. */
	readonly log?: (message: string) => void;
	/** How long a create waits for a snapshot's fetch (default `SNAPSHOT_FETCH_TIMEOUT_MS`). */
	readonly snapshotFetchTimeoutMs?: number;
}

interface HostSnapshot {
	readonly id: string;
	readonly sizeBytes: number;
	/** Whether it holds the sandbox's memory: a live save does, as does a save of a paused sandbox. */
	readonly memory?: boolean;
	/** The host images version its root file system is (image patching); absent when unknown. */
	readonly base?: string;
	/** What of `sizeBytes` is its own, and the files it shares, by holder (`HOST_FEATURES.snapshotSizes`, a keep). */
	readonly uniqueBytes?: number;
	readonly shared?: readonly { readonly snapshots: readonly string[]; readonly bytes: number }[] | null;
	/** What it was made on (`HostSnapshot.cpu` and `runtime` in protocol.ts), checked before it is kept (`madeOn`). */
	readonly cpu?: unknown;
	readonly runtime?: unknown;
}

/** A snapshot as the compute service keeps it: its ref on its host, its size and its base when the host said. */
/** A host's disk measure as the compute service takes it (`BackendDiskUsage`): its split by snapshot named by ref. */
function diskByRef(hostId: string, usage: HostDiskUsage): BackendDiskUsage {
	const { snapshotOwnBytes, snapshotShared, ...rest } = usage;
	if (snapshotOwnBytes === undefined) return { ...rest };
	return {
		...rest,
		snapshotOwnBytes: Object.fromEntries(
			Object.entries(snapshotOwnBytes).map(([id, bytes]) => [snapshotRef(hostId, id), bytes]),
		),
		snapshotShared: (snapshotShared ?? []).map((group) => ({
			refs: group.snapshots.map((id) => snapshotRef(hostId, id)),
			bytes: group.bytes,
		})),
	};
}

/** The longest runtime fingerprint kept from a host's answer. */
const MAX_RUNTIME_FINGERPRINT = 512;

/** What a host says a snapshot or template snapshot was made on, where it says it as kantel-host does. */
const madeOn = (made: { readonly cpu?: unknown; readonly runtime?: unknown }): SnapshotMadeOn => {
	const cpu = cpuFingerprint(made.cpu);
	const runtime = made.runtime;
	return {
		...(cpu === undefined ? {} : { cpu }),
		...(typeof runtime === "string" && runtime !== "" && runtime.length <= MAX_RUNTIME_FINGERPRINT ? { runtime } : {}),
	};
};

const takenOn = (hostId: string, snap: HostSnapshot): TakenSnapshot => ({
	ref: snapshotRef(hostId, snap.id),
	hostId,
	sizeBytes: snap.sizeBytes,
	...(snap.base === undefined || snap.base === "" ? {} : { base: snap.base }),
	...madeOn(snap),
	...(snap.memory === true ? { memory: true } : {}),
	...(typeof snap.uniqueBytes === "number"
		? {
				uniqueBytes: snap.uniqueBytes,
				shared: (snap.shared ?? []).map((group) => ({
					refs: group.snapshots.map((id) => snapshotRef(hostId, id)),
					bytes: group.bytes,
				})),
			}
		: {}),
});

const snapshotId = () =>
	`snap_${[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/**
 * A saved snapshot's ID on a host with `features`: one that syncs snapshots (`HOST_FEATURES.snapshotSync`) names it so
 * that its ref is the ID alone (`savedSnapshotId`), its holders the catalogue's; any other, as before, by its host.
 */
const savedIdOn = (features: readonly string[]): string =>
	features.includes(HOST_FEATURES.snapshotSync) ? savedSnapshotId() : snapshotId();

/** A ref's parts (`parseSnapshotRef`): its host absent for a saved snapshot's ID alone. `not_found` for any other. */
function parseRef(ref: string): { readonly hostId?: string; readonly snapshotId: string } {
	const parsed = parseSnapshotRef(ref);
	if (parsed === undefined) throw new KantelError("not_found", "No such snapshot");
	return parsed;
}

/**
 * A ref naming its host, for a call to that host (its files, its delete, a fork or upgrade from it): the compute plane
 * names a copy on a host so. `not_found` for a saved snapshot's ID alone.
 */
function onHostRef(ref: string): { readonly hostId: string; readonly snapshotId: string } {
	const { hostId, snapshotId } = parseRef(ref);
	if (hostId === undefined) throw new KantelError("not_found", "No such snapshot on a host");
	return { hostId, snapshotId };
}

/**
 * Whether a create from a snapshot restored its memory, as its host's timings say (kantel-host's create from a snapshot
 * times a `restore` of its memory, or a `boot` on its disk alone); undefined where they say neither.
 */
function restoredMemory(sandbox: HostSandbox): boolean | undefined {
	const timings = sandbox.timings;
	if (timings?.restore !== undefined) return true;
	if (timings?.boot !== undefined) return false;
	return undefined;
}

/** The ways to place among `hostIds`: all at once (the registry picks the one with most room), then each in turn. */
const inTurn = (hostIds: readonly string[]): (readonly string[])[] =>
	hostIds.length > 1 ? [hostIds, ...hostIds.map((hostId) => [hostId])] : [hostIds];

/** A template's base image as a host takes it: its name, and its digest unless there is none (the host's own image). */
function hostTemplateBase(baseImage: string, baseDigest: string): Pick<HostTemplateBoot, "baseImage" | "baseDigest"> {
	return {
		baseImage,
		...(baseDigest === "" ? {} : { baseDigest }),
	};
}

/**
 * A sandbox's template boot as the registry takes it, restoring `snapshotId` (on that host) when there is one, as the
 * create's size or shape.
 */
function hostTemplateBoot(
	template: SandboxTemplateBoot,
	snapshotId: string | undefined,
): NonNullable<CreateSandboxInput["template"]> {
	return {
		...hostTemplateBase(template.baseImage, template.baseDigest),
		...(template.setup === undefined ? {} : { setup: template.setup }),
		...(snapshotId === undefined ? {} : { snapshot: snapshotId }),
		// A custom image boots the root filesystem a build on the host made, which `rootfsKey` names.
		...(template.image === undefined ? {} : { image: { ...template.image } }),
		...(template.rootfsKey === undefined ? {} : { rootfsKey: template.rootfsKey }),
	};
}

export function createHostBackend(options: HostBackendOptions): SandboxBackend {
	const { hosts, publicUrl, tickets, attributionKey } = options;
	const now = options.now ?? Date.now;
	const ports = options.ports === undefined ? {} : { ports: options.ports };

	const calls = createBackendCalls({ hosts });
	const { call, featuresOf, tierOf } = calls;
	const settings = createBackendSettings({ ...(attributionKey === undefined ? {} : { attributionKey }), calls });
	const { egressOf } = settings;
	const { placed, reportedRunning } = createBackendPlacements({ hosts, ...ports });

	/**
	 * `attempt`, sent again while it fails because its host isn't there (#737): not connected, or its connection gone
	 * while the call waited (a reconnect, a restart for an update). Each send's own failure decides, never the hub's view
	 * of the host alone: away is what the hub holding the host said (`hostWasAway`, carried across replicas), or, for a
	 * failure that doesn't say (an unreachable peer replica), the host not connected once `HOST_SETTLE_MS` has passed. Any
	 * other failure is final: the host's own refusal, or a timeout with it connected. While away it is sent again every
	 * `HOST_RECONNECT_POLL_MS` the host looks connected, so a view that lags (a replica's of a host another holds) only
	 * costs a send that fails again, until `STOP_RECONNECT_WAIT_MS` has passed since the host was last reached; then it
	 * fails as before. A send the host may have taken (`unanswered`) counts against `STOP_ATTEMPTS`; one that never left
	 * doesn't. A host that carried out the stop it never answered (kantel-host runs a stop on past its connection) has the
	 * sandbox stopped, and answers the next with a snapshot of its disk (`HOST_FEATURES.guestHealth`).
	 */
	async function whileHostAway<T>(hostId: string, attempt: () => Promise<T>): Promise<T> {
		let reached = 0;
		let until: number | undefined;
		for (;;) {
			try {
				return await attempt();
			} catch (error) {
				if (!isKantelError(error) || error.code !== "unavailable") throw error;
				if (unanswered(error)) {
					reached += 1;
					until = undefined;
				}
				if (reached >= STOP_ATTEMPTS) throw error;
				if (!hostWasAway(error)) {
					await pause(HOST_SETTLE_MS, undefined);
					if (hosts.hub.connected(hostId)) throw error;
				}
				until ??= now() + STOP_RECONNECT_WAIT_MS;
				do {
					if (now() >= until) throw error;
					await pause(HOST_RECONNECT_POLL_MS, undefined);
				} while (!hosts.hub.connected(hostId));
			}
		}
	}

	/**
	 * Whether a stopped sandbox's host holds the memory image it was paused with, there to resume, as the host checks it
	 * (`sandbox.memory`, `HOST_FEATURES.sandboxMoveMemory`): `unknown` where the host can't check it.
	 */
	async function memoryHeld(sandboxId: string, hostId: string): Promise<"held" | "gone" | "unknown"> {
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.sandboxMoveMemory)) return "unknown";
		try {
			const told = await call<HostSandboxMemory>(sandboxId, HostMethods.sandboxMemory, { sandboxId });
			return told.memory ? "held" : "gone";
		} catch (error) {
			// One configured not to move memory refuses it: it can't check.
			if (isKantelError(error, "not_supported")) return "unknown";
			throw error;
		}
	}

	const warn = options.log ?? ((message: string) => console.warn(message));

	async function boot(
		sandboxId: string,
		method: "sandbox.start" | "sandbox.resume",
		how: BootOptions,
		reset = false,
	): Promise<Placement> {
		const { hostId, tier } = await tierOf(sandboxId);
		mayUse(hostId, how.eligibleHosts);
		// Its ports' exposures outlast its stop, so a request to one is told it is stopped (`PortRouter.fetch`). Those the
		// compute API still lists (`how.ports`) reach the new machine as they were, the same URL and token; the rest end as
		// it boots again, as a URL the API no longer lists, and can't hide, must not reach it.
		await options.ports?.forget(sandboxId, how.ports);
		const revision = how.egressRevision ?? how.egress?.revision;
		// Mounted again on the new machine, those its host can do; the host is read only when there are some.
		const wanted = mountsOf(how.mounts);
		const mounts = mountHandoff(wanted === undefined ? undefined : await featuresOf(hostId), wanted);
		// With a revision the host takes the boot's egress as stated, none being its default (a clear); an update read
		// before this boot, with an older revision, is refused after it.
		let sandbox: HostSandbox;
		try {
			sandbox = await call<HostSandbox>(sandboxId, method, {
				...egressOf(how.egress),
				...(tier !== "microvm"
					? {}
					: {
							...(how.gitSigning === undefined ? {} : { gitSigning: { ...how.gitSigning } }),
							...(how.clearGitSigning === true ? { clearGitSigning: true } : {}),
							...(how.signingVersion === undefined ? {} : { signingVersion: how.signingVersion }),
						}),
				...(revision === undefined ? {} : { revision }),
				// Only a cold boot rebases; a host without image patching ignores the fields. With `rebaseTo` the host refuses
				// to land anywhere else.
				...(method === "sandbox.start" && how.rebase === true
					? { rebase: true, ...(how.rebaseTo === undefined ? {} : { rebaseTo: how.rebaseTo }) }
					: {}),
				// A recovery: a machine the host has running is reset and booted cold from its disk
				// (`HOST_FEATURES.guestHealth`; a host without it ignores the field).
				...(reset ? { reset: true } : {}),
				...(mounts.send.length === 0 ? {} : { mounts: mounts.send }),
			});
		} catch (error) {
			// A start that failed after its host let go of the sandbox's memory, as a host with the feature says: its
			// commands end with it. A host without the feature never says, and its failed start kept the memory.
			if (
				method === "sandbox.start" &&
				isKantelError(error) &&
				memoryDroppedOnHost(error) &&
				(await featuresOf(hostId).catch((): readonly string[] => [])).includes(HOST_FEATURES.startMemoryDropped)
			) {
				throw bootDroppedMemory(error);
			}
			// Sent and never answered: its host may have booted it, or let its memory go, so it is settled from what the host
			// says (`settleStart`), never failed on a guess.
			if (isKantelError(error) && unanswered(error)) throw startOutcomeUnknown(error);
			throw error;
		}
		const statuses = mounts.status(sandbox);
		return placed(sandboxId, sandbox, hostId, statuses === undefined ? {} : { mounts: statuses });
	}

	/**
	 * Places and makes one sandbox. From a snapshot, on a host that holds it, or one that fetches it first
	 * (`createFromSnapshot`). A template snapshot is on its host and the others with a copy of it (`snapshotHosts`): the
	 * sandbox goes on one of them. It only speeds a create up, so when they have no room (`exhausted`), or would be much
	 * fuller than another eligible host (`bootsFreshInstead`), the template boots fresh on another eligible host instead
	 * (`bootedFresh`).
	 */
	async function createOne(spec: SandboxSpec): Promise<Placement> {
		const from = spec.fromSnapshot === undefined ? undefined : parseRef(spec.fromSnapshot);
		const templateFrom = spec.template?.snapshot === undefined ? undefined : onHostRef(spec.template.snapshot);
		const hostSnapshotIds =
			spec.template?.hostSnapshots === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(spec.template.hostSnapshots).map(([hostId, ref]) => [hostId, onHostRef(ref).snapshotId]),
					);
		// The hosts with a copy of the template's snapshot that restores there (its own host's, else the others'): the
		// registry places it on the one with the most room.
		const withSnapshot =
			templateFrom === undefined
				? []
				: (spec.template?.snapshotHosts ?? [templateFrom.hostId]).filter((hostId) =>
						spec.eligibleHosts.includes(hostId),
					);
		if (from === undefined && withSnapshot.length === 0 && templateFrom !== undefined) {
			mayUse(templateFrom.hostId, spec.eligibleHosts);
		}
		const mounts = mountsOf(spec.mounts);
		// The service sends the mounts the host it chooses can do, and answers each one's status.
		const input = (
			hostIds: readonly string[],
			templateSnapshot: string | undefined,
			freshHosts: readonly string[] = [],
		): CreateSandboxInput => {
			const resolvedSnapshot =
				templateSnapshot !== undefined && hostIds.length === 1 && hostSnapshotIds !== undefined
					? (hostSnapshotIds[hostIds[0] as string] ?? templateSnapshot)
					: templateSnapshot;
			return {
				sandboxId: spec.sandboxId,
				...(spec.attempt === undefined ? {} : { attempt: spec.attempt }),
				tier: spec.type,
				...(spec.type === "microvm" && spec.size !== undefined && spec.shape === undefined ? { size: spec.size } : {}),
				// A shape is placed as one: on a host with that named size (restored from its template snapshot), or as a
				// custom shape; a template's snapshot is restored only where it was built as that shape. A memory snapshot's
				// host makes it as the snapshot's own size wherever the shape is that machine's, whatever name it resolves to.
				...(spec.shape === undefined
					? {}
					: {
							shape: {
								vcpus: spec.shape.vcpus,
								memoryMiB: spec.shape.memoryMb,
								// A microVM's disk, where one was chosen or kept: else its host gives the shape's.
								...(spec.type === "microvm" && spec.shape.diskGb !== undefined ? { diskGiB: spec.shape.diskGb } : {}),
							},
						}),
				owner: spec.accountId,
				env: spec.env,
				hostIds,
				...(freshHosts.length === 0 ? {} : { freshHosts }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(from === undefined ? {} : { from: from.snapshotId }),
				...(spec.template === undefined ? {} : { template: hostTemplateBoot(spec.template, resolvedSnapshot) }),
				...(resolvedSnapshot !== undefined && hostSnapshotIds !== undefined
					? {
							templateSnapshots: hostSnapshotIds,
							...(spec.template?.hostSnapshotImages === undefined
								? {}
								: { templateSnapshotImages: spec.template.hostSnapshotImages }),
						}
					: {}),
				...egressOf(spec.egress),
				...(spec.type !== "microvm"
					? {}
					: {
							...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
							...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
						}),
				...(mounts === undefined ? {} : { mounts }),
				...(spec.stickyDisks === undefined || spec.stickyDisks.length === 0
					? {}
					: { stickyDisks: spec.stickyDisks.map((disk) => ({ ...disk })) }),
				...(spec.replacesLost === undefined ? {} : { replacesLost: { hostId: spec.replacesLost.hostId } }),
			};
		};
		const create = (
			hostIds: readonly string[],
			templateSnapshot: string | undefined,
			freshHosts: readonly string[] = [],
		) => hosts.sandboxes.create(input(hostIds, templateSnapshot, freshHosts));
		if (from !== undefined) return createFromSnapshot(spec, from, (hostIds) => input(hostIds, undefined));
		if (templateFrom !== undefined) {
			const elsewhere = spec.eligibleHosts.filter((hostId) => !withSnapshot.includes(hostId));
			// All the hosts with it at once (the registry picks the one with most room), the others booting it fresh instead
			// should those be much fuller. Then, should the one it picked refuse for want of room itself (another replica's
			// work), each host with it in turn, restoring there: a refused fresh boot still leaves the restores to try.
			const tries = withSnapshot.length > 1 ? withSnapshot.map((hostId) => [hostId]) : [withSnapshot];
			let refused: unknown;
			for (const [index, hostIds] of [withSnapshot, ...tries].entries()) {
				try {
					const { sandbox, hostId, ...known } = await create(
						hostIds,
						templateFrom.snapshotId,
						index === 0 ? elsewhere : [],
					);
					const placement = await placed(spec.sandboxId, sandbox, hostId, known);
					// On a host without the snapshot, or its host couldn't restore it (gone, broken, made for another machine):
					// booted fresh, running the template's setup.
					if (sandbox.source === "boot" || !withSnapshot.includes(hostId)) {
						return { ...placement, bootedFresh: true };
					}
					const restoredSnapshotId = hostSnapshotIds?.[hostId];
					const restoredImage = spec.template?.hostSnapshotImages?.[hostId];
					return restoredSnapshotId !== undefined && restoredSnapshotId !== templateFrom.snapshotId
						? {
								...placement,
								templateSnapshotId: restoredSnapshotId,
								...(restoredImage === undefined ? {} : { templateImage: restoredImage }),
							}
						: placement;
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					refused = error;
				}
			}
			if (elsewhere.length === 0) throw refused;
			const { sandbox, hostId, ...known } = await create(elsewhere, undefined);
			return { ...(await placed(spec.sandboxId, sandbox, hostId, known)), bootedFresh: true };
		}
		const { sandbox, hostId, ...known } = await create(spec.eligibleHosts, undefined);
		return placed(spec.sandboxId, sandbox, hostId, known);
	}

	/**
	 * Places and makes a sandbox from a snapshot (docs/design/disk-store.md, "Phase 3 notes"): on a host holding it with
	 * room (`SandboxSpec.snapshotCopies`, else the host its ref names), those whose copy restores its memory first, each
	 * group all at once (the registry picks the one with most room) and then each in turn, should the one it picked refuse
	 * for want of room itself. With none, and the snapshot one that may be fetched, on another eligible host with room
	 * that fetches it first (`fetchSnapshot`), which its startup reports as `fetchMs`. A copy without the snapshot's memory
	 * boots on its disk, which its startup says (`restoredMemory`).
	 */
	async function createFromSnapshot(
		spec: SandboxSpec,
		from: { readonly hostId?: string; readonly snapshotId: string },
		input: (hostIds: readonly string[]) => CreateSandboxInput,
	): Promise<Placement> {
		const copies: SnapshotCopies | undefined =
			spec.snapshotCopies ??
			(from.hostId === undefined
				? undefined
				: { holders: [{ hostId: from.hostId, memory: false }], memory: false, fetch: false });
		if (copies === undefined || (copies.holders.length === 0 && !copies.fetch)) {
			throw placementError("unavailable", "host_unavailable", "No host holds the snapshot's disk now");
		}
		const holders = copies.holders.filter((holder) => spec.eligibleHosts.includes(holder.hostId));
		const restoring = holders.filter((holder) => holder.memory).map((holder) => holder.hostId);
		const diskOnly = holders.filter((holder) => !holder.memory).map((holder) => holder.hostId);
		const made = async (hostIds: readonly string[], fetchMs?: number): Promise<Placement> => {
			const { sandbox, hostId, ...known } = await hosts.sandboxes.create(input(hostIds));
			const placement = await placed(spec.sandboxId, sandbox, hostId, known);
			if (placement.startup === undefined) return placement;
			return {
				...placement,
				startup: {
					...placement.startup,
					...(fetchMs === undefined ? {} : { fetchMs }),
					// Only a snapshot with memory says: as its host's timings say it started (a restore of the memory, or a boot
					// on the disk), else as its copy there was, one with its memory restoring it.
					...(copies.memory ? { restoredMemory: restoredMemory(sandbox) ?? restoring.includes(hostId) } : {}),
				},
			};
		};
		let refused: unknown;
		for (const group of [restoring, diskOnly]) {
			if (group.length === 0) continue;
			for (const hostIds of inTurn(group)) {
				try {
					return await made(hostIds);
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					refused = error;
				}
			}
		}
		// Only a saved snapshot's ID alone is fetched: an older ref's host-local ID may name another snapshot elsewhere.
		const fetchers =
			copies.fetch && from.hostId === undefined
				? await fetchersAmong(spec.eligibleHosts, holders, copies.architectures)
				: [];
		if (fetchers.length === 0) {
			if (refused !== undefined) throw refused;
			const named = copies.holders.map((holder) => holder.hostId).join(", ");
			throw placementError(
				"unavailable",
				"host_unavailable",
				copies.holders.length === 1
					? `The host its disk is on (${named}) can't take it now`
					: `None of the hosts its disk is on (${named}) can take it now`,
			);
		}
		// The one the registry would place it on now, which fetches it; placed there once it has it. One whose fetch fails,
		// or that has no room by then (another create took it while it fetched), is passed over for the next, up to
		// `SNAPSHOT_FETCH_TRIES`; the last one's fetch failing fails the create with its host's error.
		const started = now();
		let left = fetchers;
		for (let tries = 1; ; tries++) {
			const hostId = await hosts.sandboxes.choose(input(left));
			left = left.filter((each) => each !== hostId);
			const last = tries >= SNAPSHOT_FETCH_TRIES || left.length === 0;
			const failed = await fetchSnapshot(hostId, from.snapshotId);
			if (failed !== undefined) {
				if (last) {
					throw new KantelError(
						"unavailable",
						`The host ${hostId} couldn't fetch the snapshot's disk (${failed}): try again, or start it on a host that holds it`,
					);
				}
				warn(`hosts: ${hostId} couldn't fetch snapshot ${from.snapshotId} (${failed}); fetching it on another host`);
				continue;
			}
			try {
				return await made([hostId], now() - started);
			} catch (error) {
				if (!isKantelError(error, "exhausted") || last) throw error;
			}
		}
	}

	/**
	 * The hosts among `eligible` that may fetch a snapshot for a create: those that don't hold it (`holders`), fetch
	 * saved snapshots from their peers (`HOST_FEATURES.snapshotSync`), and are of an architecture a holder serves
	 * (`architectures`, where said).
	 */
	async function fetchersAmong(
		eligible: readonly string[],
		holders: readonly { readonly hostId: string }[],
		architectures: SnapshotCopies["architectures"],
	): Promise<string[]> {
		const others = eligible.filter((hostId) => !holders.some((holder) => holder.hostId === hostId));
		if (others.length === 0) return [];
		const fetching = new Set(
			(await hosts.list({ allocations: false }))
				.filter(
					(host) =>
						host.features.includes(HOST_FEATURES.diskSync) &&
						host.features.includes(HOST_FEATURES.snapshotSync) &&
						(architectures === undefined || (host.arch !== undefined && architectures.includes(host.arch))),
				)
				.map((host) => host.id),
		);
		return others.filter((hostId) => fetching.has(hostId));
	}

	/**
	 * Has `hostId` fetch a saved snapshot's disk from the hosts in its pool that hold it (`disk.fetch`, which the host
	 * answers once it has started, asking `disk.locate` where it is), and waits until the host reports holding it
	 * (`HostCapacity.holdings`, each heartbeat), for `SNAPSHOT_FETCH_TIMEOUT_MS` at most. Answers the host's error instead
	 * once a report received after the host answered lists the fetch as `failed` (`HostCapacity.fetches`): one received
	 * before, however late it was kept, is of an earlier fetch, which this one goes on from. A host that doesn't report
	 * its fetches is waited for until the timeout. Its memory follows on its own where the host restores it; a create
	 * before then boots on the disk.
	 */
	async function fetchSnapshot(hostId: string, snapshotId: string): Promise<string | undefined> {
		const version = SNAPSHOT_VERSIONS.disk;
		const answered = await hosts
			.diskFetch(hostId, { kind: "snapshot", objectId: snapshotId, version })
			.catch((error: unknown) => {
				throw kantelErrorFromHost(error);
			});
		const timeout = options.snapshotFetchTimeoutMs ?? SNAPSHOT_FETCH_TIMEOUT_MS;
		const until = now() + timeout;
		for (;;) {
			const state = await hosts.objectFetch(hostId, "snapshot", snapshotId, version);
			if (state.held) return undefined;
			if (state.fetch?.state === "failed" && state.at !== undefined && state.at > answered) {
				return state.fetch.error ?? "its fetch failed";
			}
			if (now() >= until) {
				throw new KantelError(
					"unavailable",
					`The host ${hostId} didn't fetch the snapshot's disk within ${Math.round(timeout / 60_000)} minutes: try again, or start it on a host that holds it`,
				);
			}
			await pause(SNAPSHOT_FETCH_POLL_MS, undefined);
		}
	}

	return {
		async capabilities(): Promise<BackendCapabilities> {
			// What the hosts are, not what they hold: no placements are read.
			const views = (await hosts.list({ allocations: false })).filter((host) => host.state !== "revoked");
			const types = new Set<SandboxTier>();
			const sizes = new Map<string, BackendSize>();
			const backendHosts: BackendHost[] = [];
			for (const host of views) {
				for (const tier of host.tiers) types.add(tier);
				const own: BackendSize[] = [];
				for (const size of host.sizes ?? []) {
					if (!SIZE_NAMES.has(size.name)) continue;
					const named = {
						name: size.name as BackendSize["name"],
						vcpus: size.vcpus,
						memoryMb: size.memoryMiB,
						diskGb: size.diskGiB,
					};
					own.push(named);
					if (!sizes.has(size.name)) sizes.set(size.name, named);
				}
				backendHosts.push({
					id: host.id,
					name: host.name,
					...(host.version === undefined ? {} : { version: host.version }),
					...(host.latestVersion === undefined ? {} : { latestVersion: host.latestVersion }),
					...(host.updateAvailable === true ? { updateAvailable: true } : {}),
					...(host.updateFailed === undefined ? {} : { updateFailed: { ...host.updateFailed } }),
					...(host.os === undefined ? {} : { os: host.os }),
					...(host.arch === undefined ? {} : { arch: host.arch }),
					tiers: [...host.tiers],
					kvm: host.kvm,
					nestedVirtualisation: host.nestedVirtualisation,
					features: [...host.features],
					...(host.isolate === undefined
						? {}
						: {
								isolate: {
									javascript: host.isolate.javascript,
									python: host.isolate.python,
									memoryEnforced: host.isolate.memoryEnforced,
								},
							}),
					...(host.cpuFingerprint === undefined ? {} : { cpuFingerprint: host.cpuFingerprint }),
					...(host.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: [...host.runtimeFingerprints] }),
					...(host.vmsConfined === undefined ? {} : { vmsConfined: host.vmsConfined }),
					capacity: { ...host.capacity },
					...(host.freeDiskGb === undefined ? {} : { freeDiskGb: host.freeDiskGb }),
					...(host.diskUsage === undefined ? {} : { diskUsage: diskByRef(host.id, host.diskUsage) }),
					// What it admits against is the scheduler's (`freeMemoryOn`), not the API's.
					...(host.memory === undefined ? {} : { memory: withoutAdmission(host.memory) }),
					...(host.mesh === undefined
						? {}
						: { mesh: { address: host.mesh.address, peers: host.mesh.peers.map((peer) => ({ ...peer })) } }),
					sizes: own,
					...(host.disk === undefined ? {} : { disk: { minGb: host.disk.minGiB, maxGb: host.disk.maxGiB } }),
					labels: { ...host.labels },
					connected: host.state === "online" || host.state === "draining",
					...(host.lastSeenAt === undefined ? {} : { lastSeenAt: host.lastSeenAt }),
					...(host.drainedAt === undefined ? {} : { drainedAt: host.drainedAt }),
					...(host.accountId === undefined ? {} : { accountId: host.accountId }),
					...(host.poolId === undefined ? {} : { poolId: host.poolId }),
					...(host.meshAddress === undefined ? {} : { meshAddress: host.meshAddress }),
				});
			}
			return { types: [...types], sizes: [...sizes.values()], hosts: backendHosts };
		},
		fenceHost(hostId, sandboxIds, seenAt) {
			return hosts.sandboxes.fence(hostId, sandboxIds, seenAt);
		},
		hostSandboxes(hostId) {
			return hosts.sandboxes.placedOnHost(hostId);
		},
		async fencedOn(sandboxId) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// A late copy of a deleted sandbox, fenced only to be deleted (`orphan`), is no loss's fence.
			if (placement?.fenced === undefined || placement.orphan === true) return undefined;
			return {
				sandboxId,
				hostId: placement.hostId,
				...(placement.attempt === undefined ? {} : { attempt: placement.attempt }),
			};
		},
		async createAdmitted(sandboxId, attempt) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			return placement !== undefined && placement.attempt === attempt && placement.fenced === undefined;
		},
		async hostConnected(hostId) {
			if (hosts.hub.connected(hostId)) return true;
			// Not connected, or not one of these hosts at all (a routed backend's other side): only a host there is to read
			// says which.
			return (await hosts.get(hostId).then(
				() => true,
				() => false,
			))
				? false
				: undefined;
		},
		hostReached: (hostId) => hosts.hub.reached(hostId),
		async create(spec) {
			try {
				return await createOne(spec);
			} catch (error) {
				// Sent and never answered: its host may have made it, so it is settled from what the host says (`settleCreate`).
				throw isKantelError(error) && unanswered(error) ? createOutcomeUnknown(error) : error;
			}
		},
		async settleCreate(sandboxId, attempt): Promise<CreateOutcome> {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// Word on this attempt only: its placement, admitted for it, once its host has said. Not placed yet, another
			// attempt's (a previous one, lost or ended), one that names none (from before attempts were kept), or one whose
			// host hasn't said: nothing to go by.
			if (placement === undefined || placement.attempt !== attempt || placement.state === "starting") {
				return { state: "pending" };
			}
			// Lost with its host (`fenceHost`): the loss settles it, never a retry or a fail here.
			if (placement.fenced !== undefined) return { state: "pending" };
			const reportedAt = placement.updatedAt;
			// Its host's hello didn't name it: never made there, or gone with its create.
			if (placement.state === "lost") return { state: "lost", reason: CREATE_LOST, reportedAt };
			// Made there: as the host has it now.
			const sandbox = await call<HostSandbox>(sandboxId, HostMethods.get);
			const templateOutcome =
				placement.templateBootedFresh === true ||
				(placement.templateSnapshotId !== undefined && sandbox.source === "boot")
					? { bootedFresh: true as const }
					: placement.templateSnapshotId !== undefined
						? {
								templateSnapshotId: placement.templateSnapshotId,
								...(placement.templateImage === undefined ? {} : { templateImage: placement.templateImage }),
							}
						: {};
			if (sandbox.state !== "running") {
				// Made, and ended since: kept there as the host has it, for a start to boot again.
				const error =
					typeof sandbox.error === "string" && sandbox.error !== "" ? `: ${sandbox.error.slice(0, 1000)}` : "";
				return {
					state: "ended",
					placement: { ...(await placed(sandboxId, sandbox, placement.hostId, { placement })), ...templateOutcome },
					reason: `${CREATE_ENDED} (${String(sandbox.state)}${error}): start it to boot it again`,
					reportedAt,
				};
			}
			const settled = await reportedRunning(sandboxId, sandbox, placement);
			return { state: "running", placement: { ...settled, ...templateOutcome }, reportedAt };
		},
		async settleStart(sandboxId): Promise<StartOutcome> {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// No host has it: nothing runs it, and nothing holds its memory.
			if (placement === undefined) {
				return { state: "ended", hostState: "error", memory: "gone", reason: `${START_ENDED}, and no host has it` };
			}
			// As its host has it now. A host still booting it answers once it is done (kantel-host holds the sandbox for the
			// whole boot); one away, or not answering, is asked again by a later sweep.
			let sandbox: HostSandbox;
			try {
				sandbox = await call<HostSandbox>(sandboxId, HostMethods.get);
			} catch (error) {
				if (!isKantelError(error, "not_found")) throw error;
				return {
					state: "ended",
					hostState: "error",
					memory: "gone",
					reason: `${START_ENDED}, and its host has it no more`,
				};
			}
			if (sandbox.state === "running") {
				return { state: "running", placement: await reportedRunning(sandboxId, sandbox, placement) };
			}
			if (sandbox.state !== "stopped" && sandbox.state !== "error" && sandbox.state !== "deleted") {
				return { state: "pending" };
			}
			const error =
				typeof sandbox.error === "string" && sandbox.error !== "" ? `: ${sandbox.error.slice(0, 1000)}` : "";
			const stopped = sandbox.state === "stopped";
			return {
				state: "ended",
				hostState: stopped ? "stopped" : "error",
				// A boot that let its memory go, or a machine that exited, cleared its flag (`HostSandbox.memory`). One still set
				// is only the record's word: its memory image may be gone since (a reboot empties the spool it is in).
				memory: sandbox.memory !== true ? "gone" : stopped ? await memoryHeld(sandboxId, placement.hostId) : "unknown",
				reason: `${START_ENDED}, and its host has it ${String(sandbox.state)}${error}`,
			};
		},
		start: (sandboxId, how) => boot(sandboxId, "sandbox.start", how),
		async prepareRebase(sandboxId, { eligibleHosts, rebaseTo }) {
			const { hostId } = await tierOf(sandboxId);
			mayUse(hostId, eligibleHosts);
			// A host's sandbox is on host images: without a version to land on (the index unread, or naming no stable host
			// release) a rebase would land on whatever the host has, so it's refused before the sandbox stops.
			if (rebaseTo === undefined) {
				throw new KantelError(
					"unavailable",
					"Kantel's base image index names no stable host images now, so there's no latest base to restart on: try again later",
				);
			}
			// Asked now rather than read from the hello's facts, which an update since has left behind, and for this sandbox:
			// its tier's images, which a host config naming its root filesystem by path can hold back.
			const images = await hosts.hub
				.call<{ version?: string; state?: string }>(hostId, HostMethods.hostImages, { sandboxId })
				.catch((error: unknown) => {
					const mapped = kantelErrorFromHost(error);
					throw isKantelError(mapped, "not_supported")
						? new KantelError(
								"not_supported",
								`The host its disk is on (${hostId}) doesn't patch its images: turn on imagePatching in its config, or update kantel-host`,
							)
						: mapped;
				});
			const have = images.version ?? "";
			if (have !== rebaseTo) {
				throw new KantelError(
					"unavailable",
					`The host its disk is on (${hostId}) has images ${have === "" ? "that aren't versioned" : have}, not ${rebaseTo}, yet: try again once it has taken the update`,
				);
			}
			// Unknown when the host doesn't say: its start then refuses a machine still running on other images.
			return images.state === undefined ? {} : { running: images.state === "running" };
		},
		resume: (sandboxId, how) => boot(sandboxId, "sandbox.resume", how),
		// Recovering clears the sandbox's recorded ports (the compute API), so their exposures end with them, as with every
		// boot (`boot`).
		recover: (sandboxId, how) => boot(sandboxId, "sandbox.start", how, true),
		async stop(sandboxId, { keepMemory, waitForHost }): Promise<TakenSnapshot> {
			const { tier, hostId } = await tierOf(sandboxId);
			if (keepMemory && tier !== "microvm") throw new KantelError("not_supported", "An isolate can't pause");
			// A stopped sandbox's ports stay exposed while it is stopped, so a request to one is told so and why (its idle
			// stop, say) rather than that nothing is there; nothing reaches a stopped machine. They end when it boots again.
			// As long as a disk copy: a stop's automatic snapshot copies the whole disk. Given up on at 120 s, the stop
			// failed here while the host went on and stopped it.
			const send = () =>
				call<HostSnapshot>(
					sandboxId,
					"sandbox.stop",
					{ snapshotId: snapshotId(), memory: keepMemory },
					undefined,
					DISK_COPY_TIMEOUT_MS,
				);
			const snap = await (waitForHost === true ? whileHostAway(hostId, send) : send());
			// Whether it kept the memory, said either way: a host that couldn't pause the machine stopped it cold.
			return { ...takenOn(hostId, snap), memory: snap.memory === true };
		},
		async fork(source, targets: readonly SandboxSpec[]): Promise<Placement[]> {
			const out: Placement[] = [];
			if (source.snapshot !== undefined) {
				for (const target of targets) out.push(await createOne({ ...target, fromSnapshot: source.snapshot }));
				return out;
			}
			// A live fork pauses the source for its snapshot only; forks stay on the source's host.
			const { hostId: sourceHost, tier: sourceTier } = await tierOf(source.sandboxId);
			for (const target of targets) mayUse(sourceHost, target.eligibleHosts);
			for (const target of targets) {
				const mounts = mountsOf(target.mounts);
				const microvmFork = sourceTier === "microvm" && target.type === "microvm";
				const { sandbox, hostId, ...known } = await hosts.sandboxes.fork(source.sandboxId, {
					newId: target.sandboxId,
					...egressOf(target.egress),
					...(!microvmFork
						? {}
						: {
								...(target.gitSigning === undefined ? {} : { gitSigning: { ...target.gitSigning } }),
								...(target.clearGitSigning === true ? { clearGitSigning: true } : {}),
								...(target.signingVersion === undefined ? {} : { signingVersion: target.signingVersion }),
							}),
					// Its own placeholders, not its source's: the host gives the guest this environment.
					env: target.env,
					...(mounts === undefined ? {} : { mounts }),
					// Admitted on its source's host only while that host is in the fork's pool.
					...(target.poolId === undefined ? {} : { poolId: target.poolId }),
				});
				out.push(await placed(target.sandboxId, sandbox, hostId, known));
			}
			return out;
		},
		// On its own host where it can (the files never leave it), else on another the files are moved to.
		async upgrade(sandboxId, spec, operationId): Promise<UpgradedPlacement> {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "isolate") throw new KantelError("conflict", "The sandbox is a microVM already");
			// From a snapshot, on its host only, as a create from it.
			const from = spec.intoSnapshot === undefined ? undefined : onHostRef(spec.intoSnapshot);
			if (from !== undefined) mayUse(from.hostId, spec.eligibleHosts);
			const { sandbox, hostId, path, files, bytes, ...known } = await hosts.sandboxes.upgrade(sandboxId, {
				...(spec.size !== undefined && spec.shape === undefined ? { size: spec.size } : {}),
				...(spec.shape === undefined
					? {}
					: {
							shape: {
								vcpus: spec.shape.vcpus,
								memoryMiB: spec.shape.memoryMb,
								...(spec.shape.diskGb === undefined ? {} : { diskGiB: spec.shape.diskGb }),
							},
						}),
				owner: spec.accountId,
				env: spec.env,
				hostIds: from === undefined ? spec.eligibleHosts : [from.hostId],
				...(from === undefined ? {} : { from: from.snapshotId }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...egressOf(spec.egress),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
				...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
				operationId,
			});
			return { ...(await placed(sandboxId, sandbox, hostId, known)), path, files, bytes };
		},
		async settleUpgrade(sandboxId, operationId) {
			const outcome = await hosts.sandboxes.settleUpgrade(sandboxId, operationId);
			if (outcome.state === "failed") return outcome;
			const { sandbox, hostId, path, files, bytes, ...known } = outcome.upgraded;
			return { state: "done", placement: { ...(await placed(sandboxId, sandbox, hostId, known)), path, files, bytes } };
		},
		// Started on its new host as a boot starts it there: its egress, its revision, the mounts that host takes.
		async move(sandboxId, spec, operationId): Promise<Placement> {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("conflict", "Only a microVM moves to another host");
			// Its ports' exposures end as it boots again, as at any boot: a running sandbox's once it is stopped, as it
			// serves them until then.
			if (spec.running !== true) await options.ports?.forget(sandboxId);
			const revision = spec.egressRevision ?? spec.egress?.revision;
			const wanted = mountsOf(spec.mounts);
			const { sandbox, hostId, ...known } = await hosts.sandboxes.move(sandboxId, {
				operationId,
				owner: spec.accountId,
				hostIds: spec.eligibleHosts,
				...(spec.to === undefined ? {} : { to: spec.to }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(spec.onStarting === undefined ? {} : { onStarting: spec.onStarting }),
				...(spec.running === true
					? {
							running: true,
							onStopping: async (target: string) => {
								await spec.onStopping?.(target);
								await options.ports?.forget(sandboxId);
							},
						}
					: {}),
				...(spec.onFinalCopy === undefined ? {} : { onFinalCopy: spec.onFinalCopy }),
				...(spec.keepMemory === true ? { keepMemory: true } : {}),
				...(spec.onPlanned === undefined ? {} : { onPlanned: spec.onPlanned }),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
				start: (features) => {
					const mounts = mountHandoff(wanted === undefined ? undefined : features, wanted);
					return {
						params: {
							...egressOf(spec.egress),
							...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
							...(spec.clearGitSigning === true ? { clearGitSigning: true } : {}),
							...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
							...(revision === undefined ? {} : { revision }),
							...(mounts.send.length === 0 ? {} : { mounts: mounts.send }),
						},
						mounts: (started) => mounts.status(started),
					};
				},
			});
			return placed(sandboxId, sandbox, hostId, known);
		},
		async planMove(sandboxId, spec) {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("conflict", "Only a microVM moves to another host");
			return hosts.sandboxes.planMove(sandboxId, {
				owner: spec.accountId,
				hostIds: spec.eligibleHosts,
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(spec.running === true ? { running: true } : {}),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
			});
		},
		async settleMove(sandboxId, operationId) {
			const outcome = await hosts.sandboxes.settleMove(sandboxId, operationId);
			if (outcome.state === "failed") return outcome;
			const { sandbox, hostId, ...known } = outcome.moved;
			return { state: "done", placement: await placed(sandboxId, sandbox, hostId, known) };
		},
		async destroy(sandboxId, destroyOptions) {
			await options.ports?.forget(sandboxId);
			try {
				await hosts.sandboxes.delete(
					sandboxId,
					destroyOptions?.hostId === undefined ? undefined : { hostId: destroyOptions.hostId },
				);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			}
		},
		async placedOn(sandboxId) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// A lost one is an earlier attempt its host said it doesn't have: not where it is placed now.
			if (placement === undefined || placement.state === "deleted" || placement.state === "lost") return undefined;
			// A move starting it on its target (its files there, its rollback not begun): it boots there, so that host
			// fetches its mounts' sources, though it is placed on its source until it runs.
			const move = placement.move;
			if (move?.phase === "start" && move.rollingBack !== true && move.settling === undefined) return move.target;
			return placement.hostId;
		},
		async takeSnapshot(sandboxId, options): Promise<TakenSnapshot> {
			const { hostId } = await tierOf(sandboxId);
			const id = savedIdOn(await featuresOf(hostId));
			// As long as a fork: a live save writes the machine's memory and copies its whole disk. Given up on sooner, it
			// went on and saved a snapshot no one knew the ID of. The disk only unless memory is asked for: a host from before
			// `memory` keeps memory either way, and says so.
			const snap = await call<HostSnapshot>(
				sandboxId,
				"snapshot.save",
				{ snapshotId: id, ...(options?.memory === true ? { memory: true } : {}) },
				undefined,
				DISK_COPY_TIMEOUT_MS,
			);
			return takenOn(hostId, snap);
		},
		// A saved snapshot of a stopped sandbox, or of a history entry: the host links the automatic snapshot's files into
		// one of its own, which its pruning and the sandbox's delete leave. Asked of a host that says it keeps them; one from
		// before it could (hosts are updated apart from the control plane) is answered `undefined`, so the save shares the
		// automatic snapshot's ref as it did before, and the host may still prune it.
		async keepSnapshot(ref): Promise<TakenSnapshot | undefined> {
			const { hostId, snapshotId: from } = onHostRef(ref);
			const features = await featuresOf(hostId);
			if (!features.includes(HOST_FEATURES.snapshotKeep)) {
				warn(
					`hosts: ${hostId} can't keep snapshot ${from} as a copy of its own (no ${HOST_FEATURES.snapshotKeep}): the saved snapshot shares it, and goes when the host prunes it; update kantel-host`,
				);
				return undefined;
			}
			const params: HostSnapshotKeep = { snapshotId: savedIdOn(features), from };
			// The host's errors as Kantel's (a pruned source is `not_found`, a host away `unavailable`), an unanswered call
			// still marked as one: the host may have made the snapshot.
			const snap = await hosts.hub
				.call<HostSnapshot>(hostId, HostMethods.snapshotKeep, params)
				.catch((error: unknown) => {
					throw kantelErrorFromHost(error);
				});
			// The host's own word on memory: an older automatic snapshot may have lost its own to pruning.
			return { ...takenOn(hostId, snap), memory: snap.memory === true };
		},
		// Each snapshot's full size on the host now, as the refresh reads it; a host that doesn't measure them, none.
		async snapshotSizes(hostId) {
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.snapshotSizes)) return undefined;
			const listed = await hosts.hub
				.call<{ snapshots?: readonly { id?: unknown; sizeBytes?: unknown }[] | null }>(
					hostId,
					HostMethods.snapshotList,
					{ sandboxId: "" },
				)
				.catch((error: unknown) => {
					throw kantelErrorFromHost(error);
				});
			const sizes = new Map<string, number>();
			for (const snap of listed.snapshots ?? []) {
				const { id, sizeBytes } = snap;
				if (typeof id !== "string" || typeof sizeBytes !== "number") continue;
				if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) continue;
				sizes.set(snapshotRef(hostId, id), sizeBytes);
			}
			return sizes;
		},
		async listSnapshotFiles(ref, path) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			const { entries } = await hosts.hub.call<{ entries: HostFileEntry[] | null }>(hostId, "snapshot.tree", {
				snapshotId: id,
				path,
			});
			return (entries ?? []).map(fileEntry);
		},
		async readSnapshotFile(ref, path) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			const { data } = await hosts.hub.call<{ data: string }>(hostId, "snapshot.read", { snapshotId: id, path });
			return fromBase64(data);
		},
		async deleteSnapshot(ref) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			await hosts.hub.call(hostId, "snapshot.delete", { snapshotId: id });
		},
		async templateRuntimes(): Promise<TemplateRuntime[]> {
			return (await hosts.templates.runtimes()).map((runtime) => ({
				hostId: runtime.hostId,
				kernel: runtime.guestKernel ?? "unknown",
				firecracker: runtime.firecracker ?? "unknown",
				...(runtime.customImages === true ? { customImages: true } : {}),
			}));
		},
		async buildTemplate(spec): Promise<BuiltTemplate> {
			const built = await hosts.templates.build(spec.hostId, {
				snapshotId: spec.snapshotId,
				...hostTemplateBase(spec.baseImage, spec.baseDigest),
				...(spec.setup === undefined ? {} : { setup: spec.setup }),
				...(spec.image === undefined ? {} : { image: { ...spec.image } }),
				...(spec.copy === undefined ? {} : { copy: { ...spec.copy } }),
				env: { ...spec.env },
				vcpus: spec.shape.vcpus,
				memoryMiB: spec.shape.memoryMb,
				keyHash: spec.keyHash,
				owner: spec.accountId,
				...egressOf(spec.egress),
			});
			return {
				ref: `${spec.hostId}/${built.ref}`,
				hostId: spec.hostId,
				...(built.imageDigest === undefined ? {} : { imageDigest: built.imageDigest }),
				sizeBytes: built.sizeBytes,
				...(built.rootfsKey === undefined || spec.image === undefined ? {} : { rootfsKey: built.rootfsKey }),
				...madeOn(built),
			};
		},
		async deleteTemplateSnapshot(bytes) {
			// A host names a template snapshot's bytes by its ID, which its ref is too.
			const { hostId, snapshotId: id } =
				bytes.ref === undefined ? { hostId: bytes.hostId, snapshotId: bytes.snapshotId } : onHostRef(bytes.ref);
			await hosts.templates.delete(hostId, id);
		},
		async commitStickyDisk(sandboxId, diskId, version) {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.stickyDisks)) {
				throw new KantelError("not_supported", "This sandbox's host has no sticky disks; upgrade kantel-host");
			}
			const result = await hosts.sandboxes.call<HostStickyCommitResult>(sandboxId, HostMethods.stickyCommit, {
				diskId,
				version,
			});
			return {
				hostId,
				sizeBytes: Number.isSafeInteger(result.sizeBytes) ? result.sizeBytes : 0,
				allocatedBytes: Number.isSafeInteger(result.allocatedBytes) ? result.allocatedBytes : 0,
				...(isMapDigest(result.mapDigest) ? { mapDigest: result.mapDigest } : {}),
			};
		},
		async deleteStickyDisk(diskId) {
			const left: string[] = [];
			const holding = (await hosts.list({ allocations: false })).filter(
				(host) => host.state !== "revoked" && host.features.includes(HOST_FEATURES.stickyDisks),
			);
			await Promise.all(
				holding.map(async (host) => {
					// Away: it keeps its copy until it deletes it itself (it keeps two), or is asked again once it is back.
					if (host.state === "unreachable") return void left.push(host.id);
					try {
						await hosts.stickyDelete(host.id, diskId);
					} catch (error) {
						left.push(host.id);
						warn(`[hosts] sticky disk ${diskId} not deleted from ${host.id}: ${String(error)}`);
					}
				}),
			);
			return left;
		},
		async stickyHoldings() {
			return (await hosts.stickyReports()).map((report) => ({
				hostId: report.hostId,
				reportedAt: report.at,
				...(report.stickyDisks === undefined
					? {}
					: {
							disks: report.stickyDisks.map((holding) => {
								const mapDigests = Object.fromEntries(
									holding.versions.flatMap((held) =>
										held.mapDigest === undefined ? [] : [[held.version, held.mapDigest] as const],
									),
								);
								return {
									diskId: holding.diskId,
									versions: holding.versions.map((held) => held.version),
									...(Object.keys(mapDigests).length === 0 ? {} : { mapDigests }),
								};
							}),
						}),
			}));
		},
		async revokeHost(hostId) {
			await hosts.revoke(hostId).catch((error: unknown) => {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			});
		},
		async updateHostAgent(hostId) {
			return hosts.updateAgent(hostId);
		},
		async fetchDisk(hostId, fetch) {
			const features = await featuresOf(hostId);
			if (!features.includes(HOST_FEATURES.diskSync)) {
				throw new KantelError(
					"not_supported",
					"This host doesn't fetch disk versions from its peers; upgrade kantel-host, and turn on sync in its pool",
				);
			}
			if (fetch.kind === "snapshot" && !features.includes(HOST_FEATURES.snapshotSync)) {
				throw new KantelError("not_supported", "This host doesn't fetch snapshots from its peers; upgrade kantel-host");
			}
			await hosts.diskFetch(hostId, {
				kind: fetch.kind,
				objectId: fetch.objectId,
				version: fetch.version,
				...(fetch.mapDigest === undefined ? {} : { mapDigest: fetch.mapDigest }),
				holders: fetch.holders,
				...(fetch.grant === undefined ? {} : { grant: fetch.grant }),
			});
		},
		async checkHostUpdates() {
			return hosts.checkForUpdates();
		},
		async hostHolds(hostId) {
			return hosts.holds(hostId);
		},
		async updatePool(poolId) {
			await hosts.poolChanged(poolId);
		},
		async grantKeysChanged() {
			await hosts.grantKeysChanged();
		},
		async updateHost(hostId, change) {
			await hosts.update(hostId, change).catch((error: unknown) => {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			});
		},
		...settings.methods,
		...createBackendCommands({ calls }),
		...createBackendFiles({ hosts, now, calls }),
		...createBackendAccess({ hosts, now, publicUrl, tickets, ...ports, calls }),
	};
}
