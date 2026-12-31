/**
 * The host registry and the compute plane's dispatch: join tokens, registration, the hosts' connections (through the
 * hub), the operator's view and changes, and sandboxes placed on hosts and reached through them.
 *
 * The public sandbox API (docs/site/src/content/docs/api/reference/sandboxes.md) is built over `sandboxes` here; this
 * package doesn't decide who may use which sandbox, only where it runs and how it is reached.
 */
import { rememberRoutedPlacement, takeRoutedPlacement } from "@kantel/compute";
import { type Clock, isKantelError, KantelError, systemClock } from "@kantel/contracts";
import { createCheckedCalls } from "./checked-calls.ts";
import type { HostCluster } from "./cluster.ts";
import type { HostBundle, HostComputeLink } from "./compute-link.ts";
import { parseHostCapacity, parseHostFacts, parseHostUsage } from "./facts.ts";
import { createHeartbeats } from "./heartbeats.ts";
import { createHoldings, type Holdings } from "./holdings.ts";
import { createReliableHub, type HostCallOptions, type ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost, unanswered } from "./host-errors.ts";
import { createHostRoom } from "./host-room.ts";
import { createHostSnapshots } from "./host-snapshots.ts";
import { createHostViews, type HostView, type HostViews } from "./host-views.ts";
import { createHostHub, type HostHub, type HostHubOptions } from "./hub.ts";
import { type CallOptions, DEFAULT_CALL_TIMEOUT_MS } from "./hub-calls.ts";
import type { HostLinkClose } from "./hub-connections.ts";
import type { FileOpenParams, OpenedFile, PortSink, PortStream } from "./hub-streams.ts";
import { shortId } from "./ids.ts";
import { createJoining, type Joining, labelsOf } from "./joining.ts";
import { createLeftCopies, type LeftCopies } from "./left-copies.ts";
import { runsMesh } from "./mesh.ts";
import { createMoves, type Moves, moveLiveVersion } from "./moves.ts";
import { createPlacementRecords, samePlacement } from "./placement-records.ts";
import { createPlacing, type Placing } from "./placing.ts";
import { HOST_CLOSE_REVOKED, type HostHello, HostMethods, SANDBOX_MEMORY_KIND } from "./protocol.ts";
import type { HostReleases } from "./releases.ts";
import { createSandboxReports, type SandboxReports } from "./sandbox-reports.ts";
import { sizeOn } from "./scheduler.ts";
import { type HostStore, isLeftover, type PlacementRecord } from "./store.ts";
import { createTemplateBuilds, type TemplateBuilds } from "./template-builds.ts";
import { createUpgrades, type Upgrades } from "./upgrades.ts";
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
			/** Any other method of a sandbox, on its host: stop, resume, exec, files, snapshots. */
			call<T = unknown>(
				sandboxId: string,
				method: string,
				params?: object,
				options?: CallOptions & { readonly hostId?: string },
			): Promise<T>;
			/**
			 * Deletes it where it is placed. With no placement, `not_found`, unless `options.hostId` names the host the compute
			 * plane's record says it is on: then it is settled by that host. Written off when the host is revoked or gone; deleted
			 * there when the host answers (one it no longer has is gone already); refused (`unavailable`) while the host can't be
			 * reached, so a disk that may still be on it isn't forgotten. One fenced (`fence`) whose host is away is done: its
			 * fence deletes it there when the host connects again. With `options.attempt`, only that attempt at making it ends
			 * (`LeftCopies.letGo`), and its place is free once its host has deleted what it made.
			 */
			delete(sandboxId: string, options?: { readonly hostId?: string; readonly attempt?: number }): Promise<void>;
			placement(sandboxId: string): Promise<PlacementRecord | undefined>;
			ask: SandboxReports["ask"];
			openPort(sandboxId: string, port: number, sink: PortSink): Promise<PortStream>;
			/**
			 * Opens a file of the sandbox as a stream on its host (`HostHub.openFile`). Not relayed between gateway replicas:
			 * `unavailable` when the host is connected to another one. `hostId`, when the caller just read it, skips looking
			 * up placement again.
			 */
			openFile(
				sandboxId: string,
				params: Omit<FileOpenParams, "sandboxId">,
				sink: PortSink,
				hostId?: string,
			): Promise<OpenedFile>;
		};
	/** Template snapshots, which hosts build and keep apart from sandboxes' snapshots (microVMs only). */
	readonly templates: TemplateBuilds;
	close(): void;
}

/** One connection of a host here, by its claim on the host among replicas. */
interface HostLink {
	claimed: boolean;
	claim: Promise<number | undefined>;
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
	/** When each host's last invalid usage tick was logged. */
	const badUsageLogged = new Map<string, number>();
	/** `heldStill`: whether the connection it came on is still the host's last. */
	const hello = async (hostId: string, message: HostHello, heldStill: () => Promise<boolean>): Promise<void> => {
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
		// Go marshals an empty list as null (kantel-host 0.1.0-dev on a host with no sandboxes).
		const sandboxes = message.sandboxes ?? [];
		const { held, leftovers } = await reports.reconcile(hostId, sandboxes, facts.value, reported, now, heldStill);
		snapshots.onHello(hostId, facts.value.features);
		await copies.onHello(hostId, leftovers, held);
		if (held.size > 0) {
			log(`[hosts] host ${hostId} holds sandboxes Kantel didn't place: ${[...held.keys()].slice(0, 10).join(", ")}`);
		}
		log(`[hosts] host ${hostId} connected (${facts.value.version}, ${sandboxes.length} sandboxes)`);
	};

	const cluster = options.cluster;
	/**
	 * The connection each host is on here, or was last: from its hello, and with its claim on the host (`cluster.claim`),
	 * made in the order the connections came. `claimed` once it has that.
	 */
	const links = new Map<string, HostLink>();
	const linked = (hostId: string): HostLink => {
		const before = links.get(hostId);
		const link: HostLink = { claimed: false, claim: Promise.resolve(undefined) };
		links.set(hostId, link);
		if (cluster !== undefined) {
			link.claim = Promise.resolve(before?.claim)
				.catch(() => undefined)
				.then(() => cluster.claim(hostId));
		}
		link.claim.then(
			() => {
				link.claimed = true;
			},
			() => undefined,
		);
		return link;
	};
	/** A connection's claim as it is now: the cluster may have had to make it again. */
	const claimOf = (hostId: string, link: HostLink) =>
		link.claimed && links.get(hostId) === link ? cluster?.claimOf(hostId) : link.claim;
	/**
	 * Whether `link`, the connection a host is on here now unless given, is still its last, whenever the answer is called:
	 * no other has been taken since, here or on another replica, though this one may have ended (what it said before it did
	 * still counts). Kept by counting connections, never by comparing clocks.
	 */
	const stillHolds = (hostId: string, link = links.get(hostId)): (() => Promise<boolean>) => {
		const claim = link === undefined ? undefined : claimOf(hostId, link);
		return async () =>
			links.get(hostId) === link && (cluster === undefined || (await cluster.holds(hostId, await claim)));
	};
	const local = (options.hub ?? createHostHub)({
		async onHello(hostId, message) {
			// First: whatever an earlier connection still has to say of it isn't taken from here on (`stillHolds`), before
			// this one changes anything by what it says. And before the welcome, so no replica routes elsewhere once the host
			// takes calls here.
			const link = linked(hostId);
			const heldStill = stillHolds(hostId, link);
			const claim = await link.claim;
			try {
				await hello(hostId, message, heldStill);
			} catch (error) {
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
			const capacity = holdings.withCarriedHoldings(hostId, rawCapacity);
			room.reported(hostId);
			welcomes.onHeartbeat(hostId);
			snapshots.readSnapshots(hostId);
			copies.onHeartbeat(hostId, receivedAt);
			heartbeats.onHeartbeat(hostId, capacity, receivedAt);
			holdings.recordHoldings(hostId, receivedAt, rawCapacity);
		},
		onEvent(hostId, event) {
			reports.onEvent(hostId, event);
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
		onUsed(sandboxId) {
			compute.link?.activity?.(sandboxId);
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
			const link = links.get(hostId);
			if (cluster !== undefined && link !== undefined) {
				const claim = claimOf(hostId, link);
				if (claim instanceof Promise) report(claim.then((made) => cluster.release(hostId, made)));
				else cluster.release(hostId, claim);
			}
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
	// their reservations (`reservedOn`).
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
			return deletionTold(method, params, () => local.call<T>(hostId, method, params, callOptions));
		},
	};
	const returning = createReliableHub(cluster === undefined ? called : cluster.route(called), {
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
	// What hosts say of their sandboxes (`sandbox-reports.ts`).
	const reports = createSandboxReports({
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
		async recordSharedUsage(hostId, usage) {
			if (compute.link?.recordUsage === undefined) return;
			const parsed = parseHostUsage(usage);
			if (!parsed.ok) throw new KantelError("invalid", `The usage tick isn't valid: ${parsed.reason}`);
			await compute.link.recordUsage(hostId, parsed.value, { shared: true });
		},
		register: joining.register,
		async bundle(hostId, sandboxId, digest) {
			if (compute.link?.bundle === undefined) throw new KantelError("unavailable", "This gateway keeps no bundles");
			return compute.link.bundle(hostId, sandboxId, digest);
		},
		authenticate: joining.authenticate,
		async list(listOptions) {
			const allocations = listOptions?.allocations !== false;
			return Promise.all((await store.listHosts()).map((host) => view(host, allocations)));
		},
		async get(hostId, getOptions) {
			return view(await hostOf(hostId), getOptions?.allocations !== false);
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
		updateAgent: views.updateAgent,
		checkForUpdates: views.checkForUpdates,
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
			async call<T>(
				sandboxId: string,
				method: string,
				params: object = {},
				callOptions?: CallOptions & { readonly hostId?: string },
			) {
				if (
					method === HostMethods.create ||
					method === HostMethods.fork ||
					method === HostMethods.portOpen ||
					method === HostMethods.fileOpen
				) {
					throw new KantelError("invalid", `${method} has its own entry point`);
				}
				if (method.startsWith("host.")) throw new KantelError("forbidden", "Host methods aren't a sandbox's");
				const { hostId: knownHostId, ...hubOptions } = callOptions ?? {};
				const placement =
					knownHostId === undefined
						? (takeRoutedPlacement<PlacementRecord>(sandboxId) ?? (await placementOf(sandboxId)))
						: undefined;
				const hostId = knownHostId ?? placement!.hostId;
				const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
				const result = await onHost<T>(hostId, method, { ...params, ...extra, sandboxId }, hubOptions);
				const state = method === HostMethods.stop ? "stopped" : (result as { state?: unknown } | undefined)?.state;
				if (
					typeof state === "string" &&
					(method === HostMethods.stop || (result as { id?: unknown }).id === sandboxId)
				) {
					const placed = placement ?? (await placementOf(sandboxId));
					const size = (result as { size?: unknown } | undefined)?.size;
					const tier = (result as { tier?: unknown } | undefined)?.tier ?? placed.tier;
					await applyReport(placed, tier, { state, size }, await store.getHost(placed.hostId));
				}
				return result;
			},
			async delete(sandboxId, deleteOptions) {
				// One attempt's only, while its sandbox may be made again: never by a call that names the sandbox alone.
				if (deleteOptions?.attempt !== undefined) return copies.letGo(sandboxId, deleteOptions.attempt);
				const placed = takeRoutedPlacement<PlacementRecord>(sandboxId) ?? (await store.getPlacement(sandboxId));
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
						if (unanswered(error)) await reports.eventsApplied(sandboxId);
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
					const ours = (latest: PlacementRecord) => samePlacement(latest, read);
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
			async placement(sandboxId) {
				const routed = takeRoutedPlacement<PlacementRecord>(sandboxId);
				if (routed !== undefined) return routed;
				const found = await store.getPlacement(sandboxId);
				if (found !== undefined) rememberRoutedPlacement(sandboxId, found);
				return found;
			},
			ask: reports.ask,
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
			async openFile(sandboxId, params, sink, knownHostId) {
				if (params.op !== "read" && params.op !== "write") throw new KantelError("invalid", "op is read or write");
				const hostId =
					knownHostId ?? (takeRoutedPlacement<PlacementRecord>(sandboxId) ?? (await placementOf(sandboxId))).hostId;
				// A file stream's bytes aren't relayed between replicas (`cluster.ts` relays calls and port streams only): the
				// compute service falls back to the file calls, which are.
				if (!local.connected(hostId) && hub.connected(hostId)) {
					throw new KantelError("not_supported", "File streams need the sandbox's host connected to this gateway");
				}
				try {
					return await hub.openFile(hostId, { ...params, sandboxId }, sink);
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
