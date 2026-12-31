// The person signed in, their accounts, and an organisation's members and invites.

import type { Account, Caller, Invite, Member } from "@kantel/api/sdk";
import type { AccountsSource, ComputeAccount, ComputeViewer } from "@kantel/ui";
import { type Context, notYet } from "./shared.ts";

// `@kantel/ui` exports the sources but not every record they carry, so the records are read off the sources' methods.
type UiMember = Awaited<ReturnType<AccountsSource["members"]>>[number];
type UiInvite = Awaited<ReturnType<AccountsSource["invites"]>>[number];

function viewerOf(caller: Caller): ComputeViewer {
	return {
		id: caller.user?.id ?? caller.apiKey?.id ?? "",
		name: caller.user?.name ?? caller.apiKey?.name ?? "",
		// The API has an email only for a person who signed in with one.
		email: caller.user?.email ?? "",
		superAdmin: caller.superAdmin,
		// A gateway from before it doesn't say: the console takes it that they may, as it did.
		...(caller.sharedHosts === undefined ? {} : { sharedHosts: caller.sharedHosts }),
	};
}

function accountOf(account: Account): ComputeAccount {
	return {
		id: account.id,
		kind: account.kind,
		name: account.name,
		// No slug: the API has none, and a sandbox's address doesn't carry its account.
		role: account.role,
		// Only the list of accounts counts them, and not a gateway's from before it did.
		...(account.memberCount === undefined ? {} : { members: account.memberCount }),
		...(account.kind === "organisation" && account.personalTokens !== undefined
			? { personalTokens: account.personalTokens }
			: {}),
		// A gateway from before it doesn't say: the console doesn't offer the setting then.
		...(account.snapshotCopies === undefined ? {} : { snapshotCopies: account.snapshotCopies }),
	};
}

function memberOf(member: Member): UiMember {
	return {
		id: member.userId,
		name: member.name,
		// The API has an email only for a person who signed in with one.
		email: member.email ?? "",
		role: member.role,
		joinedAt: member.joinedAt,
	};
}

function inviteOf(invite: Invite): UiInvite {
	return {
		id: invite.id,
		// An invite for anyone holding the code has no email.
		email: invite.email ?? "",
		role: invite.role,
		sentAt: invite.createdAt,
		// Only the invite just made has its code; the page shows it once.
		...(invite.code === undefined ? {} : { code: invite.code }),
		...(invite.emailed === undefined ? {} : { emailed: invite.emailed }),
	};
}

/** The viewer's personal account first, then their organisations by name. */
const byKindThenName = (a: ComputeAccount, b: ComputeAccount): number =>
	a.kind === b.kind ? a.name.localeCompare(b.name, "en-GB") : a.kind === "personal" ? -1 : 1;

export function accountsSource({ api, caller }: Context): AccountsSource {
	return {
		initialViewer: viewerOf(caller),
		initialAccounts: caller.accounts.map(accountOf).sort(byKindThenName),
		viewer: async () => viewerOf(await api.getCaller()),
		list: async () => (await api.listAccounts()).items.map(accountOf).sort(byKindThenName),
		// The API takes no slug: an organisation is named by its ID.
		createOrganisation: async (input) => accountOf(await api.createOrganisation({ name: input.name })),
		join: async (code) => accountOf(await api.joinOrganisation({ code })),
		members: async (accountId) => (await api.listMembers(accountId)).items.map(memberOf),
		invites: async (accountId) => (await api.listInvites(accountId)).items.map(inviteOf),
		invite: async (accountId, input) =>
			inviteOf(await api.createInvite(accountId, { email: input.email, role: input.role })),
		revokeInvite: (accountId, inviteId) => api.revokeInvite(accountId, inviteId),
		removeMember: (accountId, memberId) => api.removeMember(accountId, memberId),
		leave: async (accountId) => {
			const userId = caller.user?.id;
			if (userId === undefined) throw notYet("An API key belongs to its account and can't leave it.");
			await api.removeMember(accountId, userId);
		},
		// Only a person signed in at the console deletes their account: not an API key, nor a personal token.
		...(caller.user === undefined || caller.apiKey !== undefined || caller.personalToken !== undefined
			? {}
			: { deleteAccount: () => api.deleteCaller() }),
		rename: async (accountId, name) => accountOf(await api.updateAccount(accountId, { name })),
		setPersonalTokens: async (accountId, policy) => {
			const updated = await api.updateAccount(accountId, { personalTokens: policy });
			// A gateway from before personal tokens drops the field and answers the account without it, having changed
			// nothing: that isn't the policy saved, and the switch mustn't say it is.
			if (updated.personalTokens !== policy) {
				throw new Error("This Kantel doesn't support blocking personal access tokens yet. Try again after it updates.");
			}
			return accountOf(updated);
		},
		setSnapshotCopies: async (accountId, on) => {
			const updated = await api.updateAccount(accountId, { snapshotCopies: on });
			// As for personal tokens: a gateway from before it drops the field and changes nothing.
			if (updated.snapshotCopies !== on) {
				throw new Error("This Kantel doesn't support keeping saved snapshots on two hosts yet.");
			}
			return accountOf(updated);
		},
		setRole: async (accountId, memberId, role) => memberOf(await api.updateMember(accountId, memberId, { role })),
	};
}
