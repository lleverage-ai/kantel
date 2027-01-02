/**
 * Who may reach a sandbox, and in what state it takes a call: every call on one starts from `sandboxFor`, and one that
 * needs its machine from `requireRunning`.
 *
 * A call that waited for a sandbox (its start, or the work queued on it) goes on only if its caller may still make it
 * once the wait ends: their credentials live, their place in its account, their sight of it and the call's scope as they
 * are by then. Both of the waits here ask (`requireRunning`, `settledFor`), and only where they waited. A token's wait
 * doesn't (`requireRunningByToken`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Activity } from "./activity.ts";
import {
	type Acting,
	activePerson,
	decodeGrantee,
	isDeployments,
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
import { sandboxNotRunning, sandboxUnresponsive } from "./not-running.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import { createStartWaits } from "./start-waits.ts";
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
	/** Has a starting sandbox that calls wait for read again as soon as a change of it lands here or through the relay. */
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
	/**
	 * The caller of a call that waited, as they are now, with their role in `accountId`, for a wait of the call's own:
	 * refused as `sandboxStillFor` refuses them, a place they have no more as there being no such `what`. The
	 * deployment's own work isn't asked about (`isDeployments`): undefined.
	 */
	callerStillIn(
		principal: Principal,
		accountId: string,
		what: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole } | undefined>;
	/** `scope`: what the call was let in with (`sandboxFor`), asked again once it has waited. */
	settledFor(principal: Principal, sandboxId: string, scope: computeSchema.ApiKeyScope): Promise<StoredSandbox>;
	/** `settledFor` of a sandbox `sandboxFor` has just answered: read again only where something is, or was, under way on it. */
	settledFrom(principal: Principal, read: StoredSandbox, scope: computeSchema.ApiKeyScope): Promise<StoredSandbox>;
	/** `scope`: as `settledFor`'s. */
	requireRunning(
		principal: Principal,
		read: StoredSandbox,
		scope: computeSchema.ApiKeyScope,
		checked?: StoredSandbox,
	): Promise<StoredSandbox>;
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

	/** Everyone here who waits for one sandbox's start shares its reads (`start-waits.ts`). */
	const startWaits = createStartWaits({
		pending,
		read: mustGetSandbox,
		pollMs: startPollMs,
		...(live === undefined ? {} : { live }),
	});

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
		const [caller, sandbox] = await Promise.all([
			callerNow(principal, held.accountId, "sandbox"),
			store.sandboxes.get(held.id),
		]);
		// Gone, or another account's.
		if (sandbox?.accountId !== held.accountId || sandbox.state === "deleted") throw notFound("sandbox");
		const role = await mayReach(caller.principal, sandbox, scope, caller.role);
		refuseLost(sandbox, scope);
		return { principal: caller.principal, sandbox, role };
	}

	/**
	 * A caller as they are now, with their role in `accountId`. Refused as signed out once their credentials have ended,
	 * and, signed in still with no place in the account any more, as there being no such `what`.
	 */
	async function callerNow(
		principal: Principal,
		accountId: string,
		what: string,
	): Promise<{ readonly principal: Principal; readonly role: MemberRole }> {
		const caller = await watcherInAccount(principal, accountId);
		if (caller !== undefined) return caller;
		if ((await watcherNow(principal)) === undefined) {
			throw new UnauthenticatedError("The credentials are no longer valid");
		}
		throw notFound(what);
	}

	const callerStillIn = async (principal: Principal, accountId: string, what: string) =>
		isDeployments(principal) ? undefined : callerNow(principal, accountId, what);

	/** Refuses a call that waited, on `sandbox` as read since, unless its caller may still make it. */
	async function refuseUnlessStill(
		principal: Principal,
		sandbox: StoredSandbox,
		scope: computeSchema.ApiKeyScope,
	): Promise<void> {
		const caller = await callerStillIn(principal, sandbox.accountId, "sandbox");
		if (caller === undefined) return refuseShared(principal, sandbox);
		await mayReach(caller.principal, sandbox, scope, caller.role);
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

	/**
	 * The sandbox once its queued operations end (a placement among them), checked again: for its caller as they are now
	 * where there were any, else with `refuseShared` alone.
	 */
	async function settledFor(
		principal: Principal,
		sandboxId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredSandbox> {
		const waits = pending.has(sandboxId);
		await settledOn(sandboxId);
		const sandbox = await mustGetSandbox(sandboxId);
		await (waits ? refuseUnlessStill(principal, sandbox, scope) : refuseShared(principal, sandbox));
		return sandbox;
	}

	const settledFrom = async (
		principal: Principal,
		read: StoredSandbox,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredSandbox> =>
		pending.has(read.id) || read.state === "stopping" || read.state === "starting"
			? settledFor(principal, read.id, scope)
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
	function requireRunning(
		principal: Principal,
		read: StoredSandbox,
		scope: computeSchema.ApiKeyScope,
		checked?: StoredSandbox,
	): Promise<StoredSandbox> {
		if (checked !== undefined && checked.hostId === read.hostId && hostChecked.get(checked) === principal) {
			hostChecked.set(read, principal);
		}
		return runningOnce(read, {
			hosted: (sandbox) => refuseShared(principal, sandbox),
			waited: (sandbox) => refuseUnlessStill(principal, sandbox, scope),
		});
	}

	/**
	 * `requireRunning` for a call a token authorises rather than a principal (a signed file URL): the same wait and the
	 * same refusals, with no check of who may use the sandbox, which is its caller's to make, again once this has waited
	 * (`serveFileUrl`, of whoever made the URL). Answers `read` itself, the sandbox as just read, where nothing was queued
	 * on it and it hadn't to start.
	 */
	async function requireRunningByToken(sandboxId: string, read?: StoredSandbox): Promise<StoredSandbox> {
		return runningOnce(read ?? (await mustGetSandbox(sandboxId)));
	}

	/**
	 * The wait behind `requireRunning`. `may` refuses who may not use the sandbox: `hosted` by the host it is on, each time
	 * it is read, and `waited` by all else, once, where anything was waited for. That comes before the call is told
	 * anything, a refusal included: what became of the sandbox isn't for someone who may no longer see it.
	 */
	async function runningOnce(
		read: StoredSandbox,
		may?: Readonly<Record<"hosted" | "waited", (sandbox: StoredSandbox) => Promise<void>>>,
	): Promise<StoredSandbox> {
		// With work queued on it here, it may have changed since: read again, as what is queued may be a move to go on under.
		let latest = pending.has(read.id) ? await mustGetSandbox(read.id) : read;
		const until = Date.now() + startHoldMs;
		const start = startWaits.begin(latest);
		let waited = false;

		/** Waits until `latest` can take the call, or refuses it. */
		const untilUsable = async (): Promise<void> => {
			for (;;) {
				// Its host isn't connected: refused at once, before waiting for its start (a placed sandbox starting again on a
				// host that went), behind what's queued on it (a stop waits up to minutes for the host), or on anything its guest
				// said, which can't be known now. One not yet placed has no host to ask, and waits for its start as before.
				if (latest.state !== "deleted") {
					await may?.hosted(latest);
					await requireHostReachable(latest);
				}
				if (latest.state === "starting") {
					waited = true;
					const next = await start.next(latest, until);
					if (next === "held") throw sandboxNotRunning(latest, apiBasePath, startHoldMs);
					latest = next;
					continue;
				}
				// Whatever is queued on it here (a stop, a fork of it) ends first, however long that takes. A running sandbox's
				// move, whose first copy is made as it runs on, is used as it is until its move stops it.
				const moving = latest.state === "running" && latest.moving?.from === "running";
				const queued = pending.has(latest.id) && !moving;
				if (queued) {
					waited = true;
					await settledOn(latest.id);
					latest = await mustGetSandbox(latest.id);
					// By what was queued (a start behind a stop): waited for as any start.
					if (latest.state === "starting") continue;
				}
				return refuseUnusable(latest, queued);
			}
		};

		try {
			await untilUsable();
		} catch (error) {
			if (waited) await may?.waited(latest);
			throw error;
		} finally {
			start.end();
		}
		if (waited) await may?.waited(latest);
		// A call that needs it running (a command, its files, a port, SSH, the desktop) is a use of it.
		noteActivity(latest.id);
		return latest;
	}

	/** Refuses a call on `sandbox` unless it runs and can take it. `queued`: its host is to be asked after again. */
	async function refuseUnusable(sandbox: StoredSandbox, queued: boolean): Promise<void> {
		if (sandbox.state === "deleted") throw notFound("sandbox");
		if (sandbox.state !== "running") {
			const [told = sandbox] = await withSources(store.snapshots, [sandbox]);
			throw sandboxNotRunning(told, apiBasePath);
		}
		// Its host went while the call waited: nothing reaches the machine (an SSH or desktop grant would only fail when
		// used).
		if (queued) await requireHostReachable(sandbox);
		// Its guest agent doesn't answer its host: the call would only hang.
		if (sandbox.health === "unresponsive") throw sandboxUnresponsive(sandbox, apiBasePath);
		// Owed a stop (`enforceStop`: its egress as stored isn't what its host enforces) that didn't reach its host: running
		// only until the sweep stops it, and never used meanwhile, its host back or not.
		if (sandbox.stopFor !== undefined) {
			throw new KantelError("conflict", `The sandbox is being stopped: ${sandbox.stopFor}`);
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
		callerStillIn,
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
