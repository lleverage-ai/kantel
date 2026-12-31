// Accounts and organisations.

export type AccountKind = "personal" | "organisation";
export type AccountRole = "owner" | "admin" | "member";

/** An account sandboxes belong to: the person's own, or an organisation they're in, where sandboxes are shared. */
export interface ComputeAccount {
	readonly id: string;
	readonly kind: AccountKind;
	readonly name: string;
	/**
	 * The account's short name, in sandbox addresses: `<sandbox>.<slug>.<domain>`. Absent where addresses don't carry
	 * the account, as with the compute API, which names a sandbox `<subdomain>.<domain>`.
	 */
	readonly slug?: string;
	readonly role: AccountRole;
	/** How many people are in it, where the source says: `AccountsSource.list` may, and nothing else need. */
	readonly members?: number;
	/** The plan's id on a hosted Kantel. */
	readonly planId?: string;
	/** An organisation's: `blocked` when members' personal access tokens can't act in it. Absent is allowed. */
	readonly personalTokens?: "allowed" | "blocked";
	/**
	 * Whether Kantel keeps each saved snapshot on two hosts of its pool, so losing one host loses none of them. Absent
	 * where the source doesn't say (a gateway from before it): the setting isn't offered then.
	 */
	readonly snapshotCopies?: boolean;
}

/** Whether the viewer may manage the account's settings: their own, or an organisation's as an owner or admin. */
export const managesAccount = (account: Pick<ComputeAccount, "kind" | "role">): boolean =>
	account.kind === "personal" || account.role === "owner" || account.role === "admin";

/** The person signed in. */
export interface ComputeViewer {
	readonly id: string;
	readonly name: string;
	readonly email: string;
	/** Can manage the hosts and every account: the operator of a self-hosted Kantel, or Kantel's staff when hosted. */
	readonly superAdmin: boolean;
	/**
	 * Whether their sandboxes may go on the deployment's shared hosts. False: only on a host of the account's own. Absent
	 * where the source doesn't say (a gateway from before it), which is taken as true.
	 */
	readonly sharedHosts?: boolean;
}

export interface OrganisationMember {
	readonly id: string;
	readonly name: string;
	readonly email: string;
	readonly role: AccountRole;
	readonly joinedAt: number;
}

export interface OrganisationInvite {
	readonly id: string;
	readonly email: string;
	readonly role: AccountRole;
	readonly sentAt: number;
	/** The join code (`kji_…`), only on the invite just made: Kantel shows it once. */
	readonly code?: string;
	/** Only on the invite just made: whether Kantel emailed it with a link to join. */
	readonly emailed?: boolean;
}

export interface AccountsSource {
	/** Viewer already known when the source opened (for example from `/v1/whoami`), avoiding a duplicate initial read. */
	readonly initialViewer?: ComputeViewer;
	/** Accounts already known when the source opened (from `/v1/whoami`), so the first page starts without waiting on `/v1/accounts`. */
	readonly initialAccounts?: readonly ComputeAccount[];
	viewer(): Promise<ComputeViewer>;
	/** The viewer's personal account first, then their organisations by name. */
	list(): Promise<readonly ComputeAccount[]>;
	createOrganisation(input: { readonly name: string; readonly slug: string }): Promise<ComputeAccount>;
	/** Joins with the code from an invite. */
	join(code: string): Promise<ComputeAccount>;
	members(accountId: string): Promise<readonly OrganisationMember[]>;
	invites(accountId: string): Promise<readonly OrganisationInvite[]>;
	invite(accountId: string, input: { readonly email: string; readonly role: AccountRole }): Promise<OrganisationInvite>;
	revokeInvite(accountId: string, inviteId: string): Promise<void>;
	removeMember(accountId: string, memberId: string): Promise<void>;
	leave(accountId: string): Promise<void>;
	/**
	 * Deletes the signed-in person's account (`DELETE /v1/whoami`): their personal account, keys and memberships, and
	 * their sign-in. Absent where the source can't, as for an API key.
	 */
	deleteAccount?(): Promise<void>;
	/** Renames an organisation; needs admin. Absent where the source can't. */
	rename?(accountId: string, name: string): Promise<ComputeAccount>;
	/** Allows or blocks members' personal access tokens in an organisation; needs admin. Absent where it can't. */
	setPersonalTokens?(accountId: string, policy: "allowed" | "blocked"): Promise<ComputeAccount>;
	/** Turns keeping saved snapshots on two hosts on or off; needs admin. Absent where it can't. */
	setSnapshotCopies?(accountId: string, on: boolean): Promise<ComputeAccount>;
	/** Changes a member's role; needs admin, and only an owner makes or unmakes an owner. Absent where it can't. */
	setRole?(accountId: string, memberId: string, role: AccountRole): Promise<OrganisationMember>;
}
