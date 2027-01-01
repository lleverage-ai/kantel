/**
 * Accounts and who is in them: a person's own and their organisations, members and their roles, and invites. Carrying
 * out a deletion or a departure is `account-deletion.ts`'s; these routes begin them.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { INVITE_EMAIL_MAX_LENGTH, KantelError, normaliseEmail } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import {
	type Acting,
	accountById,
	beingDeleted,
	memberId,
	type Principal,
	requirePerson,
	requireScope,
	requireSignIn,
	requireUnlimitedToken,
	roleIn,
	tokenRefusal,
} from "../auth.ts";
import type { Idempotency } from "../idempotency.ts";
import type { Makers } from "../makers.ts";
import { isPlaceholderName, personName } from "../names.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { SnapshotBytes } from "../snapshots/snapshot-bytes.ts";
import type { AnyOf, Collection, ComputeStore, CountedAccount, StoredAccount, StoredInvite } from "../store.ts";
import { newestFirst, notFound, randomId, randomSecret, sha256Hex } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import type { AccountDeletion } from "./account-deletion.ts";
import { DELETION_LEASE_MS } from "./account-deletion-outcomes.ts";
import type { AccountFence } from "./account-fence.ts";
import { ORGANISATION_NOT_EMPTY } from "./organisation-deletion.ts";

type MemberRole = computeSchema.MemberRole;

/** One invite to email: the same message as identity's `InviteMessage`, so its mailers send it as they are. */
export interface InviteMail {
	readonly to: string;
	/** The organisation's name. */
	readonly organisation: string;
	/** Who made the invite: their email, or their name without one. */
	readonly invitedBy: string;
	/** The console, opened on the join with the invite's code (`inviteLink`). */
	readonly link: string;
	readonly expiresAt: number;
}

/** How a deployment emails invites (`ComputeServiceOptions.invites`). */
export interface InviteMailing {
	send(mail: InviteMail): Promise<void>;
	/**
	 * Whether `email` can sign in to follow the link. An invite to an address that can't isn't emailed (its code is shown
	 * to pass on instead), since its link would lead nowhere. Without it, every address can (open sign-up).
	 */
	readonly canSignIn?: (email: string) => Promise<boolean>;
	/** The console's address, which the link opens. Default the address the invite was made at. */
	readonly consoleUrl?: string;
	/** A send that failed, for the log: the invite stands, and the console shows its code to pass on instead. */
	readonly onMailError?: (error: unknown, to: string) => void;
}

/**
 * The link in an invite's email: the console, which opens Join with the code. The code goes in the fragment, which a
 * browser never sends, so it stays out of every request log on the way.
 */
export function inviteLink(consoleUrl: string, code: string): string {
	return `${consoleUrl.replace(/\/+$/, "")}/organisation#join=${encodeURIComponent(code)}`;
}

/**
 * What someone joining with an invite made for another email is told: both emails, so they can sign in as the one it
 * was made for. Whoever holds the code was given it, so naming the invited email tells them nothing new.
 */
export function inviteForSomeoneElse(invited: string, signedInAs: string | undefined): string {
	const as = signedInAs === undefined || signedInAs === "" ? "with no email" : `as ${normaliseEmail(signedInAs)}`;
	return `This invite is for ${normaliseEmail(invited)}, but you're signed in ${as}. Sign in as ${normaliseEmail(invited)} to join.`;
}

/** An invite's email as it is kept: trimmed and lower-cased, so it matches the email the person signs in with. */
function inviteEmail(email: string): string {
	const normalised = normaliseEmail(email);
	if (normalised.length > INVITE_EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+$/.test(normalised)) {
		throw new KantelError("invalid", "The invite's email is not an email address");
	}
	return normalised;
}
/** How long deleting an organisation holds its call for the first pass; one that takes longer goes on after the answer. */
const DELETION_ANSWER_MS = 10_000;

type AccountRoutes =
	| "listAccounts"
	| "createOrganisation"
	| "joinOrganisation"
	| "getAccount"
	| "updateAccount"
	| "deleteOrganisation"
	| "deleteCaller"
	| "listMembers"
	| "updateMember"
	| "removeMember"
	| "listInvites"
	| "createInvite"
	| "revokeInvite";

export type AccountHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, AccountRoutes>;

export interface AccountsOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	/** How invites are emailed; absent, their codes are only shown. */
	readonly invites?: InviteMailing;
	/** Whether someone administers the deployment, and so may not delete themselves (`ComputeServiceOptions`). */
	readonly deploymentAdmin?: (userId: string) => Promise<boolean>;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "undeleted">;
	readonly fence: Pick<AccountFence, "accountOpen">;
	readonly makers: Pick<Makers, "nameOfUser">;
	readonly snapshotBytes: Pick<SnapshotBytes, "keepEverySnapshotsCopies">;
	readonly deletion: AccountDeletion;
	readonly once: Idempotency["once"];
	/** Asks the deployment to wake at a time, for a deletion to be carried on should this gateway go. */
	readonly wake: (at: number) => Promise<void>;
}

export interface Accounts {
	readonly handlers: AccountHandlers;
	/** The accounts a caller may act in, their own first; `counted`: each with how many people are in it. */
	accountsOf(principal: Principal, counted?: boolean): Promise<computeSchema.Account[]>;
}

export function createAccounts(options: AccountsOptions): Accounts {
	const { store, now, once, wake } = options;
	const { keepGoing } = options.work;
	const { undeleted } = options.records;
	const { accountOpen } = options.fence;
	const { nameOfUser } = options.makers;
	const { keepEverySnapshotsCopies } = options.snapshotBytes;
	const { carryOnDeletion, carryOnOrganisationDeletion, depart, finishDeparture, holdsItsPeoples, revokeEndedKeys } =
		options.deletion;

	/**
	 * Emails an invite with a link that joins with its code, when the deployment sends mail; whether it went. A send that
	 * fails leaves the invite standing: the console shows the code to pass on instead.
	 */
	const mailInvite = async (
		principal: Principal,
		invite: StoredInvite,
		to: string,
		code: string,
		request: Request,
	): Promise<boolean> => {
		const mailing = options.invites;
		if (mailing === undefined) return false;
		try {
			if (mailing.canSignIn !== undefined && !(await mailing.canSignIn(to))) return false;
			const [account, inviter] = await Promise.all([
				store.accounts.get(invite.accountId),
				principal.kind === "person" ? principal : store.users.get(principal.userId),
			]);
			const consoleUrl = mailing.consoleUrl ?? new URL(request.url).origin;
			await mailing.send({
				to,
				organisation: account?.name ?? "an organisation",
				// Never a user ID, which a record made before people were named by their names may still have.
				invitedBy: inviter?.email || (isPlaceholderName(inviter?.name) ? undefined : inviter?.name) || "Someone",
				link: inviteLink(consoleUrl, code),
				expiresAt: invite.expiresAt,
			});
			return true;
		} catch (error) {
			mailing.onMailError?.(error, to);
			return false;
		}
	};

	const inviteView = (invite: StoredInvite, code?: string): computeSchema.Invite => ({
		id: invite.id,
		accountId: invite.accountId,
		role: invite.role,
		email: invite.email,
		code,
		expiresAt: invite.expiresAt,
		createdAt: invite.createdAt,
	});

	/**
	 * A personal account named for its person (`name`) when it was made with their user ID for a name, as gateways named
	 * people once; any other account as it is.
	 */
	const personalNamed = <T extends StoredAccount>(account: T, name: string | undefined): T =>
		account.kind === "personal" && name !== undefined && isPlaceholderName(account.name)
			? { ...account, name }
			: account;

	const accountView = (account: StoredAccount & Partial<CountedAccount>, role: MemberRole): computeSchema.Account => ({
		id: account.id,
		kind: account.kind,
		name: account.name,
		role,
		defaultVisibility: account.defaultVisibility,
		personalTokens: account.personalTokens ?? "allowed",
		snapshotCopies: account.snapshotCopies !== false,
		...(account.memberCount === undefined ? {} : { memberCount: account.memberCount }),
		createdAt: account.createdAt,
	});

	/** The records with these IDs, in one read. */
	const byIds = async <T extends { readonly id: string }>(collection: Collection<T>, ids: readonly string[]) =>
		new Map((await collection.list(undefined, { id: ids } as AnyOf<T>)).map((record) => [record.id, record]));

	async function membersView(accountId: string): Promise<computeSchema.Member[]> {
		const members = await store.members.list({ accountId });
		const users = await byIds(
			store.users,
			members.map((member) => member.userId),
		);
		return members.map((member) => {
			const user = users.get(member.userId);
			return {
				userId: member.userId,
				// A record made while gateways named people by their user ID still has it: their email, then.
				name: personName({ userId: member.userId, name: user?.name, email: user?.email }),
				email: user?.email,
				role: member.role,
				joinedAt: member.joinedAt,
			};
		});
	}

	async function accountsOf(principal: Principal, counted = false): Promise<computeSchema.Account[]> {
		const read = async (ids: readonly string[]): Promise<Map<string, StoredAccount & Partial<CountedAccount>>> =>
			counted
				? new Map((await store.accountsCounted(ids)).map((account) => [account.id, account]))
				: byIds(store.accounts, ids);
		if (principal.kind === "key") {
			const account = (await read([principal.accountId])).get(principal.accountId);
			const role = await roleIn(store, principal, principal.accountId);
			if (account === undefined || role === undefined) return [];
			const named =
				account.kind === "personal" && isPlaceholderName(account.name)
					? personalNamed(account, await nameOfUser(principal.userId))
					: account;
			return [accountView(named, role)];
		}
		const accounts: computeSchema.Account[] = [];
		const members = await store.members.list({ userId: principal.userId });
		const records = await read(members.map((member) => member.accountId));
		for (const member of members) {
			const account = records.get(member.accountId);
			// A personal token lists only the accounts it may act in.
			if (account === undefined || beingDeleted(account)) continue;
			if (tokenRefusal(principal, account.id, account) !== undefined) continue;
			accounts.push(accountView(personalNamed(account, personName(principal)), member.role));
		}
		return accounts.sort((a, b) =>
			a.id === principal.personalAccountId ? -1 : b.id === principal.personalAccountId ? 1 : a.createdAt - b.createdAt,
		);
	}

	const requireOrganisation = (acting: Acting) => {
		if (acting.account.kind !== "organisation") {
			throw new KantelError("invalid", "A personal account has no other members");
		}
	};

	const handlers: AccountHandlers = {
		deleteCaller: async (principal) => {
			const person = requireSignIn(principal, "Deleting your account");
			// The deployment's own administrators are its operator's to remove, not their own: the deployment needs one.
			if (person.superAdmin || (await options.deploymentAdmin?.(person.userId)) === true) {
				throw new KantelError("forbidden", "A deployment super-admin can't delete their account");
			}
			const personal = person.personalAccountId;
			// The checks, before anything changes: a refusal leaves everything as it was. Once the deletion is recorded, it is
			// carried on to the end (`carryOnDeletion`), and the person can't sign in to change anything meanwhile.
			if ((await store.deletions.get(person.userId)) === undefined) {
				// Bundles too: deleting one (`deleteBundle`) removes its bytes from the deployment's store, which only it checks.
				if (
					(await undeleted({ accountId: personal })).length > 0 ||
					(await store.snapshots.list({ accountId: personal, kind: "saved" })).some(
						({ state }) => state !== "deleting",
					) ||
					(await store.bundles.list({ accountId: personal })).length > 0
				) {
					throw new KantelError("conflict", "Delete your sandboxes, saved snapshots and bundles first");
				}
				// A wake first, covering the first pass's lease: should it be cut off, the deletion is carried on with no
				// request needed. One that can't be arranged refuses the deletion before anything changes.
				await wake(now() + DELETION_LEASE_MS);
				// Recorded only if every organisation they own keeps an owner, checked as it is written: from here they don't
				// count as one (`OwnerWrites`), so the others can't leave on the strength of them.
				const refused = await store.ownerWrites.recordDeletion({
					id: person.userId,
					stage: "running",
					personalAccountId: personal,
					name: person.name,
					...(person.email === undefined ? {} : { email: person.email }),
					startedAt: now(),
					dueAt: now(),
					attempts: 0,
				});
				if (refused !== undefined) {
					const organisation = await store.accounts.get(refused.lastOwnerOf);
					throw new KantelError(
						"conflict",
						`You're the last owner of ${organisation?.name ?? "an organisation"}: make someone else an owner, or delete it, first`,
					);
				}
			}
			// Its first pass now; should it fail, the sweep carries it on.
			await carryOnDeletion(person.userId).catch(loggedAs("a deletion", person.userId));
			return undefined;
		},

		listAccounts: async (principal) => {
			requireScope(principal, "account:read");
			return { items: await accountsOf(principal, true) };
		},

		createOrganisation: async (principal, { body, idempotencyKey }) => {
			const person = requirePerson(principal);
			requireUnlimitedToken(principal, "Making an organisation");
			return once(principal, "createOrganisation", { body, idempotencyKey }, async () => {
				const account: StoredAccount = {
					id: randomId("acc"),
					kind: "organisation",
					name: body.name,
					defaultVisibility: body.defaultVisibility ?? "organisation",
					createdAt: now(),
				};
				const founded = await store.ownerWrites.found(account, {
					id: memberId(account.id, person.userId),
					accountId: account.id,
					userId: person.userId,
					role: "owner",
					joinedAt: now(),
					joinId: randomId("mbr"),
				});
				if (!founded) throw new KantelError("forbidden", "This account has been deleted");
				return accountView(account, "owner");
			});
		},

		joinOrganisation: async (principal, { body }) => {
			const person = requirePerson(principal);
			requireUnlimitedToken(principal, "Joining an organisation");
			const [invite] = await store.invites.list({ codeHash: await sha256Hex(body.code) });
			if (invite === undefined) throw notFound("invite");
			if (invite.revokedAt !== undefined || invite.usedAt !== undefined || invite.expiresAt <= now()) {
				throw new KantelError("expired", "The invite has expired or been used");
			}
			if (invite.email !== undefined && normaliseEmail(invite.email) !== normaliseEmail(person.email ?? "")) {
				throw new KantelError("forbidden", inviteForSomeoneElse(invite.email, person.email));
			}
			const account = await store.accounts.get(invite.accountId);
			if (account === undefined || beingDeleted(account)) throw notFound("organisation");
			// An organisation that blocks personal tokens isn't joined with one: membership is changed at the console.
			const refusal = tokenRefusal(principal, account.id, account);
			if (refusal !== undefined) throw new KantelError("forbidden", refusal);
			const id = memberId(account.id, person.userId);
			if ((await store.members.get(id)) !== undefined) {
				throw new KantelError("conflict", "You are already a member");
			}
			// Someone who left and is back: their leaving is finished first, with any key it missed. A key made since keys
			// were bound to a membership wouldn't work under the new one anyway; one from before that might.
			const departure = await store.departures.get(id);
			if (departure !== undefined) await finishDeparture(departure, undefined);
			await revokeEndedKeys(account.id, person.userId);
			// Only if they still aren't one: of two joins at once, the second never replaces the first's membership, which
			// would end the keys made under it.
			const joined = await store.personWrites.join(
				invite,
				{
					id,
					accountId: account.id,
					userId: person.userId,
					role: invite.role,
					joinedAt: now(),
					joinId: randomId("mbr"),
				},
				now(),
			);
			if (joined) return accountView(account, invite.role);
			if ((await store.members.get(id)) !== undefined) throw new KantelError("conflict", "You are already a member");
			if (!(await accountOpen(account.id))) throw notFound("organisation");
			throw new KantelError("expired", "The invite has expired or been used");
		},

		getAccount: async (principal, { params }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:read", role);
			if (account.kind !== "personal" || !isPlaceholderName(account.name)) return accountView(account, role);
			// Only its person, or a key of theirs, gets here.
			return accountView(personalNamed(account, await nameOfUser(principal.userId)), role);
		},

		updateAccount: async (principal, { params, body }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", role);
			if (account.kind === "personal" && body.defaultVisibility === "organisation") {
				throw new KantelError("invalid", "A personal account's sandboxes are always private");
			}
			if (account.kind === "personal" && body.personalTokens === "blocked") {
				throw new KantelError("invalid", "Your personal tokens always work in your personal account");
			}
			// Only the fields asked for, on the account as it is when written: never a stale copy over a closure (`closedAt`)
			// written meanwhile, nor an account its deletion has removed.
			const updated = await store.accounts.update(account.id, (current) => ({
				...current,
				name: body.name ?? current.name,
				defaultVisibility: body.defaultVisibility ?? current.defaultVisibility,
				...(body.personalTokens === undefined && current.personalTokens === undefined
					? {}
					: { personalTokens: body.personalTokens ?? current.personalTokens }),
				...(body.snapshotCopies === undefined && current.snapshotCopies === undefined
					? {}
					: { snapshotCopies: body.snapshotCopies ?? current.snapshotCopies }),
			}));
			if (updated === undefined) throw notFound("account");
			// Turned on: its saved snapshots get their second copies now, not on the sweep's next pass.
			if (body.snapshotCopies === true && account.snapshotCopies === false)
				keepGoing(keepEverySnapshotsCopies(), "snapshot-copies");
			return accountView(updated, role);
		},

		deleteOrganisation: async (principal, { params }) => {
			requirePerson(principal);
			const acting = await accountById(store, principal, params.accountId);
			const { account, role } = acting;
			if (account.kind === "personal") throw new KantelError("invalid", "A personal account can't be deleted here");
			if (role !== "owner") throw new KantelError("forbidden", "Only an owner deletes an organisation");
			requireScope(principal, "account:admin", role);
			// Checked first as it is, so a refusal that is plain already changes nothing, not for a moment.
			if (await holdsItsPeoples(account.id)) throw new KantelError("conflict", ORGANISATION_NOT_EMPTY);
			// Written down, with a wake for it, before the organisation closes: once accepted (`organisationPass`) it is
			// carried on to the end, by this call and then by the sweep, whatever becomes of this gateway.
			await wake(now() + DELETION_LEASE_MS);
			await store.organisationDeletions.insert({
				id: account.id,
				stage: "running",
				startedAt: now(),
				dueAt: now(),
				attempts: 0,
			});
			// Answered once it is accepted, the organisation then closed and gone to everyone, and its first pass has ended or
			// had its time: a failure from there on is the sweep's to make good. One before it is the caller's.
			await new Promise<void>((resolve, reject) => {
				let accepted = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const first = carryOnOrganisationDeletion(account.id, () => {
					accepted = true;
					timer = setTimeout(resolve, DELETION_ANSWER_MS);
				});
				keepGoing(first, "organisation-delete");
				const ended = (error?: unknown) => {
					if (timer !== undefined) clearTimeout(timer);
					if (accepted) resolve();
					else reject(error ?? new KantelError("conflict", "The organisation is already being deleted"));
				};
				first.then(() => ended(), ended);
			});
			return undefined;
		},

		listMembers: async (principal, { params }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:read", role);
			return { items: await membersView(account.id) };
		},

		updateMember: async (principal, { params, body }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			requireOrganisation(acting);
			const target = await store.members.get(memberId(params.accountId, params.userId));
			if (target === undefined) throw notFound("member");
			// The membership as it is now, never one an account deletion (or a removal) took away meanwhile put back, and
			// never the last owner's.
			const changed = await store.ownerWrites.update(target.id, (current) =>
				(body.role === "owner" || current.role === "owner") && acting.role !== "owner"
					? undefined
					: { ...current, role: body.role },
			);
			if ("kept" in changed) {
				if (changed.kept === "refused") throw new KantelError("forbidden", "Only an owner makes or unmakes an owner");
				if (changed.kept === "last_owner") throw new KantelError("conflict", "The last owner stays an owner");
				throw notFound("member");
			}
			const [member] = (await membersView(params.accountId)).filter((entry) => entry.userId === params.userId);
			if (member === undefined) throw notFound("member");
			return member;
		},

		removeMember: async (principal, { params }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireOrganisation(acting);
			const leaving = principal.kind === "person" && params.userId === principal.userId;
			if (!leaving) requireScope(principal, "account:admin", acting.role);
			// Any member may leave, but a token held to scopes leaves only with account:admin among them: a leaked read-only
			// token mustn't take its person out of an organisation, nor revoke their keys there.
			const capped = principal.kind === "person" ? principal.token?.scopes : undefined;
			if (leaving && capped !== undefined && !capped.includes("account:admin")) {
				throw new KantelError("forbidden", "This personal access token lacks the account:admin scope");
			}
			const target = await store.members.get(memberId(params.accountId, params.userId));
			if (target === undefined) throw notFound("member");
			const removed = await depart(
				target,
				principal,
				(current) => leaving || current.role !== "owner" || acting.role === "owner",
			);
			if ("kept" in removed) {
				if (removed.kept === "refused") throw new KantelError("forbidden", "Only an owner removes an owner");
				if (removed.kept === "last_owner") throw new KantelError("conflict", "The last owner can't leave");
				throw notFound("member");
			}
			return undefined;
		},

		listInvites: async (principal, { params }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			const open = (await store.invites.list({ accountId: params.accountId })).filter(
				(invite) => invite.revokedAt === undefined && invite.usedAt === undefined && invite.expiresAt > now(),
			);
			return { items: newestFirst(open).map((invite) => inviteView(invite)) };
		},

		createInvite: async (principal, { params, body, idempotencyKey }, request) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			requireOrganisation(acting);
			// Checked before `once`, so a retry answered the first call's code is held to the caller's role now too.
			const role = body.role ?? "member";
			if (role === "owner" && acting.role !== "owner") {
				throw new KantelError("forbidden", "Only an owner invites an owner");
			}
			// A retry would make a second invite and mail it again; with the key it answers the first, its code sealed.
			return once(
				principal,
				"createInvite",
				{ params, body, idempotencyKey },
				async () => {
					const email = body.email === undefined ? undefined : inviteEmail(body.email);
					const code = randomSecret("kji_", 32);
					const invite: StoredInvite = {
						id: randomId("inv"),
						accountId: params.accountId,
						role,
						...(email === undefined ? {} : { email }),
						codeHash: await sha256Hex(code),
						expiresAt: now() + (body.expiresInHours ?? 168) * 3_600_000,
						createdAt: now(),
					};
					await store.invites.put(invite);
					const emailed = email === undefined ? false : await mailInvite(principal, invite, email, code, request);
					return { ...inviteView(invite, code), emailed };
				},
				{ secret: true },
			);
		},

		revokeInvite: async (principal, { params }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			const invite = await store.invites.get(params.inviteId);
			if (invite === undefined || invite.accountId !== params.accountId) throw notFound("invite");
			// On the invite as it is now: one being used meanwhile keeps who used it.
			await store.invites.update(invite.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
			return undefined;
		},
	};

	return { handlers, accountsOf };
}
