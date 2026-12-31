/** Who is calling, accounts and organisations. */
import {
	Account,
	AccountList,
	AccountPath,
	AccountUsage,
	Caller,
	CreateInviteBody,
	CreateOrganisationBody,
	Invite,
	InviteList,
	InvitePath,
	JoinOrganisationBody,
	Member,
	MemberList,
	MemberPath,
	UpdateAccountBody,
	UpdateMemberBody,
	UsageQuery,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors, scope } from "./common.ts";

export const getCaller = defineRoute({
	operationId: "getCaller",
	method: "GET",
	path: "/whoami",
	tag: "accounts",
	summary: "Who is calling",
	description: describe(
		"The person or key calling, the accounts they may act in (their personal account first), the deployment's mode,",
		"and whether it keeps protected variables and secret files (`protectedValues`), so a client can check before it",
		"makes an environment that needs them. Any key may call it.",
	),
	answer: { status: 200, description: "The caller.", schema: Caller },
	errors: [],
});

export const deleteCaller = defineRoute({
	operationId: "deleteCaller",
	method: "DELETE",
	path: "/whoami",
	tag: "accounts",
	summary: "Delete your account",
	description: describe(
		"Deletes the calling person and their personal account: its hosts are removed, every API key that acts for them",
		"is revoked, they leave every organisation, and their sign-ins end. Their private sandboxes in an organisation",
		"stay, stopped, as when they leave it. `conflict` while their personal account has sandboxes, saved snapshots or",
		"bundles, or while they are an organisation's last owner. Once accepted, it carries on in the background until",
		"everything has gone. People only, and not a deployment super-admin.",
	),
	answer: { status: 204, description: "Deleted." },
	errors: ["forbidden", "conflict"],
});

export const listAccounts = defineRoute({
	operationId: "listAccounts",
	method: "GET",
	path: "/accounts",
	tag: "accounts",
	summary: "List accounts",
	description: describe(
		"The caller's personal account and every organisation they belong to; for a key, its own account.",
		scope("account:read"),
	),
	answer: { status: 200, description: "The accounts.", schema: AccountList },
	errors: ["forbidden"],
});

export const createOrganisation = defineRoute({
	operationId: "createOrganisation",
	method: "POST",
	path: "/accounts",
	tag: "accounts",
	summary: "Create an organisation",
	description: describe("Makes an organisation account with the caller as its owner. People only: a key is refused."),
	body: CreateOrganisationBody,
	idempotent: true,
	answer: { status: 201, description: "The organisation.", schema: Account },
	errors: ["invalid", "forbidden", "exhausted"],
});

export const getAccount = defineRoute({
	operationId: "getAccount",
	method: "GET",
	path: "/accounts/{accountId}",
	tag: "accounts",
	summary: "Get an account",
	description: describe(scope("account:read")),
	params: AccountPath,
	answer: { status: 200, description: "The account.", schema: Account },
	errors: readErrors,
});

export const updateAccount = defineRoute({
	operationId: "updateAccount",
	method: "PATCH",
	path: "/accounts/{accountId}",
	tag: "accounts",
	summary: "Change an account",
	description: describe("Renames it or sets new sandboxes' default visibility; needs admin.", scope("account:admin")),
	params: AccountPath,
	body: UpdateAccountBody,
	answer: { status: 200, description: "The account.", schema: Account },
	errors: changeErrors,
});

export const deleteOrganisation = defineRoute({
	operationId: "deleteOrganisation",
	method: "DELETE",
	path: "/accounts/{accountId}",
	tag: "accounts",
	summary: "Delete an organisation",
	description: describe(
		"Deletes an organisation with no sandboxes or saved snapshots left (`conflict` otherwise); needs its owner.",
		"A personal account can't be deleted here. People only.",
	),
	params: AccountPath,
	answer: { status: 204, description: "Deleted." },
	errors: changeErrors,
});

export const getAccountUsage = defineRoute({
	operationId: "getAccountUsage",
	method: "GET",
	path: "/accounts/{accountId}/usage",
	tag: "accounts",
	summary: "Get an account's usage",
	description: describe("Running time and cost since `since`, and the account's limits.", scope("account:read")),
	params: AccountPath,
	query: UsageQuery,
	answer: { status: 200, description: "The usage.", schema: AccountUsage },
	errors: readErrors,
});

export const listMembers = defineRoute({
	operationId: "listMembers",
	method: "GET",
	path: "/accounts/{accountId}/members",
	tag: "accounts",
	summary: "List an organisation's members",
	description: describe(scope("account:read")),
	params: AccountPath,
	answer: { status: 200, description: "The members.", schema: MemberList },
	errors: readErrors,
});

export const updateMember = defineRoute({
	operationId: "updateMember",
	method: "PATCH",
	path: "/accounts/{accountId}/members/{userId}",
	tag: "accounts",
	summary: "Change a member's role",
	description: describe(
		"Needs admin; only an owner makes or unmakes an owner, and the last owner stays.",
		scope("account:admin"),
	),
	params: MemberPath,
	body: UpdateMemberBody,
	answer: { status: 200, description: "The member.", schema: Member },
	errors: changeErrors,
});

export const removeMember = defineRoute({
	operationId: "removeMember",
	method: "DELETE",
	path: "/accounts/{accountId}/members/{userId}",
	tag: "accounts",
	summary: "Remove a member",
	description: describe(
		"Removes a member, or lets a member leave. Their private sandboxes in the organisation stay, stopped, for an",
		"admin to delete or share. The last owner can't leave.",
		scope("account:admin"),
	),
	params: MemberPath,
	answer: { status: 204, description: "Removed." },
	errors: changeErrors,
});

export const listInvites = defineRoute({
	operationId: "listInvites",
	method: "GET",
	path: "/accounts/{accountId}/invites",
	tag: "accounts",
	summary: "List an organisation's open invites",
	description: describe("Codes are not shown again.", scope("account:admin")),
	params: AccountPath,
	answer: { status: 200, description: "The invites.", schema: InviteList },
	errors: readErrors,
});

export const createInvite = defineRoute({
	operationId: "createInvite",
	method: "POST",
	path: "/accounts/{accountId}/invites",
	tag: "accounts",
	summary: "Invite someone to an organisation",
	description: describe(
		"Makes a join code, shown once, for one person or for anyone holding it; needs admin.",
		scope("account:admin"),
	),
	params: AccountPath,
	body: CreateInviteBody,
	idempotent: true,
	answer: { status: 201, description: "The invite, with its code.", schema: Invite },
	errors: changeErrors,
});

export const revokeInvite = defineRoute({
	operationId: "revokeInvite",
	method: "DELETE",
	path: "/accounts/{accountId}/invites/{inviteId}",
	tag: "accounts",
	summary: "Revoke an invite",
	description: describe(scope("account:admin")),
	params: InvitePath,
	answer: { status: 204, description: "Revoked." },
	errors: readErrors,
});

export const joinOrganisation = defineRoute({
	operationId: "joinOrganisation",
	method: "POST",
	path: "/accounts/join",
	tag: "accounts",
	summary: "Join an organisation",
	description: describe(
		"Joins the organisation an invite's code is for, with the invite's role. People only. An expired or used code is",
		"`expired`.",
	),
	body: JoinOrganisationBody,
	answer: { status: 200, description: "The organisation joined.", schema: Account },
	errors: ["invalid", "forbidden", "not_found", "expired", "conflict"],
});

export const accountRoutes = {
	getCaller,
	deleteCaller,
	listAccounts,
	createOrganisation,
	joinOrganisation,
	getAccount,
	updateAccount,
	deleteOrganisation,
	getAccountUsage,
	listMembers,
	updateMember,
	removeMember,
	listInvites,
	createInvite,
	revokeInvite,
} as const;
