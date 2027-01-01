// The viewer, their personal account and two organisations, with members and invites.

import { DAY, HOUR } from "../../primitives/format.ts";
import type {
	AccountsSource,
	ComputeAccount,
	ComputeViewer,
	OrganisationInvite,
	OrganisationMember,
} from "../compute-model.ts";
import { fakeSecret, nextId } from "./ids.ts";
import type { FixtureState } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

export const VIEWER: ComputeViewer = {
	id: "usr_tom",
	name: "Tom Davies",
	email: "tom@example.com",
	superAdmin: true,
};

export const PERSONAL: ComputeAccount = {
	id: "acc_tom",
	kind: "personal",
	name: "Tom Davies",
	slug: "tom",
	role: "owner",
	members: 1,
	planId: "plan_starter",
	snapshotCopies: true,
};

export const LLEVERAGE: ComputeAccount = {
	id: "org_lleverage",
	kind: "organisation",
	name: "Lleverage",
	slug: "lleverage",
	role: "admin",
	members: 6,
	planId: "plan_team",
	snapshotCopies: true,
};

export const EVALS: ComputeAccount = {
	id: "org_evals",
	kind: "organisation",
	name: "Eval lab",
	slug: "evals",
	role: "member",
	members: 3,
	planId: "plan_team",
	snapshotCopies: true,
};

export const MEMBERS: readonly OrganisationMember[] = [
	{ id: "usr_tom", name: "Tom Davies", email: "tom@example.com", role: "admin", joinedAt: FIXTURE_NOW - 90 * DAY },
	{ id: "usr_alex", name: "Alex Kemp", email: "alex@example.com", role: "owner", joinedAt: FIXTURE_NOW - 120 * DAY },
	{
		id: "usr_bethan",
		name: "Bethan Price",
		email: "bethan@example.com",
		role: "member",
		joinedAt: FIXTURE_NOW - 90 * DAY,
	},
	{ id: "usr_dean", name: "Dean Smit", email: "dean@example.com", role: "member", joinedAt: FIXTURE_NOW - 90 * DAY },
	{ id: "usr_ci", name: "ci-runner", email: "ci@example.com", role: "member", joinedAt: FIXTURE_NOW - 20 * DAY },
	{ id: "usr_maya", name: "Maya Osei", email: "maya@example.com", role: "member", joinedAt: FIXTURE_NOW - 2 * DAY },
];

export const INVITES: readonly OrganisationInvite[] = [
	{ id: "inv_1", email: "sam@example.com", role: "member", sentAt: FIXTURE_NOW - 5 * HOUR },
];

/** The account's name in its sandboxes' addresses. */
export const slugOf = ({ accounts }: FixtureState, accountId: string) =>
	accounts.find((account) => account.id === accountId)?.slug ?? "you";

export function createAccountFixtures({ options, accounts, planOf, gate, now, moved }: FixtureState): AccountsSource {
	const members = new Map<string, OrganisationMember[]>([
		[LLEVERAGE.id, MEMBERS.map((member) => moved(member, ["joinedAt"]))],
		[EVALS.id, MEMBERS.slice(0, 3).map((member) => moved(member, ["joinedAt"]))],
	]);
	const invites = new Map<string, OrganisationInvite[]>([
		[LLEVERAGE.id, INVITES.map((invite) => moved(invite, ["sentAt"]))],
	]);
	return {
		viewer: () => gate(() => (options.notSuperAdmin === true ? { ...VIEWER, superAdmin: false } : VIEWER)),
		list: () =>
			gate(() =>
				accounts.map((account) => ({ ...account, members: members.get(account.id)?.length ?? account.members })),
			),
		createOrganisation: (input) =>
			gate(() => {
				const account: ComputeAccount = {
					id: nextId("org"),
					kind: "organisation",
					name: input.name,
					slug: input.slug,
					role: "owner",
					members: 1,
					planId: "plan_starter",
				};
				accounts.push(account);
				members.set(account.id, [
					{ id: VIEWER.id, name: VIEWER.name, email: VIEWER.email, role: "owner", joinedAt: now() },
				]);
				planOf.set(account.id, "plan_starter");
				return account;
			}),
		join: (code) =>
			gate(() => {
				if (code.trim().length < 6) throw new Error("That code isn't right. Check it and try again.");
				// A code made for another email, refused as the API refuses it.
				if (code.trim().startsWith("kji_other")) {
					throw Object.assign(
						new Error(
							`This invite is for ada@example.com, but you're signed in as ${VIEWER.email}. Sign in as ada@example.com to join.`,
						),
						{ code: "forbidden" },
					);
				}
				const account: ComputeAccount = {
					id: nextId("org"),
					kind: "organisation",
					name: "Design partners",
					slug: "partners",
					role: "member",
					members: 4,
				};
				accounts.push(account);
				return account;
			}),
		members: (accountId) => gate(() => members.get(accountId) ?? []),
		invites: (accountId) => gate(() => invites.get(accountId) ?? []),
		invite: (accountId, input) =>
			gate(() => {
				const invite: OrganisationInvite = { id: nextId("inv"), email: input.email, role: input.role, sentAt: now() };
				invites.set(accountId, [...(invites.get(accountId) ?? []), invite]);
				// The code comes back once, with the invite just made, and is never listed.
				return { ...invite, code: fakeSecret("kji_") };
			}),
		revokeInvite: (accountId, inviteId) =>
			gate(() => {
				invites.set(
					accountId,
					(invites.get(accountId) ?? []).filter((invite) => invite.id !== inviteId),
				);
			}),
		removeMember: (accountId, memberId) =>
			gate(() => {
				members.set(
					accountId,
					(members.get(accountId) ?? []).filter((member) => member.id !== memberId),
				);
			}),
		leave: (accountId) =>
			gate(() => {
				const at = accounts.findIndex((account) => account.id === accountId);
				if (at > 0) accounts.splice(at, 1);
			}),
		rename: (accountId, name) =>
			gate(() => {
				const at = accounts.findIndex((account) => account.id === accountId);
				const account = accounts[at];
				if (account === undefined) throw new Error(`No account ${accountId}.`);
				const renamed = { ...account, name };
				accounts[at] = renamed;
				return renamed;
			}),
		setPersonalTokens: (accountId, policy) =>
			gate(() => {
				const at = accounts.findIndex((account) => account.id === accountId);
				const account = accounts[at];
				if (account === undefined) throw new Error(`No account ${accountId}.`);
				const changed = { ...account, personalTokens: policy };
				accounts[at] = changed;
				return changed;
			}),
		setSnapshotCopies: (accountId, on) =>
			gate(() => {
				const at = accounts.findIndex((account) => account.id === accountId);
				const account = accounts[at];
				if (account === undefined) throw new Error(`No account ${accountId}.`);
				const changed = { ...account, snapshotCopies: on };
				accounts[at] = changed;
				return changed;
			}),
		setRole: (accountId, memberId, role) =>
			gate(() => {
				const list = members.get(accountId) ?? [];
				const member = list.find((each) => each.id === memberId);
				if (member === undefined) throw new Error(`No member ${memberId}.`);
				const changed = { ...member, role };
				members.set(
					accountId,
					list.map((each) => (each.id === memberId ? changed : each)),
				);
				return changed;
			}),
	};
}
