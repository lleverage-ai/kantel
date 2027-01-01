/**
 * Who is calling the compute plane, and what they may do. A bearer `ksk_…` is an API key, found by the SHA-256 of its
 * secret and refused once revoked or expired, or once its person has left the organisation it is for; it acts in its own
 * account with its scopes. Any other bearer is handed to
 * the host's `authenticatePerson` (a sign-in the deployment checks); a person is given a personal account the first
 * time they are seen, and acts in it unless a call's `account` names an organisation they belong to. A person's rights
 * follow their role there: a `member` lacks `account:admin`, an admin or owner has it, and only a deployment
 * super-admin has `hosts:admin`.
 *
 * A bearer `kpt_…` is a personal access token: it signs in as its person, as a sign-in does, with limits of its own
 * (`PersonPrincipal.token`): only the accounts it names, if it names any, and none whose organisation blocks personal
 * tokens; no scope it doesn't hold, when it holds a set; never as a deployment super-admin; and never for what only a
 * person at the console does (`requireSignIn`): approving a device's sign-in, or deleting their account.
 *
 * Its parts, in `auth/`; import them from here:
 * - `principals.ts`: who a call is signed in as
 * - `sign-in.ts`: a request to its principal (`authenticate`)
 * - `keys-and-tokens.ts`: their secrets, and whether one still works
 * - `ensure-person.ts`: a person's record and personal account, made when first seen
 * - `standing.ts`: the account a call acts in, and the caller's role there
 * - `permits.ts`: refusing what a caller may not do
 * - `grantees.ts`: who was given access that outlasts a call
 */
export { ensurePerson, personalAccountIdOf } from "./auth/ensure-person.ts";
export * from "./auth/grantees.ts";
export {
	API_KEY_PREFIX,
	activePerson,
	keyForSecret,
	liveKey,
	liveKeyIn,
	liveKeyPrincipal,
	liveTokenIn,
	liveTokenPrincipal,
	newApiKeySecret,
	newPersonalTokenSecret,
	ownerRemains,
	PERSONAL_TOKEN_PREFIX,
} from "./auth/keys-and-tokens.ts";
export * from "./auth/permits.ts";
export * from "./auth/principals.ts";
export * from "./auth/sign-in.ts";
export {
	type Acting,
	accountById,
	actingAccount,
	beingDeleted,
	defaultAccountOf,
	type FirstCheck,
	madeUnder,
	memberId,
	membershipOf,
	personRoleFrom,
	roleIn,
	roleNow,
	tokenRefusal,
} from "./auth/standing.ts";
