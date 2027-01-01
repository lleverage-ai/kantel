// The personal account's Organisations: the ones you belong to, each with its people counted, your role and Switch,
// and Create or Join with a code under them.

import { Button } from "../../primitives/button.tsx";
import { plural } from "../../primitives/format.ts";
import { ChevronRightIcon, PlusIcon } from "../../primitives/icons.tsx";
import { useLoad } from "../../primitives/load.ts";
import { EmptyState } from "../../primitives/surface.tsx";
import { ACCOUNT_ROLE_LABELS, AccountMark } from "../account-switcher.tsx";
import type { AccountsSource, ComputeAccount } from "../compute-model.ts";
import { computePage } from "../parts.tsx";
import { SettingsPageHeader } from "../settings-nav.tsx";
import type { OrganisationPageProps } from "./organisation-page.tsx";

export function OrganisationsList({
	source,
	accounts = [],
	narrow = false,
	onSwitch,
	onCreate,
	onJoin,
}: OrganisationPageProps) {
	const organisations = accounts.filter((each) => each.kind === "organisation");
	const { state: counts } = useLoad<ReadonlyMap<string, number>>(
		(show) => memberCounts(source, show),
		[source, organisations.map(({ id }) => id).join()],
		{ skip: organisations.length === 0 },
	);
	const actions =
		onCreate === undefined && onJoin === undefined ? null : (
			<div className="flex flex-wrap items-center gap-2">
				{onCreate === undefined ? null : (
					<Button icon={<PlusIcon size="sm" />} onClick={onCreate}>
						Create
					</Button>
				)}
				{onJoin === undefined ? null : (
					<Button variant="ghost" onClick={onJoin}>
						Join with a code
					</Button>
				)}
			</div>
		);
	return (
		<div className={computePage}>
			<SettingsPageHeader title="Organisations" narrow={narrow} />
			{organisations.length === 0 ? (
				<EmptyState title="No organisations yet" action={actions ?? undefined}>
					Share sandboxes, snapshots and keys with other people.
				</EmptyState>
			) : (
				<>
					<ul className="kt-organisation-rows m-0 flex list-none flex-col p-0">
						{organisations.map((organisation) => (
							<OrganisationRow
								key={organisation.id}
								organisation={organisation}
								members={counts.status === "ready" ? counts.value.get(organisation.id) : undefined}
								narrow={narrow}
								{...(onSwitch === undefined ? {} : { onSwitch })}
							/>
						))}
					</ul>
					{actions}
				</>
			)}
		</div>
	);
}

/**
 * How many people are in each of the viewer's organisations now, by its ID: from the list of accounts, read again. One
 * it doesn't count (a gateway from before it did) has its members read, and does without where they can't be.
 */
export async function memberCounts(
	source: Pick<AccountsSource, "list" | "members">,
	show?: (soFar: ReadonlyMap<string, number>) => void,
): Promise<ReadonlyMap<string, number>> {
	const organisations = (await source.list()).filter(({ kind }) => kind === "organisation");
	const counts = new Map<string, number>();
	for (const { id, members } of organisations) if (members !== undefined) counts.set(id, members);
	await Promise.all(
		organisations
			.filter(({ id }) => !counts.has(id))
			.map(async ({ id }) => {
				const members = await source.members(id).catch(() => undefined);
				if (members === undefined) return;
				counts.set(id, members.length);
				show?.(new Map(counts));
			}),
	);
	return counts;
}

function OrganisationRow({
	organisation,
	members,
	narrow,
	onSwitch,
}: {
	organisation: ComputeAccount;
	members: number | undefined;
	narrow: boolean;
	onSwitch?: (account: ComputeAccount) => void;
}) {
	const role = ACCOUNT_ROLE_LABELS[organisation.role];
	const who = (
		<span className="flex min-w-0 flex-1 flex-col gap-0.5">
			<span className="truncate font-medium text-fg">{organisation.name}</span>
			<span className="min-h-4 truncate text-sm text-muted">
				{members === undefined ? "" : plural(members, "member")}
			</span>
		</span>
	);
	// A phone: the whole row switches, with a chevron, as a list of places to go.
	if (narrow && onSwitch !== undefined) {
		return (
			<li className="border-b border-border" data-account={organisation.id}>
				<button
					type="button"
					className="kt-focusable flex w-full min-w-0 cursor-pointer items-center gap-3 border-0 bg-transparent px-0 py-3 text-left [font-family:inherit] text-md text-fg"
					onClick={() => onSwitch(organisation)}
					aria-label={`Switch to ${organisation.name}, ${role}`}
				>
					<AccountMark account={organisation} />
					{who}
					<span className="flex-none text-sm text-muted">{role}</span>
					<ChevronRightIcon className="flex-none text-faint" />
				</button>
			</li>
		);
	}
	return (
		<li
			className="flex min-w-0 items-center gap-3 border-b border-border px-2 py-2.5 text-sm"
			data-account={organisation.id}
		>
			<AccountMark account={organisation} />
			{who}
			<span className="w-24 flex-none text-muted">{role}</span>
			{onSwitch === undefined ? null : (
				<Button size="sm" onClick={() => onSwitch(organisation)} aria-label={`Switch to ${organisation.name}`}>
					Switch
				</Button>
			)}
		</li>
	);
}
