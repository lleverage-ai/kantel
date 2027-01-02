/**
 * Who may reach a sandbox, and in what state it takes a call: every call on one starts from `sandboxFor`, and one that
 * needs its machine from `requireRunning`.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Activity } from "./activity.ts";
import {
	type Acting,
	activePerson,
	decodeGrantee,
	liveKey,
	liveKeyIn,
	liveKeyPrincipal,
	liveTokenIn,
	liveTokenPrincipal,
	memberId,
	type PersonPrincipal,
	type Principal,
	personPrincipal,
	personRoleFrom,
	requireScope,
	roleIn,
	tokenPrincipal,
	UnauthenticatedError,
} from "./auth.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { LiveFeed } from "./live.ts";
import { withSources } from "./next-step.ts";
import { delay, sandboxNotRunning, sandboxUnresponsive } from "./not-running.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, ReadSandbox, SeenSandbox, StoredHost, StoredSandbox, StoredUser } from "./store.ts";
import { notFound, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

/** What someone kept off the shared hosts is told about a sandbox on one. */
export const SHARED_HOSTS_REFUSED =
	"This sandbox is on the deployment's shared hosts, which are for its own organisation; use a host of your own";
/**
 * The scopes of the only calls a lost sandbox takes: reads of it, and its delete. Any other is refused (`sandboxLost`),
 * but for reads of what Kantel recorded of its commands (`recordedFor`).
 */
const LOST_SCOPES: ReadonlySet<computeSchema.ApiKeyScope> = new Set([
	"sandboxes:read",
	"sandboxes:delete",
	"account:read",
]);

export interface SandboxAccessOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** Where the API's routes are served, for the calls a refusal names. */
	readonly apiBasePath: string;
	/** How long a call waits for a sandbox that is starting, and how often it reads it again meanwhile. */
	readonly startHoldMs: number;
	readonly startPollMs: number;
	/** Whether a person's sign-in is still live (`ComputeServiceOptions.sessionLive`). */
	readonly sessionLive?: (session: string) => Promise<boolean>;
	readonly work: Pick<GatewayWork, "pending" | "settledOn">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox">;
	readonly hosts: Pick<HostRegistry, "mayShare" | "requireHostReachable">;
	readonly activity: Pick<Activity, "noteActivity">;
	/** Wakes shared boot waiters as soon as a lifecycle change lands here or through the relay. */
	readonly live?: Pick<LiveFeed, "position" | "watch">;
}

export interface SandboxAccess {
	mayUse(principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean;
	granteePrincipal(text: string): Promise<Principal | undefined>;
	/** A watcher as they are now, together with their current role in `accountId`, in one store lookup where possible. */
	watcherInAccount(
		principal: Principal,
		accountId: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole } | undefined>;
	canSee(principal: Principal, sandbox: SeenSandbox, role: MemberRole): Promise<boolean>;
	/** `canSee` of several, in their order, with whether their people have left read together. */
	canSeeEach(principal: Principal, sandboxes: readonly SeenSandbox[], role: MemberRole): Promise<boolean[]>;
	sandboxFor(
		principal: Principal,
		sandboxId: string,
		scope: computeSchema.ApiKeyScope,
		deleted?: boolean,
	): Promise<{ sandbox: StoredSandbox; role: MemberRole }>;
	/**
	 * `sandboxFor` with `exec`, for a read of its commands: a lost one's too. The caller must then answer from what is
	 * stored alone, as nothing of a lost sandbox is asked of a host.
	 */
	recordedFor(principal: Principal, sandboxId: string): Promise<{ sandbox: StoredSandbox; role: MemberRole }>;
	/**
	 * `sandboxFor` again, for a call held on a sandbox it answered: for its caller as they are now, in the sandbox's
	 * account as it was, read with the sandbox in one round trip.
	 */
	sandboxStillFor(
		principal: Principal,
		held: Pick<StoredSandbox, "id" | "accountId">,
		scope: computeSchema.ApiKeyScope,
	): Promise<{ principal: Principal; sandbox: StoredSandbox; role: MemberRole }>;
	/**
	 * Each of the sandboxes named that the caller may read with `scope`, as `sandboxFor` decides it, by ID. `acting`: an
	 * account whose role for the caller is already read.
	 */
	readableOf(
		principal: Principal,
		sandboxIds: readonly string[],
		scope: computeSchema.ApiKeyScope,
		acting?: Acting,
	): Promise<Map<string, ReadSandbox>>;
	/** `readableOf` every sandbox an account has. `acting`: that account when its role for the caller is already read. */
	readableIn(
		principal: Principal,
		accountId: string,
		scope: computeSchema.ApiKeyScope,
		acting?: Acting,
	): Promise<Map<string, SeenSandbox>>;
	settledFor(principal: Principal, sandboxId: string): Promise<StoredSandbox>;
	/** `settledFor` of a sandbox `sandboxFor` has just answered: read again only where something is, or was, under way on it. */
	settledFrom(principal: Principal, read: StoredSandbox): Promise<StoredSandbox>;
	requireRunning(principal: Principal, read: StoredSandbox, checked?: StoredSandbox): Promise<StoredSandbox>;
	requireRunningByToken(sandboxId: string, read?: StoredSandbox): Promise<StoredSandbox>;
	/** Whether someone given access to a sandbox may still open it (`ComputeService.stillAllowed`). */
	stillAllowed(text: string | undefined, sandboxId: string): Promise<boolean>;
}

export function createSandboxAccess(options: SandboxAccessOptions): SandboxAccess {
	const { store, now, apiBasePath, startHoldMs, startPollMs, live } = options;
	const { pending, settledOn } = options.work;
	const { mustGetSandbox } = options.records;
	const { mayShare, requireHostReachable } = options.hosts;
	const { noteActivity } = options.activity;

	/**
	 * One shared start poller per sandbox on this gateway: concurrent callers waiting on the same boot share a single
	 * `store.sandboxes.get` per wake or poll tick, woken immediately by local/relayed lifecycle events (`live`) and
	 * queued work (`pending`), while each waiter keeps its own `startHoldMs` deadline and runs its own access checks.
	 */
	interface StartWait {
		waiters: number;
		version: number;
		latest?: StoredSandbox;
		error?: unknown;
		done: boolean;
		readonly notify: Set<() => void>;
		release(): void;
	}
	const startWaits = new Map<string, StartWait>();

	function acquireStartWait(sandboxId: string, accountId: string): StartWait {
		const existing = startWaits.get(sandboxId);
		if (existing !== undefined && !existing.done) {
			existing.waiters++;
			return existing;
		}
		const notify = new Set<() => void>();
		let stopped = false;
		let dirty = false;
		let wakePoll: (() => void) | undefined;
		let pollTimer: ReturnType<typeof delay> | undefined;
		const poke = () => {
			dirty = true;
			const wake = wakePoll;
			wakePoll = undefined;
			wake?.();
		};
		const wakeWaiters = () => {
			for (const resolve of [...notify]) resolve();
		};
		const stopWatch = live?.watch(
			accountId,
			{
				change: ({ change }) => {
					if (change.sandboxId === sandboxId) poke();
				},
				resync: poke,
				close: poke,
			},
			live.position(),
		).stop;
		const wait: StartWait = {
			waiters: 1,
			version: 0,
			done: false,
			notify,
			release() {
				wait.waiters--;
				if (wait.waiters <= 0) finish();
			},
		};
		const finish = () => {
			if (wait.done) return;
			wait.done = true;
			stopped = true;
			pollTimer?.cancel();
			pollTimer = undefined;
			stopWatch?.();
			if (startWaits.get(sandboxId) === wait) startWaits.delete(sandboxId);
			poke();
			wakeWaiters();
		};
		startWaits.set(sandboxId, wait);
		void (async () => {
			/** The work queued here whose end is listened for: once each, as it may be listed still when it has ended. */
			let heardWork: Promise<unknown> | undefined;
			try {
				while (!stopped) {
					const work = pending.get(sandboxId);
					if (work !== undefined && work !== heardWork) {
						heardWork = work;
						// A wake as any other, so one that comes during a read has it read again.
						void work.catch(() => undefined).then(poke);
					}
					if (!dirty) {
						const heard = new Promise<void>((resolve) => {
							wakePoll = resolve;
						});
						pollTimer = delay(startPollMs);
						await Promise.race([heard, pollTimer.done]);
						pollTimer.cancel();
						pollTimer = undefined;
						wakePoll = undefined;
					}
					if (stopped) return;
					dirty = false;
					const next = await mustGetSandbox(sandboxId);
					if (stopped) return;
					wait.latest = next;
					wait.version++;
					if (next.state !== "starting") {
						finish();
						return;
					}
					wakeWaiters();
				}
			} catch (error) {
				if (stopped) return;
				wait.error = error;
				wait.version++;
				finish();
			}
		})();
		return wait;
	}
	/**
	 * Whom each sandbox, as a call read it, was let use for its host being an account's own (`refuseShared`): the very
	 * record its call has checked needn't have its host read again. One read again is checked again, unless its reader
	 * says what it had just checked and it is on the same host still (`requireRunning`).
	 */
	const hostChecked = new WeakMap<object, Principal>();

	/** Whether `principal` may make calls that need `scope` where they have `role` (`requireScope`), without refusing. */
	const mayUse = (principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean => {
		try {
			requireScope(principal, scope, role);
			return true;
		} catch {
			return false;
		}
	};

	const sessionIsLive = (session: string | undefined): Promise<boolean> =>
		session !== undefined && options.sessionLive !== undefined ? options.sessionLive(session) : Promise.resolve(true);

	/** A live person and their role in `accountId` from one `loadPerson` lookup, or undefined if retired, deleting or out. */
	async function personInAccount(
		userId: string,
		accountId: string,
		asPrincipal: (user: StoredUser) => PersonPrincipal,
	): Promise<{ readonly principal: PersonPrincipal; readonly role: MemberRole } | undefined> {
		const loaded = await store.loadPerson(userId, accountId);
		const user = activePerson(loaded);
		if (user === undefined) return undefined;
		const principal = asPrincipal(user);
		const role = personRoleFrom(principal, accountId, loaded.account, loaded.member);
		return role === undefined ? undefined : { principal, role };
	}

	/**
	 * Who was given access (`encodeGrantee`'s text), as they are now: undefined once the key or personal token is revoked
	 * or expired, the sign-in has ended, or the person is gone, retired or being deleted. Their rights are checked by the caller.
	 */
	async function granteePrincipal(text: string): Promise<Principal | undefined> {
		const grantee = decodeGrantee(text);
		if (grantee === undefined) return undefined;
		if (grantee.kind === "key") return liveKeyPrincipal(store, grantee.keyId, now());
		if (grantee.kind === "token") {
			// Given with a personal token: it lasts as long as the token, within the token's limits.
			const token = await liveTokenPrincipal(store, grantee.tokenId, now());
			return token === undefined || token.userId !== grantee.userId ? undefined : token;
		}
		const [liveSession, loaded] = await Promise.all([sessionIsLive(grantee.session), store.loadPerson(grantee.userId)]);
		const user = liveSession ? activePerson(loaded) : undefined;
		return user === undefined ? undefined : personPrincipal(user, grantee.session);
	}

	/**
	 * A watcher as they are now: a key's current scopes and limits, or a person whose sign-in is still live; undefined once
	 * the key is revoked or expired, the sign-in has ended, or the person has deleted their account (their deletion is
	 * recorded, or their user record retired), whatever memberships of theirs remain.
	 */
	async function watcherNow(principal: Principal): Promise<Principal | undefined> {
		if (principal.kind === "key") return liveKeyPrincipal(store, principal.keyId, now());
		if (principal.token !== undefined) return liveTokenPrincipal(store, principal.token.id, now());
		const [liveSession, loaded] = await Promise.all([
			sessionIsLive(principal.session),
			store.loadPerson(principal.userId),
		]);
		return liveSession && activePerson(loaded) !== undefined ? principal : undefined;
	}

	/**
	 * Checks a watcher's current credential and role in `accountId` fresh against the store without caching, so a removed
	 * member, revoked key/token or ended session is cut off immediately on every gateway while combining the store reads
	 * into one lookup (and overlapping `sessionLive` with it).
	 */
	async function watcherInAccount(
		principal: Principal,
		accountId: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole } | undefined> {
		if (principal.kind === "key") {
			return liveKeyIn(store, principal.keyId, accountId, now());
		}
		if (principal.token !== undefined) {
			return liveTokenIn(store, principal.token.id, accountId, now());
		}
		const [liveSession, loaded] = await Promise.all([
			sessionIsLive(principal.session),
			store.loadPerson(principal.userId, accountId),
		]);
		if (!liveSession || activePerson(loaded) === undefined) return undefined;
		const role = personRoleFrom(principal, accountId, loaded.account, loaded.member);
		return role === undefined ? undefined : { principal, role };
	}

	/**
	 * Whether the caller may see a sandbox in an account where they have `role`; `left`: only once its person has left the
	 * account.
	 */
	function sees(principal: Principal, sandbox: SeenSandbox, role: MemberRole): boolean | "left" {
		if (principal.kind === "key" && principal.limits.sandboxIds !== undefined) {
			const madeByKey = sandbox.createdBy.kind === "api_key" && sandbox.createdBy.id === principal.keyId;
			if (!principal.limits.sandboxIds.includes(sandbox.id) && !madeByKey) return false;
		}
		if (sandbox.visibility === "organisation" || sandbox.ownerUserId === principal.userId) return true;
		// A private sandbox whose person has left its organisation is left for an admin to delete or share.
		return role === "member" ? false : "left";
	}

	const ownerMembership = (sandbox: SeenSandbox) => memberId(sandbox.accountId, sandbox.ownerUserId);
	type HasLeft = (sandbox: SeenSandbox) => boolean | Promise<boolean>;
	const ownerLeft: HasLeft = async (sandbox) => (await store.members.get(ownerMembership(sandbox))) === undefined;

	/** Whether the person of each of `sandboxes` has left: their memberships read together, each once. */
	async function whoLeft(sandboxes: readonly SeenSandbox[]): Promise<HasLeft> {
		const there = new Set((await store.members.list({}, { id: sandboxes.map(ownerMembership) })).map(({ id }) => id));
		return (sandbox) => !there.has(ownerMembership(sandbox));
	}

	async function canSeeEach(
		principal: Principal,
		sandboxes: readonly SeenSandbox[],
		role: MemberRole,
	): Promise<boolean[]> {
		const hasLeft = await whoLeft(sandboxes.filter((sandbox) => sees(principal, sandbox, role) === "left"));
		return Promise.all(sandboxes.map((sandbox) => canSee(principal, sandbox, role, hasLeft)));
	}

	/** `sees`, with whether its person has left read here, or as `hasLeft` has it. */
	async function canSee(
		principal: Principal,
		sandbox: SeenSandbox,
		role: MemberRole,
		hasLeft = ownerLeft,
	): Promise<boolean> {
		const seen = sees(principal, sandbox, role);
		return seen === "left" ? hasLeft(sandbox) : seen;
	}

	/** A sandbox the caller may see, checked for `scope`; `not_found` when it is deleted, unless `deleted` allows it. */
	async function sandboxFor(
		principal: Principal,
		sandboxId: string,
		scope: computeSchema.ApiKeyScope,
		deleted = false,
	): Promise<{ sandbox: StoredSandbox; role: MemberRole }> {
		const reached = await reachedFor(principal, sandboxId, scope, deleted);
		refuseLost(reached.sandbox, scope);
		return reached;
	}

	const recordedFor = (principal: Principal, sandboxId: string) => reachedFor(principal, sandboxId, "exec", false);

	/** `sandboxFor`, lost or not. */
	async function reachedFor(
		principal: Principal,
		sandboxId: string,
		scope: computeSchema.ApiKeyScope,
		deleted: boolean,
	): Promise<{ sandbox: StoredSandbox; role: MemberRole }> {
		const sandbox = await store.sandboxes.get(sandboxId);
		if (sandbox === undefined || (!deleted && sandbox.state === "deleted")) throw notFound("sandbox");
		const role = await mayReach(principal, sandbox, scope, await roleIn(store, principal, sandbox.accountId));
		return { sandbox, role };
	}

	/** A lost sandbox (`markLostHosts`) takes reads and its delete alone: anything else is a conflict saying so. */
	function refuseLost(sandbox: StoredSandbox, scope: computeSchema.ApiKeyScope): void {
		if (sandbox.state === "lost" && !LOST_SCOPES.has(scope)) throw sandboxNotRunning(sandbox, apiBasePath);
	}

	async function sandboxStillFor(
		principal: Principal,
		held: Pick<StoredSandbox, "id" | "accountId">,
		scope: computeSchema.ApiKeyScope,
	): Promise<{ principal: Principal; sandbox: StoredSandbox; role: MemberRole }> {
		const [watcher, sandbox] = await Promise.all([
			watcherInAccount(principal, held.accountId),
			store.sandboxes.get(held.id),
		]);
		if (watcher === undefined && (await watcherNow(principal)) === undefined) {
			throw new UnauthenticatedError("The credentials are no longer valid");
		}
		// Signed in still, with no place in the account any more; or the sandbox is gone, or another account's.
		if (watcher === undefined || sandbox?.accountId !== held.accountId || sandbox.state === "deleted") {
			throw notFound("sandbox");
		}
		const role = await mayReach(watcher.principal, sandbox, scope, watcher.role);
		refuseLost(sandbox, scope);
		return { principal: watcher.principal, sandbox, role };
	}

	/** The caller's `role` in a sandbox's account, once it is checked that it lets them reach the sandbox with `scope`. */
	async function mayReach(
		principal: Principal,
		sandbox: SeenSandbox,
		scope: computeSchema.ApiKeyScope,
		role: MemberRole | undefined,
		hasLeft?: HasLeft,
		hostOf?: HostOf,
	): Promise<MemberRole> {
		if (role === undefined || !(await canSee(principal, sandbox, role, hasLeft))) throw notFound("sandbox");
		requireScope(principal, scope, role);
		await refuseShared(principal, sandbox, hostOf);
		return role;
	}

	/** Several sandboxes read together, and the caller's membership of each account they are in once. */
	const readableOf = async (
		principal: Principal,
		sandboxIds: readonly string[],
		scope: computeSchema.ApiKeyScope,
		acting?: Acting,
	): Promise<Map<string, ReadSandbox>> => readable(principal, await store.sandboxesRead(sandboxIds), scope, acting);

	const readableIn = async (
		principal: Principal,
		accountId: string,
		scope: computeSchema.ApiKeyScope,
		acting?: Acting,
	) => readable(principal, await store.sandboxesSeen(accountId), scope, acting);

	/** Those of `sandboxes` the caller may read with `scope`, by ID; never a deleted one. */
	async function readable<T extends SeenSandbox>(
		principal: Principal,
		sandboxes: readonly T[],
		scope: computeSchema.ApiKeyScope,
		acting?: Acting,
	): Promise<Map<string, T>> {
		const found = sandboxes.filter((sandbox) => sandbox.state !== "deleted");
		const accountIds = [...new Set(found.map((sandbox) => sandbox.accountId))];
		const roles = new Map(
			await Promise.all(
				accountIds.map(
					async (id) => [id, id === acting?.account.id ? acting.role : await roleIn(store, principal, id)] as const,
				),
			),
		);
		const [hasLeft, hosts] = await Promise.all([
			whoLeft(
				found.filter((sandbox) => {
					const role = roles.get(sandbox.accountId);
					return role !== undefined && sees(principal, sandbox, role) === "left";
				}),
			),
			// And their hosts, for someone kept off the shared ones.
			mayShare(principal).then(async (may) => {
				const hostIds = may ? [] : unique(found.flatMap(({ hostId }) => hostId ?? []));
				return new Map((await store.hosts.list({}, { id: hostIds })).map((host) => [host.id, host]));
			}),
		]);
		const allowed = new Map<string, T>();
		await Promise.all(
			found.map(async (sandbox) => {
				try {
					await mayReach(principal, sandbox, scope, roles.get(sandbox.accountId), hasLeft, (id) => hosts.get(id));
					allowed.set(sandbox.id, sandbox);
				} catch (error) {
					if (!(error instanceof KantelError && (error.code === "not_found" || error.code === "forbidden")))
						throw error;
				}
			}),
		);
		return allowed;
	}

	type HostOf = (hostId: string) => StoredHost | undefined | Promise<StoredHost | undefined>;

	/**
	 * Refuses someone kept off the shared hosts (`mayShare`) a sandbox on one, though a member shared its account. A
	 * sandbox with no host yet passes, so whatever then waits on it checks again once it is placed (`settledFor`): a
	 * create or start under way may put it on a shared host before the caller's call reaches it. Whose a host is comes
	 * from its record as it is now, here or as `hostOf` has it; one with no record is taken for shared.
	 */
	async function refuseShared(
		principal: Principal,
		sandbox: Pick<SeenSandbox, "hostId">,
		hostOf: HostOf = (hostId) => store.hosts.get(hostId),
	): Promise<void> {
		const { hostId } = sandbox;
		if (hostId === undefined || hostChecked.get(sandbox) === principal || (await mayShare(principal))) return;
		const host = await hostOf(hostId);
		if (host?.accountId === undefined) throw new KantelError("forbidden", SHARED_HOSTS_REFUSED);
		hostChecked.set(sandbox, principal);
	}

	/** The sandbox once its queued operations end (a placement among them), checked again with `refuseShared`. */
	async function settledFor(principal: Principal, sandboxId: string): Promise<StoredSandbox> {
		await settledOn(sandboxId);
		const sandbox = await mustGetSandbox(sandboxId);
		await refuseShared(principal, sandbox);
		return sandbox;
	}

	const settledFrom = async (principal: Principal, read: StoredSandbox): Promise<StoredSandbox> =>
		pending.has(read.id) || read.state === "stopping" || read.state === "starting"
			? settledFor(principal, read.id)
			: read;

	/**
	 * `settledFor`, refused with `conflict` (`sandboxNotRunning`) unless the sandbox is running. One that is starting is
	 * waited for, up to `startHoldMs`: its start's own work when this gateway carries it out, else read again every
	 * `startPollMs` (another gateway's). It moves nothing itself: concurrent callers each wait, and a stopped sandbox
	 * stays stopped.
	 *
	 * `read` is the sandbox as the caller has just read it, which only a refusal at once or a wait goes by: what is
	 * answered is read here, after all that was waited for. `checked`: what this answered for the caller just before
	 * `read` was read, whose host needn't be read again where `read` is on it too.
	 */
	function requireRunning(principal: Principal, read: StoredSandbox, checked?: StoredSandbox): Promise<StoredSandbox> {
		if (checked !== undefined && checked.hostId === read.hostId && hostChecked.get(checked) === principal) {
			hostChecked.set(read, principal);
		}
		return runningOnce(
			read,
			(id) => settledFor(principal, id),
			(sandbox) => refuseShared(principal, sandbox),
		);
	}

	/**
	 * `requireRunning` for a call a token authorises rather than a principal (a signed file URL): the same wait and the
	 * same refusals, with no check of who may use the sandbox, which the token already made. Answers `read` itself, the
	 * sandbox as just read, where nothing was queued on it and it hadn't to start.
	 */
	async function requireRunningByToken(sandboxId: string, read?: StoredSandbox): Promise<StoredSandbox> {
		return runningOnce(read ?? (await mustGetSandbox(sandboxId)), async (id) => {
			await settledOn(id);
			return mustGetSandbox(id);
		});
	}

	/** The wait behind `requireRunning`: `settled` reads the sandbox once its queued work ends. */
	async function runningOnce(
		read: StoredSandbox,
		settled: (sandboxId: string) => Promise<StoredSandbox>,
		authorise: (sandbox: StoredSandbox) => Promise<void> = async () => undefined,
	): Promise<StoredSandbox> {
		const sandboxId = read.id;
		// With work queued on it here, it may have changed since: read again, as what is queued may be a move to go on under.
		let latest = pending.has(sandboxId) ? await mustGetSandbox(sandboxId) : read;
		let held = false;
		let wakeSelf: (() => void) | undefined;
		const hold = delay(startHoldMs);
		void hold.done.then(() => {
			held = true;
			wakeSelf?.();
		});
		let wait: StartWait | undefined;
		let seenVersion = 0;
		const dropWait = () => {
			wait?.release();
			wait = undefined;
		};
		try {
			for (;;) {
				// Its host isn't connected: refused at once, before waiting for its start (a placed sandbox starting again on a
				// host that went), behind what's queued on it (a stop waits up to minutes for the host), or on anything its guest
				// said, which can't be known now. One not yet placed has no host to ask, and waits for its start as before.
				if (latest.state !== "deleted") {
					await authorise(latest);
					await requireHostReachable(latest);
				}
				if (latest.state !== "starting") {
					dropWait();
					// As before: whatever is queued on it (a stop, a fork of it) ends first, however long that takes. With
					// nothing queued on it here, `latest` is already fresh, authorised and host-checked; a running sandbox's
					// move, whose first copy is made as it runs on, is also used as it is until its move stops it.
					const moving = latest.state === "running" && latest.moving?.from === "running" && pending.has(sandboxId);
					const waited = pending.has(sandboxId) && !moving;
					const sandbox = waited ? await settled(sandboxId) : latest;
					if (sandbox.state === "running") {
						// Its host went while the call waited: nothing reaches the machine (an SSH or desktop grant would only
						// fail when used).
						if (waited) await requireHostReachable(sandbox);
						// Its guest agent doesn't answer its host: the call would only hang.
						if (sandbox.health === "unresponsive") throw sandboxUnresponsive(sandbox, apiBasePath);
						// Owed a stop (`enforceStop`: its egress as stored isn't what its host enforces) that didn't reach its host:
						// running only until the sweep stops it, and never used meanwhile, its host back or not.
						if (sandbox.stopFor !== undefined) {
							throw new KantelError("conflict", `The sandbox is being stopped: ${sandbox.stopFor}`);
						}
						// A call that needs it running (a command, its files, a port, SSH, the desktop) is a use of it.
						noteActivity(sandbox.id);
						return sandbox;
					}
					// Started by what was queued (a start queued behind a stop): waited for as any start.
					if (sandbox.state === "starting") {
						latest = sandbox;
						continue;
					}
					if (sandbox.state === "deleted") throw notFound("sandbox");
					const [told = sandbox] = await withSources(store.snapshots, [sandbox]);
					throw sandboxNotRunning(told, apiBasePath);
				}
				// Consume any unread publication on this wait (including a terminal snapshot or error published while
				// awaiting `authorise` or `requireHostReachable`) before checking hold expiry or replacing a finished wait.
				if (wait !== undefined && wait.version !== seenVersion) {
					seenVersion = wait.version;
					if (wait.error !== undefined) throw wait.error;
					// Once its own hold is over, one starting still is no news: others' go on, and would put its end off for good.
					if (wait.latest !== undefined && !(held && wait.latest.state === "starting")) {
						latest = wait.latest;
						continue;
					}
				}
				if (held) throw sandboxNotRunning(latest, apiBasePath, startHoldMs);
				// Share one start poller per sandbox on this gateway, woken by lifecycle events and queued work.
				if (wait === undefined || wait.done) {
					wait?.release();
					wait = acquireStartWait(sandboxId, latest.accountId);
					seenVersion = 0;
					if (wait.version !== seenVersion) {
						seenVersion = wait.version;
						if (wait.error !== undefined) throw wait.error;
						if (wait.latest !== undefined) {
							latest = wait.latest;
							continue;
						}
					}
				}
				const currentWait = wait;
				if (currentWait.version === seenVersion && !currentWait.done && !held) {
					await new Promise<void>((resolve) => {
						const onWake = () => {
							currentWait.notify.delete(onWake);
							if (wakeSelf === onWake) wakeSelf = undefined;
							resolve();
						};
						wakeSelf = onWake;
						currentWait.notify.add(onWake);
					});
				}
				if (currentWait.version !== seenVersion) {
					seenVersion = currentWait.version;
					if (currentWait.error !== undefined) throw currentWait.error;
					if (currentWait.latest !== undefined) latest = currentWait.latest;
				}
			}
		} finally {
			dropWait();
			hold.cancel();
		}
	}

	return {
		mayUse,
		granteePrincipal,
		watcherInAccount,
		canSee,
		canSeeEach,
		sandboxFor,
		recordedFor,
		sandboxStillFor,
		readableOf,
		readableIn,
		settledFor,
		settledFrom,
		requireRunning,
		requireRunningByToken,

		async stillAllowed(text, sandboxId) {
			if (text === undefined) return true;
			const grantee = decodeGrantee(text);
			if (grantee === undefined) return false;
			let sandbox: ReadSandbox | undefined;
			let found: { readonly principal: Principal; readonly role: MemberRole } | undefined;
			if (grantee.kind === "key") {
				const [live, [read]] = await Promise.all([
					liveKey(store, grantee.keyId, now()),
					store.sandboxesRead([sandboxId]),
				]);
				sandbox = read;
				if (live !== undefined && sandbox !== undefined && live.principal.accountId === sandbox.accountId) {
					found = live;
				}
			} else if (grantee.kind === "token") {
				const [token, [read]] = await Promise.all([
					store.personalTokens.get(grantee.tokenId),
					store.sandboxesRead([sandboxId]),
				]);
				sandbox = read;
				if (
					token !== undefined &&
					token.userId === grantee.userId &&
					token.revokedAt === undefined &&
					token.expiresAt > now() &&
					sandbox !== undefined &&
					sandbox.state !== "deleted" &&
					sandbox.state !== "lost"
				) {
					found = await personInAccount(token.userId, sandbox.accountId, (user) => tokenPrincipal(token, user));
				}
			} else {
				const [liveSession, [read]] = await Promise.all([
					sessionIsLive(grantee.session),
					store.sandboxesRead([sandboxId]),
				]);
				sandbox = read;
				if (liveSession && sandbox !== undefined && sandbox.state !== "deleted" && sandbox.state !== "lost") {
					found = await personInAccount(grantee.userId, sandbox.accountId, (user) =>
						personPrincipal(user, grantee.session),
					);
				}
			}
			if (found === undefined || sandbox === undefined || sandbox.state === "deleted" || sandbox.state === "lost") {
				return false;
			}
			try {
				await mayReach(found.principal, sandbox, "access", found.role);
				return true;
			} catch (error) {
				if (error instanceof KantelError) return false;
				throw error;
			}
		},
	};
}
