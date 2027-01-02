/**
 * The host registry and the compute plane's dispatch: join tokens, registration, the hosts' connections (through the
 * hub), the operator's view and changes, and sandboxes placed on hosts and reached through them.
 *
 * The public sandbox API (docs/site/src/content/docs/api/reference/sandboxes.md) is built over `sandboxes` here; this
 * package doesn't decide who may use which sandbox, only where it runs and how it is reached.
 */
import { type Clock, KantelError, systemClock } from "@kantel/contracts";
import type { FileTransferLimits } from "./backend-files.ts";
import { fitted } from "./call-needs.ts";
import { createCheckedCalls } from "./checked-calls.ts";
import type { HostCluster } from "./cluster.ts";
import type { HostBundle, HostComputeLink } from "./compute-link.ts";
import { createComputeRelays, unlessRevoked } from "./compute-relays.ts";
import { parseHostCapacity, parseHostFacts } from "./facts.ts";
import { createHeartbeats } from "./heartbeats.ts";
import { createHoldings, type Holdings } from "./holdings.ts";
import { createReliableHub, type HostCallOptions, type ReliableHub } from "./host-calls.ts";
import { createHostChanges } from "./host-changes.ts";
import { createHostLinks } from "./host-links.ts";
import { createHostRoom } from "./host-room.ts";
import { createHostSnapshots } from "./host-snapshots.ts";
import { createHostViews, type HostView, type HostViews } from "./host-views.ts";
import { createHostHub, type HostHub, type HostHubOptions } from "./hub.ts";
import { type CallOptions, DEFAULT_CALL_TIMEOUT_MS } from "./hub-calls.ts";
import type { HostLinkClose } from "./hub-connections.ts";
import type { FileOpenParams, OpenedFile, PortSink, PortStream } from "./hub-streams.ts";
import { createJoining, type Joining } from "./joining.ts";
import { createLeftCopies, type LeftCopies } from "./left-copies.ts";
import { createMoves, type Moves } from "./moves.ts";
import { createHubForPeers } from "./peer-calls.ts";
import { createPlacementRecords, isPlaced, type SandboxAt, type SpokenOn, samePlacement } from "./placement-records.ts";
import { createPlacing, type Placing } from "./placing.ts";
import { type HostHello, HostMethods, SANDBOX_MEMORY_KIND } from "./protocol.ts";
import type { HostReleases } from "./releases.ts";
import { createSaidSince } from "./said-since.ts";
import { createSandboxCalls } from "./sandbox-calls.ts";
import { createSandboxDeletes } from "./sandbox-deletes.ts";
import { createSandboxReports, type HelloReports, type SandboxReports } from "./sandbox-reports.ts";
import { sizeOn } from "./scheduler.ts";
import { createStatedCalls } from "./stated-calls.ts";
import type { HostRecord, HostStore, PlacementRecord } from "./store.ts";
import { createTemplateBuilds, type TemplateBuilds } from "./template-builds.ts";
import { createUpgrades, type Upgrades } from "./upgrades.ts";
import { createUsageTicks } from "./usage-ticks.ts";
import { createWelcomes, type Welcomes } from "./welcomes.ts";

export interface HostsServiceOptions {
	readonly store: HostStore;
	readonly clock?: Clock;
	/** Where hosts reach this deployment, for the join command: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/**
	 * The join command, with `{url}` and `{token}`. Default: `DEFAULT_HOST_JOIN_COMMAND`, kantel.dev's host installer.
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
	/** Room for what an upgrade moves, shared with the other files that pass through (`FileTransferLimits.place`). */
	readonly filePlace?: FileTransferLimits["place"];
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
	/** Makes the hub hosts connect to (default `createHostHub`), such as one whose links are held elsewhere (`held-hosts.ts`). */
	readonly hub?: (hooks: HostHubOptions) => HostHub;
}

export interface HostsService
	extends Joining,
		Pick<HostViews, "updateAgent" | "checkForUpdates">,
		Pick<Holdings, "stickyDelete" | "stickyReports" | "diskFetch" | "objectFetch">,
		Pick<Welcomes, "grantKeysChanged" | "poolChanged"> {
	readonly hub: ReliableHub;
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
	/** One host; `allocations` as `list` has it. */
	get(hostId: string, options?: { readonly allocations?: boolean }): Promise<HostView>;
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
	readonly sandboxes: Placing &
		Upgrades &
		Pick<Moves, "move" | "planMove" | "settleMove"> &
		Pick<LeftCopies, "fence" | "placedOnHost"> & {
			/**
			 * Any other method of a sandbox, on its host: stop, resume, exec, files, snapshots. `placed` is its placement where
			 * the caller has just read it (`placement`), not read again unless something has been waited for since: the call is
			 * sent for that alone. `hostId` is its host, from one that has read no more.
			 */
			call<T = unknown>(
				sandboxId: string,
				method: string,
				params?: object,
				options?: CallOptions & SandboxAt,
			): Promise<T>;
			/**
			 * Deletes it where it is placed. With no placement, `not_found`, unless `options.hostId` names the host the compute
			 * plane's record says it is on: then it is settled by that host. Written off when the host is revoked or gone; deleted
			 * there when the host answers (one it no longer has is gone already); refused (`unavailable`) while the host can't be
			 * reached, so a disk that may still be on it isn't forgotten. One fenced (`fence`) whose host is away is done: its
			 * fence deletes it there when the host connects again. With `options.attempt`, only that attempt at making it ends
			 * (`LeftCopies.letGo`), and its place is free once its host has deleted what it made. With
			 * `options.egressRevision`, its host refuses it (`conflict`) once it has booted the sandbox since.
			 */
			delete(
				sandboxId: string,
				options?: { readonly hostId?: string; readonly attempt?: number; readonly egressRevision?: number },
			): Promise<void>;
			placedIdsOn(hostId: string): Promise<readonly string[]>;
			placement(sandboxId: string): Promise<PlacementRecord | undefined>;
			ask: SandboxReports["ask"];
			openPort(sandboxId: string, port: number, sink: PortSink): Promise<PortStream>;
			/**
			 * Opens a file of the sandbox as a stream on its host (`HostHub.openFile`). Not relayed between gateway replicas:
			 * `not_supported` when the host is connected to another one. `at` as `call` has it.
			 */
			openFile(
				sandboxId: string,
				params: Omit<FileOpenParams, "sandboxId">,
				sink: PortSink,
				at?: SandboxAt,
			): Promise<OpenedFile>;
			/** Whether a host's files stream through this gateway: its link is here, not another replica's. */
			streamsHere(hostId: string): boolean;
		};
	/** Template snapshots, which hosts build and keep apart from sandboxes' snapshots (microVMs only). */
	readonly templates: TemplateBuilds;
	close(): void;
}

/** `hub`, telling `onHostCall` how long each call took. */
function timed(hub: ReliableHub, onHostCall: NonNullable<HostsServiceOptions["onHostCall"]>): ReliableHub {
	return {
		...hub,
		call<T = unknown>(hostId: string, method: string, params: unknown, callOptions?: HostCallOptions): Promise<T> {
			const started = performance.now();
			return hub.call<T>(hostId, method, params, callOptions).finally(() => {
				try {
					onHostCall(performance.now() - started, method);
				} catch {
					// Timing hook errors must never alter a host call's outcome.
				}
			});
		},
	};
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
	/** The compute plane, once linked (`useCompute`): it is made after this service, so each use reads it afresh. */
	const compute: { link?: HostComputeLink } = {};
	// Room given out on hosts that their reports don't count yet (`host-room.ts`).
	const room = createHostRoom({ clock });
	/** Writes what a host's hello says of it, and that `connection` is its last: only while that is still so (`heldStill`). */
	const recordHello = async (
		hostId: string,
		connection: string,
		heldStill: () => Promise<boolean>,
		says: (latest: HostRecord) => HostRecord,
	): Promise<{ readonly before: HostRecord; readonly reported: HostRecord }> => {
		for (;;) {
			const before = await store.getHost(hostId);
			if (before === undefined || before.revoked) throw new Error("This host is revoked");
			// Asked once its record is read: another connection since has yet to write its own there, or the write finds it has.
			if (!(await heldStill())) throw new Error("A newer connection for the host took over");
			let changed = false;
			const reported = await store.updateHost(hostId, (latest) => {
				changed = latest.connection !== before.connection;
				return changed ? undefined : { ...says(latest), connection };
			});
			if (changed) continue;
			if (reported === undefined || reported.revoked) throw new Error("This host is revoked");
			return { before, reported };
		}
	};
	/** `heldStill`: whether the connection it came on is still the host's last. `came`: what `reports.onHello` gave it. */
	const hello = async (
		hostId: string,
		connection: string,
		message: HostHello,
		heldStill: () => Promise<boolean>,
		came: HelloReports,
	): Promise<void> => {
		const facts = parseHostFacts(message.facts);
		if (!facts.ok) throw new Error(`The hello's facts aren't valid: ${facts.reason}`);
		const capacity = parseHostCapacity(message.capacity);
		if (!capacity.ok) throw new Error(`The hello's capacity isn't valid: ${capacity.reason}`);
		if (message.sandboxes !== null && message.sandboxes !== undefined && !Array.isArray(message.sandboxes)) {
			throw new Error("The hello's sandboxes aren't a list");
		}
		const now = clock.now();
		// Only what the host reports: what an operator set meanwhile (its name, labels, drain) stands.
		const { before, reported } = await recordHello(hostId, connection, heldStill, (latest) => ({
			...latest,
			facts: facts.value,
			capacity: capacity.value,
			capacityAt: now,
			lastSeenAt: now,
		}));
		heartbeats.onHello(hostId, capacity.value, now);
		holdings.onHello(hostId, capacity.value, now);
		await welcomes.onHello(before, reported, now);
		holdings.recordHoldings(hostId, now, capacity.value);
		room.reported(hostId);
		// Go marshals an empty list as null (kantel-host 0.1.0-dev on a host with no sandboxes).
		const sandboxes = message.sandboxes ?? [];
		const { held, leftovers } = await reports.reconcile(hostId, sandboxes, facts.value, reported, heldStill, came);
		snapshots.onHello(hostId, facts.value.features);
		await copies.onHello(hostId, leftovers, held);
		if (held.size > 0) {
			log(`[hosts] host ${hostId} holds sandboxes Kantel didn't place: ${[...held.keys()].slice(0, 10).join(", ")}`);
		}
		log(`[hosts] host ${hostId} connected (${facts.value.version}, ${sandboxes.length} sandboxes)`);
	};

	const cluster = options.cluster;
	const saidSince = createSaidSince();
	const { linked, linkOf, stillHolds, unlinked } = createHostLinks({ cluster, report });
	// What hosts say they use (`usage-ticks.ts`).
	const usageTicks = createUsageTicks({ compute, cluster, clock, log, report });
	const local = (options.hub ?? createHostHub)({
		// What hosts ask of the compute plane, and tell it (`compute-relays.ts`).
		...createComputeRelays({ store, compute, report }),
		async onHello(hostId, message) {
			// First: whatever an earlier connection still has to say of it isn't taken from here on (`stillHolds`), before
			// this one changes anything by what it says. And before the welcome, so no replica routes elsewhere once the host
			// takes calls here.
			const link = linked(hostId);
			const heldStill = stillHolds(hostId, link);
			const came = reports.onHello(hostId);
			const claim = await link.claim.catch((error: unknown) => {
				link.settle(false);
				throw error;
			});
			try {
				await hello(hostId, link.connection, message, heldStill, came);
				link.settle(true);
			} catch (error) {
				link.settle(false);
				// Its own: a later connection, which may be why it is refused, keeps the host.
				cluster?.release(hostId, claim);
				throw error;
			}
			welcomes.imagesTold(hostId);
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
			const capacity = holdings.withCarriedHoldings(hostId, rawCapacity, receivedAt);
			room.reported(hostId);
			welcomes.onHeartbeat(hostId);
			snapshots.readSnapshots(hostId);
			reports.onHeartbeat(hostId);
			copies.onHeartbeat(hostId, receivedAt);
			heartbeats.onHeartbeat(hostId, capacity, receivedAt);
			holdings.recordHoldings(hostId, receivedAt, rawCapacity);
		},
		onEvent(hostId, event, frame) {
			saidSince.heard(hostId, event.sandbox?.id, frame);
			reports.onEvent(hostId, event, (sandboxId) => saidSince.written(hostId, sandboxId));
		},
		async diskLocate(hostId, params) {
			const locate = () => {
				// A move's export: where it is the registry knows, not the catalogue.
				if (params.kind === "sandbox" || params.kind === SANDBOX_MEMORY_KIND) return moves.locateMove(hostId, params);
				if (compute.link?.locateDisk === undefined) {
					throw new KantelError("not_supported", "The compute plane keeps no disk catalogue here");
				}
				return compute.link.locateDisk(hostId, params);
			};
			const located = await unlessRevoked(store, hostId, locate());
			if (located === undefined) throw new KantelError("not_found", "This host is revoked");
			return located.answer;
		},
		async placedOn(hostId, sandboxId, placed) {
			const placement = await store.getPlacement(sandboxId);
			if (placement === undefined || !isPlaced(placement, { hostId })) return false;
			return placed === undefined || samePlacement(placement, placed);
		},
		onUsage: usageTicks.onUsage,
		onDisconnected(hostId) {
			log(`[hosts] host ${hostId} disconnected`);
			returning.dropped(hostId);
			snapshots.onDisconnected(hostId);
			welcomes.onDisconnected(hostId);
			copies.onDisconnected(hostId);
			reports.onDisconnected(hostId);
			heartbeats.onDisconnected(hostId);
			holdings.onDisconnected(hostId);
			unlinked(hostId);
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
			await runFences(hostId, (method, params, callOptions) =>
				deletionTold(method, params, () => call(method, params, callOptions)),
			);
		},
		onWelcomed(hostId) {
			returning.welcomed(hostId);
			records.hostWelcomed(hostId);
			reports.onWelcomed(hostId);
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
	/**
	 * What a host says of a sandbox before it answers its delete (that it deleted it, among others) comes on the same link:
	 * here, on the replica holding it, whichever asked. So all of it is applied before that one hears the answer, and none
	 * is still to be taken for word on what is placed there next.
	 */
	const deletionTold = async <T>(method: string, params: unknown, call: () => Promise<T>): Promise<T> => {
		if (method !== HostMethods.delete) return call();
		try {
			return await call();
		} finally {
			await reports.eventsApplied(String((params as { readonly sandboxId?: unknown }).sandboxId));
		}
	};
	// What every call goes through: one whose host's link drops waits for it and is asked again (`host-calls.ts`).
	// In multi-replica mode, a placement forwarded to this replica marks the host's next heartbeat to persist `lastSeenAt`
	// even if capacity returns to its prior values (e.g. create then delete before the next tick) so peer replicas clear
	// their reservations (`reservedOn`). Every egress a host is sent passes here, on the replica whose link it goes over.
	const called: typeof local = {
		...local,
		call<T = unknown>(hostId: string, method: string, params: unknown, callOptions?: CallOptions): Promise<T> {
			if (
				cluster !== undefined &&
				(method === HostMethods.create ||
					method === HostMethods.start ||
					method === HostMethods.resume ||
					method === HostMethods.upgrade)
			) {
				heartbeats.persistNext(hostId);
			}
			return deletionTold(method, params, async () => {
				// In one turn with the send, so by the link it goes over. With none there is nothing to fit: the hub says so.
				const features = local.features(hostId);
				const sent = features === undefined ? params : fitted(hostId, features, method, params);
				return local.call<T>(hostId, method, sent, callOptions);
			});
		},
		// Here too: a hub whose host's link is held elsewhere sends the opening itself, and not by `call`.
		async openFile(hostId, params, sink, opening) {
			const features = local.features(hostId);
			const sent = features === undefined ? params : fitted(hostId, features, HostMethods.fileOpen, params);
			return local.openFile(hostId, sent as typeof params, sink, opening);
		},
	};
	// A host connected here answers on the link it has here, if on any. One connected to another replica is on the one its
	// record names before the call: an answer that comes on a later one is left to that one's events.
	const spokenOn: SpokenOn = async (hostId, known) => ({
		hostId,
		connection: local.connected(hostId)
			? linkOf(hostId)?.connection
			: (known ?? (await store.getHost(hostId)))?.connection,
	});
	const records = createPlacementRecords({ store, clock });
	const { hostOf, placementOf, applyReport } = records;
	// Calls whose answer says how the sandbox is, recorded as they are answered (`stated-calls.ts`).
	const stated = createStatedCalls({
		store,
		connected: (hostId) => hub.connected(hostId),
		records,
		spokenOn,
		clock,
		saidSince,
	});
	// What other gateways pass on to this one, for the hosts connected here (`peer-calls.ts`).
	const forPeers = createHubForPeers({ hub: called, records, stated });
	const returning = createReliableHub(cluster === undefined ? called : cluster.route(called, forPeers), {
		host: (hostId) => store.getHost(hostId),
		now: () => clock.now(),
		callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
		closing: closing.signal,
		...(options.reconnectWaitMs === undefined ? {} : { waitMs: options.reconnectWaitMs }),
	});
	// Timed here, so a request's time on its host includes any wait for that host to be back.
	const hub = options.onHostCall === undefined ? returning.hub : timed(returning.hub, options.onHostCall);
	// A host another replica gained or lost: this one's answer for it changed only now, perhaps after a console here read
	// its sandboxes on the word of the replica that held it, so it's said again from here.
	cluster?.onRemoteChange((hostId) => compute.link?.hostConnection?.(hostId, hub.connected(hostId)));

	const onHost = createCheckedCalls({ store, hub });

	// Copies still to be deleted on their hosts, and lost hosts' fences (`left-copies.ts`).
	const copies = createLeftCopies({
		store,
		hub,
		onHost,
		compute,
		clustered: cluster !== undefined,
		clock,
		callTimeoutMs: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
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
		spokenOn,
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
		filePlace: options.filePlace,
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
	// What hosts say of their sandboxes (`sandbox-reports.ts`).
	const reports = createSandboxReports({
		linkOf,
		stillHolds,
		store,
		onHost,
		applyReport,
		forgetPlacement,
		compute,
		closing,
		pauseUnlessClosed,
		clock,
		log,
		report,
	});
	// Join tokens and the credentials hosts trade them for (`joining.ts`).
	const joining = createJoining({
		store,
		publicUrl: options.publicUrl,
		joinCommand: options.joinCommand,
		clock,
		log,
	});
	// Hosts as the operator sees them, and their updates (`host-views.ts`).
	const views = createHostViews({
		store,
		hub,
		hostOf,
		desiredVersion: options.desiredVersion,
		updateUrl: options.updateUrl,
		releases: options.releases,
		log,
	});
	const { view } = views;
	// What an operator changes of a host (`host-changes.ts`).
	const changes = createHostChanges({ store, hub, hostOf, view, welcomes, clock });
	// Calls to placed sandboxes, and their deletes (`sandbox-calls.ts`, `sandbox-deletes.ts`).
	const calls = createSandboxCalls({ hub, onHost, records, stated, compute });
	const deleteSandbox = createSandboxDeletes({ store, hub, onHost, placementOf, copies, reports, log });

	return {
		hub,
		stickyDelete: holdings.stickyDelete,
		objectFetch: holdings.objectFetch,
		diskFetch: holdings.diskFetch,
		stickyReports: holdings.stickyReports,
		createJoinToken: joining.createJoinToken,
		useJoinTokens: joining.useJoinTokens,
		useCompute(link) {
			compute.link = link;
		},
		recordSharedUsage: usageTicks.recordSharedUsage,
		register: joining.register,
		async bundle(hostId, sandboxId, digest) {
			if (compute.link?.bundle === undefined) throw new KantelError("unavailable", "This gateway keeps no bundles");
			return compute.link.bundle(hostId, sandboxId, digest);
		},
		authenticate: joining.authenticate,
		async list(listOptions) {
			return views.viewAll(await store.listHosts(), listOptions?.allocations !== false);
		},
		async get(hostId, getOptions) {
			return view(await hostOf(hostId), getOptions?.allocations !== false);
		},
		update: changes.update,
		updateAgent: views.updateAgent,
		checkForUpdates: views.checkForUpdates,
		async holds(hostId) {
			// In one read (`occupying`): an upgrade's handover moves its placement from one host to the other and records
			// the isolate to delete in one write, which one read sees before or after, on either host.
			return (await store.occupying(hostId)).length > 0;
		},
		revoke: changes.revoke,
		grantKeysChanged: welcomes.grantKeysChanged,
		poolChanged: welcomes.poolChanged,
		sandboxes: {
			streamsHere: (hostId) => local.connected(hostId),
			choose: placing.choose,
			create: placing.create,
			fork: placing.fork,
			upgrade: upgrades.upgrade,
			settleUpgrade: upgrades.settleUpgrade,
			move: moves.move,
			planMove: moves.planMove,
			settleMove: moves.settleMove,
			call: calls.call,
			delete: deleteSandbox,
			fence: copies.fence,
			placedOnHost: copies.placedOnHost,
			async placedIdsOn(hostId) {
				const placements = await store.occupying(hostId);
				return placements
					.filter(
						(placement) =>
							(placement.hostId === hostId && placement.state !== "lost" && placement.state !== "deleted") ||
							placement.move?.target === hostId ||
							placement.upgrade?.target === hostId,
					)
					.map((placement) => placement.sandboxId);
			},
			placement: records.placement,
			ask: reports.ask,
			openPort: calls.openPort,
			openFile: calls.openFile,
		},
		templates,
		close() {
			closing.abort();
			hub.closeAll(1001, "The control plane is stopping");
		},
	};
}

export { sizeOn };
