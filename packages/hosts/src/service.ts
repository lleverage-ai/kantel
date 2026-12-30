/**
 * The host registry and the compute plane's dispatch: join tokens, registration, the hosts' connections (through the
 * hub), the operator's view and changes, and sandboxes placed on hosts and reached through them.
 *
 * The public sandbox API (docs/site/src/content/docs/api/reference/sandboxes.md) is built over `sandboxes` here; this
 * package doesn't decide who may use which sandbox, only where it runs and how it is reached.
 */
import { type Clock, isKantelError, KantelError, systemClock } from "@kantel/contracts";
import { createCheckedCalls, TEMPLATE_BUILD_TIMEOUT_MS } from "./checked-calls.ts";
import type { HostCluster } from "./cluster.ts";
import type { HostBundle, HostComputeLink } from "./compute-link.ts";
import {
	cpuFingerprintText,
	parseHostCapacity,
	parseHostFacts,
	parseHostUsage,
	storedCapacity,
	storedFacts,
	withoutAdmission,
} from "./facts.ts";
import { createHeartbeats } from "./heartbeats.ts";
import { createHoldings, type Holdings } from "./holdings.ts";
import { createReliableHub, type HostCallOptions, type ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost, unanswered } from "./host-errors.ts";
import { createHostRoom } from "./host-room.ts";
import { createHostSnapshots } from "./host-snapshots.ts";
import {
	type CallOptions,
	createHostHub,
	DEFAULT_CALL_TIMEOUT_MS,
	type FileOpenParams,
	type HostLinkClose,
	type OpenedFile,
	type PortSink,
	type PortStream,
} from "./hub.ts";
import { hashSecret, secret, shortId } from "./ids.ts";
import { createLeftCopies, type LeftCopies } from "./left-copies.ts";
import { runsMesh } from "./mesh.ts";
import { createMoves, type Moves, moveLiveVersion } from "./moves.ts";
import { asReported, createPlacementRecords, LIVE } from "./placement-records.ts";
import { createPlacing, type Placing } from "./placing.ts";
import {
	HOST_CLOSE_REVOKED,
	HOST_FEATURES,
	type HostDiskLimits,
	type HostDiskUsage,
	type HostFacts,
	type HostHello,
	type HostIsolateRuntime,
	type HostMemoryReport,
	type HostMeshHealth,
	HostMethods,
	type HostSandbox,
	type HostSize,
	type HostUpdateFailure,
	SANDBOX_MEMORY_KIND,
	type SandboxTier,
} from "./protocol.ts";
import {
	DEFAULT_HOST_UPDATE_URL,
	type HostReleases,
	needsUpdate,
	plainVersion,
	type ReleaseCheck,
} from "./releases.ts";
import { sizeOn } from "./scheduler.ts";
import { type HostRecord, type HostStore, isLeftover, type PlacementRecord } from "./store.ts";
import { createTemplateBuilds, type TemplateBuilds } from "./template-builds.ts";
import { createUpgrades, type Upgrades } from "./upgrades.ts";
import { createWelcomes, type Welcomes } from "./welcomes.ts";

export const JOIN_TOKEN_PREFIX = "kth_";
export const HOST_CREDENTIAL_PREFIX = "khc_";

/** A host as the operator sees it (the API contract's `Host`). */
export interface HostView {
	readonly id: string;
	readonly name: string;
	readonly state: "online" | "unreachable" | "draining" | "revoked";
	readonly version?: string;
	/** The version hosts should run: the operator's (`desiredVersion`), else Kantel's latest release, once read. */
	readonly latestVersion?: string;
	/** It runs an older version than `latestVersion` (any other, when the operator set it), so it can be updated. */
	readonly updateAvailable?: boolean;
	/** How its last update failed (`HostUpdateFailure`), as it last said. */
	readonly updateFailed?: HostUpdateFailure;
	readonly os?: string;
	readonly arch?: "x86_64" | "aarch64";
	readonly tiers: readonly SandboxTier[];
	/** The microVM sizes it offers. */
	readonly sizes: readonly HostSize[];
	/** The disk it gives a microVM off its sizes, where it says. */
	readonly disk?: HostDiskLimits;
	readonly kvm: boolean;
	readonly nestedVirtualisation: boolean;
	/** What it does beyond protocol 1 as first released (`HOST_FEATURES`). */
	readonly features: readonly string[];
	/** What its isolate runtime can do, as it last said (its hello's facts); absent until it has said. */
	readonly isolate?: HostIsolateRuntime;
	/** Its CPU fingerprint as text (`cpuFingerprintText`), from its facts; absent until it has said. */
	readonly cpuFingerprint?: string;
	/** Its microVM runtime fingerprints (`HostRuntime.runtime`), from its facts; absent until it has said. */
	readonly runtimeFingerprints?: readonly string[];
	readonly capacity: { readonly vcpus: number; readonly memoryMb: number; readonly diskGb: number };
	/**
	 * The disk it had free when it last reported (its hello or a heartbeat), what placement admits a create against;
	 * `capacity.diskGb` is the same, else what it had free when it started. Absent until it has reported.
	 */
	readonly freeDiskGb?: number;
	/** What takes the space on its disk, from its latest heartbeat that measured it (`HostDiskUsage`). */
	readonly diskUsage?: HostDiskUsage;
	/** Its memory, from its latest report. */
	readonly memory?: Omit<HostMemoryReport, "admission">;
	/**
	 * How it reaches its mesh peers, from its latest report, while it is connected: a report from before it dropped
	 * says nothing about now. Absent from a host without a mesh (its pool's sync off, or an older host agent).
	 */
	readonly mesh?: HostMeshHealth;
	readonly allocated: {
		readonly sandboxes: number;
		readonly vcpus: number;
		readonly memoryMb: number;
		readonly diskGb: number;
	};
	readonly labels: { readonly [key: string]: string };
	/** The account whose own host it is, which alone may use it; absent for a shared host. */
	readonly accountId?: string;
	/** The pool it is in (`HostRecord.poolId`); absent until the compute plane has said. */
	readonly poolId?: string;
	/**
	 * Its address in its pool's mesh (`HostRecord.mesh`): only for a host that runs the mesh, given in the pool it is in
	 * now. Whether the pool has sync on, so the address is up, is the compute plane's to say.
	 */
	readonly meshAddress?: string;
	readonly joinedAt: number;
	readonly lastSeenAt?: number;
	readonly drainedAt?: number;
}

export interface JoinTokenView {
	readonly id: string;
	/** Shown once. */
	readonly token: string;
	readonly command: string;
	readonly expiresAt: number;
}

/** How often a host still making a sandbox its hello named is asked what came of it (`followStarting`). */
const STARTING_POLL_MS = 1_000;
/** Join tokens kept elsewhere, such as by the compute API, which mints them (`createHostJoinToken`). */
export interface ExternalJoinTokens {
	/**
	 * Whether an account still takes hosts. Asked once a host joined with an account's token is stored: one whose account
	 * closed meanwhile (its person deleted their account) is revoked before its credential is handed back.
	 */
	accountOpen?(accountId: string): Promise<boolean>;
	/**
	 * Spends the token with this SHA-256 hex once: its name and labels, the account an account's join token joins the
	 * host to, and the pool; or undefined if unknown, used or expired.
	 */
	spendJoinToken(
		hash: string,
		hostId: string,
		now: number,
	): Promise<
		| {
				readonly id: string;
				readonly name?: string;
				readonly labels: { readonly [key: string]: string };
				readonly accountId?: string;
				readonly poolId?: string;
		  }
		| undefined
	>;
}

export interface HostsServiceOptions {
	readonly store: HostStore;
	readonly clock?: Clock;
	/** Where hosts reach this deployment, for the join command: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/**
	 * The join command, with `{url}` and `{token}`. Default: the host installer from Kantel's latest GitHub Release,
	 * `curl -fsSL https://github.com/lleverage-ai/kantel/releases/latest/download/install.sh | sudo sh -s -- --url {url} --token {token}`.
	 */
	readonly joinCommand?: string;
	/**
	 * The version hosts should run, and where they get it (`{version}`, `{os}`, `{arch}`; default
	 * `DEFAULT_HOST_UPDATE_URL`). With `desiredVersion`, every connected host is told to move to it.
	 */
	readonly desiredVersion?: string;
	readonly updateUrl?: string;
	/**
	 * Kantel's latest release, without `desiredVersion`: hosts older than it are said to be out of date
	 * (`HostView.updateAvailable`), and `updateAgent` moves one to it. Nothing moves a host on its own.
	 */
	readonly releases?: HostReleases;
	readonly heartbeatSeconds?: number;
	/**
	 * How long a host's connection may carry nothing before it is closed and the host taken as disconnected (default three
	 * heartbeats, `HostHubOptions.heartbeatDeadlineMs`).
	 */
	readonly heartbeatDeadlineMs?: number;
	readonly callTimeoutMs?: number;
	/**
	 * How long calls wait for a host whose link has just dropped (`host-calls.ts`; default `HOST_RETURN_WAIT_MS`). 0
	 * waits for nothing, and asks nothing again.
	 */
	readonly reconnectWaitMs?: number;
	/** How long an upgrade's call to its isolate's host waits for its answer (default `DISK_COPY_TIMEOUT_MS`). */
	readonly upgradeTimeoutMs?: number;
	/** How long a move's call whose host's connection went waits for it to connect again (default `MOVE_RECONNECT_WAIT_MS`). */
	readonly moveReconnectWaitMs?: number;
	/** What an upgrade moves between hosts at most (default `UPGRADE_MOVE_LIMITS`). */
	readonly upgradeMoveLimits?: { readonly files: number; readonly bytes: number };
	readonly log?: (message: string) => void;
	/** Called when a host RPC settles, with its duration in ms and method name, for per-request host wait attribution. */
	readonly onHostCall?: (durationMs: number, method: string) => void;
	/** Called once each time a host WebSocket link closes (`HostHubOptions.onLinkClose`). */
	readonly onLinkClose?: (event: HostLinkClose) => void;
	/** When the hosting process or Durable Object started, for link-close `uptimeMs` (`HostHubOptions.startedAt`). */
	readonly startedAt?: number;
	/**
	 * With several gateway replicas: records the hosts connected here, and sends calls for hosts connected to another
	 * replica there (`cluster.ts`).
	 */
	readonly cluster?: HostCluster;
}

export interface HostsService
	extends Pick<Holdings, "stickyDelete" | "stickyReports" | "diskFetch" | "objectFetch">,
		Pick<Welcomes, "grantKeysChanged" | "poolChanged"> {
	readonly hub: ReliableHub;
	/** Registration spends join tokens from here from now on, not the registry's own. */
	useJoinTokens(tokens: ExternalJoinTokens): void;
	/**
	 * Hosts' `secrets.fetch` and egress reports go to the compute plane from now on: it is made after this service, over
	 * a backend made from it. Before, a fetch is answered `unavailable` and a report is dropped.
	 */
	useCompute(link: HostComputeLink): void;
	/**
	 * A usage tick another replica passed on, from a host connected to it (`HostCluster.shareUsage`): checked, and kept
	 * as `shared`. The caller has checked that the replica holds the host.
	 */
	recordSharedUsage(hostId: string, usage: unknown): Promise<void>;
	createJoinToken(input: {
		readonly name?: string;
		readonly labels?: { readonly [key: string]: string };
		readonly expiresInMinutes?: number;
	}): Promise<JoinTokenView>;
	/** Trades a join token for a host ID and its credential (shown once). */
	register(input: {
		readonly token: string;
		readonly name?: string;
		readonly labels?: { readonly [key: string]: string };
		readonly facts?: HostFacts;
	}): Promise<{ readonly hostId: string; readonly credential: string }>;
	/** The host a credential is for, unless it is unknown or revoked. */
	authenticate(credential: string): Promise<HostRecord | undefined>;
	/**
	 * A bundle's tar, for a host (`GET /v1/hosts/bundles/{digest}`): `undefined` unless the sandbox is on `hostId` and
	 * mounts it; `unavailable` before the compute plane is linked.
	 */
	bundle(hostId: string, sandboxId: string, digest: string): Promise<HostBundle | undefined>;
	/**
	 * Every host. With `allocations: false` no placements are read and `allocated` is all zero: for a caller that needs
	 * only what the hosts are (the compute backend's capabilities), at one statement rather than one per host.
	 */
	list(options?: { readonly allocations?: boolean }): Promise<HostView[]>;
	get(hostId: string): Promise<HostView>;
	update(
		hostId: string,
		change: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			/** The drain's or undrain's place in the compute plane's order: taken only over an older one. */
			readonly drainEpoch?: number;
			/** The pool the compute plane put it in: a move, once it has drained. */
			readonly poolId?: string;
		},
	): Promise<HostView>;
	revoke(hostId: string): Promise<HostView>;
	/**
	 * Whether a sandbox is placed on the host, one being made there included (a lost one not), an upgrade under way
	 * makes its microVM there, or an upgraded isolate there is still to be deleted.
	 */
	holds(hostId: string): Promise<boolean>;
	/**
	 * Asks a connected host to update its kantel-host to `latestVersion`: it fetches the binary, checks it against the
	 * release's SHA256SUMS and restarts into it, its sandboxes running on. Answers once the binary is in place, with the
	 * version it is moving to; the host connects again on it a few seconds later. `conflict` when it's revoked or already
	 * on that version (or a newer one), `unavailable` when it isn't connected or no version is known, and `not_supported`
	 * when the host refuses.
	 */
	updateAgent(hostId: string): Promise<{ readonly version: string }>;
	/**
	 * Reads Kantel's latest kantel-host release again now (`HostReleases.check`), rather than on its hourly schedule, so
	 * hosts behind a release just published show as out of date at once: on every replica sharing the store. Done at most
	 * every `CHECK_GAP_MS`; within it, `checked` is false and nothing is read. `not_supported` when this control plane
	 * reads no release (the operator set the version, or KANTEL_HOST_RELEASES is `off`), `unavailable` when it can't be
	 * read.
	 */
	checkForUpdates(): Promise<ReleaseCheck>;
	readonly sandboxes: Placing &
		Upgrades &
		Pick<Moves, "move" | "planMove" | "settleMove"> &
		Pick<LeftCopies, "fence" | "placedOnHost"> & {
			/** Any other method of a sandbox, on its host: stop, resume, exec, files, snapshots. */
			call<T = unknown>(sandboxId: string, method: string, params?: object, options?: CallOptions): Promise<T>;
			/**
			 * Deletes it where it is placed. With no placement, `not_found`, unless `options.hostId` names the host the compute
			 * plane's record says it is on: then it is settled by that host. Written off when the host is revoked or gone; deleted
			 * there when the host answers (one it no longer has is gone already); refused (`unavailable`) while the host can't be
			 * reached, so a disk that may still be on it isn't forgotten. One fenced (`fence`) whose host is away is done: its
			 * fence deletes it there when the host connects again.
			 */
			delete(sandboxId: string, options?: { readonly hostId?: string }): Promise<void>;
			placement(sandboxId: string): Promise<PlacementRecord | undefined>;
			openPort(sandboxId: string, port: number, sink: PortSink): Promise<PortStream>;
			/**
			 * Opens a file of the sandbox as a stream on its host (`HostHub.openFile`). Not relayed between gateway replicas:
			 * `unavailable` when the host is connected to another one.
			 */
			openFile(sandboxId: string, params: Omit<FileOpenParams, "sandboxId">, sink: PortSink): Promise<OpenedFile>;
		};
	/** Template snapshots, which hosts build and keep apart from sandboxes' snapshots (microVMs only). */
	readonly templates: TemplateBuilds;
	close(): void;
}

const DEFAULT_JOIN_COMMAND =
	"curl -fsSL https://github.com/lleverage-ai/kantel/releases/latest/download/install.sh | sudo sh -s -- --url {url} --token {token}";
const LABEL_KEY = /^[a-z0-9][a-z0-9._/-]{0,62}$/i;
/** How long a host has to fetch and check a new kantel-host before an update is given up on: 5 minutes. */
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
function labelsOf(value: unknown): { [key: string]: string } {
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new KantelError("invalid", "Labels are an object of strings");
	}
	const out: { [key: string]: string } = {};
	for (const [key, label] of Object.entries(value)) {
		if (!LABEL_KEY.test(key) || typeof label !== "string" || label.length > 200) {
			throw new KantelError("invalid", `Label ${key} is not a valid label`);
		}
		out[key] = label;
	}
	return out;
}

export function createHostsService(options: HostsServiceOptions): HostsService {
	const clock = options.clock ?? systemClock;
	const log = options.log ?? ((message: string) => console.error(message));
	const report = (work: Promise<unknown>) => {
		void work.catch((error) => log(`[hosts] ${error instanceof Error ? error.message : String(error)}`));
	};
	// Hosts' newest reports, over what is stored of them (`heartbeats.ts`).
	const heartbeats = createHeartbeats({
		store: options.store,
		clustered: options.cluster !== undefined,
		clock,
		report,
	});
	const { store } = heartbeats;
	/** Aborted by `close`: a move waiting for its host to connect again stops waiting. */
	const closing = new AbortController();
	/** Resolves after `ms`, or at once when the service closes. */
	const pauseUnlessClosed = (ms: number) =>
		new Promise<void>((resolve) => {
			if (closing.signal.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				closing.signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			closing.signal.addEventListener("abort", done, { once: true });
		});
	/**
	 * How long a gateway's claim on rolling back an upgrade lasts (`upgrade.settling`): past its two calls' time and some,
	 * so a gateway still at it is never taken for gone.
	 */
	const settleLeaseMs = 2 * (options.callTimeoutMs ?? 120_000) + 60_000;
	let joinTokens: ExternalJoinTokens = store;
	/** The compute plane, once linked (`useCompute`): it is made after this service, so each use reads it afresh. */
	const compute: { link?: HostComputeLink } = {};
	// Room given out on hosts that their reports don't count yet (`host-room.ts`).
	const room = createHostRoom({ clock });
	/** When each host's last invalid usage tick was logged. */
	const badUsageLogged = new Map<string, number>();
	/** A host sandbox's `baseAt`, when it says one. */
	const baseAtOf = (sandbox: { baseAt?: unknown }): { baseAt?: number } =>
		typeof sandbox.baseAt === "number" && sandbox.baseAt > 0 ? { baseAt: sandbox.baseAt } : {};
	/** A host sandbox's guest health (`HostSandbox.health`), when it says one. */
	const healthOf = (sandbox: { health?: unknown }): string | undefined =>
		typeof sandbox.health === "string" && sandbox.health !== "" ? sandbox.health.slice(0, 40) : undefined;
	/** Why, in words, at most 1,000 characters. */
	const healthReasonOf = (sandbox: { healthReason?: unknown }): string | undefined =>
		typeof sandbox.healthReason === "string" && sandbox.healthReason !== ""
			? sandbox.healthReason.slice(0, 1000)
			: undefined;
	/**
	 * Why a host's report says the sandbox's machine there ended without Kantel asking, in the host's words (at most
	 * 1,000 characters): it is `stopped` or `error` with an `error`. A stop Kantel asked for clears the error, so it has
	 * none; every exit the host didn't cause by a call (its memory guard, an OOM kill, a crash, its restart) has one.
	 */
	const exitOf = (sandbox: { state: string; error?: unknown }): string | undefined =>
		(sandbox.state === "stopped" || sandbox.state === "error") &&
		typeof sandbox.error === "string" &&
		sandbox.error.trim() !== ""
			? sandbox.error.slice(0, 1000)
			: undefined;
	/** Each host's events here whose exit report is still being taken (`onEvent`), which its next hello waits for. */
	const exitsReporting = new Map<string, Set<Promise<void>>>();
	/**
	 * Hosts' `deleted` events still being applied, by sandbox: a delete whose answer was lost waits for them before it
	 * judges, from the placement, whether its host said it was done (`sandboxes.delete`).
	 */
	const deletionsApplying = new Map<string, Promise<void>>();
	/** When it last changed, when the host says. */
	const healthAtOf = (sandbox: { healthAt?: unknown }): number | undefined =>
		typeof sandbox.healthAt === "number" && Number.isSafeInteger(sandbox.healthAt) && sandbox.healthAt > 0
			? sandbox.healthAt
			: undefined;
	/** The placements each host's hello said it was still making, followed once it is welcomed (`followStarting`). */
	const startingOn = new Map<string, PlacementRecord[]>();
	/**
	 * What came of a create or fork its host was still making as it said hello: the host carries it on past the link it was
	 * asked on, and one that fails then is said to nobody (the gateway that asked may have gone). Its host is asked, which
	 * answers once it is made; one it then doesn't have is `lost`, as one missing from its hello is. Only over the
	 * placement as the hello found it, and only while the host stays: its next hello starts again.
	 */
	const followStarting = async (placement: PlacementRecord): Promise<void> => {
		const { sandboxId, hostId } = placement;
		const still = (latest: PlacementRecord | undefined): latest is PlacementRecord =>
			latest?.hostId === hostId &&
			latest.createdAt === placement.createdAt &&
			latest.state === "starting" &&
			latest.fenced === undefined;
		while (!closing.signal.aborted && still(await store.getPlacement(sandboxId))) {
			let state = "lost";
			let size: unknown;
			try {
				const sandbox = await onHost<HostSandbox>(
					hostId,
					HostMethods.get,
					{ sandboxId },
					{ timeoutMs: TEMPLATE_BUILD_TIMEOUT_MS },
				);
				({ state, size } = sandbox);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "not_found")) return;
			}
			if (state !== "starting") {
				const host = await store.getHost(hostId);
				const at = clock.now();
				await store.updatePlacement(sandboxId, (latest) =>
					still(latest) ? { ...asReported(latest, { state, size }, host, at), updatedAt: at } : undefined,
				);
				return;
			}
			await pauseUnlessClosed(STARTING_POLL_MS);
		}
	};

	const hello = async (hostId: string, message: HostHello): Promise<void> => {
		const host = await store.getHost(hostId);
		if (host === undefined || host.revoked) throw new Error("This host is revoked");
		const facts = parseHostFacts(message.facts);
		if (!facts.ok) throw new Error(`The hello's facts aren't valid: ${facts.reason}`);
		const capacity = parseHostCapacity(message.capacity);
		if (!capacity.ok) throw new Error(`The hello's capacity isn't valid: ${capacity.reason}`);
		if (message.sandboxes !== null && message.sandboxes !== undefined && !Array.isArray(message.sandboxes)) {
			throw new Error("The hello's sandboxes aren't a list");
		}
		const now = clock.now();
		// Only what the host reports: what an operator set meanwhile (its name, labels, drain) stands.
		const before = host;
		const reported = await store.updateHost(hostId, (latest) => ({
			...latest,
			facts: facts.value,
			capacity: capacity.value,
			capacityAt: now,
			lastSeenAt: now,
		}));
		if (reported === undefined || reported.revoked) throw new Error("This host is revoked");
		heartbeats.onHello(hostId, capacity.value, now);
		holdings.onHello(hostId, capacity.value);
		await welcomes.onHello(before, reported, now);
		holdings.recordHoldings(hostId, now, capacity.value);
		room.reported(hostId);
		// Reconcile: what the host holds is the truth about state; a placement the host no longer has is lost.
		// Go marshals an empty list as null (kantel-host 0.1.0-dev on a host with no sandboxes).
		const sandboxes = message.sandboxes ?? [];
		const held = new Map(sandboxes.map((sandbox) => [sandbox.id, sandbox]));
		const bases: { sandboxId: string; base: string; baseAt?: number }[] = [];
		// Its running sandboxes' guest health, where it watches it: one that went unresponsive, or answered again, while
		// it was away is caught up.
		const watchesHealth = facts.value.features?.includes(HOST_FEATURES.guestHealth) === true;
		const exits: { sandboxId: string; error: string; healthAt?: number }[] = [];
		// What is left here of sandboxes deleted since their upgrade, isolates still to delete (`forgetPlacement`): owed
		// this host, not reconciled as its sandboxes are, on any gateway, after any restart.
		const leftovers = new Set<string>();
		const starting: PlacementRecord[] = [];
		for (const placement of await store.placementsOn(hostId)) {
			if (isLeftover(placement)) {
				leftovers.add(placement.sandboxId);
				held.delete(placement.sandboxId);
				continue;
			}
			// Lost with its host (`sandboxes.fence`): nothing the host says of it is taken, as it is deleted there before the
			// host is used (`onFence`).
			if (placement.fenced !== undefined) {
				held.delete(placement.sandboxId);
				continue;
			}
			const sandbox = held.get(placement.sandboxId);
			if (sandbox?.state === "starting" && placement.state === "starting") starting.push(placement);
			const latest = asReported(placement, sandbox ?? { state: "lost" }, reported, now);
			if (latest !== placement) {
				await applyReport(
					placement.sandboxId,
					hostId,
					sandbox?.tier ?? placement.tier,
					sandbox ?? { state: "lost" },
					reported,
				);
			}
			// One whose machine ended while the host was away, or that the host's restart ended (`the host restarted while
			// it ran`), is caught up: the compute plane may still have it running.
			const exit = sandbox === undefined ? undefined : exitOf(sandbox);
			if (exit !== undefined && sandbox !== undefined) {
				exits.push({ sandboxId: placement.sandboxId, error: exit, healthAt: healthAtOf(sandbox) });
			}
			if (watchesHealth && sandbox?.state === "running" && compute.link?.reportHealth !== undefined) {
				report(
					compute.link.reportHealth(
						hostId,
						placement.sandboxId,
						healthOf(sandbox),
						healthReasonOf(sandbox),
						healthAtOf(sandbox),
					),
				);
			}
			// What its disk is on, where the host says (one without image patching doesn't, and nothing is erased).
			if (typeof sandbox?.base === "string" && sandbox.base !== "") {
				bases.push({ sandboxId: placement.sandboxId, base: sandbox.base, ...baseAtOf(sandbox) });
			}
			held.delete(placement.sandboxId);
		}
		if (bases.length > 0 && compute.link?.recordBases !== undefined) {
			report(compute.link.recordBases(hostId, { sandboxes: bases }));
		}
		// Taken before the host is welcomed, so no call reaches it until they are, after the exits its events here are still
		// reporting (from its last connection): one landing after a start of its sandbox would put the run that start
		// booted in error. Each is also fenced to the machine it names (`healthAt`), which a host that predates sending it
		// doesn't. One that fails is logged, and the host connects.
		await Promise.allSettled([...(exitsReporting.get(hostId) ?? [])]);
		for (const exit of exits) {
			await compute.link?.reportExit?.(hostId, exit.sandboxId, exit.error, exit.healthAt).catch((error: unknown) => {
				const why = error instanceof Error ? error.message : String(error);
				log(`[hosts] couldn't report sandbox ${exit.sandboxId}'s exit on host ${hostId}: ${why}`);
			});
		}
		if (starting.length > 0) startingOn.set(hostId, starting);
		else startingOn.delete(hostId);
		snapshots.onHello(hostId, facts.value.features);
		await copies.onHello(hostId, leftovers, held);
		if (held.size > 0) {
			log(`[hosts] host ${hostId} holds sandboxes Kantel didn't place: ${[...held.keys()].slice(0, 10).join(", ")}`);
		}
		log(`[hosts] host ${hostId} connected (${facts.value.version}, ${sandboxes.length} sandboxes)`);
	};

	const cluster = options.cluster;
	const local = createHostHub({
		async onHello(hostId, message) {
			await hello(hostId, message);
			welcomes.imagesTold(hostId);
			// Recorded before the welcome, so no replica routes elsewhere once the host takes calls here.
			await cluster?.claim(hostId);
			return welcomes.welcomeNow(hostId);
		},
		// A change of settings is sent as read afresh, so an older one never lands after a newer.
		welcomeNow(hostId) {
			return welcomes.welcomeNow(hostId);
		},
		meshPeersNow(hostId) {
			return welcomes.meshPeersNow(hostId);
		},
		onHeartbeat(hostId, reported) {
			const receivedAt = clock.now();
			const parsed = parseHostCapacity(reported);
			if (!parsed.ok) {
				log(`[hosts] host ${hostId} sent a heartbeat that isn't valid (${parsed.reason}); ignored`);
				return;
			}
			welcomes.endLegacyPools(hostId, reported);
			const rawCapacity = parsed.value;
			const capacity = holdings.withCarriedHoldings(hostId, rawCapacity);
			room.reported(hostId);
			welcomes.onHeartbeat(hostId);
			snapshots.readSnapshots(hostId);
			copies.onHeartbeat(hostId, receivedAt);
			heartbeats.onHeartbeat(hostId, capacity, receivedAt);
			holdings.recordHoldings(hostId, receivedAt, rawCapacity);
		},
		onEvent(hostId, event) {
			const sandbox = event.sandbox;
			if (typeof sandbox !== "object" || sandbox === null) return;
			if (typeof sandbox.id !== "string" || typeof sandbox.state !== "string") return;
			const work = (async () => {
				const placement = await store.getPlacement(sandbox.id);
				// A fenced one is lost, whatever its host says of it: its fence deletes it there.
				if (placement === undefined || placement.hostId !== hostId || placement.fenced !== undefined) return;
				const base = (sandbox as { base?: unknown }).base;
				if (typeof base === "string" && base !== "" && sandbox.state !== "deleted") {
					await compute.link?.recordBases?.(hostId, {
						sandboxes: [{ sandboxId: sandbox.id, base, ...baseAtOf(sandbox as { baseAt?: unknown }) }],
					});
				}
				// The call that caused the event usually recorded it already (a create's `running`). Applied to the placement
				// as it is now, still this host's and of the sandbox's tier: an upgrade's handover since stands.
				const tier = (sandbox as { tier?: unknown }).tier ?? placement.tier;
				if (sandbox.state === "deleted") {
					// What was left here of a sandbox deleted since its upgrade: its isolate is gone, as this host says.
					if (await store.removePlacementIf(sandbox.id, (latest) => isLeftover(latest) && latest.hostId === hostId)) {
						return;
					}
					await forgetPlacement(sandbox.id, (latest) => latest.hostId === hostId && latest.tier === tier);
					return;
				}
				await applyReport(sandbox.id, hostId, tier, sandbox, await store.getHost(hostId));
				// A running sandbox's guest health, which a host with `guestHealth` sends an event for each time it changes.
				if (sandbox.state === "running") {
					await compute.link?.reportHealth?.(
						hostId,
						sandbox.id,
						healthOf(sandbox),
						healthReasonOf(sandbox),
						healthAtOf(sandbox),
					);
				}
				// Its machine ended without Kantel asking (its memory guard, an OOM kill, a crash): the compute plane has it
				// running until told.
				const exit = exitOf(sandbox);
				if (exit !== undefined) await compute.link?.reportExit?.(hostId, sandbox.id, exit, healthAtOf(sandbox));
			})();
			if (sandbox.state === "deleted") {
				const before = deletionsApplying.get(sandbox.id);
				const applying = (before === undefined ? work : Promise.allSettled([before, work]).then(() => undefined)).catch(
					() => undefined,
				);
				deletionsApplying.set(sandbox.id, applying);
				void applying.finally(() => {
					if (deletionsApplying.get(sandbox.id) === applying) deletionsApplying.delete(sandbox.id);
				});
			}
			// An exit's, until it is taken: the host's next hello here waits for it (`hello`).
			if (exitOf(sandbox) !== undefined) {
				const reporting = exitsReporting.get(hostId) ?? new Set<Promise<void>>();
				exitsReporting.set(hostId, reporting);
				reporting.add(work);
				void work
					.finally(() => {
						reporting.delete(work);
						if (reporting.size === 0 && exitsReporting.get(hostId) === reporting) exitsReporting.delete(hostId);
					})
					.catch(() => undefined);
			}
			report(work);
		},
		async secrets(hostId, sandboxId) {
			if (compute.link === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.secrets(hostId, sandboxId);
		},
		async env(hostId, sandboxId) {
			if (compute.link?.env === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.env(hostId, sandboxId);
		},
		async signing(hostId, sandboxId) {
			if (compute.link?.signing === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.signing(hostId, sandboxId);
		},
		onEgress(hostId, records) {
			if (compute.link !== undefined) report(compute.link.recordEgress(hostId, records));
		},
		onSigning(hostId, records) {
			if (compute.link?.recordSigning !== undefined) report(compute.link.recordSigning(hostId, records));
		},
		async bucketSource(hostId, sandboxId, bucketSourceId) {
			if (compute.link?.bucketSource === undefined) throw new Error("The compute plane keeps no bucket sources here");
			return compute.link.bucketSource(hostId, sandboxId, bucketSourceId);
		},
		async diskLocate(hostId, params) {
			// A move's export: where it is the registry knows, not the catalogue.
			if (params.kind === "sandbox" || params.kind === SANDBOX_MEMORY_KIND) return moves.locateMove(hostId, params);
			if (compute.link?.locateDisk === undefined) {
				throw new KantelError("not_supported", "The compute plane keeps no disk catalogue here");
			}
			return compute.link.locateDisk(hostId, params);
		},
		onMounts(hostId, sandboxId, mounts, mountsAt) {
			const link = compute.link;
			if (link?.reportMounts === undefined) return;
			// Only for a sandbox placed on this host, by its placement record, which is written before the host is asked
			// to boot it: a report can come before the compute plane has recorded the boot's host (a first create's, or a
			// restart's on another host), and that plane takes a starting sandbox's report from the host this names.
			report(
				(async () => {
					if ((await store.getPlacement(sandboxId))?.hostId !== hostId) return;
					await link.reportMounts?.(hostId, sandboxId, mounts, mountsAt);
				})(),
			);
		},
		onUsage(hostId, reported): Promise<void> | undefined {
			if (compute.link?.recordUsage === undefined && cluster === undefined) return undefined;
			const parsed = parseHostUsage(reported);
			if (!parsed.ok) {
				// A tick comes every few seconds: say so once an hour per host, not every time.
				const at = clock.now();
				if (at - (badUsageLogged.get(hostId) ?? Number.NEGATIVE_INFINITY) >= 3_600_000) {
					badUsageLogged.set(hostId, at);
					log(`[hosts] host ${hostId} sent a usage tick that isn't valid (${parsed.reason}); ignored`);
				}
				return undefined;
			}
			// Taken here, by the replica holding the host's connection, which exports it: what the hub acknowledges once
			// it resolves. Passing it on to the other replicas is for their graphs, and isn't waited for; it goes once the
			// tick is taken here (in the order taken), so a replica that has a tick passed on has it from one that took it.
			const taken = compute.link?.recordUsage?.(hostId, parsed.value);
			if (taken === undefined) {
				cluster?.shareUsage(hostId, parsed.value);
				return undefined;
			}
			report(taken);
			if (cluster !== undefined) {
				taken.then(
					() => cluster.shareUsage(hostId, parsed.value),
					() => undefined,
				);
			}
			return taken;
		},
		onDisconnected(hostId) {
			log(`[hosts] host ${hostId} disconnected`);
			returning.dropped(hostId);
			snapshots.onDisconnected(hostId);
			welcomes.onDisconnected(hostId);
			copies.onDisconnected(hostId);
			heartbeats.onDisconnected(hostId);
			holdings.onDisconnected(hostId);
			cluster?.release(hostId);
			report(
				(async () => {
					await store.updateHost(hostId, (host) => ({ ...host, lastSeenAt: clock.now() }));
				})(),
			);
			// When the control plane itself is stopping (`close()`), hosts were closed by us, not lost: don't stamp them gone
			// so they keep their reconnect grace after the restart.
			if (!closing.signal.aborted && compute.link?.hostConnection !== undefined) {
				report(compute.link.hostConnection(hostId, false));
			}
		},
		async onFence(hostId, call) {
			// One deferred is tried again once the host is welcomed (`onWelcomed`), and on its heartbeats after.
			await runFences(hostId, call);
		},
		onWelcomed(hostId) {
			returning.welcomed(hostId);
			const starting = startingOn.get(hostId) ?? [];
			startingOn.delete(hostId);
			for (const placement of starting) report(followStarting(placement));
			copies.onWelcomed(hostId);
			if (compute.link?.hostConnection !== undefined) report(compute.link.hostConnection(hostId, true));
		},
		...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs }),
		...(options.heartbeatDeadlineMs === undefined ? {} : { heartbeatDeadlineMs: options.heartbeatDeadlineMs }),
		...(options.log === undefined ? {} : { log: options.log }),
		...(options.onLinkClose === undefined ? {} : { onLinkClose: options.onLinkClose }),
		...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
		...(options.clock === undefined ? {} : { now: () => clock.now() }),
	});
	// What every call goes through: one whose host's link drops waits for it and is asked again (`host-calls.ts`).
	// In multi-replica mode, a placement forwarded to this replica marks the host's next heartbeat to persist `lastSeenAt`
	// even if capacity returns to its prior values (e.g. create then delete before the next tick) so peer replicas clear
	// their reservations (`reservedOn`).
	const clusteredLocal: typeof local =
		cluster === undefined
			? local
			: {
					...local,
					call<T = unknown>(hostId: string, method: string, params: unknown, callOptions?: CallOptions): Promise<T> {
						if (method === HostMethods.create || method === HostMethods.start || method === HostMethods.resume) {
							heartbeats.persistNext(hostId);
						}
						return local.call<T>(hostId, method, params, callOptions);
					},
				};
	const returning = createReliableHub(cluster === undefined ? local : cluster.route(clusteredLocal), {
		host: (hostId) => store.getHost(hostId),
		now: () => clock.now(),
		callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
		closing: closing.signal,
		...(options.reconnectWaitMs === undefined ? {} : { waitMs: options.reconnectWaitMs }),
	});
	// Timed here, so a request's time on its host includes any wait for that host to be back.
	const onHostCall = options.onHostCall;
	const hub: ReliableHub =
		onHostCall === undefined
			? returning.hub
			: {
					...returning.hub,
					call<T = unknown>(
						hostId: string,
						method: string,
						params: unknown,
						callOptions?: HostCallOptions,
					): Promise<T> {
						const started = performance.now();
						return returning.hub.call<T>(hostId, method, params, callOptions).finally(() => {
							try {
								onHostCall(performance.now() - started, method);
							} catch {
								// Timing hook errors must never alter a host call's outcome.
							}
						});
					},
				};
	// A host another replica gained or lost: this one's answer for it changed only now, perhaps after a console here read
	// its sandboxes on the word of the replica that held it, so it's said again from here.
	cluster?.onRemoteChange((hostId) => compute.link?.hostConnection?.(hostId, hub.connected(hostId)));

	// Read the latest release now, so the first list after a start has it rather than starting the read itself.
	options.releases?.known();

	/** The version hosts should run now, and whether the operator set it; undefined until a release is known. */
	const target = (latest: string | undefined): { readonly version: string; readonly pinned: boolean } | undefined =>
		options.desiredVersion !== undefined
			? { version: options.desiredVersion, pinned: true }
			: latest === undefined
				? undefined
				: { version: latest, pinned: false };

	const view = async (host: HostRecord, allocations = true): Promise<HostView> => {
		const placements = allocations ? await store.placementsOn(host.id) : [];
		const live = placements.filter((placement) => LIVE.has(placement.state));
		const facts = storedFacts(host.facts);
		const reported = storedCapacity(host.capacity);
		const arch =
			facts?.arch === "amd64" || facts?.arch === "x86_64"
				? "x86_64"
				: facts?.arch === "arm64" || facts?.arch === "aarch64"
					? "aarch64"
					: undefined;
		// One whose link dropped a moment ago is expected back, and calls wait for it: it isn't out of reach yet.
		const state = host.revoked
			? "revoked"
			: !hub.expected(host.id, host)
				? "unreachable"
				: host.draining
					? "draining"
					: "online";
		// What's kept: a list never waits on reading the release, which only starts here when it's stale.
		const versionView = (version: string | undefined) => {
			const wanted = target(options.releases?.known());
			if (wanted === undefined) return {};
			return {
				latestVersion: wanted.version,
				...(needsUpdate(version, wanted.version, wanted.pinned) ? { updateAvailable: true } : {}),
			};
		};
		return {
			id: host.id,
			name: host.name,
			state,
			...(facts === undefined ? {} : { version: facts.version, os: facts.os }),
			...versionView(facts?.version),
			...(arch === undefined ? {} : { arch }),
			tiers: facts?.tiers ?? [],
			sizes: facts?.sizes ?? [],
			...(facts?.disk === undefined ? {} : { disk: { ...facts.disk } }),
			kvm: facts?.kvm ?? false,
			nestedVirtualisation: facts?.nested ?? false,
			features: [...(facts?.features ?? [])],
			...(facts?.isolate === undefined ? {} : { isolate: { ...facts.isolate } }),
			...(facts?.cpu === undefined ? {} : { cpuFingerprint: cpuFingerprintText(facts.cpu) }),
			...(facts?.runtimes === undefined ? {} : { runtimeFingerprints: facts.runtimes.map((each) => each.runtime) }),
			// Disk is free space, which changes as the host runs: the latest heartbeat's, else the hello's.
			capacity: {
				vcpus: facts?.cpus ?? 0,
				memoryMb: facts?.memoryMiB ?? 0,
				diskGb: reported?.freeDiskGiB ?? facts?.diskGiB ?? 0,
			},
			...(reported === undefined ? {} : { freeDiskGb: reported.freeDiskGiB }),
			...(reported?.disk === undefined ? {} : { diskUsage: { ...reported.disk } }),
			...(reported?.updateFailed === undefined ? {} : { updateFailed: { ...reported.updateFailed } }),
			...(reported?.memory === undefined ? {} : { memory: withoutAdmission(reported.memory) }),
			...(reported?.mesh === undefined || !hub.connected(host.id) || state === "revoked"
				? {}
				: { mesh: { address: reported.mesh.address, peers: reported.mesh.peers.map((peer) => ({ ...peer })) } }),
			allocated: {
				sandboxes: placements.filter((placement) => placement.state !== "lost").length,
				vcpus: live.reduce((sum, placement) => sum + placement.vcpus, 0),
				memoryMb: live.reduce((sum, placement) => sum + placement.memoryMiB, 0),
				diskGb: placements.reduce((sum, placement) => sum + placement.diskGiB, 0),
			},
			labels: { ...facts?.labels, ...host.labels },
			...(host.accountId === undefined ? {} : { accountId: host.accountId }),
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
			...(runsMesh(host) && host.mesh !== undefined && host.mesh.poolId === host.poolId
				? { meshAddress: host.mesh.address }
				: {}),
			joinedAt: host.joinedAt,
			...(host.lastSeenAt === undefined ? {} : { lastSeenAt: host.lastSeenAt }),
			...(host.draining && host.drainedAt !== undefined ? { drainedAt: host.drainedAt } : {}),
		};
	};

	const onHost = createCheckedCalls({ store, hub });
	const records = createPlacementRecords({ store, clock });
	const { hostOf, placementOf, applyReport } = records;

	// Copies still to be deleted on their hosts, and lost hosts' fences (`left-copies.ts`).
	const copies = createLeftCopies({
		store,
		hub,
		onHost,
		compute,
		clustered: cluster !== undefined,
		clock,
		log,
		report,
	});
	const { forgetPlacement, runFences } = copies;

	// Creates and forks, admitted to their hosts (`placing.ts`).
	const placing = createPlacing({
		store,
		hub,
		onHost,
		placementOf,
		room,
		copies,
		compute,
		clock,
		log,
		report,
	});
	// Isolates made microVMs (`upgrades.ts`).
	const upgrades = createUpgrades({
		store,
		hub,
		onHost,
		records,
		room,
		copies,
		settleLeaseMs,
		upgradeTimeoutMs: options.upgradeTimeoutMs,
		upgradeMoveLimits: options.upgradeMoveLimits,
		clock,
		log,
	});
	// MicroVMs moved between hosts (`moves.ts`).
	const moves = createMoves({
		store,
		hub,
		onHost,
		records,
		room,
		copies,
		compute,
		settleLeaseMs,
		moveReconnectWaitMs: options.moveReconnectWaitMs,
		closing,
		pauseUnlessClosed,
		clock,
		log,
	});
	// Templates built on hosts (`template-builds.ts`).
	const templates = createTemplateBuilds({ store, hub, onHost, hostOf, room });
	// The snapshots hosts hold, by their lists (`host-snapshots.ts`).
	const snapshots = createHostSnapshots({ hub, compute, clock, report });
	// The disk store's objects hosts hold (`holdings.ts`).
	const holdings = createHoldings({ store, hub, onHost, compute, clock, report });
	// What connected hosts are told (`welcomes.ts`).
	const welcomes = createWelcomes({
		store,
		hub,
		local,
		compute,
		heartbeatSeconds: options.heartbeatSeconds,
		desiredVersion: options.desiredVersion,
		updateUrl: options.updateUrl,
		clock,
		log,
		report,
	});
	const { withMeshAddress, rewelcome, remeshPool, tellMesh } = welcomes;

	return {
		hub,
		stickyDelete: holdings.stickyDelete,
		objectFetch: holdings.objectFetch,
		diskFetch: holdings.diskFetch,
		stickyReports: holdings.stickyReports,
		async createJoinToken(input) {
			const minutes = input.expiresInMinutes ?? 60;
			if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10_080) {
				throw new KantelError("invalid", "expiresInMinutes is between 5 and 10080");
			}
			if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 100)) {
				throw new KantelError("invalid", "A host's name is at most 100 characters");
			}
			const token = secret(JOIN_TOKEN_PREFIX);
			const now = clock.now();
			const record = {
				id: shortId("hjt"),
				hash: await hashSecret(token),
				...(input.name === undefined ? {} : { name: input.name }),
				labels: labelsOf(input.labels),
				createdAt: now,
				expiresAt: now + minutes * 60_000,
			};
			await store.insertJoinToken(record);
			const url = options.publicUrl.replace(/\/+$/, "");
			const command = (options.joinCommand ?? DEFAULT_JOIN_COMMAND)
				.replaceAll("{url}", url)
				.replaceAll("{token}", token);
			return { id: record.id, token, command, expiresAt: record.expiresAt };
		},
		useJoinTokens(tokens) {
			joinTokens = tokens;
		},
		useCompute(link) {
			compute.link = link;
		},
		async recordSharedUsage(hostId, usage) {
			if (compute.link?.recordUsage === undefined) return;
			const parsed = parseHostUsage(usage);
			if (!parsed.ok) throw new KantelError("invalid", `The usage tick isn't valid: ${parsed.reason}`);
			await compute.link.recordUsage(hostId, parsed.value, { shared: true });
		},
		async register(input) {
			if (typeof input.token !== "string" || !input.token.startsWith(JOIN_TOKEN_PREFIX)) {
				throw new KantelError("forbidden", "That isn't a host join token");
			}
			const reported = input.facts === undefined ? undefined : parseHostFacts(input.facts);
			if (reported?.ok === false) throw new KantelError("invalid", `facts aren't valid: ${reported.reason}`);
			const facts = reported?.value;
			const hostId = shortId("host");
			const now = clock.now();
			const token = await joinTokens.spendJoinToken(await hashSecret(input.token), hostId, now);
			if (token === undefined) throw new KantelError("forbidden", "The join token is unknown, used or expired");
			const credential = secret(HOST_CREDENTIAL_PREFIX);
			const name =
				token.name ?? (typeof input.name === "string" && input.name.length > 0 ? input.name.slice(0, 100) : hostId);
			await store.insertHost({
				id: hostId,
				name,
				labels: { ...labelsOf(input.labels), ...token.labels },
				credentialHash: await hashSecret(credential),
				revoked: false,
				draining: false,
				...(token.accountId === undefined ? {} : { accountId: token.accountId }),
				...(token.poolId === undefined ? {} : { poolId: token.poolId }),
				joinedAt: now,
				...(facts === undefined ? {} : { facts }),
			});
			if (
				token.accountId !== undefined &&
				joinTokens.accountOpen !== undefined &&
				!(await joinTokens.accountOpen(token.accountId))
			) {
				await store.updateHost(hostId, (host) => ({ ...host, revoked: true }));
				throw new KantelError("forbidden", "The account this token joins is being deleted");
			}
			const into = token.accountId === undefined ? "" : ` into account ${token.accountId}`;
			log(`[hosts] host ${hostId} (${name}) joined with token ${token.id}${into}`);
			return { hostId, credential };
		},
		async bundle(hostId, sandboxId, digest) {
			if (compute.link?.bundle === undefined) throw new KantelError("unavailable", "This gateway keeps no bundles");
			return compute.link.bundle(hostId, sandboxId, digest);
		},
		async authenticate(credential) {
			if (!credential.startsWith(HOST_CREDENTIAL_PREFIX)) return undefined;
			const host = await store.hostByCredential(await hashSecret(credential));
			return host === undefined || host.revoked ? undefined : host;
		},
		async list(listOptions) {
			const allocations = listOptions?.allocations !== false;
			return Promise.all((await store.listHosts()).map((host) => view(host, allocations)));
		},
		async get(hostId) {
			return view(await hostOf(hostId));
		},
		async update(hostId, change) {
			const host = await hostOf(hostId);
			if (host.revoked) throw new KantelError("conflict", "The host is revoked");
			if (
				change.name !== undefined &&
				(typeof change.name !== "string" || change.name.length < 1 || change.name.length > 100)
			) {
				throw new KantelError("invalid", "A host's name is 1 to 100 characters");
			}
			if (change.poolId !== undefined && (typeof change.poolId !== "string" || change.poolId.length === 0)) {
				throw new KantelError("invalid", "A pool's ID is a non-empty string");
			}
			const labels = change.labels === undefined ? undefined : labelsOf(change.labels);
			// On the host as stored now, so a report that lands meanwhile neither undoes this nor is undone by it.
			const next = await store.updateHost(hostId, (latest) => {
				// A drain or undrain ordered before the latest one taken is passed over (its other changes stand).
				const ordered =
					change.draining !== undefined &&
					(change.drainEpoch === undefined || change.drainEpoch > (latest.drainEpoch ?? 0));
				const { drainedAt: keptDrainedAt, ...rest } = latest;
				const nextDraining = ordered ? change.draining === true : latest.draining;
				const nextDrainedAt = nextDraining ? (ordered && !latest.draining ? clock.now() : keptDrainedAt) : undefined;
				return {
					...rest,
					...(change.name === undefined ? {} : { name: change.name }),
					...(labels === undefined ? {} : { labels }),
					...(ordered ? { draining: change.draining === true } : {}),
					...(nextDrainedAt === undefined ? {} : { drainedAt: nextDrainedAt }),
					...(ordered && change.drainEpoch !== undefined ? { drainEpoch: change.drainEpoch } : {}),
					...(change.poolId === undefined ? {} : { poolId: change.poolId }),
				};
			});
			if (next === undefined) throw new KantelError("not_found", "No such host");
			if (next.revoked) throw new KantelError("conflict", "The host is revoked");
			const redrained = next.draining !== host.draining;
			// Moved to another pool: it leaves the old pool's mesh at once and joins the new one's, with an address there
			// given before the new pool's hosts are told of it, and its own welcome says where it is now.
			const moved = next.poolId !== host.poolId;
			const settled = moved ? await withMeshAddress(next) : next;
			if (redrained || (moved && runsMesh(settled))) rewelcome(settled);
			if (moved && runsMesh(host)) {
				await tellMesh(remeshPool(host.poolId, hostId));
				await tellMesh(remeshPool(settled.poolId, hostId));
			}
			return view(settled);
		},
		async updateAgent(hostId) {
			const host = await hostOf(hostId);
			if (host.revoked) throw new KantelError("conflict", "The host is revoked");
			if (!(await hub.reached(hostId))) {
				throw new KantelError("unavailable", `${host.name} isn't connected: it can be updated once it's back`);
			}
			const wanted = target(await options.releases?.latest());
			if (wanted === undefined) {
				throw options.releases === undefined
					? new KantelError("not_supported", "This control plane names no kantel-host version for hosts to run")
					: new KantelError("unavailable", "Kantel couldn't read the latest kantel-host release. Try again later");
			}
			const version = storedFacts(host.facts)?.version;
			if (!needsUpdate(version, wanted.version, wanted.pinned)) {
				throw new KantelError("conflict", `${host.name} already runs kantel-host ${version ?? wanted.version}`);
			}
			const to = plainVersion(wanted.version);
			try {
				// The host answers once it has the binary in place: a download of tens of MB, so longer than a call's wait.
				await hub.call(
					hostId,
					HostMethods.hostUpdate,
					{ version: to, url: options.updateUrl ?? DEFAULT_HOST_UPDATE_URL },
					{ timeoutMs: UPDATE_TIMEOUT_MS },
				);
			} catch (error) {
				const converted = kantelErrorFromHost(error);
				// Sent and never answered (it timed out, or its link dropped): the host may still finish the download and
				// restart, so it's taken to be updating rather than refused, and the caller's record of it lapses if it doesn't.
				if (!unanswered(converted)) throw converted;
				log(`[hosts] ${host.name} (${hostId}) didn't answer its update to ${to}; it may still be updating`);
				return { version: to };
			}
			log(`[hosts] ${host.name} (${hostId}) is updating kantel-host from ${version ?? "unknown"} to ${to}`);
			return { version: to };
		},
		async checkForUpdates() {
			const check = options.releases?.check;
			// The operator's version is the one hosts run: the latest release isn't what they're compared with.
			if (check === undefined || options.desiredVersion !== undefined) {
				throw new KantelError("not_supported", "This control plane doesn't read Kantel's latest kantel-host release");
			}
			try {
				const found = await check.call(options.releases);
				if (found.checked) log(`[hosts] checked the latest kantel-host: ${found.latestVersion ?? "none"}`);
				return found;
			} catch (error) {
				throw new KantelError("unavailable", error instanceof Error ? error.message : String(error));
			}
		},
		async holds(hostId) {
			// In one read (`occupying`): an upgrade's handover moves its placement from one host to the other and records
			// the isolate to delete in one write, which one read sees before or after, on either host.
			return (await store.occupying(hostId)).length > 0;
		},
		async revoke(hostId) {
			const host = await hostOf(hostId);
			const next = { ...host, revoked: true };
			await store.putHost(next);
			hub.disconnect(hostId, HOST_CLOSE_REVOKED, "The host's credential was revoked");
			// Out of its pool's mesh at once: its peers are sent their list without it.
			if (runsMesh(host)) await tellMesh(remeshPool(host.poolId, hostId));
			return view(next);
		},
		grantKeysChanged: welcomes.grantKeysChanged,
		poolChanged: welcomes.poolChanged,
		sandboxes: {
			choose: placing.choose,
			create: placing.create,
			fork: placing.fork,
			upgrade: upgrades.upgrade,
			settleUpgrade: upgrades.settleUpgrade,
			move: moves.move,
			planMove: moves.planMove,
			settleMove: moves.settleMove,
			async call<T>(sandboxId: string, method: string, params: object = {}, callOptions?: CallOptions) {
				if (
					method === HostMethods.create ||
					method === HostMethods.fork ||
					method === HostMethods.portOpen ||
					method === HostMethods.fileOpen
				) {
					throw new KantelError("invalid", `${method} has its own entry point`);
				}
				if (method.startsWith("host.")) throw new KantelError("forbidden", "Host methods aren't a sandbox's");
				const placement = await placementOf(sandboxId);
				const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
				const result = await onHost<T>(placement.hostId, method, { ...params, ...extra, sandboxId }, callOptions);
				const state = method === HostMethods.stop ? "stopped" : (result as { state?: unknown } | undefined)?.state;
				if (
					typeof state === "string" &&
					(method === HostMethods.stop || (result as { id?: unknown }).id === sandboxId)
				) {
					const size = (result as { size?: unknown } | undefined)?.size;
					const tier = (result as { tier?: unknown } | undefined)?.tier ?? placement.tier;
					await applyReport(sandboxId, placement.hostId, tier, { state, size }, await store.getHost(placement.hostId));
				}
				return result;
			},
			async delete(sandboxId, deleteOptions) {
				const placed = await store.getPlacement(sandboxId);
				if (placed === undefined) {
					const hostId = deleteOptions?.hostId;
					if (hostId === undefined) throw new KantelError("not_found", "No such sandbox");
					// No placement, while the compute plane's record has it on this host: its host deleted it and its placement
					// went (its `deleted` event came before the delete's answer, which was lost), or it was never recorded. The
					// host is asked again, so nothing of it is left there; a revoked one never answers, and it is written off.
					const host = await store.getHost(hostId);
					if (host === undefined || host.revoked) {
						log(`[hosts] sandbox ${sandboxId} written off: it has no placement, and its host ${hostId} is revoked`);
						return;
					}
					try {
						await onHost(hostId, HostMethods.delete, { sandboxId }, undefined, host);
					} catch (error) {
						if (!(error instanceof KantelError && error.code === "not_found")) throw error;
					}
					log(`[hosts] sandbox ${sandboxId} deleted on host ${hostId}, where it had no placement`);
					return;
				}
				// Lost with its host: deleted there by its fence when the host is back, so nothing waits for it now. One whose
				// host is connected (its fence under way, or not done yet) is deleted there now, as any is.
				if (placed.fenced !== undefined && !hub.connected(placed.hostId)) {
					log(
						`[hosts] sandbox ${sandboxId} deleted: its host ${placed.hostId} was lost, and deletes it when it's back`,
					);
					return;
				}
				let placement = placed;
				// A move under way leaves nothing on its target. It is fenced first, in the store (its rollback begun, so it
				// never switches from here), then its copy there cancelled, and the delete goes on against the placement as it
				// is then: on the target, if the move switched before the fence. While the target can't be told, the delete
				// fails and the move stays fenced on the placement, so a retry, or its rollback, still knows where the copy is.
				if (placement.move !== undefined) {
					const fenced = await store.updatePlacement(sandboxId, (latest) =>
						latest.move === undefined || latest.move.rollingBack === true
							? undefined
							: { ...latest, move: { ...latest.move, rollingBack: true } },
					);
					placement = fenced ?? (await placementOf(sandboxId));
				}
				const moving = placement.move;
				if (moving !== undefined) {
					const target = await store.getHost(moving.target);
					// A running sandbox's first copy, staged there, too.
					const versions =
						moving.live === true ? [moving.operationId, moveLiveVersion(moving.operationId)] : [moving.operationId];
					for (const version of target === undefined || target.revoked ? [] : versions) {
						try {
							await onHost(moving.target, HostMethods.sandboxImportCancel, { sandboxId, version });
						} catch (error) {
							if (!(isKantelError(error) && error.code === "not_found")) {
								throw new KantelError(
									"unavailable",
									`The sandbox is being moved to host ${target?.name ?? moving.target}, which can't be told to drop its copy yet (${error instanceof Error ? error.message : String(error)}); try the delete again`,
								);
							}
						}
					}
				}
				const host = await store.getHost(placement.hostId);
				if (host === undefined || host.revoked) {
					// Its host was revoked (or removed) by an operator: it never connects again to say, so deleting the sandbox
					// writes off its placement. That is the operator's decision; nothing here claims the machine is gone.
					log(`[hosts] sandbox ${sandboxId} written off: its host ${placement.hostId} is revoked`);
					await forgetPlacement(sandboxId, (latest) => latest.hostId === placement.hostId);
					return;
				}
				// Asked of its host: it deleted it, or it had none (`not_found`). "forgotten": its host said it deleted it (its
				// `deleted` event, which a host sends before its answer, forgot the placement), and then its link dropped before
				// the answer: done, not failed. Failing it would leave the sandbox in error with no placement, which only its
				// host's word can settle. A `deleted` event that arrived before the link dropped is applied first: its placement's
				// removal may still be on its way to the store. (One a host sent to another gateway replica isn't seen here: the
				// delete fails, and deleting it again settles it by its host, `deleteOptions.hostId`.)
				const askHost = async (hostId: string): Promise<"deleted" | "none" | "forgotten"> => {
					try {
						await onHost(hostId, HostMethods.delete, { sandboxId });
						return "deleted";
					} catch (error) {
						// Gone on the host already is gone.
						if (error instanceof KantelError && error.code === "not_found") return "none";
						if (unanswered(error)) await deletionsApplying.get(sandboxId);
						if (unanswered(error) && (await store.getPlacement(sandboxId)) === undefined) {
							log(`[hosts] sandbox ${sandboxId} deleted: its host said so before its answer was lost`);
							return "forgotten";
						}
						throw error;
					}
				};
				// Only as placed where it was deleted: what a deleted event left of it elsewhere meanwhile stays, and so does a
				// placement made on that host since (a late copy, fenced there, `fenceOrphan`). Its host's word that it deleted it
				// ends it for that placement. Its word that it had none ends it only while the placement is as it was read: a
				// create (or fork) not answered yet may make it on its host after that word, and its answer, recorded on the
				// placement meanwhile (`settleAdmitted`), means it is there now, so the host is asked again (LLE-19700). An answer
				// that comes after the placement went is fenced on its host instead, so its fence deletes it.
				for (let asked = 1; ; asked += 1) {
					const said = await askHost(placement.hostId);
					if (said === "forgotten") return;
					const read = placement;
					const ours = (latest: PlacementRecord) =>
						latest.hostId === read.hostId && latest.createdAt === read.createdAt;
					const ended = (latest: PlacementRecord) =>
						ours(latest) && (said === "deleted" || latest.state === read.state);
					if (await forgetPlacement(sandboxId, ended)) return;
					const latest = await store.getPlacement(sandboxId);
					if (said === "deleted" || latest === undefined || isLeftover(latest) || !ours(latest)) return;
					if (asked >= 3) {
						throw new KantelError(
							"unavailable",
							`The sandbox kept changing on host ${host.name} as it was deleted; try the delete again`,
						);
					}
					log(`[hosts] sandbox ${sandboxId} changed on host ${read.hostId} as it was deleted: asked again`);
					placement = latest;
				}
			},
			fence: copies.fence,
			placedOnHost: copies.placedOnHost,
			placement(sandboxId) {
				return store.getPlacement(sandboxId);
			},
			async openPort(sandboxId, port, sink) {
				if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new KantelError("invalid", "Not a port");
				const placement = await placementOf(sandboxId);
				// Every relayed stream is someone using the sandbox: its opening, and its bytes either way, count toward its
				// idle stop. An open stream that carries nothing (an SSH session left alone) doesn't.
				const used = () => compute.link?.activity?.(sandboxId);
				let stream: PortStream;
				try {
					stream = await hub.openPort(placement.hostId, sandboxId, port, {
						...(sink.acks === true ? { acks: true } : {}),
						data(bytes) {
							used();
							sink.data(bytes);
						},
						end: (reason) => sink.end(reason),
					});
				} catch (error) {
					throw kantelErrorFromHost(error);
				}
				used();
				return {
					stream: stream.stream,
					write(bytes) {
						used();
						stream.write(bytes);
					},
					close: () => stream.close(),
					ack: (taken) => stream.ack?.(taken),
				};
			},
			async openFile(sandboxId, params, sink) {
				if (params.op !== "read" && params.op !== "write") throw new KantelError("invalid", "op is read or write");
				const placement = await placementOf(sandboxId);
				// A file stream's bytes aren't relayed between replicas (`cluster.ts` relays calls and port streams only): the
				// compute service falls back to the file calls, which are.
				if (!local.connected(placement.hostId) && hub.connected(placement.hostId)) {
					throw new KantelError("not_supported", "File streams need the sandbox's host connected to this gateway");
				}
				try {
					return await hub.openFile(placement.hostId, { ...params, sandboxId }, sink);
				} catch (error) {
					throw kantelErrorFromHost(error);
				}
			},
		},
		templates,
		close() {
			closing.abort();
			hub.closeAll(1001, "The control plane is stopping");
		},
	};
}

export { sizeOn };
