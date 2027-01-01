/**
 * Hosts as their administrators have them, the deployment's or an account's own: joined, shown, changed, updated and
 * revoked, with what a revocation does to the sandboxes on one; and the public URL and grant keys hosts join by.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import { actingAccount, type Principal, requireScope } from "./auth.ts";
import type { BackendDiskUsage, SandboxBackend } from "./backend.ts";
import { offered } from "./capabilities.ts";
import { GRANT_KEY_UNAVAILABLE, type GrantKeyring } from "./disk-grant-keys.ts";
import type { DiskHolders } from "./disk-holders.ts";
import { ANY_TIME, NEVER, SWEEP_AGAIN_MS } from "./due.ts";
import { evacuationProgress } from "./evacuations.ts";
import type { Events } from "./events.ts";
import { isUpdating } from "./host-records.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import { type PoolRecords, poolOwnerOf } from "./pools.ts";
import { portsAfter } from "./ports-kept.ts";
import { LISTED_STATES, type SandboxRecords } from "./sandbox-records.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { recordedHost } from "./snapshot-refs.ts";
import {
	type ComputeStore,
	OPERATOR_POOLS,
	type SavedSnapshotDisk,
	type StoredHost,
	type StoredJoinToken,
	type StoredSandbox,
} from "./store.ts";
import type { TemplateService } from "./templates.ts";
import type { Usage } from "./usage.ts";
import { randomId, randomSecret, sha256Hex } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/** A sandbox's reason once its host is revoked (`strandOn`). */
export const HOST_REVOKED_REASON = "Its host was revoked, so it can't be reached; delete it to write it off";
/** A host whose credential no running backend holds (an account's own, account hosts off) can't be revoked. */
export const HOST_NOT_REVOCABLE =
	"This host's credential is kept by a part of the deployment that is off (account hosts); turn it on to revoke the host";

/**
 * The join command shown with a host join token: the host installer (`apps/host/install.sh`), which downloads
 * kantel-host from Kantel's latest GitHub Release, checks that Kantel's release workflow built it and runs its `install`.
 * It comes from kantel.dev, which is deployed from main: from the release, whoever could replace the binary could
 * replace what checks it too. It pastes into bash, zsh and fish alike.
 */
export const DEFAULT_HOST_JOIN_COMMAND =
	"curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url {url} --token {token}";
/** The states a revoked host's sandbox is moved to `error` from (`strandOn`): a delete under way is left to it. */
const STRANDABLE: readonly computeSchema.SandboxState[] = ["starting", "running", "stopping", "stopped", "paused"];

/**
 * A host the join command can carry as plain data: a DNS name (an international one in its punycode form, as the URL
 * parser writes it) or an IPv4 address, or an IPv6 literal in brackets. The URL parser alone lets through hosts such as
 * `$(id).example.com`, which a shell would run when the command is pasted.
 */
const PLAIN_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$|^\[[0-9a-f:.]+\]$/;

/**
 * A public URL as an origin, `https://kantel.example.com`: http(s), with nothing after the host but a trailing slash,
 * and a host that's a DNS name or an IP address, so the origin goes into a shell command as data.
 */
export function publicOrigin(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		throw new KantelError("invalid", "The public URL is not a URL, such as https://kantel.example.com");
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new KantelError("invalid", "The public URL starts with https:// or http://");
	}
	if (
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.pathname !== "/" ||
		parsed.search !== "" ||
		parsed.hash !== ""
	) {
		throw new KantelError("invalid", "The public URL is an origin, with no path, such as https://kantel.example.com");
	}
	if (!PLAIN_HOST.test(parsed.hostname)) {
		throw new KantelError(
			"invalid",
			"The public URL's host is a domain name or an IP address, such as kantel.example.com",
		);
	}
	return parsed.origin;
}

/** Whether only a host on the same machine could reach `url`: `127.0.0.1`, `localhost`, `::1` or `0.0.0.0`. */
export function isLoopbackUrl(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		/^127\.\d+\.\d+\.\d+$/.test(host) ||
		host === "[::1]" ||
		host === "0.0.0.0"
	);
}

type HostAdminRoutes =
	| "listHosts"
	| "createHostJoinToken"
	| "getPublicUrl"
	| "setPublicUrl"
	| "getGrantKeys"
	| "rotateGrantKey"
	| "getHost"
	| "updateHost"
	| "updateHostAgent"
	| "checkHostUpdates"
	| "revokeHost"
	| "createAccountJoinToken"
	| "listAccountHosts"
	| "getAccountHost"
	| "updateAccountHost"
	| "updateAccountHostAgent"
	| "removeAccountHost";

export type HostAdminHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, HostAdminRoutes>;

export interface HostAdminOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** The control plane's public URL, where the deployment sets it, else the request's origin. */
	readonly publicUrl?: string;
	/** The join command shown with a join token (`ComputeServiceOptions.hostJoinCommand`). */
	readonly hostJoinCommand?: string;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "withState">;
	readonly hosts: HostRegistry;
	readonly pools: Pick<PoolRecords, "poolIn">;
	readonly templates: Pick<TemplateService, "markDirty">;
	readonly diskHolders: DiskHolders;
	readonly snapshotBytes: Pick<SnapshotBytes, "keepEverySnapshotsCopies" | "savedRefsOn">;
	readonly usage: Pick<Usage, "catchUpUsage" | "hostSparklines">;
	readonly once: Idempotency["once"];
	readonly fence: Pick<AccountFence, "boundTo">;
	readonly saying: Events["saying"];
	/** Asks the deployment to wake at a time, for a revocation to be finished. */
	readonly wake: (at: number) => Promise<void>;
	/** Tells the GitHub runner broker a host takes sandboxes again. */
	readonly tellRunnersOfHost: (hostId: string) => Promise<void>;
}

export interface HostAdmin {
	readonly handlers: HostAdminHandlers;
	/** Changes a host as `updateHost` does, for a caller already allowed to. */
	changeHost(
		host: StoredHost,
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			readonly pool?: string;
			readonly savedSnapshotBytesLimit?: number | null;
		},
	): Promise<computeSchema.Host>;
	revokeStoredHost(host: StoredHost): Promise<computeSchema.Host>;
	/**
	 * Finishes each revocation whose gateway went, or failed, after it ended the host's credential. Answers when to look
	 * again: any time with one that couldn't be finished, else `NEVER`.
	 */
	finishRevocations(): Promise<number>;
	publicUrlView(request: Request): Promise<computeSchema.PublicUrl>;
}

export function createHostAdmin(options: HostAdminOptions): HostAdmin {
	const { boundTo } = options.fence;
	const { store, backend, now, pools, templates, diskHolders, once, saying, tellRunnersOfHost, wake } = options;
	const { keepGoing } = options.work;
	const { withState } = options.records;
	const {
		accountHostFor,
		ensureHosts,
		hostFor,
		hostMemoryOf,
		hostMeshOf,
		moveHost,
		refusesNewVms,
		requireAccountHosts,
	} = options.hosts;
	const { keepEverySnapshotsCopies } = options.snapshotBytes;
	const { catchUpUsage, hostSparklines } = options.usage;

	/**
	 * Saved snapshots grouped by host for `diskView`, read once for a whole host list: each host's set of saved refs (for
	 * hosts that split disk use by snapshot) and its non-isolate saved refs with max recorded `sizeBytes` (for backends
	 * that don't split). Any legacy record naming no host directly is resolved in one batched sandbox lookup.
	 */
	async function groupSavedSnapshots(snapshots: readonly SavedSnapshotDisk[]) {
		const savedRefsByHost = new Map<string, Set<string>>();
		const microvmSavedByHost = new Map<string, Map<string, number>>();
		if (snapshots.length === 0) return { savedRefsByHost, microvmSavedByHost };
		const unresolvedSandboxIds: string[] = [];
		for (const snapshot of snapshots) {
			if (recordedHost(snapshot) === undefined && snapshot.sandboxId !== undefined) {
				unresolvedSandboxIds.push(snapshot.sandboxId);
			}
		}
		const sandboxHost =
			unresolvedSandboxIds.length === 0
				? undefined
				: new Map((await store.sandboxesRead(unresolvedSandboxIds)).map((sandbox) => [sandbox.id, sandbox.hostId]));
		for (const snapshot of snapshots) {
			const hostId =
				recordedHost(snapshot) ?? (snapshot.sandboxId === undefined ? undefined : sandboxHost?.get(snapshot.sandboxId));
			if (hostId === undefined) continue;
			let refs = savedRefsByHost.get(hostId);
			if (refs === undefined) {
				refs = new Set();
				savedRefsByHost.set(hostId, refs);
			}
			refs.add(snapshot.ref);
			// An isolate's snapshots are among its sandbox's files on the host, not its snapshots.
			if (snapshot.sandboxType !== "isolate") {
				let sizes = microvmSavedByHost.get(hostId);
				if (sizes === undefined) {
					sizes = new Map();
					microvmSavedByHost.set(hostId, sizes);
				}
				sizes.set(snapshot.ref, Math.max(sizes.get(snapshot.ref) ?? 0, snapshot.sizeBytes ?? 0));
			}
		}
		return { savedRefsByHost, microvmSavedByHost };
	}

	/**
	 * A host's disk as the API answers it (`Host.diskUsage`): the snapshots the host measured, split by this plane's
	 * records, as the host can't tell (`BackendDiskUsage`). Saved: what the saved records on it hold of the files the
	 * host counted as snapshots, by its split by snapshot in this very measure (each saved ref's own files, and each
	 * group a saved one holds, once), so files it counted elsewhere first (a stop's memory, a bundle drive, another
	 * filesystem's) are in neither; automatic: the rest. A ref its split doesn't name (an isolate's, whose snapshots are
	 * its sandbox's files) counts nothing. From a backend that doesn't split, the records' sizes, at most the snapshots
	 * in all. For display only: the limit counts by full sizes (`savedBytesOver`).
	 */
	function diskView(
		hostId: string,
		measure: BackendDiskUsage,
		grouped: {
			readonly savedRefsByHost: ReadonlyMap<string, ReadonlySet<string>>;
			readonly microvmSavedByHost: ReadonlyMap<string, ReadonlyMap<string, number>>;
		},
	): computeSchema.HostDiskUsage {
		const { snapshotsBytes, snapshotOwnBytes, snapshotShared, ...rest } = measure;
		let saved = 0;
		if (snapshotOwnBytes !== undefined) {
			const held = grouped.savedRefsByHost.get(hostId);
			if (held !== undefined) {
				for (const ref of held) saved += snapshotOwnBytes[ref] ?? 0;
				for (const group of snapshotShared ?? []) {
					if (group.refs.some((ref) => held.has(ref))) saved += group.bytes;
				}
			}
		} else {
			const microvm = grouped.microvmSavedByHost.get(hostId);
			if (microvm !== undefined) {
				for (const size of microvm.values()) saved += size;
			}
		}
		saved = Math.min(saved, snapshotsBytes);
		return { ...rest, savedSnapshotsBytes: saved, automaticSnapshotsBytes: snapshotsBytes - saved };
	}

	/** Builds views for `hosts` together in a constant number of reads, regardless of how many hosts there are. */
	async function hostViews(hosts: readonly StoredHost[], scope: "all" | "subset"): Promise<computeSchema.Host[]> {
		if (hosts.length === 0) return [];
		await catchUpUsage();
		const hostIds = hosts.map((host) => host.id);
		const anyDisk = hosts.some((host) => host.diskUsage !== undefined);
		const [placed, evacuations, savedSnapshots] = await Promise.all([
			scope === "all" ? store.listHostAllocatedSandboxes() : store.listHostAllocatedSandboxes(hostIds),
			hosts.length === 1
				? store.evacuations.get(hosts[0]!.id).then((evac) => (evac === undefined ? [] : [evac]))
				: hosts.length <= 80
					? store.evacuations.list(undefined, { id: hostIds })
					: store.evacuations.list(),
			anyDisk ? store.listSavedSnapshotsForDisk() : Promise.resolve([]),
		]);
		const allocatedByHost = new Map<string, { sandboxes: number; vcpus: number; memoryMb: number; diskGb: number }>();
		for (const sandbox of placed) {
			if (sandbox.hostId === undefined) continue;
			if (sandbox.state === "error" && !sandbox.hasDeleteOwed) continue;
			let totals = allocatedByHost.get(sandbox.hostId);
			if (totals === undefined) {
				totals = { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 };
				allocatedByHost.set(sandbox.hostId, totals);
			}
			// Isolates share their owner's VM, so what one asked for isn't a share of the host: they count as sandboxes only.
			totals.sandboxes += 1;
			if (sandbox.type !== "isolate") {
				totals.vcpus += sandbox.resources?.vcpus ?? 0;
				totals.memoryMb += sandbox.resources?.memoryMb ?? 0;
				totals.diskGb += sandbox.resources?.diskGb ?? 0;
			}
		}
		const evacuationsByHost = new Map(evacuations.map((evacuation) => [evacuation.id, evacuation]));
		const groupedSnapshots = await groupSavedSnapshots(savedSnapshots);
		const at = now();
		return hosts.map((host) => {
			// An update that hasn't happened in its window isn't under way, whether or not the record was refreshed since.
			const {
				updating,
				updateFailed,
				diskUsage,
				drainEpoch: _drain,
				poolSince: _since,
				evacuation: _evacuation,
				overdueAt: _overdue,
				lostMarkedAt: _lost,
				strandOwed: _strand,
				drainedAt,
				...rest
			} = host;
			const pending = isUpdating(host, at);
			const evacuation = evacuationsByHost.get(host.id);
			const allocated = allocatedByHost.get(host.id) ?? { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 };
			return {
				...rest,
				...(host.state === "draining" && drainedAt !== undefined ? { drainedAt } : {}),
				...(evacuation === undefined ? {} : { evacuation: evacuationProgress(evacuation) }),
				...(diskUsage === undefined ? {} : { diskUsage: diskView(host.id, diskUsage, groupedSnapshots) }),
				// One under way again says nothing of the last.
				...(pending ? { updating } : updateFailed === undefined ? {} : { updateFailed }),
				usage: hostSparklines(host.id),
				...(refusesNewVms(host) ? { refusesNewMicrovms: true } : {}),
				...hostMemoryOf(host.id),
				// A revoked or dropped host's last report says nothing about now (a revoke answers before the next read).
				...(host.state === "revoked" || host.state === "unreachable" ? {} : hostMeshOf(host.id)),
				allocated,
			};
		});
	}

	async function hostView(host: StoredHost): Promise<computeSchema.Host> {
		const [view] = await hostViews([host], "subset");
		return view!;
	}

	/** `written`, `host`'s record after a change to it, with the room `host` was read with: the record's is a while old. */
	const changedView = ({ capacity, diskUsage }: StoredHost, written: StoredHost) =>
		hostView({ ...written, capacity, ...(diskUsage === undefined ? {} : { diskUsage }) });

	/** The grant keys as the API answers them. */
	function grantKeysView(keys: GrantKeyring): computeSchema.GrantKeys {
		return {
			current: { id: keys.current.id, publicKey: keys.current.publicKey, since: keys.since },
			...(keys.next === undefined
				? {}
				: { next: { id: keys.next.id, publicKey: keys.next.publicKey, from: keys.next.from } }),
			retired: keys.retired.map((key) => ({ id: key.id, publicKey: key.publicKey, until: key.until })),
		};
	}

	/**
	 * Where hosts reach this control plane: the URL a super-admin set in the console, else the deployment's own
	 * (`publicUrl`, or the address the call came in at).
	 */
	async function publicUrlView(request: Request): Promise<computeSchema.PublicUrl> {
		const deploymentUrl = (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, "");
		const set = await store.settings.get("publicUrl");
		const publicUrl = set?.value ?? deploymentUrl;
		return {
			publicUrl,
			source: set === undefined ? "deployment" : "console",
			deploymentUrl,
			loopback: isLoopbackUrl(publicUrl),
		};
	}

	/** A join token, shown once, and its command; an account's joins the host to `owner.accountId`. */
	async function mintJoinToken(
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly pool?: string;
			readonly expiresInMinutes?: number;
		},
		request: Request,
		owner?: Pick<StoredJoinToken, "membership"> & { readonly accountId: string; readonly createdBy: string },
	): Promise<computeSchema.HostJoinToken> {
		// The pool it joins the host to, by ID: absent, its owner's default when it joins.
		const pool =
			body.pool === undefined ? undefined : await pools.poolIn(owner?.accountId ?? OPERATOR_POOLS, body.pool);
		const token = randomSecret("kth_", 32);
		const expiresAt = now() + (body.expiresInMinutes ?? 60) * 60_000;
		const id = randomId(owner === undefined ? "hjt" : "enr");
		await store.joinTokens.put({
			id,
			tokenHash: await sha256Hex(token),
			name: body.name,
			labels: { ...body.labels },
			expiresAt,
			createdAt: now(),
			...owner,
			...(pool === undefined ? {} : { poolId: pool.id }),
		});
		const { publicUrl } = await publicUrlView(request);
		return {
			id,
			token,
			command: (options.hostJoinCommand ?? DEFAULT_HOST_JOIN_COMMAND)
				.replaceAll("{url}", publicUrl)
				.replaceAll("{token}", token),
			expiresAt,
		};
	}

	async function changeHost(
		host: StoredHost,
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			readonly pool?: string;
			readonly savedSnapshotBytesLimit?: number | null;
		},
	): Promise<computeSchema.Host> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		// A move to another pool of its owner's (`moveHost`), made on its own.
		if (body.pool !== undefined) {
			if (
				body.name !== undefined ||
				body.labels !== undefined ||
				body.draining !== undefined ||
				body.savedSnapshotBytesLimit !== undefined
			) {
				throw new KantelError("invalid", "Move a host to another pool on its own, with no other change");
			}
			return changedView(host, await moveHost(host, await pools.poolIn(poolOwnerOf(host), body.pool)));
		}
		// A drain or undrain takes the next place in order here first (an undrain ending the drain here with it, so a move
		// checked under the drain won't land), then is told the registry with it, which takes it only over an older one.
		let epoch: number | undefined;
		if (body.draining !== undefined) {
			const draining = body.draining;
			const ordered = await store.hosts.update(host.id, (current) => {
				if (current.state === "revoked") return undefined;
				const next = (current.drainEpoch ?? 0) + 1;
				if (draining === false && current.state === "draining") {
					const { drainedAt: _drainedAt, ...rest } = current;
					return { ...rest, drainEpoch: next, state: "online" as const };
				}
				return {
					...current,
					drainEpoch: next,
				};
			});
			if (ordered === undefined) throw new KantelError("conflict", "The host is revoked");
			epoch = ordered.drainEpoch;
		}
		await backend.joinedHosts?.update(host.id, {
			...(body.name === undefined ? {} : { name: body.name }),
			...(body.labels === undefined ? {} : { labels: { ...body.labels } }),
			...(body.draining === undefined ? {} : { draining: body.draining, drainEpoch: epoch }),
		});
		// On the record as it is now: a revocation that landed meanwhile stays (and the change is refused).
		let revoked = false;
		const updated = await store.hosts.update(host.id, (current) => {
			revoked = current.state === "revoked";
			if (revoked) return undefined;
			let state = current.state;
			const { savedSnapshotBytesLimit: kept, drainedAt: keptDrainedAt, ...rest } = current;
			let drainedAt = keptDrainedAt;
			// A drain only while it is still the latest: a later undrain stands.
			if (body.draining === true && current.drainEpoch === epoch) {
				if (current.state !== "draining") drainedAt = now();
				state = "draining";
			}
			if (state !== "draining") drainedAt = undefined;
			const limit = body.savedSnapshotBytesLimit === undefined ? kept : (body.savedSnapshotBytesLimit ?? undefined);
			return {
				...rest,
				name: body.name ?? current.name,
				labels: body.labels === undefined ? current.labels : { ...body.labels },
				state,
				...(drainedAt === undefined ? {} : { drainedAt }),
				...(limit === undefined ? {} : { savedSnapshotBytesLimit: limit }),
			};
		});
		if (revoked) throw new KantelError("conflict", "The host is revoked");
		if (updated === undefined) throw new KantelError("not_found", "No such host");
		templates.markDirty();
		if (body.draining === false || body.labels !== undefined) await tellRunnersOfHost(host.id);
		return changedView(host, updated);
	}

	/**
	 * Asks the backend to move a host to the version it should run, and records that it's on its way (`updating`) until
	 * the host connects on it.
	 */
	async function updateHostAgentOf(host: StoredHost): Promise<computeSchema.Host> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		const joined = offered(backend.joinedHosts, "This deployment's hosts aren't updated from the control plane");
		// From before it is asked, so a failure the host says after is this one's, however long the answer took.
		const requestedAt = now();
		const { version } = await joined.updateAgent(host.id);
		const updating = { version, requestedAt };
		const updated = await store.hosts.update(host.id, (current) => ({ ...current, updating }));
		return changedView(host, updated ?? { ...host, updating });
	}

	/**
	 * Revokes a host: its credential ended first and at once, then what follows from that (`finishRevocation`). A wake is
	 * asked for as it begins, without holding that up: should this gateway go, the sweep finishes it (`finishRevocations`).
	 */
	async function revokeStoredHost(host: StoredHost): Promise<computeSchema.Host> {
		const woken = wake(now() + SWEEP_AGAIN_MS).catch(() => undefined);
		if (backend.joinedHosts !== undefined) await backend.joinedHosts.revoke(host.id);
		else if (!(await backend.capabilities()).hosts.some((known) => known.id === host.id)) {
			// Its credential is with a backend that isn't running here now (account hosts, switched off): marked revoked,
			// it would still sign in once that backend is back.
			throw new KantelError("unavailable", HOST_NOT_REVOCABLE);
		}
		await woken;
		return changedView(host, (await finishRevocation(host.id)) ?? { ...host, state: "revoked" });
	}

	/**
	 * What follows the end of a host's credential: its record `revoked`, and its sandboxes marked as out of reach
	 * (`strandOn`), which the record says it owes until they are. Each step can be made again, by two gateways at once too.
	 */
	async function finishRevocation(hostId: string): Promise<StoredHost | undefined> {
		await store.hosts.update(hostId, (current) => ({ ...current, state: "revoked", strandOwed: true }));
		templates.markDirty();
		await strandOn(hostId);
		const revoked = await store.hosts.update(hostId, ({ strandOwed: _stranded, ...current }) => current);
		// Its copies of saved snapshots no longer count: each is made again on another host from the one left.
		keepGoing(keepEverySnapshotsCopies(), "snapshot-copies");
		return revoked;
	}

	/** Those the backend has revoked and whose record doesn't say so, and those whose record owes the rest. */
	async function finishRevocations(): Promise<number> {
		const [{ revokedHosts = [] }, recorded] = await Promise.all([
			backend.capabilities(),
			store.hosts.list({ state: "revoked" }),
		]);
		const known = new Set(recorded.map((host) => host.id));
		const id = revokedHosts.filter((hostId) => !known.has(hostId));
		// One revoked before it was ever listed here has no record, and nothing to finish.
		const unmarked = id.length === 0 ? [] : await store.hosts.list(undefined, { id });
		const owed = [...unmarked, ...recorded.filter((host) => host.strandOwed === true)];
		const ends = await Promise.allSettled(owed.map((host) => finishRevocation(host.id)));
		return ends.some((end) => end.status === "rejected") ? ANY_TIME : NEVER;
	}

	/**
	 * The sandboxes of a revoked host: it never connects again, so none of them can be reached, run or started there, and
	 * none is claimed to. Each whose record names the host is `error`, saying so, for its owner to delete, which writes it
	 * off; one being deleted is left to its delete. A first create or fork under way there doesn't name its host until
	 * its boot writes `running`: it is found by where its backend placed it (recorded before the host was asked to make
	 * it), and marked (`strandedOn`) rather than moved, because only its boot knows which host it ends up on. Its boot's
	 * one move from `starting` is then `error` if that host is marked (`boot`). So is one a move has taken there, or is
	 * taking there, whose record names the host it left until its move is published. A boot that writes `running` before the
	 * scan's write is found here by its host either way.
	 *
	 * A lookup or write that fails fails the revocation, its host revoked already, and leaves the rest to the sweep.
	 */
	async function strandOn(hostId: string): Promise<void> {
		const unattributed =
			backend.scheduler === undefined
				? []
				: (await store.sandboxes.list({ state: "starting" })).filter(
						(sandbox) => sandbox.hostId === undefined || sandbox.moving !== undefined,
					);
		const placedHere: StoredSandbox[] = [];
		for (const sandbox of unattributed) {
			if (sandbox.moving?.to === hostId || (await backend.scheduler?.placedOn(sandbox.id)) === hostId)
				placedHere.push(sandbox);
		}
		for (const sandbox of [...(await store.sandboxes.list({ hostId }, { state: LISTED_STATES })), ...placedHere]) {
			// From whatever it is when written, not as listed: a boot or stop that lands in between is still caught.
			const strand = (current: StoredSandbox): StoredSandbox | undefined => {
				// A move under way stays as it is, for its gateway or the sweep to settle: its outcome (a copy running on
				// another host, perhaps) is known only from its hosts, and settlement allows for its source being revoked.
				if (current.moving !== undefined && (current.state === "starting" || current.state === "running")) {
					// Either of its hosts revoked: kept, so whichever it ends up on, that is published (`restoreMove`, `boot`).
					if (
						(current.hostId !== hostId && !placedHere.includes(sandbox)) ||
						current.strandedOn?.includes(hostId) === true
					)
						return undefined;
					return { ...current, strandedOn: [...(current.strandedOn ?? []), hostId] };
				}
				if (current.hostId === hostId && STRANDABLE.includes(current.state)) {
					return withState(current, "error", {
						reason: HOST_REVOKED_REASON,
						...portsAfter("host revoked"),
						createdOwed: undefined,
					});
				}
				if (current.hostId === undefined && current.state === "starting") {
					if (current.strandedOn?.includes(hostId) === true) return undefined;
					return { ...current, strandedOn: [...(current.strandedOn ?? []), hostId] };
				}
				// Moved on since (deleted, being deleted, on another host now): left.
				return undefined;
			};
			const says = saying((written, was) =>
				written.state === was.state
					? []
					: [{ type: "sandbox.error", data: { previousState: was.state, reason: HOST_REVOKED_REASON } }],
			);
			await store.sandboxes.update(sandbox.id, strand, undefined, says);
		}
	}

	const handlers: HostAdminHandlers = {
		// Hosts.

		listHosts: async (principal) => {
			requireScope(principal, "hosts:admin");
			return { items: await hostViews(await ensureHosts(), "all") };
		},

		createHostJoinToken: async (principal, { body, idempotencyKey }, request) => {
			requireScope(principal, "hosts:admin");
			return once(principal, "createHostJoinToken", { body, idempotencyKey }, () => mintJoinToken(body, request), {
				secret: true,
			});
		},

		getPublicUrl: async (principal, _input, request) => {
			requireScope(principal, "hosts:admin");
			return publicUrlView(request);
		},

		setPublicUrl: async (principal, { body }, request) => {
			requireScope(principal, "hosts:admin");
			if (body.publicUrl === null) await store.settings.delete("publicUrl");
			else {
				await store.settings.put({
					id: "publicUrl",
					value: publicOrigin(body.publicUrl),
					updatedAt: now(),
					updatedBy: principal.userId,
				});
			}
			return publicUrlView(request);
		},

		getGrantKeys: async (principal) => {
			requireScope(principal, "hosts:admin");
			const keys = await diskHolders.keys();
			if (keys === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			return grantKeysView(keys);
		},

		rotateGrantKey: async (principal) => {
			requireScope(principal, "hosts:admin");
			return grantKeysView(await diskHolders.rotate(principal.userId));
		},

		getHost: async (principal, { params }) => hostView(await hostFor(principal, params.hostId)),

		updateHost: async (principal, { params, body }) => changeHost(await hostFor(principal, params.hostId), body),

		updateHostAgent: async (principal, { params }) => updateHostAgentOf(await hostFor(principal, params.hostId)),

		checkHostUpdates: async (principal) => {
			requireScope(principal, "hosts:admin");
			const joined = offered(backend.joinedHosts, "This deployment doesn't read Kantel's latest kantel-host release");
			const found = await joined.checkUpdates();
			return {
				checked: found.checked,
				...(found.latestVersion === undefined ? {} : { latestVersion: found.latestVersion }),
			};
		},

		revokeHost: async (principal, { params }) => revokeStoredHost(await hostFor(principal, params.hostId)),

		// An account's own hosts.

		createAccountJoinToken: async (principal, { body, idempotencyKey }, request) => {
			requireAccountHosts();
			const acting = await actingAccount(store, principal, body.account);
			const { account, role } = acting;
			requireScope(principal, "account:admin", role);
			return once(
				principal,
				"createAccountJoinToken",
				{ body, idempotencyKey },
				async () => {
					const made = await mintJoinToken(body, request, {
						accountId: account.id,
						createdBy: principal.userId,
						...boundTo(acting),
					});
					return { ...made, accountId: account.id };
				},
				{ secret: true },
			);
		},

		listAccountHosts: async (principal, { query }) => {
			requireAccountHosts();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const owned = (await ensureHosts()).filter((host) => host.accountId === account.id);
			return { items: await hostViews(owned, "subset") };
		},

		getAccountHost: async (principal, { params }) =>
			hostView((await accountHostFor(principal, params.hostId, "account:read")).host),

		updateAccountHost: async (principal, { params, body }) =>
			changeHost((await accountHostFor(principal, params.hostId, "account:admin")).host, body),

		updateAccountHostAgent: async (principal, { params }) =>
			updateHostAgentOf((await accountHostFor(principal, params.hostId, "account:admin")).host),

		removeAccountHost: async (principal, { params }) =>
			revokeStoredHost((await accountHostFor(principal, params.hostId, "account:admin")).host),
	};

	return { handlers, changeHost, revokeStoredHost, finishRevocations, publicUrlView };
}
