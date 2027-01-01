// An organisation's people, in one list: its members with their roles, then the invites waiting. What a change does is
// General's to say (organisation-page.tsx).

import { initials } from "../../identity/signed-in-as.tsx";
import { compactAge } from "../../primitives/format.ts";
import { ChevronDownIcon } from "../../primitives/icons.tsx";
import { EllipsisIcon, RevokeInviteIcon, TrashIcon } from "../../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../../primitives/menu.tsx";
import { Badge } from "../../primitives/status.tsx";
import { ACCOUNT_ROLE_LABELS } from "../account-switcher.tsx";
import type { AccountRole, OrganisationInvite, OrganisationMember } from "../compute-model.ts";

export const canManage = (role: AccountRole): boolean => role === "owner" || role === "admin";

/**
 * One change at a time for each member: `run` starts a change unless one for the same member is still going, and says
 * which members are busy as that changes. The API writes a role or a removal as it comes, so two at once could land in
 * either order; holding the second until the first settles keeps what is stored and what is shown the same.
 */
export function createMemberLocks(onBusy: (busy: ReadonlySet<string>) => void) {
	const busy = new Set<string>();
	return {
		run<T>(memberId: string, change: () => Promise<T>): Promise<T> | undefined {
			if (busy.has(memberId)) return undefined;
			busy.add(memberId);
			onBusy(new Set(busy));
			return change().finally(() => {
				busy.delete(memberId);
				onBusy(new Set(busy));
			});
		},
	};
}

/** A person's initials in a circle; an invite's from its email. */
function PersonMark({ name }: { name: string }) {
	return (
		<span
			className="inline-grid size-control-sm flex-none place-items-center rounded-full border border-border bg-sunken text-xs font-strong leading-none text-fg"
			aria-hidden="true"
		>
			{initials(name)}
		</span>
	);
}

/** A row's role: words, or for an admin a menu of the roles they may give, in the same words. */
function RoleControl({
	member,
	viewerRole,
	onRole,
}: {
	member: OrganisationMember;
	viewerRole: AccountRole;
	onRole?: (member: OrganisationMember, role: AccountRole) => void;
}) {
	const label = ACCOUNT_ROLE_LABELS[member.role];
	// Only an owner makes or unmakes an owner.
	const offered: readonly AccountRole[] = viewerRole === "owner" ? ["member", "admin", "owner"] : ["member", "admin"];
	if (onRole === undefined || !offered.includes(member.role)) return <RoleText role={member.role} />;
	const entries: MenuEntry[] = offered.map((role) => ({
		kind: "item",
		id: role,
		label: ACCOUNT_ROLE_LABELS[role],
		checked: role === member.role,
		onSelect: () => {
			if (role !== member.role) onRole(member, role);
		},
	}));
	return (
		<Menu
			label={`Role for ${member.name}`}
			entries={entries}
			align="end"
			triggerClassName="kt-focusable inline-flex cursor-pointer items-center gap-1 rounded-control border-0 bg-transparent px-1.5 py-1 [font-family:inherit] text-sm text-muted hover:bg-hover hover:text-fg aria-expanded:bg-hover"
			trigger={
				<>
					<span className="kt-sr-only">{member.name}'s role: </span>
					{label}
					<ChevronDownIcon size="sm" />
				</>
			}
		/>
	);
}

/** A role in words, taking the room a role's menu takes so the column lines up. */
function RoleText({ role }: { role: AccountRole }) {
	return (
		<span className="inline-flex items-center gap-1 px-1.5 py-1 text-sm text-muted">
			{ACCOUNT_ROLE_LABELS[role]}
			<ChevronDownIcon size="sm" className="invisible" />
		</span>
	);
}

/** The ⋯ for a row, or the room it takes so rows line up. */
function RowMenu({ label, entries }: { label: string; entries: readonly MenuEntry[] }) {
	return (
		<span className="flex h-control-xs w-control-xs flex-none items-center justify-end pointer-coarse:h-control-lg pointer-coarse:w-control-lg">
			{entries.length === 0 ? null : <Menu label={label} icon={<EllipsisIcon />} align="end" entries={entries} />}
		</span>
	);
}

/** Members, the owner first, then admins, then members, each by name; then the invites waiting. */
export function People({
	members,
	invites,
	viewerId,
	viewerRole,
	now,
	narrow,
	busy,
	onRemove,
	onRevoke,
	onRole,
}: {
	members: readonly OrganisationMember[];
	invites: readonly OrganisationInvite[];
	viewerId: string;
	viewerRole: AccountRole;
	now: number;
	narrow: boolean;
	/** Members with a change on its way: their role and Remove wait for it. */
	busy: ReadonlySet<string>;
	onRemove: (member: OrganisationMember) => void;
	onRevoke: (invite: OrganisationInvite) => void;
	onRole?: (member: OrganisationMember, role: AccountRole) => void;
}) {
	const manager = canManage(viewerRole);
	const rank: Readonly<Record<AccountRole, number>> = { owner: 0, admin: 1, member: 2 };
	const sorted = [...members].sort((a, b) => rank[a.role] - rank[b.role] || a.name.localeCompare(b.name, "en-GB"));
	// In a card at every width, as every list in the console.
	const row = `flex min-w-0 items-center gap-3 border-b border-border py-2.5 text-sm last:border-b-0 ${narrow ? "px-3" : "px-4"}`;
	// The role is a fixed column just before the row's menu, under a Role heading on a wide card, so every row ends on the
	// same edge and the column reads as one.
	const roleColumn = "flex w-28 flex-none justify-start";
	// The menu's room, kept on every row (and the heading) so the role column lines up whether a row has a menu or not.
	const menuColumn = "w-control-xs flex-none pointer-coarse:w-control-lg";
	return (
		// In a white card, as every list in the console is.
		<div className="rounded-panel border border-border bg-raised">
			{narrow ? null : (
				// The headings, as a table's: the list's own rows are read with their labels, so this is for the eye.
				<div
					className="flex h-control-md items-center gap-3 border-b border-border px-4 label-caps text-muted"
					aria-hidden="true"
				>
					<span className="flex-1">Name</span>
					<span className={`${roleColumn} px-1.5`}>Role</span>
					{manager ? <span className={menuColumn} /> : null}
				</div>
			)}
			<ul className="kt-member-rows m-0 flex list-none flex-col p-0">
				{sorted.map((member) => {
					const you = member.id === viewerId;
					const waiting = busy.has(member.id);
					const removable = manager && !you && !waiting && member.role !== "owner";
					return (
						<li key={member.id} className={row} data-member={member.id} aria-busy={waiting || undefined}>
							<PersonMark name={member.name} />
							<span
								className="flex min-w-0 flex-1 flex-col gap-0.5"
								title={`Joined ${compactAge(member.joinedAt, now)} ago`}
							>
								<span className="flex min-w-0 items-center gap-2">
									<span className="truncate font-medium text-fg">{member.name}</span>
									{/* A label, not part of the name. */}
									{you ? <Badge tone="neutral">You</Badge> : null}
								</span>
								{member.email === "" ? null : <span className="truncate text-sm text-muted">{member.email}</span>}
							</span>
							<span className={roleColumn}>
								<RoleControl
									member={member}
									viewerRole={viewerRole}
									{...(you || waiting || onRole === undefined ? {} : { onRole })}
								/>
							</span>
							{manager ? (
								<RowMenu
									label={`Actions for ${member.name}`}
									entries={
										removable
											? [
													{
														kind: "item",
														id: "remove",
														label: "Remove",
														icon: <TrashIcon />,
														danger: true,
														onSelect: () => onRemove(member),
													},
												]
											: []
									}
								/>
							) : null}
						</li>
					);
				})}
				{invites.map((invite) => {
					const sent = `Invited ${compactAge(invite.sentAt, now)} ago`;
					const name = invite.email === "" ? "Anyone with the code" : invite.email;
					return (
						<li key={invite.id} className={row} data-invite={invite.id}>
							<PersonMark name={invite.email === "" ? "?" : invite.email} />
							<span className="flex min-w-0 flex-1 flex-col gap-0.5">
								<span className="truncate font-medium text-fg">{name}</span>
								<span className="truncate text-sm text-muted">{sent}</span>
							</span>
							<span className={roleColumn}>
								<RoleText role={invite.role} />
							</span>
							{manager ? (
								<RowMenu
									label={`Actions for the invite to ${name}`}
									entries={[
										{
											kind: "item",
											id: "revoke",
											label: "Revoke invite",
											icon: <RevokeInviteIcon />,
											danger: true,
											onSelect: () => onRevoke(invite),
										},
									]}
								/>
							) : null}
						</li>
					);
				})}
			</ul>
		</div>
	);
}
