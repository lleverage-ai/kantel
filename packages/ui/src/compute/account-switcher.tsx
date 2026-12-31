// The account switcher (compute console, experimental): at the top of the console's sidebar, the account whose
// sandboxes the console shows, and a menu of the others to switch to. The personal account comes first, then the
// organisations with the viewer's role in each, the current one ticked, then making or joining an organisation. What its
// last two rows open are the host's to open (console-account-dialogs.tsx), so a page can open them too. On a phone it
// is in the top bar, the same row.

import { initials } from "../identity/signed-in-as.tsx";
import { PlusIcon } from "../primitives/icons.tsx";
import { ExpandIcon, InviteIcon, OrganisationIcon, PersonIcon } from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import type { AccountKind, AccountRole, ComputeAccount } from "./compute-model.ts";

export const ACCOUNT_ROLE_LABELS: Readonly<Record<AccountRole, string>> = {
	owner: "Owner",
	admin: "Admin",
	member: "Member",
};

export const ACCOUNT_KIND_LABELS: Readonly<Record<AccountKind, string>> = {
	personal: "Personal",
	organisation: "Organisation",
};

const KindIcon = ({ kind }: { kind: AccountKind }) =>
	kind === "personal" ? <PersonIcon size="sm" /> : <OrganisationIcon size="sm" />;

/** The account's initials: round for a person, square for an organisation. */
export function AccountMark({ account }: { account: Pick<ComputeAccount, "kind" | "name"> }) {
	return (
		<span
			className={`kt-account-mark inline-grid size-control-xs flex-none place-items-center border border-border bg-sunken text-xs font-strong leading-none text-fg ${
				account.kind === "personal" ? "rounded-full" : "rounded-control"
			}`}
			aria-hidden="true"
		>
			{initials(account.name)}
		</span>
	);
}

export interface AccountSwitcherProps {
	readonly accounts: readonly ComputeAccount[];
	readonly current: ComputeAccount;
	readonly onSwitch: (account: ComputeAccount) => void;
	readonly onCreate: () => void;
	readonly onJoin: () => void;
	/** Open the menu on mount, for a story. */
	readonly defaultOpen?: boolean;
}

/** The trigger: the account's mark and name, filling the room it is given. */
const trigger =
	"kt-account-switcher flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-control border-0 bg-transparent px-1.5 py-1 text-left [font-family:inherit] text-fg hover:bg-hover aria-expanded:bg-hover";

/** The account the console shows, and a menu to switch to another, make an organisation or join one. */
export function AccountSwitcher({
	accounts,
	current,
	onSwitch,
	onCreate,
	onJoin,
	defaultOpen = false,
}: AccountSwitcherProps) {
	const ordered = [
		...accounts.filter((account) => account.kind === "personal"),
		...accounts.filter((account) => account.kind === "organisation"),
	];
	const accountEntry = (account: ComputeAccount): MenuEntry => ({
		kind: "item",
		id: `account-${account.id}`,
		label: account.name,
		icon: <KindIcon kind={account.kind} />,
		detail: account.kind === "personal" ? ACCOUNT_KIND_LABELS.personal : ACCOUNT_ROLE_LABELS[account.role],
		checked: account.id === current.id,
		onSelect: () => {
			if (account.id !== current.id) onSwitch(account);
		},
	});
	const personal = ordered.filter((account) => account.kind === "personal");
	const organisations = ordered.filter((account) => account.kind === "organisation");
	const entries: MenuEntry[] = [
		...personal.map(accountEntry),
		...(personal.length > 0 && organisations.length > 0
			? [{ kind: "separator" as const, id: "sep-organisations" }]
			: []),
		...organisations.map(accountEntry),
		{ kind: "separator", id: "sep-actions" },
		{ kind: "item", id: "create", label: "Create an organisation", icon: <PlusIcon size="sm" />, onSelect: onCreate },
		{ kind: "item", id: "join", label: "Join with an invite code", icon: <InviteIcon size="sm" />, onSelect: onJoin },
	];
	const kind = ACCOUNT_KIND_LABELS[current.kind];
	return (
		<Menu
			label="Switch account"
			entries={entries}
			defaultOpen={defaultOpen}
			triggerClassName={trigger}
			trigger={
				<>
					<AccountMark account={current} />
					<span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{current.name}</span>
					<span className="kt-sr-only">, {kind}</span>
					<ExpandIcon className="flex-none text-faint" />
				</>
			}
		/>
	);
}
