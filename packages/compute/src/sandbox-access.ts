/**
 * Who may reach a sandbox, and in what state it takes a call: every call on one starts from `sandboxFor`, and one that
 * needs its machine from `requireRunning`.
 *
 * A call that waited for a sandbox (its start, or the work queued on it) goes on only if its caller may still make it
 * once the wait ends: their credentials live, their place in its account, their sight of it and the call's scope as they
 * are by then. Both of the waits here ask (`requireRunning`, `settledFor`), and only where they waited. A token's wait
 * doesn't (`requireRunningByToken`).
 *
 * It puts its parts together: who a caller is now (`callers-now.ts`), which sandboxes they may see and use
 * (`sandbox-sight.ts`), and when one can take a call that needs its machine (`sandbox-ready.ts`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Activity } from "./activity.ts";
import {
	decodeGrantee,
	liveKey,
	type Principal,
	personPrincipal,
	requireScope,
	roleIn,
	tokenPrincipal,
} from "./auth.ts";
import { type CallersNow, createCallersNow } from "./callers-now.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { LiveFeed } from "./live.ts";
import { sandboxNotRunning } from "./not-running.ts";
import { createSandboxReady } from "./sandbox-ready.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import { createSandboxSight, type SandboxSight } from "./sandbox-sight.ts";
import type { ComputeStore, ReadSandbox, StoredSandbox } from "./store.ts";
import { notFound } from "./util.ts";
import type { GatewayWork } from "./work.ts";

export { SHARED_HOSTS_REFUSED } from "./sandbox-sight.ts";

type MemberRole = computeSchema.MemberRole;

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

export interface SandboxAccess
	extends Pick<CallersNow, "callerStillIn" | "granteePrincipal" | "watcherInAccount">,
		Pick<SandboxSight, "canSee" | "canSeeEach" | "readableIn" | "readableOf"> {
	mayUse(principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean;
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
	const { store, now, apiBasePath } = options;
	const { pending, settledOn } = options.work;
	const { mustGetSandbox } = options.records;
	const callers = createCallersNow(options);
	const { callerNow, callerStillIn, granteePrincipal, personInAccount, sessionIsLive, watcherInAccount } = callers;
	const sight = createSandboxSight(options);
	const { canSee, canSeeEach, keepHostCheck, mayReach, readableIn, readableOf, refuseShared } = sight;
	const { runningOnce } = createSandboxReady(options);

	/** Whether `principal` may make calls that need `scope` where they have `role` (`requireScope`), without refusing. */
	const mayUse = (principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean => {
		try {
			requireScope(principal, scope, role);
			return true;
		} catch {
			return false;
		}
	};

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
		keepHostCheck(principal, read, checked);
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
