/**
 * What each connected host is told: its welcome (its settings, images, grant keys and place in its pool's mesh) and its
 * mesh peers, on a change and, for a telling that was missed, on its heartbeats.
 */
import type { Clock } from "@kantel/contracts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import type { HostHub } from "./hub.ts";
import { meshAddressFor, meshPeerChanged, meshPeersAmong, meshPrefix, runsMesh } from "./mesh.ts";
import {
	type HostGrantKey,
	type HostMeshPeer,
	HostMethods,
	type HostWelcome,
	type HostWelcomeMesh,
} from "./protocol.ts";
import type { HostRecord, HostStore } from "./store.ts";

/** How often a connected host is told again which images Kantel wants it on (image patching): 15 minutes. */
export const IMAGES_REFRESH_MS = 15 * 60 * 1000;

/**
 * How often a connected host that runs the mesh has what it was last told of its pool's mesh checked against what it
 * should have now, on a heartbeat: a telling missed (a read that failed, a replica that couldn't be reached, a change
 * whose telling failed after it was written) is made good within this.
 */
export const MESH_REFRESH_MS = 60 * 1000;

/**
 * How often a connected host has the grant keys it was last told checked against the control plane's, on a heartbeat:
 * a rotation's telling missed, or one done on another replica's store write alone, is made good within this.
 */
export const GRANT_KEYS_REFRESH_MS = 60 * 1000;

export interface WelcomesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "remesh" | "rewelcome">;
	/** The hosts connected to this replica. */
	readonly local: Pick<HostHub, "call">;
	readonly compute: LinkedCompute;
	readonly heartbeatSeconds?: number;
	readonly desiredVersion?: string;
	readonly updateUrl?: string;
	readonly clock: Clock;
	readonly log: (message: string) => void;
	readonly report: (work: Promise<unknown>) => void;
}

export interface Welcomes {
	/**
	 * A pool's settings changed (its sync, as `HostComputeLink.poolSync` reads it now): each of its hosts that runs the
	 * mesh is sent its peers (none, with sync off) and its welcome again, which brings its mesh up or takes it down.
	 */
	poolChanged(poolId: string): Promise<void>;
	/**
	 * The control plane's grant keys changed (`ComputeHooks.grantKeys`): every host, wherever it is connected, is sent its
	 * welcome again, which carries them. A host missed is told on a heartbeat within `GRANT_KEYS_REFRESH_MS`.
	 */
	grantKeysChanged(): Promise<void>;
	welcomeNow(hostId: string): Promise<HostWelcome>;
	meshPeersNow(hostId: string): Promise<HostMeshPeer[] | undefined>;
	withMeshAddress(host: HostRecord): Promise<HostRecord>;
	rewelcome(host: HostRecord): void;
	remeshPool(poolId: string | undefined, except?: string): Promise<void>;
	tellMesh(work: Promise<void>): Promise<void>;
	/** Gives a host saying hello its mesh address, and tells its peers of it: as it was `before`, and has `reported`. */
	onHello(before: HostRecord, reported: HostRecord, now: number): Promise<void>;
	/** The welcome about to be made for the host carries the images it should be on. */
	imagesTold(hostId: string): void;
	onHeartbeat(hostId: string): void;
	endLegacyPools(hostId: string, reported: unknown): void;
	onDisconnected(hostId: string): void;
}

export function createWelcomes(options: WelcomesOptions): Welcomes {
	const { store, hub, local, compute, clock, log, report } = options;

	const baseWelcome = (host: HostRecord): HostWelcome => ({
		hostId: host.id,
		heartbeatSeconds: options.heartbeatSeconds ?? 15,
		...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		// Hosts keep no warm pools; an older one that keeps some makes no more on this (see `endLegacyPools`).
		pools: {},
		...(host.draining ? { draining: true } : {}),
		...(options.desiredVersion === undefined ? {} : { desiredVersion: options.desiredVersion }),
		...(options.updateUrl === undefined ? {} : { updateUrl: options.updateUrl }),
		// Ticks are acknowledged once this gateway's compute plane has taken them (`onUsage`): with none linked, nothing
		// would be, so the host is told nothing and does as with an older Kantel.
		...(compute.link?.recordUsage === undefined ? {} : { usageAcks: true }),
		// Signing decisions once it has stored them (`onSigning`), likewise.
		...(compute.link?.recordSigning === undefined ? {} : { signingAcks: true }),
		holdingsDelta: true,
		...(compute.link === undefined ? {} : { upstreamFetch: true }),
	});
	/**
	 * Whether a host may be in its pool's mesh as far as the host is concerned: it runs the mesh and is in a pool, with
	 * a compute plane linked that says which pools have sync on.
	 */
	const meshable = (host: HostRecord): host is HostRecord & { readonly poolId: string } =>
		runsMesh(host) && host.poolId !== undefined && compute.link?.poolSync !== undefined;

	/**
	 * The host as written with its mesh address in its pool: the one it has there, or a new one none of the pool's other
	 * hosts has (`mesh.ts`), written only while it is still in that pool without one. Unchanged for a host not meshable.
	 */
	const withMeshAddress = async (host: HostRecord): Promise<HostRecord> => {
		if (!meshable(host) || host.mesh?.poolId === host.poolId) return host;
		const poolId = host.poolId;
		const taken = new Set<string>();
		for (const other of await store.listHosts()) {
			if (other.id !== host.id && other.poolId === poolId && other.mesh?.poolId === poolId) {
				taken.add(other.mesh.address);
			}
		}
		const address = await meshAddressFor(poolId, host.id, taken);
		if (address === undefined) {
			log(`[hosts] no mesh address left for host ${host.id} in pool ${poolId}`);
			return host;
		}
		const written = await store.updateHost(host.id, (latest) =>
			latest.poolId !== poolId || latest.mesh?.poolId === poolId ? undefined : { ...latest, mesh: { poolId, address } },
		);
		return written ?? (await store.getHost(host.id)) ?? host;
	};

	/**
	 * The host's place in its pool's mesh, for its welcome: its address, the pool's prefix and its peers (every other
	 * host of the pool that runs the mesh, revoked ones not). Undefined for a host that doesn't run the mesh, isn't in a
	 * pool, or whose pool has sync off. Rejects when that can't be read: a welcome without the mesh takes the host's mesh
	 * down, so none is sent then (a hello is refused, and the host tries again; a rewelcome is skipped).
	 */
	const meshFor = async (
		host: HostRecord,
		/** The hosts to find its peers among: read now unless given. */
		hosts?: readonly HostRecord[],
	): Promise<HostWelcomeMesh | undefined> => {
		if (!meshable(host)) return undefined;
		if ((await compute.link?.poolSync?.(host.poolId)) !== true) return undefined;
		const addressed = await withMeshAddress(host);
		if (addressed.mesh === undefined || addressed.mesh.poolId !== host.poolId) return undefined;
		return {
			address: addressed.mesh.address,
			prefix: await meshPrefix(host.poolId),
			peers: meshPeersAmong(addressed, hosts ?? (await store.listHosts())),
		};
	};

	/**
	 * The host's mesh peers now, for `mesh.peers`: undefined for a host that doesn't run the mesh or isn't in a pool
	 * (nothing is sent), none while its pool has sync off.
	 */
	const meshPeersNow = async (hostId: string): Promise<HostMeshPeer[] | undefined> => {
		const host = await store.getHost(hostId);
		if (host === undefined || !meshable(host)) return undefined;
		const peers =
			(await compute.link?.poolSync?.(host.poolId)) === true ? meshPeersAmong(host, await store.listHosts()) : [];
		const told = meshTold.get(hostId);
		if (told !== undefined) meshTold.set(hostId, { ...told, peers: JSON.stringify(peers) });
		return peers;
	};

	/**
	 * What each host that runs the mesh, connected here, was last told of its pool's mesh: its address and prefix (none,
	 * its mesh down) by its last welcome, and its peers by that or a later `mesh.peers`.
	 */
	const meshTold = new Map<
		string,
		{ readonly mesh?: { readonly address: string; readonly prefix: string }; readonly peers?: string }
	>();
	/** When each host's mesh was last checked (`reconcileMesh`). */
	const meshCheckedAt = new Map<string, number>();
	/**
	 * Every host, as read for the checks of one `MESH_REFRESH_MS`: one read of the registry a pass for all the hosts
	 * connected here, not one each. A check that finds a difference has the hub read afresh what it sends, so a stale
	 * read sends nothing stale, and a difference it misses is found on the next pass.
	 */
	let meshHosts: { readonly at: number; readonly read: Promise<HostRecord[]> } | undefined;
	const meshHostsNow = (): Promise<HostRecord[]> => {
		const at = clock.now();
		if (meshHosts === undefined || at - meshHosts.at >= MESH_REFRESH_MS) {
			const read = store.listHosts();
			meshHosts = { at, read };
			read.catch(() => {
				if (meshHosts?.read === read) meshHosts = undefined;
			});
		}
		return meshHosts.read;
	};

	/**
	 * Tells a host connected here what it should have of its pool's mesh now, where that differs from what it was last
	 * told, every `MESH_REFRESH_MS` on its heartbeat: its welcome again when its mesh should come up, go down or move,
	 * else its peers when they differ. So a telling missed is made good: the tellings on a change are only the fast way.
	 * A read that fails is tried on a later heartbeat.
	 */
	const reconcileMesh = (hostId: string) => {
		const told = meshTold.get(hostId);
		if (told === undefined || compute.link?.poolSync === undefined) return;
		const at = clock.now();
		if (at - (meshCheckedAt.get(hostId) ?? Number.NEGATIVE_INFINITY) < MESH_REFRESH_MS) return;
		meshCheckedAt.set(hostId, at);
		report(
			(async () => {
				const hosts = await meshHostsNow();
				const host = hosts.find((each) => each.id === hostId);
				if (host === undefined || host.revoked) return;
				const wanted = await meshFor(host, hosts);
				if (wanted?.address !== told.mesh?.address || wanted?.prefix !== told.mesh?.prefix) {
					rewelcome(host);
				} else if (wanted !== undefined && JSON.stringify(wanted.peers) !== told.peers) {
					hub.remesh(hostId);
				}
			})(),
		);
	};

	/**
	 * The grant keys each host connected here was last told by a welcome, as their IDs in order ("" none), and when a key
	 * it was told of begins signing, if one does: its welcome is due again then, with that key first.
	 */
	const grantKeysTold = new Map<string, { readonly ids: string; readonly due?: number }>();
	/** When each host's grant keys were last checked (`reconcileGrantKeys`). */
	const grantKeysCheckedAt = new Map<string, number>();
	const grantKeyIds = (keys: readonly HostGrantKey[] | undefined) => (keys ?? []).map((key) => key.id).join(" ");
	/** The grant keys as read for the checks of one `GRANT_KEYS_REFRESH_MS`: one read a pass for every host here. */
	let grantKeysRead: { readonly at: number; readonly read: Promise<string> } | undefined;
	const grantKeysNow = (read: () => Promise<readonly HostGrantKey[] | undefined>): Promise<string> => {
		const at = clock.now();
		if (grantKeysRead === undefined || at - grantKeysRead.at >= GRANT_KEYS_REFRESH_MS) {
			const reading = read().then(grantKeyIds);
			grantKeysRead = { at, read: reading };
			reading.catch(() => {
				if (grantKeysRead?.read === reading) grantKeysRead = undefined;
			});
		}
		return grantKeysRead.read;
	};

	/**
	 * Sends a host connected here its welcome again when the grant keys it was last told aren't the control plane's now,
	 * every `GRANT_KEYS_REFRESH_MS` on its heartbeat, and on the first heartbeat after a key it was told of begins signing:
	 * a rotation's telling that missed it, a published key now signing, a rotated-out key whose time is up, or a welcome
	 * that went without them when they couldn't be read. A read that fails is tried on a later pass.
	 */
	const reconcileGrantKeys = (hostId: string) => {
		const told = grantKeysTold.get(hostId);
		const read = compute.link?.grantKeys;
		if (told === undefined || read === undefined) return;
		const at = clock.now();
		// A key it was told of begins signing: checked on this heartbeat, with a read of its own, so a host that holds one
		// key only (from before rotation) has the new one within seconds.
		const due = told.due !== undefined && told.due <= at;
		if (!due && at - (grantKeysCheckedAt.get(hostId) ?? Number.NEGATIVE_INFINITY) < GRANT_KEYS_REFRESH_MS) return;
		grantKeysCheckedAt.set(hostId, at);
		report(
			(async () => {
				if (!due && (await grantKeysNow(read)) === told.ids) return;
				// Read again before telling: the pass's read may be from before a change this host was told already.
				const latest = grantKeyIds(await read());
				const known = grantKeysTold.get(hostId);
				if (latest === known?.ids) {
					// Nothing new yet (the control plane's clock behind this one's): the regular check follows it from here.
					if (known?.due !== undefined) grantKeysTold.set(hostId, { ids: known.ids });
					return;
				}
				const host = await store.getHost(hostId);
				if (host !== undefined && !host.revoked) rewelcome(host);
			})(),
		);
	};

	/** Runs a telling of hosts on a change, logging rather than failing it: `reconcileMesh` makes good one that fails. */
	const tellMesh = async (work: Promise<void>) => {
		await work.catch((error: unknown) => {
			log(
				`[hosts] couldn't tell hosts of a mesh change (made good later): ${error instanceof Error ? error.message : String(error)}`,
			);
		});
	};

	/**
	 * Sends every host of a pool that runs the mesh its peers again, but `except`: one of them joined, left, was revoked
	 * or has a new key, address or endpoints. Nothing while the pool has sync off: its hosts' meshes are down. Each is
	 * asked of the hub whether or not it looks connected here: the hub finds the replica holding it as it is now, and one
	 * still saying hello has its welcome read again once sent.
	 */
	const remeshPool = async (poolId: string | undefined, except?: string) => {
		if (poolId === undefined || (await compute.link?.poolSync?.(poolId)) !== true) return;
		for (const member of await store.listHosts()) {
			if (member.id === except || member.poolId !== poolId || !runsMesh(member)) continue;
			hub.remesh(member.id);
		}
	};

	/**
	 * Sends a host its welcome again. The hub reads it afresh (`welcomeNow`), here or on the replica holding the host, so
	 * the welcome handed over is never what is sent: the record's own fields will do, with no mesh to read.
	 */
	const rewelcome = (host: HostRecord) => hub.rewelcome(host.id, baseWelcome(host));

	/** What `read` answers, or undefined (logged) when it fails: the welcome goes without it. */
	const welcomePart = <T>(host: HostRecord, what: string, read: (() => Promise<T | undefined>) | undefined) =>
		read === undefined
			? undefined
			: read().catch((error: unknown) => {
					log(
						`[hosts] no ${what} in host ${host.id}'s welcome: ${error instanceof Error ? error.message : String(error)}`,
					);
					return undefined;
				});
	// With image patching, the grant key and the mesh all off the welcome is made at once, as before: no await between a
	// hello and its answer.
	const welcomeFor = (host: HostRecord): HostWelcome | Promise<HostWelcome> => {
		const base = baseWelcome(host);
		const images = welcomePart(host, "images", compute.link?.images);
		const grantKeys = welcomePart(host, "grant keys", compute.link?.grantKeys);
		// The mesh isn't left out when it can't be read, as the others are: a welcome without it takes the host's mesh down
		// (`meshFor`).
		const mesh = meshable(host) ? meshFor(host) : undefined;
		if (images === undefined && grantKeys === undefined && mesh === undefined) return base;
		return Promise.all([images, grantKeys, mesh]).then(([images, grantKeys, mesh]) => ({
			...base,
			...(images === undefined ? {} : { images }),
			// The key that signs as `grantKey` too, for hosts from before rotation.
			...(grantKeys?.[0] === undefined ? {} : { grantKey: grantKeys[0].publicKey, grantKeys }),
			...(mesh === undefined ? {} : { mesh }),
		}));
	};

	/**
	 * When each host connected here was last told the images Kantel wants it on (image patching). A host that stays
	 * connected is told again on a heartbeat once `IMAGES_REFRESH_MS` have passed: a release published since its hello
	 * reaches it, and one it failed to take is tried again, without waiting for it to reconnect.
	 */
	const imagesToldAt = new Map<string, number>();

	const refreshImages = (hostId: string) => {
		if (compute.link?.images === undefined) return;
		const now = clock.now();
		const told = imagesToldAt.get(hostId);
		if (told === undefined) {
			imagesToldAt.set(hostId, now);
			return;
		}
		if (now - told < IMAGES_REFRESH_MS) return;
		imagesToldAt.set(hostId, now);
		report(
			(async () => {
				const host = await store.getHost(hostId);
				if (host === undefined || host.revoked) return;
				// No images (the index can't be read): nothing new to say, and the host keeps what it has. Else the hub works out
				// its whole welcome, as it is sent.
				if ((await welcomePart(host, "images", compute.link?.images)) !== undefined) rewelcome(host);
			})(),
		);
	};

	/**
	 * A welcome is the host as written once it is claimed, with a drain an operator set while it reconciled; one set
	 * after this read reaches the hub's `rewelcome` (routed here, now it is claimed), which reads it again after this one.
	 */
	const welcomeNow = async (hostId: string): Promise<HostWelcome> => {
		const latest = await store.getHost(hostId);
		if (latest === undefined || latest.revoked) throw new Error("This host is revoked");
		// What it is told of the mesh, for `reconcileMesh`: only a host that runs it. A welcome made at once is answered at
		// once, with no await more than before.
		const noted = (welcome: HostWelcome): HostWelcome => {
			const due = welcome.grantKeys?.find((key) => key.from !== undefined)?.from;
			grantKeysTold.set(hostId, { ids: grantKeyIds(welcome.grantKeys), ...(due === undefined ? {} : { due }) });
			const mesh = welcome.mesh;
			if (!runsMesh(latest)) meshTold.delete(hostId);
			else if (mesh === undefined) meshTold.set(hostId, {});
			else {
				meshTold.set(hostId, {
					mesh: { address: mesh.address, prefix: mesh.prefix },
					peers: JSON.stringify(mesh.peers),
				});
			}
			return welcome;
		};
		const welcome = welcomeFor(latest);
		return welcome instanceof Promise ? welcome.then(noted) : noted(welcome);
	};

	/** When each host still reporting warm machines was last told to keep none. */
	const poolsEnded = new Map<string, number>();
	/**
	 * A host from before warm pools were removed that still reports warm machines is told to keep none, by the call it
	 * knows, not only by its welcome: its pools may come from a welcome sent before this control plane, on a connection
	 * still open. Once a minute at most, until it reports none. That kantel-host has no call that ends an idle warm VM:
	 * told this, it makes no more, its next create of that size takes the one it has, and its update (a version that
	 * clears its old pool directory on start) or restart ends the rest.
	 */
	const endLegacyPools = (hostId: string, reported: unknown) => {
		const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
		const warm = isRecord(reported) ? reported.warm : undefined;
		const keeps = isRecord(warm) && Object.values(warm).some((count) => typeof count === "number" && count > 0);
		if (!keeps) {
			poolsEnded.delete(hostId);
			return;
		}
		const at = clock.now();
		if (at - (poolsEnded.get(hostId) ?? Number.NEGATIVE_INFINITY) < 60_000) return;
		poolsEnded.set(hostId, at);
		log(`[hosts] host ${hostId} still keeps warm machines; telling it to keep none`);
		report(local.call(hostId, HostMethods.legacyPools, {}));
	};

	return {
		welcomeNow,
		meshPeersNow,
		withMeshAddress,
		rewelcome,
		remeshPool,
		tellMesh,
		async onHello(before, reported, now) {
			const hostId = reported.id;
			// Its place in its pool's mesh: its address given before its peers are told of it, and they are told when it is
			// new to them, or its key, address or endpoints changed (a reinstall makes a new key; a move of network, new
			// endpoints).
			const addressed = await withMeshAddress(reported).catch((error: unknown) => {
				log(`[hosts] no mesh address for host ${hostId}: ${error instanceof Error ? error.message : String(error)}`);
				return reported;
			});
			if (meshPeerChanged(before, addressed)) report(tellMesh(remeshPool(addressed.poolId, hostId)));
			meshCheckedAt.set(hostId, now);
		},
		imagesTold(hostId) {
			imagesToldAt.set(hostId, clock.now());
		},
		onHeartbeat(hostId) {
			refreshImages(hostId);
			reconcileMesh(hostId);
			reconcileGrantKeys(hostId);
		},
		endLegacyPools,
		onDisconnected(hostId) {
			imagesToldAt.delete(hostId);
			poolsEnded.delete(hostId);
			meshTold.delete(hostId);
			meshCheckedAt.delete(hostId);
			grantKeysTold.delete(hostId);
			grantKeysCheckedAt.delete(hostId);
		},
		async grantKeysChanged() {
			// Every host, as `poolChanged` asks each: the hub finds the replica holding it, and reads its welcome afresh there.
			grantKeysRead = undefined;
			for (const host of await store.listHosts()) {
				if (!host.revoked) rewelcome(host);
			}
		},
		async poolChanged(poolId) {
			if (compute.link?.poolSync === undefined) return;
			for (const member of await store.listHosts()) {
				if (member.poolId !== poolId || !runsMesh(member)) continue;
				// Its peers (none with sync off), then its welcome, which brings its mesh up with them or takes it down. Asked
				// of the hub whether or not it looks connected here, as `remeshPool` does.
				hub.remesh(member.id);
				rewelcome(member);
			}
		},
	};
}
