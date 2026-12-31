import type { ThemePreference } from "@kantel/contracts";
import { Skeleton } from "../primitives/spinner.tsx";
import { TabBar, type TabBarItem } from "../primitives/tab-bar.tsx";
import { type ComputeSource, isScreen, managesAccount, messageOf } from "./compute-model.ts";
import { computePath, type Navigate, parseComputePath, subjectOf } from "./compute-paths.ts";
import { consoleAccess, openPage, useConsoleHosts } from "./console-access.ts";
import { useAccountDialog, useConsoleAccounts } from "./console-account.ts";
import { useConsoleLinks } from "./console-links.ts";
import { areaOf, ConsoleSidebar, ConsoleSwitcher, ConsoleTopBar, consolePages, PageFrame } from "./console-nav.tsx";
import { PageFor } from "./console-routes.tsx";
import { ConsoleLoading, ConsoleUnavailable, PageBoundary, PageNotFound } from "./console-states.tsx";
import { MissedChanges, useMissedFor } from "./missed-changes.tsx";
import { OutOfDate } from "./out-of-date.tsx";
import { usePageFocus, usePageTitle } from "./page-announcement.ts";
import type { GithubReturn } from "./runners.ts";
import { useChunk, usePreloadMainPages, useShownPage } from "./shown-page.ts";

// The compute console: the shell around the compute plane's pages. On a wide screen, a sidebar with the account
// switcher, the account's five pages (Sandboxes, Snapshots, Environments, Egress, Settings), Admin for a super-admin
// and your menu at its foot; on a phone, a top bar with the switcher and your initials, and the five pages in a tab bar
// along the bottom. Admin is its own area, outside the accounts: a super-admin's Hosts, Install and Images, with its own
// sidebar and a way back. It routes on the path under `base` (the root of the console app, `""`) and leaves where the
// data comes from to its `source`: the sample data in fixtures.ts, or the API. While there is no host a sandbox could go
// on, who may add one is shown the first run: Sandboxes leads with adding it, right there.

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
	readonly navigate: Navigate;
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

/** The compute console: the sidebar with the account switcher and its pages, and the page the path names. */
export function ComputeConsole(props: ComputeConsoleProps) {
	const { source, sourceError, pathname, search = "", navigate, base = "/compute", narrow = false } = props;
	const { now, sample = false, initialAccountId, onSignOut, signedInAs, onThemeChoose, joinCode } = props;

	const accounts = useConsoleAccounts({ source, pathname, search, base, navigate, initialAccountId });
	const { me, account } = accounts;
	const { dialog, dialogs, close, onCreate, onJoin } = useAccountDialog(joinCode);
	const links = useConsoleLinks(base, navigate);
	useMissedFor(source);

	const found = parseComputePath(pathname, base);
	const route = found ?? { page: "sandboxes" as const };
	const hosts = useConsoleHosts(source, me, account, route.page === "hosts");
	const access = consoleAccess(source, me, account, hosts.source);
	const page = openPage(route.page, source, me, account, access);

	const chunk = useShownPage({ page, route, search, at: `${account?.id}${pathname}${search}`, account });
	const { shown } = chunk;
	const ready = source !== undefined && account !== undefined && me !== undefined && chunk.ready;
	usePreloadMainPages(ready, chunk.key, access);

	const adds = hosts.toUse === "none" && account !== undefined && (!hosts.own || managesAccount(account));
	const firstRun = useChunk(chunk.key === "sandboxes" && adds ? "first-run" : undefined).mod;

	const shownRoute = found && (shown === undefined ? { ...route, page } : { ...shown.route, page: shown.page });
	const { title, onName } = usePageTitle(shownRoute);
	const { mainRef, focusPage } = usePageFocus(shownRoute);

	const failed =
		sourceError !== undefined ? { error: new Error(sourceError.message), retry: sourceError.onRetry } : accounts.failed;
	// The console couldn't be read, or the page's chunk couldn't be loaded.
	const unavailable =
		failed === undefined && chunk.error === undefined
			? undefined
			: {
					message: messageOf(failed !== undefined ? failed.error : chunk.error, "Try again in a moment."),
					onRetry: () => {
						failed?.retry();
						if (chunk.error !== undefined) chunk.retry();
					},
				};

	const you = { name: signedInAs?.name ?? me?.name, email: signedInAs?.email ?? me?.email };
	const shownPage =
		source === undefined || me === undefined || shown?.account === undefined ? undefined : (
			<PageFrame shown={shown.page} page={page} access={access} account={account} base={base} narrow={narrow}>
				<PageBoundary at={shown.at} title={title} onRetry={focusPage}>
					<PageFor
						// A new account or page starts afresh: nothing of the last one's dialogs or filters carries over.
						key={`${shown.account.id}/${shown.page}/${subjectOf(shown.route) ?? ""}`}
						{...props}
						chunk={shown}
						route={shown.route}
						search={shown.search}
						source={source}
						account={shown.account}
						accounts={accounts}
						me={me}
						you={you}
						base={base}
						narrow={narrow}
						timing={now === undefined ? {} : { now }}
						hosts={hosts}
						firstRun={firstRun}
						onName={onName}
						onCreate={onCreate}
						onJoin={onJoin}
					/>
				</PageBoundary>
			</PageFrame>
		);

	// A sandbox's desktop or browser is a page of its own, the whole window, without the console around it: the sandbox's
	// page opens it in a new tab, and its address is one to share.
	if (page === "sandboxes" && isScreen(route.sandboxView)) {
		return (
			<div className="kt-screen-page h-dvh min-h-0 min-w-0 bg-canvas text-fg" {...links}>
				{unavailable !== undefined ? (
					<div className="grid h-full place-items-center p-gutter">
						<ConsoleUnavailable title={undefined} {...unavailable} />
					</div>
				) : (
					(shownPage ?? (
						<div className="p-gutter">
							<Skeleton lines={3} />
						</div>
					))
				)}
			</div>
		);
	}

	const area = areaOf(page, access);
	const pages = consolePages(page, found, { access, base, narrow });
	const placeIn = (items: readonly TabBarItem[]) =>
		area === "settings" ? "Settings" : items.find((each) => each.selected)?.label;
	const nav = {
		page,
		access,
		base,
		switcher: <ConsoleSwitcher accounts={accounts} failed={failed !== undefined} onCreate={onCreate} onJoin={onJoin} />,
		menu: {
			...you,
			unavailable: failed !== undefined,
			onProfile: () => navigate(computePath("profile", base)),
			onSignOut,
			onThemeChoose,
		},
	};
	return (
		<div className={`${SHELL} ${narrow ? SHELL_NARROW : SHELL_WIDE}`} {...links}>
			{narrow ? (
				<ConsoleTopBar {...nav} onAdmin={navigate} />
			) : (
				<ConsoleSidebar {...nav} pages={pages.sidebar} hostCount={hosts.count} />
			)}
			<main
				ref={mainRef}
				tabIndex={-1}
				aria-label={title}
				className={narrow ? MAIN : `${MAIN} ${MAIN_WIDE}`}
				aria-busy={(!chunk.ready && shown !== undefined) || undefined}
			>
				{sample && source !== undefined && unavailable === undefined ? (
					<p
						className={`kt-sample-banner m-0 border-b border-border bg-accent-soft py-1.5 text-sm text-accent-text ${narrow ? "px-gutter-narrow" : "px-gutter"}`}
					>
						{source.hosting === "hosted" ? "Hosted demo on sample data." : "Sample data."} Nothing here is real.
					</p>
				) : null}
				{unavailable === undefined ? <OutOfDate narrow={narrow} /> : null}
				<MissedChanges className={narrow ? "px-gutter-narrow pt-gutter-narrow" : "px-gutter pt-gutter"} />
				{found === undefined ? (
					<PageNotFound base={base} />
				) : unavailable !== undefined ? (
					<div className={`flex min-h-full flex-col ${narrow ? "p-gutter-narrow" : "p-gutter"}`}>
						<ConsoleUnavailable title={placeIn(pages.tabs)} {...unavailable} />
					</div>
				) : shownPage === undefined ? (
					<ConsoleLoading narrow={narrow} title={placeIn(pages.sidebar)} />
				) : (
					// A list page's table may fill the room under its header (TableFrame's `fill`); a phone scrolls the page.
					<div className={`flex flex-col ${narrow ? "p-gutter-narrow" : "kt-fill p-gutter"}`}>{shownPage}</div>
				)}
			</main>
			{narrow && area !== "admin" ? <TabBar label="Pages" items={pages.tabs} /> : null}
			{dialogs === undefined ? null : (
				<dialogs.AccountDialogs
					source={source}
					accounts={accounts}
					dialog={dialog}
					close={close}
					joinCode={joinCode}
					onJoinCodeDone={props.onJoinCodeDone}
					onSignOut={onSignOut}
				/>
			)}
		</div>
	);
}
