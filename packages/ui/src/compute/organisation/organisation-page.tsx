// The organisation's settings and your organisations (compute console, under Settings).
//
// In an organisation, General: its name, its people (members and invites waiting, in one list, each with its role) and
// Leave. Admins and owners rename it, invite people, change roles, revoke invites and remove members; anyone but the
// owner can leave. On the personal account, Organisations: the ones you belong to, with your role and Switch, and
// Create or Join with a code under them. Every call goes through the `AccountsSource` the host binds; stories bind it to
// fixtures.

import { useId, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { PlusIcon } from "../../primitives/icons.tsx";
import { useLoad } from "../../primitives/load.ts";
import { OneTimeSecret } from "../../primitives/one-time-secret.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Notice } from "../../primitives/surface.tsx";
import { ACCOUNT_ROLE_LABELS } from "../account-switcher.tsx";
import type {
	AccountRole,
	AccountsSource,
	ComputeAccount,
	OrganisationInvite,
	OrganisationMember,
} from "../compute-model.ts";
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { creates } from "../one-change.ts";
import { computePage, messageOf, SectionHeading } from "../parts.tsx";
import { SettingsPageHeader } from "../settings-nav.tsx";
import { SnapshotCopiesSwitch } from "../snapshots/snapshot-hosts.tsx";
import { InviteDialog } from "./invite-dialog.tsx";
import { canManage, createMemberLocks, People } from "./organisation-people.tsx";
import { NameField, PersonalTokensSwitch } from "./organisation-settings.tsx";
import { OrganisationsList } from "./organisations-list.tsx";

export interface OrganisationPageProps {
	readonly source: AccountsSource;
	readonly account: ComputeAccount;
	/** The person signed in, marked as you, and never offered Remove. */
	readonly viewerId: string;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** Every account the viewer has, for the personal account's list of organisations. */
	readonly accounts?: readonly ComputeAccount[];
	/** Switches the console to an organisation, from the personal account's list. */
	readonly onSwitch?: (account: ComputeAccount) => void;
	/** Opens Create an organisation, from the personal account. */
	readonly onCreate?: () => void;
	/** Opens Join with a code, from the personal account. */
	readonly onJoin?: () => void;
	/** The viewer left the organisation: the host switches to another account. */
	readonly onLeft?: () => void;
	/** The organisation has a new name: the host reads its accounts again. */
	readonly onRenamed?: (account: ComputeAccount) => void;
	/** A phone: rows that fit 390px. */
	readonly narrow?: boolean;
	/** An invite just made, with its join code showing: for a story. */
	readonly invited?: OrganisationInvite;
}

type NoticeState = { level: "info" | "error"; text: string };

export function OrganisationPage(props: OrganisationPageProps) {
	return props.account.kind === "personal" ? <OrganisationsList {...props} /> : <General {...props} />;
}

/** General: an organisation's name, people and Leave. */
function General({
	source,
	account,
	viewerId,
	now: fixedNow,
	onLeft,
	onRenamed,
	narrow = false,
	invited: firstInvited,
}: OrganisationPageProps) {
	const members = useLoad(() => source.members(account.id), [source, account.id]);
	const manager = canManage(account.role);
	// Only an admin may list the invites.
	const invites = useLoad(
		() => (manager ? source.invites(account.id) : Promise.resolve([] as readonly OrganisationInvite[])),
		[source, account.id, manager],
	);
	// What this page changed, ahead of the next read: people removed or given a new role, invites revoked and sent.
	const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
	const [roles, setRoles] = useState<ReadonlyMap<string, AccountRole>>(new Map());
	const [revoked, setRevoked] = useState<ReadonlySet<string>>(new Set());
	const [sent, setSent] = useState<readonly OrganisationInvite[]>([]);
	const [notice, setNotice] = useState<NoticeState>();
	const [inviting, setInviting] = useState(false);
	const [leaving, setLeaving] = useState(false);
	// The invite just made, while its join code shows.
	const [invited, setInvited] = useState(firstInvited);
	// Members with a role change or a removal on its way: their role and Remove wait for it.
	const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
	const [locks] = useState(() => createMemberLocks(setBusy));
	const now = fixedNow ?? Date.now();
	const headingId = useId();

	const memberList =
		members.state.status === "ready"
			? members.state.value
					.filter((member) => !removed.has(member.id))
					.map((member) => ({ ...member, role: roles.get(member.id) ?? member.role }))
			: undefined;
	const inviteList =
		invites.state.status === "ready"
			? [
					...invites.state.value,
					...sent.filter((invite) =>
						invites.state.status === "ready" ? !invites.state.value.some((read) => read.id === invite.id) : true,
					),
				].filter((invite) => !revoked.has(invite.id))
			: [];

	const toggle = (set: ReadonlySet<string>, id: string, on: boolean): ReadonlySet<string> => {
		const next = new Set(set);
		if (on) next.add(id);
		else next.delete(id);
		return next;
	};

	const remove = (member: OrganisationMember) =>
		locks.run(member.id, async () => {
			setRemoved((current) => toggle(current, member.id, true));
			try {
				await source.removeMember(account.id, member.id);
				setNotice({ level: "info", text: `Removed ${member.name}.` });
				members.reload();
			} catch (caught) {
				setRemoved((current) => toggle(current, member.id, false));
				setNotice({ level: "error", text: messageOf(caught, `Kantel couldn't remove ${member.name}. Try again.`) });
			}
		});

	const revoke = async (invite: OrganisationInvite) => {
		setRevoked((current) => toggle(current, invite.id, true));
		try {
			await source.revokeInvite(account.id, invite.id);
			setNotice({ level: "info", text: `Revoked the invite to ${invite.email}.` });
			invites.reload();
		} catch (caught) {
			setRevoked((current) => toggle(current, invite.id, false));
			setNotice({ level: "error", text: messageOf(caught, "Kantel couldn't revoke the invite. Try again.") });
		}
	};

	const sourceRename = source.rename;
	const rename =
		manager && sourceRename !== undefined
			? async (name: string) => {
					const renamed = await sourceRename(account.id, name);
					onRenamed?.(renamed);
				}
			: undefined;
	const setRole = source.setRole;
	const changeRole =
		setRole === undefined
			? undefined
			: (member: OrganisationMember, role: AccountRole) =>
					locks.run(member.id, async () => {
						// What was shown, and confirmed, before: nothing else for this member can have changed it meanwhile.
						const was = member.role;
						setRoles((current) => new Map(current).set(member.id, role));
						try {
							const changed = await setRole(account.id, member.id, role);
							setRoles((current) => new Map(current).set(member.id, changed.role));
							setNotice({
								level: "info",
								text: `${member.name} is now ${ACCOUNT_ROLE_LABELS[changed.role].toLowerCase()}.`,
							});
							members.reload();
						} catch (caught) {
							setRoles((current) => new Map(current).set(member.id, was));
							setNotice({
								level: "error",
								text: messageOf(caught, `Kantel couldn't change ${member.name}'s role. Try again.`),
							});
						}
					});

	return (
		<div className={computePage}>
			<SettingsPageHeader title="General" narrow={narrow} />
			{/* Its own section under a heading, as Members and Leave are, so the page reads as three blocks of one kind. */}
			<section className="flex min-w-0 flex-col gap-2" aria-labelledby={`${headingId}-organisation`}>
				<SectionHeading id={`${headingId}-organisation`} title="Organisation" />
				<NameField account={account} {...(rename === undefined ? {} : { rename })} />
				{source.setPersonalTokens === undefined ? null : (
					<PersonalTokensSwitch
						account={account}
						manager={manager}
						onChange={async (policy) => {
							const changed = await source.setPersonalTokens?.(account.id, policy);
							// Only what Kantel says it saved: an answer without the policy hasn't saved it.
							if (changed?.personalTokens === undefined) {
								throw new Error("Kantel didn't confirm the change. Try again.");
							}
							onRenamed?.(changed);
							return changed.personalTokens;
						}}
					/>
				)}
				{account.snapshotCopies === undefined || source.setSnapshotCopies === undefined ? null : (
					<SnapshotCopiesSwitch
						on={account.snapshotCopies}
						manager={manager}
						onChange={async (on) => {
							const changed = await source.setSnapshotCopies?.(account.id, on);
							// Only what Kantel says it saved, as for personal tokens.
							if (changed?.snapshotCopies === undefined) {
								throw new Error("Kantel didn't confirm the change. Try again.");
							}
							onRenamed?.(changed);
							return changed.snapshotCopies;
						}}
					/>
				)}
			</section>
			{invited?.code === undefined ? null : (
				<OneTimeSecret
					title={
						invited.emailed === true
							? `Kantel emailed ${invited.email} a link to join`
							: `Send ${invited.email} this code now`
					}
					secret={invited.code}
					secretLabel="Join code"
					copyLabel="Copy code"
					warning={
						invited.emailed === true
							? `If it doesn't arrive, send them this code. It's shown only once. They join with it from the account menu, signed in as ${invited.email}.`
							: `Kantel shows this code only once. They join with it from the account menu, signed in as ${invited.email}.`
					}
					acknowledgeLabel="Done"
					onAcknowledge={() => setInvited(undefined)}
				/>
			)}
			{notice === undefined ? null : (
				<Notice
					level={notice.level}
					action={
						<Button size="xs" variant="ghost" onClick={() => setNotice(undefined)}>
							Dismiss
						</Button>
					}
				>
					{notice.text}
				</Notice>
			)}
			{/* The same room above it as above Leave, so the three sections sit on one rhythm. */}
			<section className="flex min-w-0 flex-col gap-2 pt-4" aria-labelledby={`${headingId}-members`}>
				<SectionHeading
					id={`${headingId}-members`}
					title="Members"
					actions={
						manager ? (
							<Button variant="primary" icon={<PlusIcon size="sm" />} onClick={() => setInviting(true)}>
								Invite
							</Button>
						) : undefined
					}
				/>
				{members.state.status === "error" && memberList === undefined ? (
					<Notice
						level="error"
						action={
							<Button size="sm" onClick={members.reload}>
								Try again
							</Button>
						}
					>
						{messageOf(members.state.error, "Kantel couldn't read the members.")}
					</Notice>
				) : memberList === undefined ? (
					<RowsSkeleton />
				) : (
					<People
						members={memberList}
						invites={inviteList}
						viewerId={viewerId}
						viewerRole={account.role}
						now={now}
						narrow={narrow}
						busy={busy}
						onRemove={(member) => void remove(member)}
						onRevoke={(invite) => void revoke(invite)}
						{...(manager && changeRole !== undefined
							? { onRole: (member: OrganisationMember, role: AccountRole) => void changeRole(member, role) }
							: {})}
					/>
				)}
				{invites.state.status === "error" ? (
					<p className="m-0 text-sm text-status-error">
						{messageOf(invites.state.error, "Kantel couldn't read the invites.")}
					</p>
				) : null}
			</section>
			{account.role === "owner" ? null : (
				<section className="flex min-w-0 flex-col gap-2 pt-4" aria-labelledby={`${headingId}-leave`}>
					<SectionHeading id={`${headingId}-leave`} title="Leave" />
					{/* A card like the members list above it, so the page ends on a block rather than loose text. */}
					<div className="kt-card-marks flex min-w-0 flex-wrap items-center justify-between gap-3 rounded-panel border border-border bg-raised px-4 py-3">
						<p className="m-0 min-w-0 text-sm text-muted">
							You lose access to {account.name}'s sandboxes, snapshots and keys.
						</p>
						{/* Quiet until it's asked for: the confirming dialog has the solid red button. */}
						<Button variant="danger-quiet" onClick={() => setLeaving(true)}>
							Leave {account.name}
						</Button>
					</div>
				</section>
			)}
			{manager ? (
				<InviteDialog
					open={inviting}
					onClose={() => setInviting(false)}
					onInvite={async (input) => {
						const made = await creates.run(`invite ${account.id}`, () => source.invite(account.id, input));
						// The code shows once, in its own panel; the list never holds it.
						const { code, ...invite } = made;
						setSent((current) => [...current, invite]);
						if (code === undefined) {
							setNotice({ level: "info", text: `Invited ${invite.email}.` });
						} else {
							setNotice(undefined);
							setInvited(made);
						}
						invites.reload();
					}}
				/>
			) : null}
			<LeaveDialog
				open={leaving}
				account={account}
				onClose={() => setLeaving(false)}
				onLeave={async () => {
					await source.leave(account.id);
					onLeft?.();
				}}
			/>
		</div>
	);
}

function RowsSkeleton() {
	return (
		<div className="flex flex-col gap-3 py-2" aria-busy="true">
			{[0, 1, 2, 3].map((row) => (
				<Skeleton key={row} />
			))}
		</div>
	);
}

function LeaveDialog({
	open,
	account,
	onClose,
	onLeave,
}: {
	open: boolean;
	account: ComputeAccount;
	onClose: () => void;
	onLeave: () => Promise<void>;
}) {
	return (
		<ConfirmDialog
			open={open}
			title={`Leave ${account.name}?`}
			action="Leave"
			what={`take you out of ${account.name}`}
			of={account.id}
			onClose={onClose}
			onConfirm={onLeave}
		>
			<p>
				You lose access to <strong>{account.name}</strong>'s sandboxes, snapshots and keys at once. Sandboxes you made
				stay with it.
			</p>
		</ConfirmDialog>
	);
}
