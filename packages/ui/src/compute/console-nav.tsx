// The console's navigation: which pages it lists and which one is selected, then the sidebar on a wide screen, the top
// bar on a phone, and the links Settings, Admin and Environments keep over their pages.

import type { ReactNode } from "react";
import { KantelLockup, KantelMark } from "../brand/kantel.tsx";
import {
	BackIcon,
	EnvironmentIcon,
	ProxyIcon,
	SandboxIcon,
	ServerIcon,
	SettingsIcon,
	ShieldCheckIcon,
	SnapshotIcon,
	TemplateIcon,
} from "../primitives/lucide.tsx";
import { Sidebar, SidebarBrand, SidebarItem, SidebarSection } from "../primitives/sidebar.tsx";
import { skeletonClass } from "../primitives/spinner.tsx";
import type { TabBarItem } from "../primitives/tab-bar.tsx";
import { AccountSwitcher } from "./account-switcher.tsx";
import type { ComputeAccount } from "./compute-model.ts";
import { type ComputePage, type ComputeRoute, computePath, PAGE_NAMES } from "./compute-paths.ts";
import { type ConsoleAccess, offers } from "./console-access.ts";
import type { ConsoleAccounts } from "./console-account.ts";
import { SettingsFrame, type SettingsNavItem } from "./settings-nav.tsx";
import { UserMenu, type UserMenuProps } from "./user-menu.tsx";

/** The pages under Settings: your profile and the account's own settings, each at the address it had before. */
const SETTINGS_PAGES: readonly ComputePage[] = [
	"profile",
	"organisation",
	"keys",
	"webhooks",
	"telemetry",
	"mounts",
	"disks",
	"runners",
	"hosts",
	"billing",
];

/** Which of the console's areas a page is in. An account's own hosts are one of its settings. */
export function areaOf(page: ComputePage, access: ConsoleAccess): "admin" | "settings" | undefined {
	if (access.admin && (page === "hosts" || page === "install" || page === "images")) return "admin";
	return SETTINGS_PAGES.includes(page) && (page !== "hosts" || access.ownHosts) ? "settings" : undefined;
}

/** Links to `pages`, by their names, with the one that's open selected. */
const linksTo = (pages: readonly ComputePage[], open: ComputePage, base: string) =>
	pages.map((id) => ({ id, label: PAGE_NAMES[id], href: computePath(id, base), selected: open === id }));

const adminItems = (access: ConsoleAccess, open: ComputePage, base: string): readonly SettingsNavItem[] =>
	linksTo(
		(["hosts", "install", "images"] as const).filter((page) => access[page]),
		open,
		base,
	);

function settingsItems(
	access: ConsoleAccess,
	account: ComputeAccount | undefined,
	open: ComputePage,
	base: string,
): readonly SettingsNavItem[] {
	// Your profile is the personal account's first setting; from an organisation, your menu opens it.
	const personal = account?.kind === "personal";
	const pages = SETTINGS_PAGES.filter((page) =>
		page === "profile" ? personal || open === page : page === "hosts" ? access.ownHosts : offers(access, page),
	);
	return linksTo(pages, open, base).map((item) =>
		item.id === "organisation" ? { ...item, label: personal ? "Organisations" : "General" } : item,
	);
}

/**
 * The five pages: the sidebar's on a wide screen, the tab bar's on a phone. `route` is undefined at an address that
 * names no page.
 */
export function consolePages(
	page: ComputePage,
	route: ComputeRoute | undefined,
	{ access, base, narrow }: { access: ConsoleAccess; base: string; narrow: boolean },
): { readonly tabs: readonly TabBarItem[]; readonly sidebar: readonly TabBarItem[] } {
	const link = (id: ComputePage, icon: ReactNode, selected = page === id): TabBarItem => ({
		id,
		label: PAGE_NAMES[id],
		icon,
		href: computePath(id, base),
		selected,
	});
	// A sandbox's egress log is still one of the sandbox's until the sandbox has a page of its own.
	const sandboxEgress = page === "egress" && route?.sandboxId !== undefined;
	const first = [
		link("sandboxes", <SandboxIcon />, route !== undefined && (page === "sandboxes" || sandboxEgress)),
		link("snapshots", <SnapshotIcon />),
		link("environments", <EnvironmentIcon />, page === "environments" || (narrow && page === "templates")),
	];
	const egress = link("egress", <ProxyIcon />, page === "egress" && !sandboxEgress);
	const inSettings = areaOf(page, access) === "settings";
	return {
		tabs: [...first, egress, { ...link("organisation", <SettingsIcon />, inSettings), label: "Settings" }],
		// Templates after Environments. A phone's tab bar keeps its five, so there the two share the Environments tab, with
		// a link to each over the page (`PageFrame`).
		sidebar: [...first, ...(access.templates ? [link("templates", <TemplateIcon />)] : []), egress],
	};
}

/** What the sidebar and the top bar both have. */
interface ConsoleNavProps {
	/** The page that's open, or on its way. */
	readonly page: ComputePage;
	readonly access: ConsoleAccess;
	readonly base: string;
	readonly switcher: ReactNode;
	readonly menu: Omit<UserMenuProps, "compact" | "onAdmin">;
}

/** Where Admin opens. */
const adminHref = (access: ConsoleAccess, base: string) => computePath(access.hosts ? "hosts" : "images", base);

const BackToConsole = ({ base }: { base: string }) => (
	<a
		className="kt-focusable inline-flex items-center gap-1 rounded-control px-1.5 py-1 text-sm text-muted no-underline hover:bg-hover hover:text-fg"
		href={computePath("sandboxes", base)}
	>
		<BackIcon size="sm" />
		Console
	</a>
);

/** The accounts to switch between, or what stands in their place until they are read. */
export function ConsoleSwitcher({
	accounts: { list, account, switchTo },
	failed,
	onCreate,
	onJoin,
}: {
	accounts: ConsoleAccounts;
	failed: boolean;
	onCreate: () => void;
	onJoin: () => void;
}) {
	return list !== undefined && account !== undefined ? (
		<AccountSwitcher accounts={list} current={account} onSwitch={switchTo} onCreate={onCreate} onJoin={onJoin} />
	) : !failed ? (
		// While the accounts are read, the switcher's shape (its mark and name) and height, so nothing moves when it arrives.
		<span className="flex h-control-lg items-center gap-2 px-1.5">
			<span className={`${skeletonClass} size-control-xs flex-none rounded-full`} />
			<span className={`${skeletonClass} h-(--kt-text-sm) w-24`} />
		</span>
	) : (
		// The accounts couldn't be read: said in the switcher's place, as the account is in the foot.
		<span className="flex h-control-lg items-center px-2.5 text-sm text-faint">Organisation unavailable</span>
	);
}

/** A phone's top bar: the account, or Admin's name with a way back, and your menu. */
export function ConsoleTopBar({
	page,
	access,
	base,
	switcher,
	menu,
	onAdmin,
}: ConsoleNavProps & { onAdmin: (href: string) => void }) {
	const inAdmin = areaOf(page, access) === "admin";
	return (
		<header className="kt-console-top flex h-(--kt-topbar-height) min-w-0 items-center gap-2 border-b border-border bg-canvas px-gutter-narrow">
			<KantelMark className="h-(--kt-brand-sm)" title="Kantel" />
			<div className="flex min-w-0 flex-1 items-center gap-2">
				{inAdmin ? (
					<>
						<BackToConsole base={base} />
						<span className="truncate text-sm font-strong">Admin</span>
					</>
				) : (
					switcher
				)}
			</div>
			<UserMenu
				compact
				{...menu}
				{...(access.admin && !inAdmin ? { onAdmin: () => onAdmin(adminHref(access, base)) } : {})}
			/>
		</header>
	);
}

/** Admin's pages in the sidebar, with the way back to the console over them. */
function AdminNav({
	page,
	access,
	base,
	hostCount,
}: Pick<ConsoleNavProps, "page" | "access" | "base"> & { hostCount: number | undefined }) {
	return (
		<>
			<div className="flex flex-col items-start gap-2">
				<BackToConsole base={base} />
				<span className="flex flex-col gap-0.5 px-2.5 leading-tight">
					<span className="text-sm font-strong">Admin</span>
					<span className="text-sm text-faint">This whole install</span>
				</span>
			</div>
			<SidebarSection label="Admin" heading={false}>
				{adminItems(access, page, base).map((item) => (
					<SidebarItem
						key={item.id}
						icon={item.id === "hosts" ? <ServerIcon /> : item.id === "images" ? <ShieldCheckIcon /> : <SettingsIcon />}
						label={item.label}
						href={item.href}
						selected={item.selected ?? false}
						{...(item.id === "hosts" && hostCount !== undefined && hostCount > 0
							? { trailing: String(hostCount) }
							: {})}
					/>
				))}
			</SidebarSection>
		</>
	);
}

/** A wide screen's sidebar: the account, its pages and Settings, or Admin's own pages, over your menu. */
export function ConsoleSidebar({
	page,
	access,
	base,
	switcher,
	menu,
	pages,
	hostCount,
}: ConsoleNavProps & { pages: readonly TabBarItem[]; hostCount: number | undefined }) {
	const area = areaOf(page, access);
	return (
		<Sidebar
			role="complementary"
			aria-label={area === "admin" ? "Admin" : "Compute console"}
			className="min-h-0 border-r-0! bg-transparent!"
			head={
				<SidebarBrand>
					<KantelLockup className="h-(--kt-brand-sm)" title="Kantel" />
				</SidebarBrand>
			}
			foot={
				<>
					{access.admin && area !== "admin" ? (
						<SidebarSection label="Admin" heading={false}>
							<SidebarItem icon={<ServerIcon />} label="Admin" href={adminHref(access, base)} />
						</SidebarSection>
					) : null}
					<UserMenu {...menu} />
				</>
			}
		>
			{area === "admin" ? (
				<AdminNav page={page} access={access} base={base} hostCount={hostCount} />
			) : (
				<>
					{switcher}
					<SidebarSection label="Pages" heading={false}>
						{pages.map(({ id, ...link }) => (
							<SidebarItem key={id} {...link} />
						))}
					</SidebarSection>
					<SidebarSection label="Settings" heading={false}>
						<SidebarItem
							icon={<SettingsIcon />}
							label="Settings"
							href={computePath("organisation", base)}
							selected={area === "settings"}
						/>
					</SidebarSection>
				</>
			)}
		</Sidebar>
	);
}

/**
 * The navigation around the page on screen (`shown`), matched to it so navigating to or from Settings never shifts
 * layout while the next page's chunk is still loading: Settings' beside a settings page; on a phone, Admin's over one of
 * its pages, and Environments and Templates over either. Any other page is as it is.
 */
export function PageFrame({
	shown,
	page,
	access,
	account,
	base,
	narrow,
	children,
}: {
	shown: ComputePage;
	/** The page that's open, or on its way: the link selected. */
	page: ComputePage;
	access: ConsoleAccess;
	account: ComputeAccount | undefined;
	base: string;
	narrow: boolean;
	children: ReactNode;
}): ReactNode {
	const area = areaOf(shown, access);
	const frame = (label: string, items: readonly SettingsNavItem[], titled = false) => (
		<SettingsFrame items={items} label={label} titled={titled} narrow={narrow}>
			{children}
		</SettingsFrame>
	);
	if (area === "settings") return frame("Settings", settingsItems(access, account, page, base), true);
	const admin = adminItems(access, page, base);
	if (area === "admin" && narrow && admin.length > 1) return frame("Admin", admin);
	if (narrow && access.templates && (shown === "environments" || shown === "templates"))
		return frame("Environments and templates", linksTo(["environments", "templates"], page, base));
	return children;
}
