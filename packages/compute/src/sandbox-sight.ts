/**
 * Which sandboxes a caller may see and use, by the sandbox's record, their role in its account and the host it is on.
 *
 * It takes the caller and their role as it is given them: whether they are still who they were is `callers-now.ts`'s. Nor
 * does it ask whether the sandbox runs.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { type Acting, memberId, type Principal, requireScope, roleIn } from "./auth.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { ComputeStore, ReadSandbox, SeenSandbox, StoredHost, StoredSandbox } from "./store.ts";
import { notFound, unique } from "./util.ts";

type MemberRole = computeSchema.MemberRole;

/** What someone kept off the shared hosts is told about a sandbox on one. */
export const SHARED_HOSTS_REFUSED =
	"This sandbox is on the deployment's shared hosts, which are for its own organisation; use a host of your own";

export interface SandboxSightOptions {
	readonly store: ComputeStore;
	readonly hosts: Pick<HostRegistry, "mayShare">;
}

export interface SandboxSight {
	canSee(principal: Principal, sandbox: SeenSandbox, role: MemberRole): Promise<boolean>;
	/** `canSee` of several, in their order, with whether their people have left read together. */
	canSeeEach(principal: Principal, sandboxes: readonly SeenSandbox[], role: MemberRole): Promise<boolean[]>;
	mayReach(
		principal: Principal,
		sandbox: SeenSandbox,
		scope: computeSchema.ApiKeyScope,
		role: MemberRole | undefined,
	): Promise<MemberRole>;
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
	refuseShared(principal: Principal, sandbox: Pick<SeenSandbox, "hostId">): Promise<void>;
	keepHostCheck(principal: Principal, read: StoredSandbox, checked?: StoredSandbox): void;
}

export function createSandboxSight(options: SandboxSightOptions): SandboxSight {
	const { store } = options;
	const { mayShare } = options.hosts;

	/**
	 * Whom each sandbox, as a call read it, was let use for its host being an account's own (`refuseShared`): the very
	 * record its call has checked needn't have its host read again. One read again is checked again, unless its reader
	 * says what it had just checked and it is on the same host still (`keepHostCheck`).
	 */
	const hostChecked = new WeakMap<object, Principal>();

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
	 * Lets `principal` use `read` with no read of its host, where `checked`, what was answered for them just before `read`
	 * was read, had been checked for them and `read` is on that host still.
	 */
	function keepHostCheck(principal: Principal, read: StoredSandbox, checked?: StoredSandbox): void {
		if (checked !== undefined && checked.hostId === read.hostId && hostChecked.get(checked) === principal) {
			hostChecked.set(read, principal);
		}
	}

	return { canSee, canSeeEach, mayReach, readableOf, readableIn, refuseShared, keepHostCheck };
}
