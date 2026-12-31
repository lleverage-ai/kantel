/**
 * Who may use compute here: the deployment's own people, and with account hosts anyone with a host of their own.
 */
import { type AuthenticatedCaller, type IdentityDirectory, KantelError, systemContext } from "@kantel/contracts";

/** What someone outside the deployment's organisation is told: compute here is the stub's memory, not a host of theirs. */
export const COMPUTE_MEMBERS_ONLY =
	"Sandboxes here are for the deployment's own organisation until hosts you add can run them";

/**
 * Who may sign in here (`personSignedIn`, which both gateways share). Someone acting in another organisation (anyone
 * who signed up on the public origin) is refused: the stub backend keeps files and snapshots in this object's memory,
 * which a stranger mustn't be able to fill. Refusing the person refuses every way in, a compute key or a device sign-in
 * included, since only a person can make either. With account hosts on (`accountHosts`) they are let in, never as a
 * super-admin, to add and use hosts of their own: `sharedHosts` (`membersOf`) keeps them, and their keys, off the stub,
 * with account hosts on or off.
 */
export function outsideOf(adminOrganisationId: string | undefined, accountHosts: boolean) {
	return (caller: AuthenticatedCaller): boolean => {
		const outside = adminOrganisationId !== undefined && caller.organisationId !== adminOrganisationId;
		if (outside && !accountHosts) throw new KantelError("forbidden", COMPUTE_MEMBERS_ONLY);
		return outside;
	};
}

/** How long `membersOf` reuses an answer: a person who leaves the organisation loses the stub within this. */
export const MEMBERSHIP_CACHE_MS = 5000;

/**
 * Whether a user is a member of the deployment's organisation, who may use the stub: as sign-in has it (the
 * organisation they were created in, or any role there, a project's included), which `getUser` asked as Kantel
 * answers. Anything else, an error included, is no. Answers are reused for `MEMBERSHIP_CACHE_MS`, since every
 * sandbox call on the stub asks. `fresh` asks again, and keeps no "no": `whoami` is most clients' first call, and
 * someone let in just after it mustn't be refused for it.
 */
export function membersOf(
	identity: Pick<IdentityDirectory, "getUser">,
	organisationId: string,
	now: () => number,
): (userId: string, options?: { readonly fresh?: boolean }) => Promise<boolean> {
	const answers = new Map<string, { at: number; member: boolean }>();
	return async (userId, { fresh = false } = {}) => {
		const cached = fresh ? undefined : answers.get(userId);
		if (cached !== undefined && now() - cached.at < MEMBERSHIP_CACHE_MS) return cached.member;
		const member = await identity.getUser({ ...systemContext("compute"), organisationId }, userId).then(
			() => true,
			() => false,
		);
		if (answers.size >= 1000) answers.clear();
		if (fresh && !member) answers.delete(userId);
		else answers.set(userId, { at: now(), member });
		return member;
	};
}
