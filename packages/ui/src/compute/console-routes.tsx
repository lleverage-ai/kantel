// What each of the console's pages is given: one component per page chunk (page-chunks.ts), between the address and the
// page, and `PageFor`, which draws the one the console shows.

import type { ThemePreference } from "@kantel/contracts";
import { type ComponentType, type ReactNode, useCallback, useMemo } from "react";
import {
	type ComputeAccount,
	type ComputeSource,
	type ComputeViewer,
	EGRESS_TABS,
	type EgressTab,
	managesAccount,
	type SandboxView,
} from "./compute-model.ts";
import {
	type ComputePage,
	type ComputeRoute,
	computePath,
	egressTabPath,
	filesAtOf,
	filesSearch,
	listAddress,
	type Navigate,
	newFrom,
	sandboxPath,
	sandboxViewPath,
	screenSearch,
} from "./compute-paths.ts";
import type { ConsoleHosts } from "./console-access.ts";
import type { ConsoleAccounts } from "./console-account.ts";
import { egressFiltersOf, setEgressFilters } from "./egress-filters.ts";
import type { ChunkModules, ComputeChunkKey } from "./page-chunks.ts";
import type { GithubReturn } from "./runners.ts";
import { filtersOf, setFilters } from "./sandbox-filters.ts";

/** What the console knows, for a page's route to pass on what its page needs. */
export interface RouteProps {
	readonly route: ComputeRoute;
	readonly source: ComputeSource;
	/** The account the page is in. */
	readonly account: ComputeAccount;
	/** Every account the viewer has, and moving between them. */
	readonly accounts: ConsoleAccounts;
	readonly me: ComputeViewer;
	/** Who is signed in, for Profile. */
	readonly you: { readonly name: string | undefined; readonly email: string | undefined };
	readonly base: string;
	readonly search: string;
	readonly navigate: Navigate;
	/** A phone. */
	readonly narrow: boolean;
	/** A fixed time, for stories. */
	readonly timing: { readonly now?: number };
	readonly tabQuery?: string;
	/** The sandbox, environment or template the page is about has been read, or renamed. */
	readonly onName: (id: string, name: string) => void;
	readonly hosts: ConsoleHosts;
	/** The first run's chunk, while there's no host to use and this person may add one: it's in the list's place. */
	readonly firstRun: ChunkModules["first-run"] | undefined;
	readonly onCreate: () => void;
	readonly onJoin: () => void;
	readonly onThemeChoose?: (preference: ThemePreference) => void;
	readonly onSignOut?: () => void;
	readonly githubReturn?: GithubReturn;
	readonly onGithubReturnDone?: () => void;
}

/** A page's chunk, and what its route passes on. */
type PageRoute<K extends ComputeChunkKey> = (props: RouteProps & { readonly mod: ChunkModules[K] }) => ReactNode;

/** The address of a sandbox's view, the same from one render to the next, for the list's rows, which are drawn again only when something of theirs is. */
function useSandboxHref({ base, search, tabQuery }: Pick<RouteProps, "base" | "search" | "tabQuery">) {
	const screenQuery = screenSearch(search, tabQuery);
	return useCallback(
		(id: string, view: SandboxView = "overview") => sandboxViewPath(base, id, view, screenQuery),
		[base, screenQuery],
	);
}

/** Keeps a list's filters, as `set` leaves them, in the address of its page, in place of the one before. */
const refilter = (
	{ base, search, account, navigate }: RouteProps,
	page: ComputePage,
	set: (params: URLSearchParams) => void,
) => navigate(listAddress(computePath(page, base), search, account.id, set), { replace: true });

/** Whether the address opens a page's New (`?new`), or a host's Add (`?add`). */
const asks = (search: string, name: "new" | "add"): boolean => new URLSearchParams(search).has(name);

const SandboxRoute: PageRoute<"sandbox"> = (props) => {
	const { SandboxPage } = props.mod;
	const sandboxId = props.route.sandboxId ?? "";
	const sandboxHref = useSandboxHref(props);
	return (
		<SandboxPage
			source={props.source.sandboxes}
			snapshots={props.source.snapshots}
			egress={props.source.egress}
			hosting={props.source.hosting}
			sandboxId={sandboxId}
			accountId={props.account.id}
			openAccount={props.accounts.openAccount}
			view={props.route.sandboxView ?? "overview"}
			href={(view) => sandboxHref(sandboxId, view)}
			sandboxesHref={computePath("sandboxes", props.base)}
			sandboxHref={sandboxHref}
			newLikeHref={`${computePath("sandboxes", props.base)}?new&like=${encodeURIComponent(sandboxId)}`}
			newFromHref={(id) => `${computePath("sandboxes", props.base)}?new&from=${encodeURIComponent(id)}`}
			environmentHref={(id) => computePath("environments", props.base, id)}
			environments={(accountId) => props.source.environments.list(accountId)}
			{...(props.source.templates === undefined
				? {}
				: { templateHref: (id: string) => computePath("templates", props.base, id) })}
			navigate={props.navigate}
			onName={props.onName}
			narrow={props.narrow}
			{...(props.route.sandboxView === "files" ? { filesAt: filesAtOf(props.search) } : {})}
			filesHref={(at) => `${sandboxPath(props.base, sandboxId, "files")}${filesSearch(props.search, at)}`}
			{...props.timing}
		/>
	);
};

const SandboxesRoute: PageRoute<"sandboxes"> = (props) => {
	const { SandboxesPage } = props.mod;
	const { templates } = props.source;
	const template = new URLSearchParams(props.search).get("template");
	const sandboxHref = useSandboxHref(props);
	const filters = useMemo(() => filtersOf(props.search), [props.search]);
	const { hosts } = props;
	const addHostHref = `${computePath("hosts", props.base)}?add`;
	return (
		<SandboxesPage
			source={props.source.sandboxes}
			snapshots={props.source.snapshots}
			account={props.account}
			viewerId={props.me.id}
			hosting={props.source.hosting}
			sandboxHref={sandboxHref}
			filters={filters}
			onFilters={(next) => refilter(props, "sandboxes", (params) => setFilters(params, next))}
			navigate={props.navigate}
			environments={(accountId) => props.source.environments.list(accountId)}
			{...(templates === undefined
				? {}
				: {
						templates: (accountId: string) => templates.list(accountId),
						...(template === null ? {} : { template }),
					})}
			creating={asks(props.search, "new")}
			{...newFrom(props.search)}
			narrow={props.narrow}
			hosts={hosts.toUse}
			// None of the account's own, but there may be shared ones it can use.
			{...(hosts.toUse === "some" && hosts.count === 0 ? { ownHostHref: addHostHref } : {})}
			{...(hosts.toUse === "none" && (!hosts.own || managesAccount(props.account)) ? { addHostHref } : {})}
			{...(hosts.source !== undefined && props.firstRun !== undefined
				? {
						firstRun: (
							<props.firstRun.FirstRun
								source={hosts.source}
								cliLogin={props.source.sandboxes.cliLogin}
								onJoined={hosts.read.reload}
								{...props.timing}
							/>
						),
					}
				: {})}
			{...props.timing}
		/>
	);
};

const EnvironmentsRoute: PageRoute<"environments"> = (props) => {
	const { EnvironmentPage, EnvironmentsPage } = props.mod;
	return props.route.environmentId === undefined ? (
		<EnvironmentsPage
			source={props.source.environments}
			account={props.account}
			environmentHref={(id) => computePath("environments", props.base, id)}
			navigate={props.navigate}
			creating={asks(props.search, "new")}
			{...props.timing}
		/>
	) : (
		<EnvironmentPage
			source={props.source.environments}
			environmentId={props.route.environmentId}
			accountId={props.account.id}
			openAccount={props.accounts.openAccount}
			listHref={computePath("environments", props.base)}
			navigate={props.navigate}
			onName={props.onName}
			{...props.timing}
		/>
	);
};

const TemplatesRoute: PageRoute<"templates"> = (props) => {
	if (props.source.templates === undefined) return null;
	const { TemplatePage, TemplatesPage } = props.mod;
	return props.route.templateId === undefined ? (
		<TemplatesPage
			source={props.source.templates}
			account={props.account}
			templateHref={(id) => computePath("templates", props.base, id)}
			navigate={props.navigate}
			creating={asks(props.search, "new")}
			{...props.timing}
		/>
	) : (
		<TemplatePage
			source={props.source.templates}
			templateId={props.route.templateId}
			accountId={props.account.id}
			openAccount={props.accounts.openAccount}
			listHref={computePath("templates", props.base)}
			newSandboxHref={(id) => `${computePath("sandboxes", props.base)}?new&template=${encodeURIComponent(id)}`}
			navigate={props.navigate}
			onName={props.onName}
			{...props.timing}
		/>
	);
};

const EgressRoute: PageRoute<"egress"> = (props) => {
	const { AccountEgressPage } = props.mod;
	const asked = new URLSearchParams(props.search).get("tab");
	const tab = (EGRESS_TABS as readonly string[]).includes(asked ?? "") ? (asked as EgressTab) : "log";
	const tabHref = (each: EgressTab) => egressTabPath(each, props.search, props.base);
	return (
		<AccountEgressPage
			source={props.source}
			account={props.account}
			tab={tab}
			tabHref={tabHref}
			onTab={(each) => props.navigate(tabHref(each))}
			filters={egressFiltersOf(props.search)}
			onFilters={(next) => refilter(props, "egress", (params) => setEgressFilters(params, next))}
			environmentHref={(id) => computePath("environments", props.base, id)}
			sandboxHref={(id) => computePath("egress", props.base, id)}
			narrow={props.narrow}
			{...props.timing}
		/>
	);
};

const SandboxEgressRoute: PageRoute<"sandbox-egress"> = (props) => (
	<props.mod.EgressPage
		source={props.source.egress}
		sandboxId={props.route.sandboxId ?? ""}
		accountId={props.account.id}
		openAccount={props.accounts.openAccount}
		sandboxesHref={computePath("sandboxes", props.base)}
		environmentHref={(id) => computePath("environments", props.base, id)}
		navigate={props.navigate}
	/>
);

const OrganisationRoute: PageRoute<"organisation"> = (props) => {
	const { list = [], switchTo, reload } = props.accounts;
	return (
		<props.mod.OrganisationPage
			source={props.source.accounts}
			account={props.account}
			viewerId={props.me.id}
			accounts={list}
			narrow={props.narrow}
			onSwitch={switchTo}
			// The switcher reads the accounts again.
			onRenamed={reload}
			onCreate={props.onCreate}
			onJoin={props.onJoin}
			onLeft={() => {
				const personal = list.find((each) => each.kind === "personal");
				if (personal !== undefined) switchTo(personal);
				reload();
			}}
			{...props.timing}
		/>
	);
};

const ProfileRoute: PageRoute<"profile"> = ({
	mod,
	source,
	me,
	accounts: { list = [], reload },
	narrow,
	you,
	onThemeChoose,
	onSignOut,
}) => {
	const { ProfilePage } = mod;
	const { deleteAccount, setSnapshotCopies: setCopies } = source.accounts;
	// The personal account's own settings are on Profile, as an organisation's are on General.
	const personal = list.find((each) => each.kind === "personal");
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
						reload();
						return changed.snapshotCopies;
					},
				};
	return (
		<ProfilePage
			name={you.name ?? me.name}
			narrow={narrow}
			accounts={list}
			{...(snapshotCopies === undefined ? {} : { snapshotCopies })}
			{...(source.personalTokens === undefined ? {} : { tokens: source.personalTokens })}
			{...(you.email === undefined ? {} : { email: you.email })}
			{...(onThemeChoose === undefined ? {} : { onThemeChoose })}
			{...(deleteAccount === undefined
				? {}
				: {
						onDeleteAccount: async () => {
							await deleteAccount();
							// Their sign-in has gone with them: signing out takes them back to the start.
							onSignOut?.();
						},
					})}
		/>
	);
};

const RunnersRoute: PageRoute<"runners"> = (props) =>
	props.source.runners === undefined ? null : (
		<props.mod.RunnersPage
			source={props.source.runners}
			account={props.account}
			sandboxHref={(id) => sandboxPath(props.base, id)}
			templatesHref={computePath("templates", props.base)}
			narrow={props.narrow}
			{...(props.githubReturn === undefined ? {} : { back: props.githubReturn })}
			onBackDone={(accountId) => {
				props.onGithubReturnDone?.();
				// Begun in another account, which another tab had moved this one's choice off: back to it.
				const begun = props.accounts.list?.find((each) => each.id === accountId);
				if (begun !== undefined && begun.id !== props.accounts.account?.id) props.accounts.switchTo(begun);
			}}
			{...props.timing}
		/>
	);

const HostsRoute: PageRoute<"hosts"> = (props) =>
	props.hosts.source === undefined ? null : (
		<props.mod.HostsPage
			source={props.hosts.source}
			read={props.hosts.read}
			hosting={props.source.hosting}
			{...(props.hosts.own ? { owner: props.account } : {})}
			adding={asks(props.search, "add")}
			narrow={props.narrow}
			{...props.timing}
		/>
	);

const DeviceRoute: PageRoute<"device"> = (props) => {
	if (props.source.devices === undefined) return null;
	const code = new URLSearchParams(props.search).get("code") ?? undefined;
	return (
		<props.mod.DeviceLoginPage
			source={props.source.devices}
			account={props.account}
			{...(code === undefined ? {} : { code })}
			{...props.timing}
		/>
	);
};

/** A page that needs no more of the console than this. Nothing where its source is absent. */
const accountPage = <S,>(
	Page: ComponentType<{ source: S; account: ComputeAccount; narrow?: boolean; now?: number }>,
	source: S | undefined,
	{ account, narrow, timing }: RouteProps,
): ReactNode => (source === undefined ? null : <Page source={source} account={account} narrow={narrow} {...timing} />);

/** Each page's route, by its chunk. The first run is Sandboxes', not a page. */
const ROUTES: { readonly [K in Exclude<ComputeChunkKey, "first-run" | "account-dialogs">]: PageRoute<K> } = {
	sandboxes: SandboxesRoute,
	sandbox: SandboxRoute,
	snapshots: (props) => (
		<props.mod.SnapshotsRoute
			source={props.source}
			account={props.account}
			sandboxId={props.route.sandboxId}
			snapshot={new URLSearchParams(props.search).get("snapshot") ?? ""}
			at={filesAtOf(props.search)}
			href={(id, at, snapshot) =>
				`${computePath("snapshots", props.base, id)}${filesSearch(props.search, at, snapshot)}`
			}
			sandboxHref={(id) => sandboxPath(props.base, id)}
			newFromHref={(id) => `${computePath("sandboxes", props.base)}?new&from=${encodeURIComponent(id)}`}
			navigate={props.navigate}
			timing={props.timing}
		/>
	),
	environments: EnvironmentsRoute,
	templates: TemplatesRoute,
	egress: EgressRoute,
	"sandbox-egress": SandboxEgressRoute,
	keys: (props) => accountPage(props.mod.ComputeApiKeysPage, props.source.keys, props),
	webhooks: (props) => accountPage(props.mod.WebhooksPage, props.source.webhooks, props),
	telemetry: (props) => accountPage(props.mod.TelemetryPage, props.source.telemetry, props),
	organisation: OrganisationRoute,
	profile: ProfileRoute,
	billing: (props) => accountPage(props.mod.BillingPage, props.source.billing, props),
	mounts: (props) => accountPage(props.mod.MountsPage, props.source.mounts, props),
	disks: (props) => accountPage(props.mod.StickyDisksPage, props.source.stickyDisks, props),
	runners: RunnersRoute,
	hosts: HostsRoute,
	install: ({ mod, hosts, narrow }) =>
		hosts.source?.publicUrl === undefined || hosts.own ? null : (
			<mod.InstallPage source={hosts.source.publicUrl} narrow={narrow} />
		),
	images: (props) => accountPage(props.mod.ImagesPage, props.source.images, props),
	device: DeviceRoute,
};

/** The page `chunk` is, given what it needs of `props`. */
export function PageFor({
	chunk: { key, mod },
	...props
}: { chunk: { readonly key: ComputeChunkKey; readonly mod: ChunkModules[ComputeChunkKey] } } & RouteProps): ReactNode {
	// A chunk is only ever kept beside its own key.
	const Route = ROUTES[key as keyof typeof ROUTES] as ComponentType<RouteProps & { mod: typeof mod }>;
	return <Route mod={mod} {...props} />;
}
