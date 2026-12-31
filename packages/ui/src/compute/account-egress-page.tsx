// The Egress page (compute console): an account's egress in one place. What sandboxes may reach sits at the top as one
// control; under it, three views. Log: every sandbox's requests through its host's proxy, with what was denied and
// swapped, a denial opening to say why and offer its fixes. Rules: the account's, its environments' and its
// sandboxes' allow and deny rules in one table with what each applies to, and the protected variables with where each
// is swapped in. Settings: the upstream proxy and the log, and at its foot turning the proxy off. HTTPS inspection has
// no setting: the proxy looks inside the HTTPS of the hosts protected variables and method or path rules name, which
// they need. Credentials go on requests as protected variables, bound to hosts; the proxy adds no headers of its own.
//
// Each part shows as soon as it is read, and can be changed from then on; coming back, from what the last visit read.

import { type ReactNode, useEffect, useMemo, useReducer, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { useNow } from "../primitives/clock.ts";
import { SegmentedControl, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { FormActions, FormField, FormLayout, FormSection, PageHeader } from "../primitives/form-layout.tsx";
import { PlusIcon } from "../primitives/icons.tsx";
import { keepRead, lastRead, useLoad } from "../primitives/load.ts";
import { type PageTab, PageTabs } from "../primitives/page-tabs.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { Badge } from "../primitives/status.tsx";
import { Notice } from "../primitives/surface.tsx";
import { Switch } from "../primitives/switch.tsx";
import {
	type ComputeAccount,
	EGRESS_TABS,
	type EgressPolicy,
	type EgressSource,
	type EgressTab,
	type ProxySettings,
	type ProxySettingsChange,
	type Sandbox,
} from "./compute-model.ts";
import { BUSY_TEXT, type ChangeResult, EgressEditor, type EgressSettingsSources } from "./egress-editor.ts";
import { ALL_EGRESS, type EgressLogFilters } from "./egress-filters.ts";
import { EgressLog } from "./egress-log.tsx";
import {
	type EgressOverview,
	type EgressRule,
	type LoggedEntry,
	type ProtectedVariableRow,
	protectedVariablesOf,
	type RuleScope,
	rulesOf,
} from "./egress-overview.ts";
import { AddRuleDialog, EgressRulesTable, type NewRule, ProtectedVariablesTable } from "./egress-rules-table.tsx";
import { computePage, messageOf } from "./parts.tsx";
import { useEgressLog } from "./use-egress-log.ts";

export { EGRESS_TABS, type EgressTab };

/**
 * The `auth` that removes an upstream proxy's credentials and keeps its URL. `ProxySettingsChange` has no other way
 * to say it: an absent `auth` keeps the credentials, and `upstream: null` drops the proxy altogether.
 */
export const REMOVE_UPSTREAM_AUTH = "";

const POLICIES: readonly { value: EgressPolicy; label: string }[] = [
	{ value: "open", label: "Anything" },
	{ value: "allowlist", label: "Allowed hosts" },
	{ value: "closed", label: "Nothing" },
];

/** What turning the proxy off loses, said where it is turned off and while it is off. */
const OFF_TEXT =
	"The policy, the rules here and the upstream proxy stop applying. An environment's or a sandbox's own rules still do.";

export interface AccountEgressPageProps {
	readonly source: EgressSettingsSources;
	readonly account: ComputeAccount;
	/** The view shown first, from the address. */
	readonly tab?: EgressTab;
	/** A view's address, for its tab's link. */
	readonly tabHref?: (tab: EgressTab) => string;
	/** Told when the person shows another view, to put it in the address. */
	readonly onTab?: (tab: EgressTab) => void;
	/** The log's filters, where the app keeps them (the address), and how it's told of a change. */
	readonly filters?: EgressLogFilters;
	readonly onFilters?: (filters: EgressLogFilters) => void;
	/** An environment's page, where its rules and protected variables are edited. */
	readonly environmentHref?: (environmentId: string) => string;
	/** A sandbox's egress, from a rule that is its own. */
	readonly sandboxHref?: (sandboxId: string) => string;
	/** A phone: the log and the rules as two-line rows. */
	readonly narrow?: boolean;
	/** A fixed time, for stories. */
	readonly now?: number;
}

type Dialogs =
	| { readonly kind: "add"; readonly initial?: Partial<Pick<NewRule, "action" | "host" | "scope">> }
	| { readonly kind: "first" }
	| { readonly kind: "closed" }
	| { readonly kind: "off" };

export function AccountEgressPage({
	source,
	account,
	tab: initialTab = "log",
	tabHref = (tab) => `?tab=${tab}`,
	onTab,
	filters,
	onFilters,
	environmentHref,
	sandboxHref,
	narrow = false,
	now: fixedNow,
}: AccountEgressPageProps) {
	const lastKey = `egress ${account.id}`;
	const [, changed] = useReducer((count: number) => count + 1, 0);
	const [busy, setBusy] = useState<string>();
	// Every read and change goes through one editor, which has what the page shows; changes one at a time.
	const editor = useMemo(
		() =>
			new EgressEditor({
				source,
				accountId: account.id,
				initial: lastRead<EgressOverview>(source, lastKey),
				publish: changed,
				onBusy: setBusy,
			}),
		[source, account.id, lastKey],
	);
	const { state, reload, pending } = useLoad(() => editor.read(), [editor]);
	const overview = editor.current;
	const [tab, setTab] = useState<EgressTab>(initialTab);
	// The address's tab wins when it changes, as with Back.
	useEffect(() => setTab(initialTab), [initialTab]);
	const [dialog, setDialog] = useState<Dialogs>();
	const [notice, setNotice] = useState<{ level: "info" | "warning" | "error"; text: string }>();
	// Counts the settings saves, so each one empties the form's draft: replacing credentials changes nothing else.
	const [settingsSaves, setSettingsSaves] = useState(0);
	const [follow, setFollow] = useState(false);
	const [ownFilters, setOwnFilters] = useState(ALL_EGRESS);
	useEffect(() => keepRead(source, lastKey, overview), [source, lastKey, overview]);

	const header = (
		<PageHeader
			title="Egress"
			actions={
				// On every tab and at every width: a rule is what the log most often asks for.
				overview.proxy === undefined ? undefined : (
					<Button
						variant="primary"
						icon={<PlusIcon size="sm" />}
						disabled={busy !== undefined}
						onClick={() => setDialog({ kind: "add" })}
					>
						Add rule
					</Button>
				)
			}
		/>
	);

	const { proxy, environments, sandboxes } = overview;
	const unreadable =
		state.status === "error" ? (
			<Notice
				level="error"
				action={
					<Button size="sm" onClick={reload}>
						Try again
					</Button>
				}
			>
				{messageOf(state.error, "Kantel couldn't read the account's egress.")}
			</Notice>
		) : null;
	if (proxy === undefined && unreadable !== null) {
		return (
			<div className={computePage}>
				{header}
				{unreadable}
			</div>
		);
	}

	const rules = rulesOf(overview);
	const variables = protectedVariablesOf(overview);
	const allRead = environments !== undefined && sandboxes !== undefined;

	/** Says how a change went: saved, or not run as another was. */
	const report = (result: ChangeResult, done?: string): boolean => {
		if (result.status === "busy") setNotice({ level: "warning", text: BUSY_TEXT });
		else if (done !== undefined) setNotice({ level: "info", text: done });
		return result.status !== "busy";
	};

	/** Runs one of the editor's changes from the page, saying on the page what went wrong. */
	const change = async (run: () => Promise<ChangeResult>, done?: string): Promise<boolean> => {
		setNotice(undefined);
		try {
			return report(await run(), done);
		} catch (caught) {
			setNotice({ level: "error", text: messageOf(caught, "Kantel couldn't save the change. Try again.") });
			return false;
		}
	};

	const updateProxy = (what: string, update: ProxySettingsChange, done?: string) =>
		change(() => editor.updateProxy(what, update), done);

	const choosePolicy = (policy: EgressPolicy) => {
		if (proxy === undefined || policy === proxy.policy || busy !== undefined) return;
		if (policy === "closed") {
			setDialog({ kind: "closed" });
			return;
		}
		// With no host allowed for every sandbox, Kantel's API reads Allowed hosts back as Nothing: ask for the first.
		if (policy === "allowlist" && proxy.allow.length === 0) {
			setDialog({ kind: "first" });
			return;
		}
		void change(() => editor.choosePolicy(policy));
	};

	const removeRule = (rule: EgressRule) => void change(() => editor.removeRule(rule));

	/** A dialog's change: what went wrong stays in the dialog, which stays open. */
	const fromDialog = async (run: () => Promise<ChangeResult>): Promise<void> => {
		const result = await run();
		if (result.status === "busy") throw new Error(BUSY_TEXT);
		report(result);
		setDialog(undefined);
	};

	const addRule = async (rule: NewRule): Promise<void> => {
		await fromDialog(() => editor.addRule(rule));
		setTab("rules");
		onTab?.("rules");
	};

	const scopes: RuleScope[] = [
		{ kind: "account" },
		...(environments ?? []).map((env) => ({ kind: "environment" as const, id: env.id, name: env.name })),
		...(sandboxes ?? []).map((box) => ({ kind: "sandbox" as const, id: box.id, name: box.name })),
	];

	const allowFrom = (entry: LoggedEntry) =>
		setDialog({
			kind: "add",
			initial: {
				action: "allow",
				host: entry.host,
				// The narrowest place: the sandbox that asked.
				scope: { kind: "sandbox", id: entry.sandboxId, name: entry.sandboxName },
			},
		});

	const show = (next: EgressTab) => {
		setTab(next);
		onTab?.(next);
	};
	const tabs: PageTab[] = [
		{ id: "log", label: "Log" },
		{ id: "rules", label: "Rules", ...(allRead ? { count: rules.length } : {}) },
		{ id: "settings", label: "Settings" },
	].map((each) => ({ ...each, href: tabHref(each.id as EgressTab), selected: each.id === tab }));

	const scopeHref = (scope: RuleScope): string | undefined =>
		scope.kind === "environment"
			? environmentHref?.(scope.id)
			: scope.kind === "sandbox"
				? sandboxHref?.(scope.id)
				: undefined;

	return (
		<div className={computePage}>
			{header}
			{/* The policy is set on Rules, beside the rules it governs; elsewhere it's one line, so the log leads its tab. */}
			{tab === "rules" ? null : proxy === undefined ? (
				<Skeleton lines={2} />
			) : (
				<PolicySummary policy={proxy.policy} onChange={() => show("rules")} />
			)}
			{unreadable}
			{proxy === undefined || proxy.enabled ? null : (
				<Notice
					level="warning"
					action={
						<Button
							size="sm"
							busy={busy === "enabled"}
							disabled={busy !== undefined}
							onClick={() => void updateProxy("enabled", { enabled: true }, "The proxy is on.")}
						>
							Turn on
						</Button>
					}
				>
					The proxy is off. {OFF_TEXT}
				</Notice>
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
			{/* The log fills the room under the tabs (`kt-fill`, base.css), so the tabs and filters stay in view. */}
			<div className="kt-fill flex min-w-0 flex-col gap-4">
				<PageTabs label="Egress" tabs={tabs} onSelect={(id) => show(id as EgressTab)} />
				{tab === "log" ? (
					<AccountLog
						key={account.id}
						source={source.egress}
						accountId={account.id}
						sandboxes={sandboxes}
						variables={variables}
						filters={filters ?? ownFilters}
						onFilters={onFilters ?? setOwnFilters}
						follow={follow}
						onFollow={setFollow}
						now={fixedNow}
						narrow={narrow}
						environmentHref={environmentHref}
						// What it's allowed for is that sandbox: once the list of them is here.
						onAllow={proxy === undefined || sandboxes === undefined ? undefined : allowFrom}
					/>
				) : proxy === undefined ? (
					<Skeleton lines={6} />
				) : tab === "rules" ? (
					<div className="flex min-w-0 flex-col gap-6">
						<PolicyControl policy={proxy.policy} busy={busy === "policy"} narrow={narrow} onChange={choosePolicy} />
						<EgressRulesTable
							rules={rules}
							narrow={narrow}
							scopeHref={scopeHref}
							onRemove={removeRule}
							{...(busy === undefined ? {} : { busy })}
						/>
						{allRead || unreadable !== null ? null : <Skeleton lines={2} />}
						<section className="flex min-w-0 flex-col gap-2" aria-labelledby="egress-protected-title">
							<div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
								<h2 id="egress-protected-title" className="m-0 text-sm font-strong leading-tight text-fg">
									Protected variables
								</h2>
								{narrow ? null : (
									<p className="m-0 text-sm text-muted">
										Sandboxes hold a placeholder. Kantel swaps in the value only for these hosts.
									</p>
								)}
							</div>
							<ProtectedVariablesTable
								variables={variables}
								narrow={narrow}
								{...(environmentHref === undefined ? {} : { environmentHref })}
							/>
						</section>
					</div>
				) : (
					<SettingsView
						key={`${settingsKey(proxy)}|${settingsSaves}`}
						proxy={proxy}
						busy={busy ?? (pending && !editor.proxyRead ? "read" : undefined)}
						onSave={async (update) => {
							const ok = await updateProxy("settings", update, "Saved. Every host has it within a few seconds.");
							if (ok) setSettingsSaves((count) => count + 1);
							return ok;
						}}
						onTurnOff={() => setDialog({ kind: "off" })}
						onTurnOn={() => void updateProxy("enabled", { enabled: true }, "The proxy is on.")}
					/>
				)}
			</div>

			{dialog?.kind === "add" ? (
				<AddRuleDialog
					scopes={scopes}
					closed={proxy?.policy === "closed"}
					{...(dialog.initial === undefined ? {} : { initial: dialog.initial })}
					onClose={() => setDialog(undefined)}
					onAdd={addRule}
				/>
			) : null}
			{dialog?.kind === "first" ? (
				<AddRuleDialog
					scopes={scopes}
					firstHost
					onClose={() => setDialog(undefined)}
					onAdd={(rule) => fromDialog(() => editor.choosePolicy("allowlist", rule.host))}
				/>
			) : null}
			{dialog?.kind === "closed" ? (
				<ConfirmDialog
					title="Allow nothing?"
					confirm="Allow nothing"
					busy={busy === "policy"}
					onClose={() => setDialog(undefined)}
					onConfirm={async () => {
						const ok = await updateProxy("policy", { policy: "closed" });
						if (ok) setDialog(undefined);
					}}
				>
					<p className="m-0">
						Sandboxes may reach no host but those an environment's or a sandbox's own rule allows. Running sandboxes
						lose the rest within a few seconds.
					</p>
					{proxy === undefined || proxy.allow.length === 0 ? null : (
						<p className="m-0">
							The {proxy.allow.length === 1 ? "rule" : `${proxy.allow.length} rules`} allowing hosts for every sandbox{" "}
							{proxy.allow.length === 1 ? "is" : "are"} removed.
						</p>
					)}
				</ConfirmDialog>
			) : null}
			{dialog?.kind === "off" ? (
				<ConfirmDialog
					title="Turn off the proxy?"
					confirm="Turn off"
					busy={busy === "enabled"}
					onClose={() => setDialog(undefined)}
					onConfirm={async () => {
						// The warning over the page says so: no notice of its own.
						const ok = await updateProxy("enabled", { enabled: false });
						if (ok) setDialog(undefined);
					}}
				>
					<p className="m-0">{OFF_TEXT}</p>
				</ConfirmDialog>
			) : null}
		</div>
	);
}

/** The Log tab: read when it is shown, and again each time someone comes back to it. */
function AccountLog({
	source,
	accountId,
	sandboxes,
	variables,
	filters,
	onFilters,
	follow,
	onFollow,
	now: fixedNow,
	narrow,
	environmentHref,
	onAllow,
}: {
	source: Pick<EgressSource, "log">;
	accountId: string;
	sandboxes: readonly Sandbox[] | undefined;
	variables: readonly ProtectedVariableRow[];
	filters: EgressLogFilters;
	onFilters: (filters: EgressLogFilters) => void;
	follow: boolean;
	onFollow: (follow: boolean) => void;
	now: number | undefined;
	narrow: boolean;
	environmentHref: ((environmentId: string) => string) | undefined;
	onAllow: ((entry: LoggedEntry) => void) | undefined;
}) {
	const log = useEgressLog(source, accountId, filters, follow);
	// How long ago each was moves on while they come in.
	useNow(10_000, follow && fixedNow === undefined);
	const { entries } = log;
	const logged = useMemo(() => {
		const has = new Map(sandboxes?.map((box) => [box.id, box.environments ?? []]));
		return entries?.map((entry): LoggedEntry => ({ ...entry, environments: has.get(entry.sandboxId) ?? [] }));
	}, [entries, sandboxes]);
	if (log.error !== undefined) {
		return (
			<Notice
				level="error"
				action={
					<Button size="sm" onClick={log.reload}>
						Try again
					</Button>
				}
			>
				{messageOf(log.error, "Kantel couldn't read the log.")}
			</Notice>
		);
	}
	return (
		<div className="kt-fill flex min-w-0 flex-col gap-3" aria-busy={log.pending || undefined}>
			{log.unread.length === 0 ? null : (
				<Notice
					level="warning"
					action={
						<Button size="sm" disabled={log.pending} onClick={log.reload}>
							Try again
						</Button>
					}
				>
					Kantel couldn't read the log of {log.unread.join(", ")}.
				</Notice>
			)}
			<EgressLog
				entries={logged ?? []}
				part={!log.whole}
				reading={log.reading}
				failed={log.failed}
				pending={log.pending}
				{...(log.more === undefined ? {} : { more: log.more })}
				{...(log.followed ? { follow, onFollow } : {})}
				{...(sandboxes === undefined ? {} : { sandboxes })}
				variables={variables}
				now={fixedNow ?? Date.now()}
				narrow={narrow}
				filters={filters}
				onFilters={onFilters}
				emptyText={
					sandboxes?.length === 0
						? "No sandboxes yet: their requests will show here."
						: "Nothing has left a sandbox yet."
				}
				{...(onAllow === undefined ? {} : { onAllow })}
				{...(environmentHref === undefined ? {} : { environmentHref })}
			/>
		</div>
	);
}

/** The settings form starts again from what was saved. Not on `enabled`: turning the proxy on or off keeps the draft. */
export const settingsKey = (proxy: ProxySettings): string =>
	`${proxy.upstream?.url ?? ""}|${proxy.upstream?.authSet === true}|${proxy.logRequests ?? ""}`;

/** The policy in a sentence, with the way to change it: on the tabs where the policy itself isn't set. */
function PolicySummary({ policy, onChange }: { policy: EgressPolicy; onChange: () => void }) {
	const label = POLICIES.find((each) => each.value === policy)?.label ?? policy;
	return (
		<p className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted">
			<span>
				Sandboxes may reach <span className="font-medium text-fg">{label.toLowerCase()}</span>.
			</span>
			<Button size="sm" onClick={onChange}>
				Change
			</Button>
			<span className="basis-full">Deny wins. The cloud metadata address is always blocked.</span>
		</p>
	);
}

/** "Sandboxes may reach": the policy, applied the moment it is chosen. */
function PolicyControl({
	policy,
	busy,
	narrow,
	onChange,
}: {
	policy: EgressPolicy;
	busy: boolean;
	narrow: boolean;
	onChange: (policy: EgressPolicy) => void;
}) {
	return (
		<div
			className={
				narrow ? "flex min-w-0 flex-col items-start gap-2" : "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2"
			}
			aria-busy={busy || undefined}
		>
			<span className="text-sm font-medium text-fg" aria-hidden="true">
				Sandboxes may reach
			</span>
			<SegmentedControl label="Sandboxes may reach" options={POLICIES} value={policy} onChange={onChange} />
			<span className="text-sm text-muted">Deny wins. The cloud metadata address is always blocked.</span>
		</div>
	);
}

/** An upstream proxy's URL: http or https. */
function upstreamProblem(url: string): string | undefined {
	if (url === "") return undefined;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return "Write the whole URL, such as https://gateway.example.com:8443.";
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "Use an http or https URL.";
	return undefined;
}

/**
 * Settings: the upstream proxy and the log, one Save for both; turning the proxy off or on at the foot. While a save
 * runs the draft can't change: the page starts the form again from what was saved, which would drop anything typed
 * meanwhile.
 */
export function SettingsView({
	proxy,
	busy,
	onSave,
	onTurnOff,
	onTurnOn,
}: {
	proxy: ProxySettings;
	busy: string | undefined;
	onSave: (change: ProxySettingsChange) => Promise<boolean>;
	onTurnOff: () => void;
	onTurnOn: () => void;
}) {
	const [url, setUrl] = useState(proxy.upstream?.url ?? "");
	// The credentials field shows when none are set, and after Replace when they are.
	const [authEditing, setAuthEditing] = useState(proxy.upstream?.authSet !== true);
	const [auth, setAuth] = useState("");
	const [authRemoved, setAuthRemoved] = useState(false);
	const [logRequests, setLogRequests] = useState(proxy.logRequests);

	const trimmed = url.trim();
	const newAuth = authEditing && auth !== "" ? auth : undefined;
	const urlError = upstreamProblem(trimmed);
	const authError =
		trimmed === "" && newAuth !== undefined ? "Add the proxy's URL to send these credentials to it." : undefined;
	const before = proxy.upstream;
	const upstreamChanged =
		trimmed === "" ? before !== undefined : trimmed !== before?.url || newAuth !== undefined || authRemoved;
	const update: ProxySettingsChange = {
		...(upstreamChanged
			? {
					upstream:
						trimmed === ""
							? null
							: {
									url: trimmed,
									...(newAuth !== undefined ? { auth: newAuth } : authRemoved ? { auth: REMOVE_UPSTREAM_AUTH } : {}),
								},
				}
			: {}),
		...(logRequests === proxy.logRequests || logRequests === undefined ? {} : { logRequests }),
	};
	const changed = Object.keys(update).length > 0;
	const invalid = urlError !== undefined || authError !== undefined;
	const saving = busy === "settings";
	// Nor while the settings are read again: what they turn out to be starts the form again.
	const held = saving || busy === "read";
	// Read-only rather than disabled, so the field keeps the focus it has.
	const locked = held ? { readOnly: true, "aria-readonly": true } : {};
	const discard = () => {
		setUrl(proxy.upstream?.url ?? "");
		setAuthEditing(proxy.upstream?.authSet !== true);
		setAuth("");
		setAuthRemoved(false);
		setLogRequests(proxy.logRequests);
	};

	return (
		<div className="flex max-w-content min-w-0 flex-col gap-8">
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (changed && !invalid && !held) void onSave(update);
				}}
			>
				<FormLayout>
					<FormSection title="Upstream proxy" description="Send every request on through a proxy of your own.">
						<TextField
							label="URL"
							extra={<span className="text-sm text-faint">optional</span>}
							hint="An http or https proxy. Leave it empty to go straight out."
							value={url}
							onChange={(event) => setUrl(event.currentTarget.value)}
							placeholder="https://gateway.example.com:8443"
							mono
							spellCheck={false}
							{...locked}
							{...(urlError === undefined ? {} : { error: urlError })}
						/>
						{authEditing ? (
							<TextField
								label="Credentials"
								hint="user:password or a token. Kantel never shows it again."
								type="password"
								autoComplete="off"
								value={auth}
								onChange={(event) => setAuth(event.currentTarget.value)}
								mono
								{...locked}
								{...(authError === undefined ? {} : { error: authError })}
								{...(proxy.upstream?.authSet === true
									? {
											extra: (
												<Button
													size="xs"
													variant="ghost"
													disabled={held}
													onClick={() => {
														setAuthEditing(false);
														setAuth("");
													}}
												>
													Keep the current ones
												</Button>
											),
										}
									: {})}
							/>
						) : (
							<FormField
								id="egress-upstream-auth"
								label="Credentials"
								hint={authRemoved ? "Removed when you save." : "Write-only: Kantel never shows them."}
							>
								<span className="flex flex-wrap items-center gap-2">
									{authRemoved ? <Badge tone="error">Removed</Badge> : <Badge tone="done">Set</Badge>}
									{authRemoved ? (
										<Button size="xs" variant="ghost" disabled={held} onClick={() => setAuthRemoved(false)}>
											Undo
										</Button>
									) : (
										<>
											<Button
												size="xs"
												disabled={held}
												onClick={() => {
													setAuthEditing(true);
													setAuth("");
												}}
											>
												Replace
											</Button>
											<Button size="xs" variant="ghost" disabled={held} onClick={() => setAuthRemoved(true)}>
												Remove
											</Button>
										</>
									)}
								</span>
							</FormField>
						)}
					</FormSection>
					<FormSection title="Log">
						{logRequests === undefined ? (
							<p className="m-0 text-sm text-muted">Kantel keeps each sandbox's newest requests.</p>
						) : (
							<Switch
								label="Log every request"
								checked={logRequests}
								disabled={held}
								onChange={setLogRequests}
								hint="The host, method, status and size of each request, on the Log tab."
							/>
						)}
					</FormSection>
					<FormActions>
						<Button type="submit" variant="primary" busy={saving} disabled={!changed || invalid || held}>
							Save
						</Button>
						<Button variant="ghost" disabled={!changed || held} onClick={discard}>
							Discard
						</Button>
					</FormActions>
				</FormLayout>
			</form>
			{proxy.enabled ? (
				<SwitchSection
					title="Turn off the proxy"
					description={OFF_TEXT}
					action={
						<Button variant="danger" size="sm" disabled={busy !== undefined} onClick={onTurnOff}>
							Turn off
						</Button>
					}
				/>
			) : (
				<SwitchSection
					title="The proxy is off"
					description="Turn it on for the policy, the rules here and the upstream proxy to apply again."
					action={
						<Button size="sm" busy={busy === "enabled"} disabled={busy !== undefined} onClick={onTurnOn}>
							Turn on
						</Button>
					}
				/>
			)}
		</div>
	);
}

/** The proxy's own switch, at the foot of Settings: what it does, and the one button beside it. */
function SwitchSection({ title, description, action }: { title: string; description: string; action: ReactNode }) {
	return (
		<section className="flex min-w-0 flex-col gap-2 border-t border-border pt-6" aria-labelledby="egress-switch-title">
			<h3 id="egress-switch-title" className="m-0 text-sm font-medium leading-tight text-fg">
				{title}
			</h3>
			<div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-2">
				<p className="m-0 min-w-0 flex-[1_1_var(--kt-card-width)] text-sm text-muted">{description}</p>
				{action}
			</div>
		</section>
	);
}

/** A yes or no on a change that takes something away, with what it takes. */
function ConfirmDialog({
	title,
	confirm,
	busy,
	onClose,
	onConfirm,
	children,
}: {
	title: string;
	confirm: string;
	busy: boolean;
	onClose: () => void;
	onConfirm: () => Promise<void>;
	children: ReactNode;
}) {
	return (
		<Dialog
			open
			title={title}
			onClose={onClose}
			onSubmit={() => void onConfirm()}
			actions={
				<>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="danger" busy={busy}>
						{confirm}
					</Button>
				</>
			}
		>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-2 pt-1 text-sm text-muted">{children}</div>
		</Dialog>
	);
}
