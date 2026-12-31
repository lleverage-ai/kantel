import type { ThemePreference } from "@kantel/contracts";
import {
	type FocusEvent,
	type MouseEvent,
	type PointerEvent,
	type ReactNode,
	type TouchEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { KantelLockup, KantelMark } from "../brand/kantel.tsx";
import { Button, buttonClass, buttonLabelClass } from "../primitives/button.tsx";
import { CopyButton } from "../primitives/controls.tsx";
import { ErrorBoundary } from "../primitives/error-boundary.tsx";
import { AlertIcon } from "../primitives/icons.tsx";
import { useLoad, useReloadOn } from "../primitives/load.ts";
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
import { Skeleton, skeletonClass } from "../primitives/spinner.tsx";
import { isChunkLoadError, reloadForNewBuild } from "../primitives/stale-build.ts";
import { EmptyState } from "../primitives/surface.tsx";
import { TabBar } from "../primitives/tab-bar.tsx";
import { AccountSwitcher, CreateOrganisationDialog, JoinOrganisationDialog } from "./account-switcher.tsx";
import {
	type ComputeAccount,
	type ComputeSource,
	type ComputeViewer,
	EGRESS_TABS,
	type EgressTab,
	type HostsSource,
	managesAccount,
	messageOf,
	SANDBOX_VIEWS,
	type SandboxKind,
	type SandboxView,
} from "./compute-model.ts";
import { EGRESS_LOG_PARAMS, egressFiltersOf, setEgressFilters } from "./egress-filters.ts";
import type { OpenAccount } from "./other-account.tsx";
import { OutOfDate } from "./out-of-date.tsx";
import {
	type ChunkModules,
	type ComputeChunkKey,
	chunkKeyForRoute,
	computeChunks,
	scheduleIdlePreload,
} from "./page-chunks.ts";
import type { GithubReturn } from "./runners.ts";
import { filtersOf, SANDBOX_FILTER_PARAMS, setFilters } from "./sandbox-filters.ts";
import { SettingsFrame, type SettingsNavItem } from "./settings-nav.tsx";
import type { FilesAt } from "./snapshot-files.tsx";
import type { SnapshotsPage as SnapshotsPageComponent, SnapshotsView } from "./snapshots-page.tsx";
import { UserMenu } from "./user-menu.tsx";

// The compute console: the shell around the compute plane's pages. On a wide screen, a sidebar with the account
// switcher, the account's five pages (Sandboxes, Snapshots, Environments, Egress, Settings), Admin for a super-admin
// and your menu at its foot; on a phone, a top bar with the switcher and your initials, and the five pages in a tab bar
// along the bottom. Admin is its own area, outside the accounts: a super-admin's Hosts, Install and Images, with its own
// sidebar and a way back. It routes on the path under `base` (the root of the console app, `""`) and leaves where the
// data comes from to its `source`: the sample data in fixtures.ts, or the API. A super-admin on a deployment with no
// host yet is shown the first run: Sandboxes leads with adding one, right there.

export type ComputePage =
	| "sandboxes"
	| "snapshots"
	| "environments"
	| "templates"
	| "egress"
	| "keys"
	| "webhooks"
	| "telemetry"
	| "organisation"
	| "profile"
	| "billing"
	| "hosts"
	| "mounts"
	| "disks"
	| "runners"
	| "install"
	| "images"
	| "device";

export const COMPUTE_PAGES: readonly ComputePage[] = [
	"sandboxes",
	"snapshots",
	"environments",
	"templates",
	"egress",
	"keys",
	"webhooks",
	"telemetry",
	"organisation",
	"profile",
	"billing",
	"hosts",
	"mounts",
	"disks",
	"runners",
	"install",
	"images",
	"device",
];

/**
 * What a path under the console's base shows: a page, for Sandboxes and Snapshots the sandbox it's about, for Egress
 * the sandbox when it is one sandbox's rather than the account's, for a sandbox's page its tab or screen, and for
 * Environments the environment that's open.
 */
export type ComputeRoute = {
	readonly page: ComputePage;
	readonly sandboxId?: string;
	readonly sandboxView?: SandboxView;
	readonly environmentId?: string;
	/** Templates (experimental): the template that's open. */
	readonly templateId?: string;
};

/** The parts of a path under the base, decoded; undefined for one that can't be (`/sandboxes/%`). */
function pathParts(path: string): string[] | undefined {
	try {
		return path.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return undefined;
	}
}

/** The route for `pathname`, or undefined when it isn't under `base` or names no page. `base` itself is Sandboxes. */
export function parseComputePath(pathname: string, base = "/compute"): ComputeRoute | undefined {
	if (pathname !== base && !pathname.startsWith(`${base}/`)) return undefined;
	const parts = pathParts(pathname.slice(base.length));
	if (parts === undefined) return undefined;
	const [first, second, third] = parts;
	if (first === undefined) return { page: "sandboxes" };
	// The Egress proxy page's address before Egress was one page: a link to it still opens Egress.
	if (first === "proxy" && parts.length === 1) return { page: "egress" };
	if (!(COMPUTE_PAGES as readonly string[]).includes(first)) return undefined;
	const page = first as ComputePage;
	// A sandbox's page, and its tab or screen: /sandboxes/<id>/<view>.
	if (page === "sandboxes" && second !== undefined && parts.length <= 3) {
		if (third !== undefined && !(SANDBOX_VIEWS as readonly string[]).includes(third)) return undefined;
		return { page, sandboxId: second, sandboxView: (third ?? "overview") as SandboxView };
	}
	if (parts.length > 2) return undefined;
	if (page === "snapshots" && second !== undefined) return { page, sandboxId: second };
	if (page === "environments" && second !== undefined) return { page, environmentId: second };
	if (page === "templates" && second !== undefined) return { page, templateId: second };
	// Egress is the account's, or one sandbox's.
	if (page === "egress" && second !== undefined) return { page, sandboxId: second };
	return parts.length === 1 ? { page } : undefined;
}

/** Each page's name, as the window's title and a screen reader say it. */
const PAGE_NAMES: Readonly<Record<ComputePage, string>> = {
	sandboxes: "Sandboxes",
	snapshots: "Snapshots",
	environments: "Environments",
	templates: "Templates",
	egress: "Egress",
	keys: "API keys",
	webhooks: "Webhooks",
	telemetry: "OpenTelemetry",
	organisation: "Organisation",
	profile: "Profile",
	billing: "Plan and billing",
	hosts: "Hosts",
	mounts: "Mounts",
	disks: "Disks",
	runners: "Runners",
	install: "Install",
	images: "Images",
	device: "Sign in a device",
};

/** A sandbox's view as its title says it after the sandbox's name; its overview is the sandbox itself. */
const VIEW_NAMES: Readonly<Record<Exclude<SandboxView, "overview">, string>> = {
	logs: "Logs",
	egress: "Egress",
	snapshots: "Snapshots",
	files: "Files",
	desktop: "Desktop",
	watch: "Desktop",
	browser: "Browser",
};

/** The one thing a route is about, by ID: a sandbox, an environment or a template. */
const subjectOf = (route: ComputeRoute): string | undefined =>
	route.sandboxId ?? route.environmentId ?? route.templateId;

/**
 * What a route shows, in words: "Snapshots", or for one thing's page its name (`subject`, once read), and for a
 * sandbox's the view: "api-server: Desktop".
 */
export function routeTitle(route: ComputeRoute, subject?: string): string {
	const { page, sandboxView: view } = route;
	const named =
		page === "sandboxes" && route.sandboxId !== undefined
			? (subject ?? "Sandbox")
			: page === "environments" && route.environmentId !== undefined
				? (subject ?? "Environment")
				: page === "templates" && route.templateId !== undefined
					? (subject ?? "Template")
					: PAGE_NAMES[page];
	return view === undefined || view === "overview" ? named : `${named}: ${VIEW_NAMES[view]}`;
}

/** Preloads the page chunk for `pathname` under `base` (called at startup and on link hover, focus or touch). */
export function preloadComputePath(pathname: string, base = "/compute"): void {
	const route = parseComputePath(pathname, base) ?? { page: "sandboxes" as const };
	computeChunks.preload(chunkKeyForRoute(route.page, route));
}

/**
 * Where switching accounts goes from `pathname`, or undefined to stay. An environment, or a sandbox's egress, belongs to
 * the account it was opened in: another account goes back to its list rather than showing (and editing) the last
 * one's under the new name.
 */
export function pathAfterAccountSwitch(pathname: string, base = "/compute"): string | undefined {
	const open = parseComputePath(pathname, base);
	if (open?.page === "environments" && open.environmentId !== undefined) return computePath("environments", base);
	if (open?.page === "templates" && open.templateId !== undefined) return computePath("templates", base);
	if ((open?.page === "egress" || open?.page === "sandboxes") && open.sandboxId !== undefined)
		return computePath("sandboxes", base);
	// A snapshot's files, or a sandbox's history, are the last account's: the new one's saved snapshots instead.
	if (open?.page === "snapshots") return computePath("snapshots", base);
	return undefined;
}

/** The path of a sandbox's page under `base`, or of one of its tabs or screens. */
export function sandboxPath(base: string, sandboxId: string, view: SandboxView = "overview"): string {
	const page = computePath("sandboxes", base, sandboxId);
	return view === "overview" ? page : `${page}/${view}`;
}

/**
 * The query of a screen's page, which opens in a new tab: `tabQuery`, what this tab runs on (its source and hosting,
 * as the app chose them when it started), and this address's `?theme`. Nothing of this page's own (`?new`, a file
 * browser's place, Egress's tab) goes with it.
 */
export function screenSearch(search: string, tabQuery = ""): string {
	const params = new URLSearchParams(tabQuery);
	const theme = new URLSearchParams(search).get("theme");
	if (theme !== null) params.set("theme", theme);
	const query = params.toString();
	return query === "" ? "" : `?${query}`;
}

/** The address of a sandbox's view: a screen's carries the query a new tab needs (`screenSearch`). */
function sandboxViewPath(base: string, sandboxId: string, view: SandboxView, query: string): string {
	const path = sandboxPath(base, sandboxId, view);
	return view === "desktop" || view === "watch" || view === "browser" ? `${path}${query}` : path;
}

/** The query parameters a file browser keeps in the address: the folder, the file open in it, and whose files. */
const FILES_PARAMS = ["path", "file", "snapshot"] as const;

/**
 * Where a file browser is, from the address's query, `?path=/home/user&file=notes.md`. `path=/` is the root; without
 * `path`, where the browser starts (an isolate's /workspace, a microVM's /home/user).
 */
export function filesAtOf(search: string): FilesAt {
	const params = new URLSearchParams(search);
	const named = params.get("path");
	const folder = named === null ? {} : { path: named.replace(/^\/+|\/+$/g, "") };
	const file = params.get("file") ?? "";
	return file === "" || file.includes("/") ? folder : { ...folder, file };
}

/** A place's folder as the address has it: the API's absolute path, `/home/user`, and `/` for the root. */
const pathParam = (at: FilesAt): string | undefined => (at.path === undefined ? undefined : `/${at.path}`);

/**
 * `search` with a file browser's place in it (`snapshot`, when given, says whose files), the rest kept (`?hosting`).
 * The folder is the API's absolute path, `/home/user`; where the browser starts has none.
 */
export function filesSearch(search: string, at: FilesAt, snapshot?: string): string {
	const params = new URLSearchParams(search);
	for (const name of FILES_PARAMS) params.delete(name);
	if (snapshot !== undefined) params.set("snapshot", snapshot);
	const path = pathParam(at);
	if (path !== undefined) params.set("path", path);
	if (at.file !== undefined) params.set("file", at.file);
	// The slashes in a path read as they are.
	const query = params.toString().replaceAll("%2F", "/");
	return query === "" ? "" : `?${query}`;
}

/** `search` without a file browser's place, with its `?` when anything is left. */
export function searchWithoutFiles(search: string): string {
	return filesSearch(search, {});
}

/** The path of a page under `base`, and of one sandbox's or environment's when `id` is given. */
export function computePath(page: ComputePage, base = "/compute", id?: string): string {
	return id === undefined ? `${base}/${page}` : `${base}/${page}/${encodeURIComponent(id)}`;
}

/**
 * The address of the account's Egress on `tab`. Every tab names itself, Log too: an address with a query of its own
 * replaces the current one (`?tab=rules`) when the console navigates, so one without would keep it. The rest of
 * `search` (`?hosting`) is kept.
 */
export function egressTabPath(tab: EgressTab, search: string, base = "/compute"): string {
	const params = new URLSearchParams(search);
	params.set("tab", tab);
	return `${computePath("egress", base)}?${params}`;
}

/**
 * What a list's filters add to the address: theirs, and the account they were chosen in, so the link shows whoever
 * opens it the same list. They are that page's alone, so an app going to another page drops them.
 */
const FILTER_PARAMS: readonly string[] = [...new Set([...SANDBOX_FILTER_PARAMS, ...EGRESS_LOG_PARAMS])];
export const LIST_PARAMS: readonly string[] = [...FILTER_PARAMS, "account"];

/** The address of a list's page with its filters as `set` leaves them, the rest of `search` (`?hosting`) kept. */
export function listAddress(
	path: string,
	search: string,
	accountId: string,
	set: (params: URLSearchParams) => void,
): string {
	const params = new URLSearchParams(search);
	set(params);
	if (FILTER_PARAMS.some((name) => params.has(name))) params.set("account", accountId);
	else params.delete("account");
	return params.size === 0 ? path : `${path}?${params}`;
}

const ACCOUNT_KEY = "kantel.compute.account";

function keptAccount(): string | undefined {
	try {
		return localStorage.getItem(ACCOUNT_KEY) ?? undefined;
	} catch {
		return undefined;
	}
}

function keepAccount(id: string): void {
	try {
		localStorage.setItem(ACCOUNT_KEY, id);
	} catch {
		// No storage (a private window): the console opens on the personal account next time.
	}
}

export interface ComputeConsoleProps {
	/** The compute data source. Absent while the console is still connecting, showing the shell skeleton at once. */
	readonly source?: ComputeSource;
	/** Shown when connecting to the compute API failed (never replaced with sample data). */
	readonly sourceError?: { readonly message: string; readonly onRetry: () => void };
	/** The address's path, which picks the page. */
	readonly pathname: string;
	/** The address's query: `?new` opens New sandbox. */
	readonly search?: string;
	/** Goes to a path in the app without reloading the page; `replace`, in this one's place, so Back skips it. */
	readonly navigate: (path: string, options?: { readonly replace?: boolean }) => void;
	/** Where the console lives. Default `/compute`. */
	readonly base?: string;
	/** A fixed time, for stories. */
	readonly now?: number;
	/** A phone: a top bar and a tab bar instead of the sidebar. */
	readonly narrow?: boolean;
	/** The pages run on sample data: the sidebar says so. */
	readonly sample?: boolean;
	/** The account to open on, for a story; otherwise the last one used, or the personal account. */
	readonly initialAccountId?: string;
	/** Ends the person's session, when they can end it themselves. */
	readonly onSignOut?: () => void;
	/** The sign-in's name and email, when the app knows them better than the source. */
	readonly signedInAs?: { readonly name?: string; readonly email?: string };
	/** The person chose a theme in their menu, which has applied it: the app keeps it for them. */
	readonly onThemeChoose?: (preference: ThemePreference) => void;
	/**
	 * What a new tab of the console needs in its query to show the same data as this one (`source=recorded`,
	 * `hosting=hosted`): a screen's page opens in one, and a tab opened without its opener has none of this tab's session.
	 */
	readonly tabQuery?: string;
	/** What GitHub sent the browser back to Runners with, once it had made an App there: the page connects it. */
	readonly githubReturn?: GithubReturn;
	/** `githubReturn` has been used, or couldn't be: the app forgets it. */
	readonly onGithubReturnDone?: () => void;
	/** An invite's code from its email's link: the console opens Join with it. */
	readonly joinCode?: string;
	/** The Join `joinCode` opened is done with, joined or closed: the app forgets the code. */
	readonly onJoinCodeDone?: () => void;
}

/**
 * A wide screen: as the Lleverage app's shell, the sidebar and the page on one ground with a hairline between them. A
 * phone: the top bar, the page, and the tab bar under it.
 */
const SHELL = "kt-app grid h-dvh";
const SHELL_WIDE = "grid-cols-[var(--kt-nav-width)_minmax(0,1fr)]";
const SHELL_NARROW = "grid-rows-[auto_minmax(0,1fr)_auto]";
// Focused only by the console, when the page changes, so it draws no ring: there is nothing on it to press.
const MAIN = "flex min-h-0 min-w-0 flex-col overflow-y-auto bg-canvas outline-none";
const MAIN_WIDE = "border-l border-border";

/** What `?new` starts New sandbox from: a saved snapshot (`&from`), or a sandbox to be like (`&like`), by ID. */
function newFrom(search: string): { from?: string; like?: string } {
	const params = new URLSearchParams(search);
	const [from, like] = [params.get("from"), params.get("like")];
	return { ...(from === null ? {} : { from }), ...(like === null ? {} : { like }) };
}

/** The pages under Settings: your profile and the account's own settings, each at the address it had before. */
const SETTINGS_PAGES: ReadonlySet<ComputePage> = new Set([
	"profile",
	"organisation",
	"keys",
	"webhooks",
	"telemetry",
	"mounts",
	"disks",
	"runners",
	"billing",
]);

/** The compute console: the sidebar with the account switcher and its pages, and the page the path names. */
export function ComputeConsole({
	source,
	sourceError,
	pathname,
	search = "",
	navigate,
	base = "/compute",
	now,
	narrow = false,
	sample = false,
	initialAccountId,
	onSignOut,
	signedInAs,
	onThemeChoose,
	tabQuery,
	githubReturn,
	onGithubReturnDone,
	joinCode,
	onJoinCodeDone,
}: ComputeConsoleProps) {
	const viewer = useLoad(
		() => (source === undefined ? Promise.reject(new Error("no source")) : source.accounts.viewer()),
		[source],
		{ initial: source?.accounts.initialViewer, skip: source === undefined },
	);
	const accounts = useLoad(
		() => (source === undefined ? Promise.reject(new Error("no source")) : source.accounts.list()),
		[source],
		{ initial: source?.accounts.initialAccounts, skip: source === undefined },
	);
	const [accountId, setAccountId] = useState<string | undefined>(() => initialAccountId ?? keptAccount());
	const [dialog, setDialog] = useState<"create" | "join" | undefined>(joinCode === undefined ? undefined : "join");
	// A link's code that arrives once the console is up opens Join too.
	useEffect(() => {
		if (joinCode !== undefined) setDialog("join");
	}, [joinCode]);
	const closeJoin = () => {
		setDialog(undefined);
		onJoinCodeDone?.();
	};

	const list = accounts.state.status === "ready" ? accounts.state.value : undefined;
	// A filtered list's address names its account, which wins while it's there, and stays open after.
	const address = useMemo(() => new URLSearchParams(search), [search]);
	const listAccount = list?.find((each) => each.id === address.get("account"))?.id;
	useEffect(() => {
		if (listAccount !== undefined) setAccountId(listAccount);
	}, [listAccount]);
	const account = useMemo(
		() =>
			list?.find((each) => each.id === (listAccount ?? accountId)) ??
			list?.find((each) => each.kind === "personal") ??
			list?.[0],
		[list, listAccount, accountId],
	);
	// For a link to something in another of the viewer's accounts. Not remembered: the next visit opens on the one they
	// chose.
	const openAccount = useCallback<OpenAccount>(
		(id) => (list?.some((each) => each.id === id) ? () => setAccountId(id) : undefined),
		[list],
	);
	const switchTo = useCallback(
		(next: ComputeAccount) => {
			setAccountId(next.id);
			keepAccount(next.id);
			// A list's filters (a host, who made it) are the last account's too.
			const filtered = LIST_PARAMS.some((name) => address.has(name));
			const away = pathAfterAccountSwitch(pathname, base) ?? (filtered ? pathname : undefined);
			if (away !== undefined) navigate(away);
		},
		[pathname, address, base, navigate],
	);

	// Links under the console move without reloading the page; others, and modified clicks, are left alone.
	const onClick = useCallback(
		(event: MouseEvent<HTMLDivElement>) => {
			if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
			const anchor = (event.target as Element).closest("a");
			const href = anchor?.getAttribute("href");
			if (anchor === null || href == null || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
			if (href !== base && !href.startsWith(`${base}/`) && !href.startsWith(`${base}?`)) return;
			event.preventDefault();
			navigate(href);
		},
		[base, navigate],
	);

	// Preload a page's chunk as soon as the pointer hovers, keyboard focuses or a finger touches any link under `base`.
	const preloadLink = useCallback(
		(event: PointerEvent<HTMLDivElement> | FocusEvent<HTMLDivElement> | TouchEvent<HTMLDivElement>) => {
			const target = event.target as Element | null;
			const anchor = target?.closest?.("a");
			const href = anchor?.getAttribute("href");
			if (anchor == null || href == null || anchor.target === "_blank" || anchor.hasAttribute("download")) return;
			if (href !== base && !href.startsWith(`${base}/`) && !href.startsWith(`${base}?`)) return;
			preloadComputePath(href.split(/[?#]/, 1)[0] ?? href, base);
		},
		[base],
	);

	const found = parseComputePath(pathname, base);
	const notFound = found === undefined;
	const route = found ?? { page: "sandboxes" as const };
	const me = viewer.state.status === "ready" ? viewer.state.value : undefined;
	// A super-admin manages the deployment's hosts; anyone else, where the deployment allows it, their account's own.
	const superAdmin = me?.superAdmin === true;
	const accountKey = account?.id;
	const hostsSource = useMemo(
		() =>
			source === undefined
				? undefined
				: superAdmin
					? source.hosts
					: me !== undefined && accountKey !== undefined
						? source.ownHosts?.(accountKey)
						: undefined,
		[source, superAdmin, me, accountKey],
	);
	const hostsShown = hostsSource !== undefined;
	// Whether there's a host yet: with none, Sandboxes leads to adding one. Read again on the way in or out of Hosts, so
	// one added or removed there counts at once.
	const hosts = useLoad(
		() => (hostsSource !== undefined ? hostsSource.list() : Promise.resolve(undefined)),
		[hostsSource],
	);
	useReloadOn(route.page === "hosts", hosts.reload);
	// The deployment's hosts (a super-admin's) tell whether there's any; an account's own don't, since it may still use
	// shared hosts, so none of its own only adds a link to Add a host beside New sandbox (PageFor).
	const noHosts = hosts.state.status === "ready" && hosts.state.value?.length === 0;
	const billingShown = source?.hosting === "hosted" && source.billing !== undefined;
	// The deployment's base images and templates: a super-admin's, beside Hosts.
	const imagesShown = superAdmin && source?.images !== undefined;
	// Read-only mounts' bundles and bucket sources, where the deployment has turned mounts on (experimental).
	const mountsShown = source?.mounts !== undefined;
	// Sticky disks, where the deployment has turned them on (experimental).
	const disksShown = source?.stickyDisks !== undefined;
	// GitHub runners, where the deployment offers them, for who may manage the account they'd run in.
	const runnersShown = source?.runners !== undefined && account !== undefined && managesAccount(account);
	// A page this person can't open goes to Sandboxes rather than showing nothing. Device sign-in has no sidebar item:
	// a terminal running `kantel login` opens it.
	// Install, the deployment's public URL, is a super-admin's, where the API can set it.
	const installSource = superAdmin ? hostsSource?.publicUrl : undefined;
	const page =
		source !== undefined &&
		((route.page === "hosts" && me !== undefined && !hostsShown) ||
			(route.page === "install" && me !== undefined && installSource === undefined) ||
			(route.page === "images" && me !== undefined && !imagesShown) ||
			(route.page === "billing" && !billingShown) ||
			(route.page === "mounts" && !mountsShown) ||
			(route.page === "disks" && !disksShown) ||
			(route.page === "runners" && account !== undefined && !runnersShown) ||
			(route.page === "device" && source.devices === undefined) ||
			(route.page === "templates" && source.templates === undefined))
			? "sandboxes"
			: route.page;

	// Code-split page loading: each page loads on demand, and the previous page stays on screen while the next one
	// loads so navigating never flashes a spinner or shifts the layout.
	const targetKey = chunkKeyForRoute(page, route);
	const [, setChunkTick] = useState(0);
	const [chunkAttempt, setChunkAttempt] = useState(0);
	const [chunkError, setChunkError] = useState<{ readonly key: ComputeChunkKey; readonly error: unknown }>();
	const targetModule = computeChunks.get(targetKey);

	// The last rendered route whose chunk is loaded, kept on screen while navigating to an unloaded chunk.
	const lastShownRef = useRef<{
		readonly key: ComputeChunkKey;
		readonly page: ComputePage;
		readonly route: ComputeRoute;
		readonly search: string;
		/** Its address, which a failure to draw it goes with. */
		readonly at: string;
		readonly mod: ChunkModules[ComputeChunkKey];
		/** The account it was shown in: one switched away from on the way out is still that page's. */
		readonly account: ComputeAccount | undefined;
	}>(undefined);
	const at = `${account?.id}${pathname}${search}`;
	if (targetModule !== undefined) {
		lastShownRef.current = { key: targetKey, page, route, search, at, mod: targetModule, account };
	}

	const chunkFailed = chunkError?.key === targetKey && targetModule === undefined ? chunkError.error : undefined;

	// biome-ignore lint/correctness/useExhaustiveDependencies: chunkAttempt intentionally re-runs chunk loading on manual retry.
	useEffect(() => {
		if (computeChunks.get(targetKey) !== undefined) {
			setChunkError((prev) => (prev?.key === targetKey ? undefined : prev));
			return;
		}
		let live = true;
		setChunkError((prev) => (prev?.key === targetKey ? undefined : prev));
		void computeChunks.load(targetKey).then(
			() => {
				if (live) setChunkTick((tick) => tick + 1);
			},
			(error: unknown) => {
				if (isChunkLoadError(error)) reloadForNewBuild();
				if (live) setChunkError({ key: targetKey, error });
			},
		);
		return () => {
			live = false;
		};
	}, [targetKey, chunkAttempt]);

	const needsFirstRun =
		page === "sandboxes" && route.sandboxId === undefined && noHosts && superAdmin && hostsSource !== undefined;
	const firstRunModule = needsFirstRun ? computeChunks.get("first-run") : undefined;
	useEffect(() => {
		if (!needsFirstRun || computeChunks.get("first-run") !== undefined) return;
		let live = true;
		void computeChunks.load("first-run").then(
			() => {
				if (live) setChunkTick((tick) => tick + 1);
			},
			(error: unknown) => {
				if (isChunkLoadError(error)) reloadForNewBuild();
			},
		);
		return () => {
			live = false;
		};
	}, [needsFirstRun]);

	// Once the initial page is ready, quietly preload the main pages when the browser is idle so clicking them is instant.
	const hasTemplates = source?.templates !== undefined;
	const consoleReady = source !== undefined && account !== undefined && me !== undefined && targetModule !== undefined;
	useEffect(() => {
		if (!consoleReady) return;
		const mainKeys: ComputeChunkKey[] = [
			"sandboxes",
			"snapshots",
			"environments",
			"egress",
			"organisation",
			...(hasTemplates ? (["templates"] as const) : []),
			...(superAdmin && hostsShown ? (["hosts"] as const) : []),
		];
		return scheduleIdlePreload(mainKeys.filter((key) => key !== targetKey));
	}, [consoleReady, hasTemplates, superAdmin, hostsShown, targetKey]);

	const shownPage =
		targetModule !== undefined
			? { key: targetKey, page, route, search, at, mod: targetModule, account }
			: chunkFailed === undefined
				? lastShownRef.current
				: undefined;
	const chunkTransitioning = targetModule === undefined && chunkFailed === undefined && shownPage !== undefined;

	// The window's title is the page on screen, by name where it is about one thing, which that page says once it has
	// read it. The console is gone at sign-out, and its last page's title with it.
	const [named, setNamed] = useState<{ readonly id: string; readonly name: string }>();
	const onName = useCallback((id: string, name: string) => setNamed({ id, name }), []);
	const shownRoute: ComputeRoute =
		shownPage === undefined ? { ...route, page } : { ...shownPage.route, page: shownPage.page };
	const title = notFound
		? "Page not found"
		: routeTitle(shownRoute, named?.id === subjectOf(shownRoute) ? named?.name : undefined);
	useEffect(() => {
		const was = document.title;
		document.title = `${title} – Kantel`;
		return () => {
			document.title = was;
		};
	}, [title]);

	// Following a link in the app loads no page, so nothing tells a screen reader that this one changed: focus goes to
	// the page, which says its name. Not to the first page, nor between one sandbox's tabs, whose link keeps it.
	const mainRef = useRef<HTMLElement>(null);
	const shownPlace = notFound ? "" : `${shownRoute.page}/${subjectOf(shownRoute) ?? ""}`;
	const focusedPlace = useRef(shownPlace);
	useEffect(() => {
		if (focusedPlace.current === shownPlace) return;
		focusedPlace.current = shownPlace;
		mainRef.current?.focus({ preventScroll: true });
	}, [shownPlace]);

	const failed =
		sourceError !== undefined
			? { error: new Error(sourceError.message), retry: sourceError.onRetry }
			: viewer.state.status === "error"
				? {
						error: viewer.state.error,
						retry: () => {
							viewer.reload();
							accounts.reload();
						},
					}
				: accounts.state.status === "error"
					? {
							error: accounts.state.error,
							retry: () => {
								viewer.reload();
								accounts.reload();
							},
						}
					: undefined;

	// Admin is the deployment's, not an account's: a super-admin's Hosts, Install and Images, outside the switcher, with
	// a way back.
	const adminShown = superAdmin && (hostsShown || imagesShown);
	const inAdmin = adminShown && (page === "hosts" || page === "install" || page === "images");
	const adminHref = computePath(hostsShown ? "hosts" : "images", base);
	const adminItems: SettingsNavItem[] = [
		...(hostsShown ? [{ id: "hosts", label: "Hosts" }] : []),
		...(installSource === undefined ? [] : [{ id: "install", label: "Install" }]),
		...(imagesShown ? [{ id: "images", label: "Images" }] : []),
	].map((item) => ({ ...item, href: computePath(item.id as ComputePage, base), selected: page === item.id }));
	const hostCount = hosts.state.status === "ready" ? hosts.state.value?.length : undefined;
	// An account's own hosts, where the deployment lets it add them, are one of its settings.
	const ownHostsShown = hostsShown && !superAdmin;
	const inSettings = SETTINGS_PAGES.has(page) || (ownHostsShown && page === "hosts");
	// Your profile is the personal account's first setting; from an organisation, your menu opens it.
	const personal = account?.kind === "personal";
	const settingsItems: SettingsNavItem[] = [
		...(personal || page === "profile" ? [{ id: "profile", label: "Profile" }] : []),
		{ id: "organisation", label: personal ? "Organisations" : "General" },
		{ id: "keys", label: "API keys" },
		{ id: "webhooks", label: "Webhooks" },
		{ id: "telemetry", label: "OpenTelemetry" },
		...(mountsShown ? [{ id: "mounts", label: "Mounts" }] : []),
		...(disksShown ? [{ id: "disks", label: "Disks" }] : []),
		...(runnersShown ? [{ id: "runners", label: "Runners" }] : []),
		...(ownHostsShown ? [{ id: "hosts", label: "Hosts" }] : []),
		...(billingShown ? [{ id: "billing", label: "Plan and billing" }] : []),
	].map((item) => ({ ...item, href: computePath(item.id as ComputePage, base), selected: page === item.id }));

	// The five pages: the sidebar's on a wide screen, the tab bar's on a phone. A sandbox's egress log is still one of
	// the sandbox's until the sandbox has a page of its own.
	const sandboxEgress = page === "egress" && route.sandboxId !== undefined;
	const pages = [
		{
			id: "sandboxes",
			label: "Sandboxes",
			short: "Sandboxes",
			icon: <SandboxIcon />,
			on: !notFound && (page === "sandboxes" || sandboxEgress),
		},
		{ id: "snapshots", label: "Snapshots", short: "Snapshots", icon: <SnapshotIcon />, on: page === "snapshots" },
		{
			id: "environments",
			label: "Environments",
			short: "Environments",
			icon: <EnvironmentIcon />,
			on: page === "environments" || (narrow && page === "templates"),
		},
		{ id: "egress", label: "Egress", short: "Egress", icon: <ProxyIcon />, on: page === "egress" && !sandboxEgress },
		{ id: "organisation", label: "Settings", short: "Settings", icon: <SettingsIcon />, on: inSettings },
	] as const;
	// Templates (experimental), where the deployment has them: in the sidebar after Environments. A phone's tab bar keeps
	// its five, so there the two share the Environments tab, with a link to each over the page.
	const templatesShared = narrow && source?.templates !== undefined;
	const sharedItems: SettingsNavItem[] = (["environments", "templates"] as const).map((id) => ({
		id,
		label: PAGE_NAMES[id],
		href: computePath(id, base),
		selected: page === id,
	}));
	const sidebarPages = [
		...pages.slice(0, 3),
		...(source?.templates === undefined
			? []
			: [{ id: "templates", label: "Templates", icon: <TemplateIcon />, on: page === "templates" }]),
		...pages.slice(3, 4),
	];
	const href = (id: string) => computePath(id as ComputePage, base);

	const name = signedInAs?.name ?? me?.name;
	const email = signedInAs?.email ?? me?.email;
	const userMenu = (compact: boolean) => (
		<UserMenu
			compact={compact}
			{...(name === undefined ? {} : { name })}
			{...(email === undefined ? {} : { email })}
			unavailable={failed !== undefined}
			{...(compact && adminShown && !inAdmin ? { onAdmin: () => navigate(adminHref) } : {})}
			onProfile={() => navigate(computePath("profile", base))}
			{...(onSignOut === undefined ? {} : { onSignOut })}
			{...(onThemeChoose === undefined ? {} : { onThemeChoose })}
		/>
	);
	const switcher =
		list !== undefined && account !== undefined ? (
			<AccountSwitcher
				accounts={list}
				current={account}
				onSwitch={switchTo}
				onCreate={() => setDialog("create")}
				onJoin={() => setDialog("join")}
			/>
		) : failed === undefined ? (
			// While the accounts are read, the switcher's shape (its mark and name) and height, so nothing moves when it arrives.
			<span className="flex h-control-lg items-center gap-2 px-1.5">
				<span className={`${skeletonClass} size-control-xs flex-none rounded-full`} />
				<span className={`${skeletonClass} h-(--kt-text-sm) w-24`} />
			</span>
		) : (
			// The accounts couldn't be read: said in the switcher's place, as the account is in the foot.
			<span className="flex h-control-lg items-center px-2.5 text-sm text-faint">Organisation unavailable</span>
		);
	const backToConsole = (
		<a
			className="kt-focusable inline-flex items-center gap-1 rounded-control px-1.5 py-1 text-sm text-muted no-underline hover:bg-hover hover:text-fg"
			href={computePath("sandboxes", base)}
		>
			<BackIcon size="sm" />
			Console
		</a>
	);

	// In a page's place once drawing it has thrown, with the console still around it.
	const stopped = (error: unknown, retry: () => void) => (
		<PageStopped
			title={title}
			heading="This page stopped working"
			details={`${title}: ${messageOf(error, String(error))}`}
			onRetry={() => {
				retry();
				mainRef.current?.focus({ preventScroll: true });
			}}
		>
			Try again, or open another page.
		</PageStopped>
	);

	// A sandbox's desktop or browser is a page of its own, the whole window, without the console around it: the sandbox's
	// page opens it in a new tab, and its address is one to share.
	const screenPage =
		page === "sandboxes" &&
		route.sandboxId !== undefined &&
		(route.sandboxView === "desktop" || route.sandboxView === "watch" || route.sandboxView === "browser");
	if (screenPage) {
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: delegates clicks and preload hints on the links inside; each link is focusable.
			// biome-ignore lint/a11y/useKeyWithClickEvents: a link's Enter is a click, so the keyboard takes the same path.
			<div
				className="kt-screen-page h-dvh min-h-0 min-w-0 bg-canvas text-fg"
				onClick={onClick}
				onPointerOver={preloadLink}
				onFocus={preloadLink}
				onTouchStart={preloadLink}
			>
				{failed !== undefined || chunkFailed !== undefined ? (
					<div className="grid h-full place-items-center p-gutter">
						<ConsoleUnavailable
							title={undefined}
							message={messageOf(failed !== undefined ? failed.error : chunkFailed, "Try again in a moment.")}
							onRetry={() => {
								failed?.retry();
								if (chunkFailed !== undefined) setChunkAttempt((attempt) => attempt + 1);
							}}
						/>
					</div>
				) : source === undefined || me === undefined || shownPage?.account === undefined ? (
					<div className="p-gutter">
						<Skeleton lines={3} />
					</div>
				) : (
					<ErrorBoundary at={shownPage.at} fallback={stopped}>
						<PageFor
							page={shownPage.page}
							route={shownPage.route}
							chunkKey={shownPage.key}
							chunkModule={shownPage.mod}
							source={source}
							account={shownPage.account}
							viewer={me}
							now={now}
							base={base}
							search={shownPage.search}
							navigate={navigate}
							noHosts={noHosts}
							narrow={narrow}
							hosts={hostsSource}
							ownHosts={!superAdmin}
							accounts={list ?? []}
							onSwitch={switchTo}
							onRenamed={() => accounts.reload()}
							you={{ name: name ?? me.name, email: email ?? me.email }}
							onHostJoined={hosts.reload}
							onCreate={() => setDialog("create")}
							onJoin={() => setDialog("join")}
							onLeft={() => accounts.reload()}
							openAccount={openAccount}
							tabQuery={tabQuery}
							onName={onName}
						/>
					</ErrorBoundary>
				)}
			</div>
		);
	}

	// Keep SettingsFrame matched to the page currently on screen so navigating to or from Settings never shifts layout
	// while the next page's chunk is still loading.
	const renderedPage = shownPage?.page ?? page;
	const shownInAdmin =
		adminShown && (renderedPage === "hosts" || renderedPage === "install" || renderedPage === "images");
	const shownInSettings = SETTINGS_PAGES.has(renderedPage) || (ownHostsShown && renderedPage === "hosts");
	const shownShared = templatesShared && (renderedPage === "environments" || renderedPage === "templates");

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: delegates clicks and preload hints on the links inside; each link is focusable.
		// biome-ignore lint/a11y/useKeyWithClickEvents: a link's Enter is a click, so the keyboard takes the same path.
		<div
			className={`${SHELL} ${narrow ? SHELL_NARROW : SHELL_WIDE}`}
			onClick={onClick}
			onPointerOver={preloadLink}
			onFocus={preloadLink}
			onTouchStart={preloadLink}
		>
			{narrow ? (
				<header className="kt-console-top flex h-(--kt-topbar-height) min-w-0 items-center gap-2 border-b border-border bg-canvas px-gutter-narrow">
					<KantelMark className="h-(--kt-brand-sm)" title="Kantel" />
					<div className="flex min-w-0 flex-1 items-center gap-2">
						{inAdmin ? (
							<>
								{backToConsole}
								<span className="truncate text-sm font-strong">Admin</span>
							</>
						) : (
							switcher
						)}
					</div>
					{userMenu(true)}
				</header>
			) : (
				<Sidebar
					role="complementary"
					aria-label={inAdmin ? "Admin" : "Compute console"}
					className="min-h-0 border-r-0! bg-transparent!"
					head={
						<SidebarBrand>
							<KantelLockup className="h-(--kt-brand-sm)" title="Kantel" />
						</SidebarBrand>
					}
					foot={
						<>
							{adminShown && !inAdmin ? (
								<SidebarSection label="Admin" heading={false}>
									<SidebarItem icon={<ServerIcon />} label="Admin" href={adminHref} />
								</SidebarSection>
							) : null}
							{userMenu(false)}
						</>
					}
				>
					{inAdmin ? (
						<>
							<div className="flex flex-col items-start gap-2">
								{backToConsole}
								<span className="flex flex-col gap-0.5 px-2.5 leading-tight">
									<span className="text-sm font-strong">Admin</span>
									<span className="text-sm text-faint">This whole install</span>
								</span>
							</div>
							<SidebarSection label="Admin" heading={false}>
								{adminItems.map((item) => (
									<SidebarItem
										key={item.id}
										icon={
											item.id === "hosts" ? (
												<ServerIcon />
											) : item.id === "images" ? (
												<ShieldCheckIcon />
											) : (
												<SettingsIcon />
											)
										}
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
					) : (
						<>
							{switcher}
							<SidebarSection label="Pages" heading={false}>
								{sidebarPages.map((each) => (
									<SidebarItem
										key={each.id}
										icon={each.icon}
										label={each.label}
										href={href(each.id)}
										selected={each.on}
									/>
								))}
							</SidebarSection>
							<SidebarSection label="Settings" heading={false}>
								<SidebarItem
									icon={<SettingsIcon />}
									label="Settings"
									href={href("organisation")}
									selected={inSettings}
								/>
							</SidebarSection>
						</>
					)}
				</Sidebar>
			)}
			<main
				ref={mainRef}
				tabIndex={-1}
				aria-label={title}
				className={narrow ? MAIN : `${MAIN} ${MAIN_WIDE}`}
				aria-busy={chunkTransitioning || undefined}
			>
				{sample && source !== undefined && failed === undefined && chunkFailed === undefined ? (
					<p
						className={`kt-sample-banner m-0 border-b border-border bg-accent-soft py-1.5 text-sm text-accent-text ${narrow ? "px-gutter-narrow" : "px-gutter"}`}
					>
						{source.hosting === "hosted" ? "Hosted demo on sample data." : "Sample data."} Nothing here is real.
					</p>
				) : null}
				{failed === undefined && chunkFailed === undefined ? <OutOfDate narrow={narrow} /> : null}
				{notFound ? (
					<EmptyState
						title="Page not found"
						action={
							<a className={`${buttonClass("secondary", "sm")} no-underline`} href={computePath("sandboxes", base)}>
								<span className={buttonLabelClass}>Go to Sandboxes</span>
							</a>
						}
					/>
				) : failed !== undefined || chunkFailed !== undefined ? (
					<div className={`flex min-h-full flex-col ${narrow ? "p-gutter-narrow" : "p-gutter"}`}>
						<ConsoleUnavailable
							title={inSettings ? "Settings" : pages.find((each) => each.on)?.label}
							message={messageOf(failed !== undefined ? failed.error : chunkFailed, "Try again in a moment.")}
							onRetry={() => {
								failed?.retry();
								if (chunkFailed !== undefined) setChunkAttempt((attempt) => attempt + 1);
							}}
						/>
					</div>
				) : source === undefined || me === undefined || shownPage?.account === undefined ? (
					<ConsoleLoading
						narrow={narrow}
						title={inSettings ? "Settings" : sidebarPages.find((each) => each.on)?.label}
					/>
				) : (
					// A list page's table may fill the room under its header (TableFrame's `fill`); a phone scrolls the page.
					<div className={`flex flex-col ${narrow ? "p-gutter-narrow" : "kt-fill p-gutter"}`}>
						<SettingsFrameFor
							shown={shownInSettings || shownShared || (shownInAdmin && narrow && adminItems.length > 1)}
							items={shownShared ? sharedItems : shownInAdmin ? adminItems : settingsItems}
							label={shownShared ? "Environments and templates" : shownInAdmin ? "Admin" : "Settings"}
							titled={!shownInAdmin && !shownShared}
							narrow={narrow}
						>
							<ErrorBoundary at={shownPage.at} fallback={stopped}>
								<PageFor
									// A new account or page starts afresh: nothing of the last one's dialogs or filters carries over.
									key={`${shownPage.account.id}/${shownPage.page}/${shownPage.route.sandboxId ?? shownPage.route.environmentId ?? shownPage.route.templateId ?? ""}`}
									page={shownPage.page}
									route={shownPage.route}
									chunkKey={shownPage.key}
									chunkModule={shownPage.mod}
									{...(firstRunModule === undefined ? {} : { FirstRunComponent: firstRunModule.FirstRun })}
									source={source}
									account={shownPage.account}
									openAccount={openAccount}
									viewer={me}
									now={now}
									base={base}
									search={shownPage.search}
									navigate={navigate}
									noHosts={noHosts}
									narrow={narrow}
									hosts={hostsSource}
									ownHosts={!superAdmin}
									accounts={list ?? []}
									onSwitch={switchTo}
									onRenamed={() => accounts.reload()}
									you={{ name: name ?? me.name, email: email ?? me.email }}
									{...(onThemeChoose === undefined ? {} : { onThemeChoose })}
									{...(source.accounts.deleteAccount === undefined
										? {}
										: {
												onDeleteAccount: async () => {
													await source.accounts.deleteAccount?.();
													// Their sign-in has gone with them: signing out takes them back to the start.
													onSignOut?.();
												},
											})}
									onHostJoined={hosts.reload}
									onCreate={() => setDialog("create")}
									onJoin={() => setDialog("join")}
									onLeft={() => {
										const personal = list?.find((each) => each.kind === "personal");
										if (personal !== undefined) switchTo(personal);
										accounts.reload();
									}}
									tabQuery={tabQuery}
									onName={onName}
									{...(githubReturn === undefined ? {} : { githubReturn })}
									onGithubReturnDone={(accountId) => {
										onGithubReturnDone?.();
										// Begun in another account, which another tab had moved this one's choice off: back to it.
										const begun = list?.find((each) => each.id === accountId);
										if (begun !== undefined && begun.id !== account?.id) switchTo(begun);
									}}
								/>
							</ErrorBoundary>
						</SettingsFrameFor>
					</div>
				)}
			</main>
			{narrow && !inAdmin ? (
				<TabBar
					label="Pages"
					items={pages.map((each) => ({
						id: each.id,
						label: each.short,
						icon: each.icon,
						href: href(each.id),
						selected: each.on,
					}))}
				/>
			) : null}
			<CreateOrganisationDialog
				open={dialog === "create" && source !== undefined}
				onClose={() => setDialog(undefined)}
				onCreate={async (input) => {
					if (source === undefined) return;
					const made = await source.accounts.createOrganisation(input);
					switchTo(made);
					accounts.reload();
					setDialog(undefined);
				}}
			/>
			<JoinOrganisationDialog
				open={dialog === "join" && source !== undefined}
				onClose={closeJoin}
				{...(onSignOut === undefined ? {} : { onSignOut })}
				{...(joinCode === undefined ? {} : { initialCode: joinCode })}
				onJoin={async (code) => {
					if (source === undefined) return;
					const joined = await source.accounts.join(code);
					switchTo(joined);
					accounts.reload();
					closeJoin();
				}}
			/>
		</div>
	);
}

function PageFor({
	page,
	route,
	chunkKey,
	chunkModule,
	FirstRunComponent,
	source,
	account,
	viewer,
	now,
	base,
	search,
	navigate,
	noHosts,
	narrow,
	hosts,
	ownHosts,
	accounts,
	onSwitch,
	onRenamed,
	you,
	onThemeChoose,
	onDeleteAccount,
	onHostJoined,
	onCreate,
	onJoin,
	onLeft,
	openAccount,
	tabQuery,
	onName,
	githubReturn,
	onGithubReturnDone,
}: {
	page: ComputePage;
	route: ComputeRoute;
	chunkKey: ComputeChunkKey;
	chunkModule: ChunkModules[ComputeChunkKey];
	FirstRunComponent?: ChunkModules["first-run"]["FirstRun"];
	source: ComputeSource;
	account: ComputeAccount;
	viewer: ComputeViewer;
	now: number | undefined;
	base: string;
	search: string;
	navigate: ComputeConsoleProps["navigate"];
	/** There's no host yet: the deployment's, for a super-admin, or the account's own. */
	noHosts: boolean;
	/** A phone. */
	narrow: boolean;
	/** The hosts this person manages, when there are any to manage. */
	hosts: HostsSource | undefined;
	/** They are the account's own, not the deployment's. */
	ownHosts: boolean;
	/** Every account the viewer has: the personal account's Organisations lists them. */
	accounts: readonly ComputeAccount[];
	onSwitch: (account: ComputeAccount) => void;
	/** The organisation was renamed: the switcher reads the accounts again. */
	onRenamed: () => void;
	/** Who is signed in, for Profile. */
	you: { readonly name: string; readonly email?: string };
	onThemeChoose?: (preference: ThemePreference) => void;
	/** Deletes the person's account, for Profile. Absent where the source can't. */
	onDeleteAccount?: () => Promise<void>;
	/** The first run's host joined: the console reads the hosts again. */
	onHostJoined: () => void;
	onCreate: () => void;
	onJoin: () => void;
	onLeft: () => void;
	openAccount: OpenAccount;
	tabQuery: string | undefined;
	/** The sandbox, environment or template the page is about has been read, or renamed. */
	onName: (id: string, name: string) => void;
	githubReturn?: GithubReturn;
	/** Runners has connected it, in this account, or couldn't. */
	onGithubReturnDone?: (accountId?: string) => void;
}): ReactNode {
	const timing = now === undefined ? {} : { now };
	const screenQuery = screenSearch(search, tabQuery);
	// The same from one render to the next, for the list's rows, which are drawn again only when something of theirs is.
	const sandboxHref = useCallback(
		(id: string, view: SandboxView = "overview") => sandboxViewPath(base, id, view, screenQuery),
		[base, screenQuery],
	);
	const filters = useMemo(() => filtersOf(search), [search]);
	const refilter = (path: string, set: (params: URLSearchParams) => void) =>
		navigate(listAddress(path, search, account.id, set), { replace: true });
	switch (page) {
		case "sandboxes": {
			if (route.sandboxId !== undefined && chunkKey === "sandbox") {
				const { SandboxPage } = chunkModule as ChunkModules["sandbox"];
				return (
					<SandboxPage
						source={source.sandboxes}
						snapshots={source.snapshots}
						egress={source.egress}
						hosting={source.hosting}
						sandboxId={route.sandboxId}
						accountId={account.id}
						openAccount={openAccount}
						view={route.sandboxView ?? "overview"}
						href={(view) => sandboxHref(route.sandboxId ?? "", view)}
						sandboxesHref={computePath("sandboxes", base)}
						sandboxHref={sandboxHref}
						newLikeHref={`${computePath("sandboxes", base)}?new&like=${encodeURIComponent(route.sandboxId)}`}
						environmentHref={(id) => computePath("environments", base, id)}
						environments={(accountId) => source.environments.list(accountId)}
						{...(source.templates === undefined
							? {}
							: { templateHref: (id: string) => computePath("templates", base, id) })}
						navigate={navigate}
						onName={onName}
						narrow={narrow}
						{...(route.sandboxView === "files" ? { filesAt: filesAtOf(search) } : {})}
						filesHref={(at) => `${sandboxPath(base, route.sandboxId ?? "", "files")}${filesSearch(search, at)}`}
						{...timing}
					/>
				);
			}
			const { SandboxesPage } = chunkModule as ChunkModules["sandboxes"];
			return (
				<SandboxesPage
					source={source.sandboxes}
					snapshots={source.snapshots}
					account={account}
					viewerId={viewer.id}
					hosting={source.hosting}
					sandboxHref={sandboxHref}
					filters={filters}
					onFilters={(next) => refilter(computePath("sandboxes", base), (params) => setFilters(params, next))}
					navigate={navigate}
					environments={(accountId) => source.environments.list(accountId)}
					{...(source.templates === undefined
						? {}
						: {
								templates: (accountId: string) =>
									(source.templates as NonNullable<ComputeSource["templates"]>).list(accountId),
								...(new URLSearchParams(search).get("template") === null
									? {}
									: { template: new URLSearchParams(search).get("template") as string }),
							})}
					creating={new URLSearchParams(search).has("new")}
					{...newFrom(search)}
					narrow={narrow}
					{...(noHosts ? { [ownHosts ? "ownHostHref" : "addHostHref"]: `${computePath("hosts", base)}?add` } : {})}
					{...(noHosts && !ownHosts && hosts !== undefined && FirstRunComponent !== undefined
						? { firstRun: <FirstRunComponent source={hosts} onJoined={onHostJoined} {...timing} /> }
						: {})}
					{...timing}
				/>
			);
		}
		case "snapshots": {
			const { SnapshotsPage } = chunkModule as ChunkModules["snapshots"];
			return (
				<SnapshotsRoute
					SnapshotsPage={SnapshotsPage}
					source={source}
					account={account}
					sandboxId={route.sandboxId}
					base={base}
					search={search}
					navigate={navigate}
					timing={timing}
				/>
			);
		}
		case "environments": {
			const { EnvironmentPage, EnvironmentsPage } = chunkModule as ChunkModules["environments"];
			return route.environmentId === undefined ? (
				<EnvironmentsPage
					source={source.environments}
					account={account}
					environmentHref={(id) => computePath("environments", base, id)}
					navigate={navigate}
					creating={new URLSearchParams(search).has("new")}
					{...timing}
				/>
			) : (
				<EnvironmentPage
					source={source.environments}
					environmentId={route.environmentId}
					accountId={account.id}
					openAccount={openAccount}
					listHref={computePath("environments", base)}
					navigate={navigate}
					onName={onName}
					{...timing}
				/>
			);
		}
		case "templates": {
			if (source.templates === undefined) return null;
			const { TemplatePage, TemplatesPage } = chunkModule as ChunkModules["templates"];
			return route.templateId === undefined ? (
				<TemplatesPage
					source={source.templates}
					account={account}
					templateHref={(id) => computePath("templates", base, id)}
					navigate={navigate}
					creating={new URLSearchParams(search).has("new")}
					{...timing}
				/>
			) : (
				<TemplatePage
					source={source.templates}
					templateId={route.templateId}
					accountId={account.id}
					openAccount={openAccount}
					listHref={computePath("templates", base)}
					newSandboxHref={(id) => `${computePath("sandboxes", base)}?new&template=${encodeURIComponent(id)}`}
					navigate={navigate}
					onName={onName}
					{...timing}
				/>
			);
		}
		case "egress": {
			if (route.sandboxId === undefined && chunkKey === "egress") {
				const { AccountEgressPage } = chunkModule as ChunkModules["egress"];
				const asked = new URLSearchParams(search).get("tab");
				const tab = (EGRESS_TABS as readonly string[]).includes(asked ?? "") ? (asked as EgressTab) : "log";
				const tabHref = (each: EgressTab) => egressTabPath(each, search, base);
				return (
					<AccountEgressPage
						source={source}
						account={account}
						tab={tab}
						tabHref={tabHref}
						onTab={(each) => navigate(tabHref(each))}
						filters={egressFiltersOf(search)}
						onFilters={(next) => refilter(computePath("egress", base), (params) => setEgressFilters(params, next))}
						environmentHref={(id) => computePath("environments", base, id)}
						sandboxHref={(id) => computePath("egress", base, id)}
						narrow={narrow}
						{...timing}
					/>
				);
			}
			const { EgressPage } = chunkModule as ChunkModules["sandbox-egress"];
			return (
				<EgressPage
					source={source.egress}
					sandboxId={route.sandboxId ?? ""}
					accountId={account.id}
					openAccount={openAccount}
					sandboxesHref={computePath("sandboxes", base)}
					environmentHref={(id) => computePath("environments", base, id)}
					navigate={navigate}
				/>
			);
		}
		case "keys": {
			const { ComputeApiKeysPage } = chunkModule as ChunkModules["keys"];
			return <ComputeApiKeysPage source={source.keys} account={account} narrow={narrow} {...timing} />;
		}
		case "webhooks": {
			const { WebhooksPage } = chunkModule as ChunkModules["webhooks"];
			return <WebhooksPage source={source.webhooks} account={account} narrow={narrow} {...timing} />;
		}
		case "telemetry": {
			const { TelemetryPage } = chunkModule as ChunkModules["telemetry"];
			return <TelemetryPage source={source.telemetry} account={account} narrow={narrow} {...timing} />;
		}
		case "organisation": {
			const { OrganisationPage } = chunkModule as ChunkModules["organisation"];
			return (
				<OrganisationPage
					source={source.accounts}
					account={account}
					viewerId={viewer.id}
					accounts={accounts}
					narrow={narrow}
					onSwitch={onSwitch}
					onRenamed={onRenamed}
					onCreate={onCreate}
					onJoin={onJoin}
					onLeft={onLeft}
					{...timing}
				/>
			);
		}
		case "profile": {
			const { ProfilePage } = chunkModule as ChunkModules["profile"];
			// The personal account's own settings are on Profile, as an organisation's are on General.
			const personal = accounts.find((each) => each.kind === "personal");
			const setCopies = source.accounts.setSnapshotCopies;
			const snapshotCopies =
				personal?.snapshotCopies === undefined || setCopies === undefined
					? undefined
					: {
							on: personal.snapshotCopies,
							onChange: async (on: boolean) => {
								const changed = await setCopies(personal.id, on);
								// Only what Kantel says it saved: an answer without the setting hasn't saved it.
								if (changed.snapshotCopies === undefined) {
									throw new Error("Kantel didn't confirm the change. Try again.");
								}
								onRenamed();
								return changed.snapshotCopies;
							},
						};
			return (
				<ProfilePage
					name={you.name}
					narrow={narrow}
					accounts={accounts}
					{...(snapshotCopies === undefined ? {} : { snapshotCopies })}
					{...(source.personalTokens === undefined ? {} : { tokens: source.personalTokens })}
					{...(you.email === undefined ? {} : { email: you.email })}
					{...(onThemeChoose === undefined ? {} : { onThemeChoose })}
					{...(onDeleteAccount === undefined ? {} : { onDeleteAccount })}
				/>
			);
		}
		case "billing": {
			if (source.billing === undefined) return null;
			const { BillingPage } = chunkModule as ChunkModules["billing"];
			return <BillingPage source={source.billing} account={account} narrow={narrow} {...timing} />;
		}
		case "mounts": {
			if (source.mounts === undefined) return null;
			const { MountsPage } = chunkModule as ChunkModules["mounts"];
			return <MountsPage key={account.id} source={source.mounts} account={account} {...timing} />;
		}
		case "disks": {
			if (source.stickyDisks === undefined) return null;
			const { StickyDisksPage } = chunkModule as ChunkModules["disks"];
			return (
				<StickyDisksPage key={account.id} source={source.stickyDisks} account={account} narrow={narrow} {...timing} />
			);
		}
		case "runners": {
			if (source.runners === undefined) return null;
			const { RunnersPage } = chunkModule as ChunkModules["runners"];
			return (
				<RunnersPage
					source={source.runners}
					account={account}
					sandboxHref={(id) => sandboxPath(base, id)}
					templatesHref={computePath("templates", base)}
					narrow={narrow}
					{...(githubReturn === undefined ? {} : { back: githubReturn })}
					{...(onGithubReturnDone === undefined ? {} : { onBackDone: onGithubReturnDone })}
					{...timing}
				/>
			);
		}
		case "hosts": {
			if (hosts === undefined) return null;
			const { HostsPage } = chunkModule as ChunkModules["hosts"];
			return (
				<HostsPage
					source={hosts}
					hosting={source.hosting}
					{...(ownHosts ? { owner: account } : {})}
					adding={new URLSearchParams(search).has("add")}
					narrow={narrow}
					{...timing}
				/>
			);
		}
		case "install": {
			if (hosts?.publicUrl === undefined || ownHosts) return null;
			const { InstallPage } = chunkModule as ChunkModules["install"];
			return <InstallPage source={hosts.publicUrl} narrow={narrow} />;
		}
		case "images": {
			if (source.images === undefined) return null;
			const { ImagesPage } = chunkModule as ChunkModules["images"];
			return <ImagesPage source={source.images} {...timing} />;
		}
		case "device": {
			if (source.devices === undefined) return null;
			const { DeviceLoginPage } = chunkModule as ChunkModules["device"];
			const code = new URLSearchParams(search).get("code") ?? undefined;
			return (
				<DeviceLoginPage
					source={source.devices}
					account={account}
					{...(code === undefined ? {} : { code })}
					{...timing}
				/>
			);
		}
	}
}

/**
 * The Snapshots page, with a snapshot's files in the address (`?snapshot=ssn_1&path=/home/user&file=notes.md`), so Back,
 * Forward and links reach them. The saved list and a sandbox's history are the page's own, under `/snapshots[/<id>]`.
 */
function SnapshotsRoute({
	SnapshotsPage,
	source,
	account,
	sandboxId,
	base,
	search,
	navigate,
	timing,
}: {
	SnapshotsPage: typeof SnapshotsPageComponent;
	source: ComputeSource;
	account: ComputeAccount;
	sandboxId: string | undefined;
	base: string;
	search: string;
	navigate: (path: string) => void;
	timing: { now?: number };
}) {
	const listed: SnapshotsView = sandboxId === undefined ? { name: "saved" } : { name: "sandbox", sandboxId };
	const [list, setList] = useState<SnapshotsView>(listed);
	// What each snapshot was called where it was opened, for its heading; a link to its files has none.
	const [labels] = useState(() => new Map<string, string>());
	// And the kind of sandbox it's of, which says where its files start; the page asks for it where a link doesn't say.
	const [kinds] = useState(() => new Map<string, SandboxKind>());
	const snapshot = new URLSearchParams(search).get("snapshot") ?? "";
	const at = filesAtOf(search);
	const label = labels.get(snapshot);
	const kind = kinds.get(snapshot);
	const view: SnapshotsView =
		snapshot === ""
			? list
			: {
					name: "files",
					snapshotId: snapshot,
					...(label === undefined ? {} : { label }),
					...(kind === undefined ? {} : { kind }),
					...(at.path === undefined ? {} : { path: at.path }),
					...(at.file === undefined ? {} : { file: at.file }),
					back: list,
				};
	const page = list.name === "sandbox" && list.sandboxId !== undefined ? list.sandboxId : undefined;
	const hrefOf = (next: SnapshotsView): string => {
		const path = computePath("snapshots", base, page);
		if (next.name !== "files") return `${path}${searchWithoutFiles(search)}`;
		const place = {
			...(next.path === undefined ? {} : { path: next.path }),
			...(next.file === undefined ? {} : { file: next.file }),
		};
		return `${path}${filesSearch(search, place, next.snapshotId)}`;
	};
	return (
		<SnapshotsPage
			source={source.snapshots}
			sandboxes={source.sandboxes}
			account={account}
			view={view}
			onViewChange={(next) => {
				if (next.name === "files") {
					if (next.label !== undefined) labels.set(next.snapshotId, next.label);
					if (next.kind !== undefined) kinds.set(next.snapshotId, next.kind);
					navigate(hrefOf(next));
					return;
				}
				setList(next);
				if (snapshot !== "") navigate(hrefOf(next));
			}}
			viewHref={hrefOf}
			onStartFrom={({ id }) => navigate(`${computePath("sandboxes", base)}?new&from=${encodeURIComponent(id)}`)}
			{...timing}
		/>
	);
}

/** Settings' navigation around a settings page; any other page as it is. */
function SettingsFrameFor({
	shown,
	items,
	label,
	titled,
	narrow,
	children,
}: {
	shown: boolean;
	items: readonly SettingsNavItem[];
	label: string;
	titled: boolean;
	narrow: boolean;
	children: ReactNode;
}): ReactNode {
	return shown ? (
		<SettingsFrame items={items} label={label} titled={titled} narrow={narrow}>
			{children}
		</SettingsFrame>
	) : (
		children
	);
}

/**
 * The console while its first read is on its way: the page's own shape (a title, the filters, a few rows) in
 * placeholders, so the page that arrives lands where the eye already is. Announced once, as a status.
 */
function ConsoleLoading({ narrow, title }: { narrow: boolean; title: string | undefined }) {
	const rows = narrow ? 6 : 8;
	return (
		<div
			// The page's own spacing (computePage's gap, the header's height and rule), so nothing moves when it arrives.
			className={`flex flex-col gap-5 ${narrow ? "p-gutter-narrow" : "p-gutter"}`}
			role="status"
			aria-label="Opening the console"
		>
			<div className="flex min-h-(--kt-page-header-height) items-center justify-between gap-4 border-b border-border pb-3">
				{title === undefined ? (
					<span className={`${skeletonClass} h-(--kt-text-heading) w-32`} />
				) : (
					<p className="m-0 truncate text-heading font-strong leading-tight text-fg">{title}</p>
				)}
				<span className={`${skeletonClass} h-control-sm w-28 rounded-control`} />
			</div>
			<div className={`flex gap-3 ${narrow ? "flex-col" : "items-center justify-between"}`}>
				<span className={`${skeletonClass} h-(--kt-control-md) w-72 max-w-full rounded-control`} />
				<span className={`${skeletonClass} h-(--kt-control-md) ${narrow ? "w-full" : "w-80"} rounded-control`} />
			</div>
			{narrow ? (
				// The phone list as it loads: Select all over a card of three-line rows, the shape of what replaces it.
				<div className="flex flex-col gap-2">
					<div className="flex h-control-sm items-center gap-3">
						<span className={`${skeletonClass} size-3.5 flex-none`} />
						<span className={`${skeletonClass} h-(--kt-text-sm) w-20`} />
					</div>
					<div className="flex flex-col rounded-panel border border-border bg-raised">
						{Array.from({ length: rows }, (_, row) => (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder rows.
								key={row}
								className="flex items-start gap-3 border-b border-border px-3 py-3 last:border-b-0"
							>
								<span className={`${skeletonClass} mt-1 size-3.5 flex-none`} />
								<div className="flex min-w-0 flex-1 flex-col gap-2 py-0.5">
									<Skeleton width={`${40 + ((row * 17) % 30)}%`} />
									<Skeleton width={`${55 + ((row * 11) % 25)}%`} />
									{/* The stop time's line, which most loaded rows have. */}
									<Skeleton width={`${25 + ((row * 7) % 15)}%`} />
								</div>
								{/* The state, then its CPU under it, as a loaded row has them on the right. */}
								<div className="flex w-16 flex-none flex-col items-end gap-2 py-0.5">
									<Skeleton />
									<Skeleton width="75%" />
								</div>
							</div>
						))}
					</div>
				</div>
			) : (
				// Rows of placeholders in the table's card, until the sandboxes list arrives.
				<div className="flex flex-col rounded-panel border border-border bg-raised">
					{Array.from({ length: rows }, (_, row) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: identical placeholder rows.
							key={row}
							className="flex items-center gap-6 border-b border-border px-4 py-4 last:border-b-0"
						>
							<div className="min-w-0 flex-1">
								<Skeleton width={`${40 + ((row * 17) % 30)}%`} />
							</div>
							<div className="w-24">
								<Skeleton width="70%" />
							</div>
							<div className="w-40">
								<Skeleton width="80%" />
							</div>
							<div className="w-24">
								<Skeleton width="60%" />
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}

/** The console can't read what it needs: what happened, in a sentence, and the one thing to do about it. */
function ConsoleUnavailable({
	title,
	message,
	onRetry,
}: {
	title: string | undefined;
	message: string;
	onRetry: () => void;
}) {
	return (
		<PageStopped
			title={title}
			heading={title === undefined ? "Can't load the console" : `Can't load ${title.toLowerCase()}`}
			details={`${title ?? "Console"}: ${message}`}
			onRetry={onRetry}
		>
			{message} Check that the Kantel server is running and that this device is online.
		</PageStopped>
	);
}

/** In place of a page that can't be shown: what happened, why or what to do, and Try again. */
function PageStopped({
	title,
	heading,
	details,
	onRetry,
	children,
}: {
	title: string | undefined;
	heading: string;
	/** What to send whoever runs the server, with the time added. */
	details: string;
	onRetry: () => void;
	children: ReactNode;
}) {
	return (
		<div className="flex w-full flex-1 flex-col gap-6">
			{/* The page keeps its title, so the failure reads as this page's, not a blank takeover. */}
			{title === undefined ? null : (
				<p className="m-0 border-b border-border pb-4 text-heading font-strong leading-tight text-fg">{title}</p>
			)}
			{/* Centred in the open page, a little above the middle, as one composed stop; its heading at the size a whole-page
			    state uses (as first run's), a step under the page's title. */}
			<div className="flex flex-1 flex-col items-center justify-center gap-4 pt-8 pb-24 text-center" role="alert">
				<span className="grid size-14 place-items-center rounded-mark bg-status-error-soft text-status-error">
					<AlertIcon size="lg" />
				</span>
				<div className="flex max-w-card flex-col gap-2">
					<h1 className="m-0 text-xl font-strong leading-tight text-fg">{heading}</h1>
					<p className="m-0 text-md leading-normal text-muted">{children}</p>
				</div>
				{/* Try again, and what to send whoever runs the server: the page, the time and what went wrong. */}
				<div className="flex flex-wrap items-center justify-center gap-2">
					<Button variant="primary" size="md" onClick={onRetry}>
						Try again
					</Button>
					<CopyButton text={`${details} (${new Date().toISOString()})`} label="Copy details" size="md" />
				</div>
			</div>
		</div>
	);
}
