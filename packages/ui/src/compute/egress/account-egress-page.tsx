// The Egress page (compute console): an account's egress in one place. What sandboxes may reach sits at the top as one
// control; under it, three views. Log: every sandbox's requests through its host's proxy, with what was denied and
// swapped, a denial opening to say why and offer its fixes. Rules: the account's, its environments' and its
// sandboxes' allow and deny rules in one table with what each applies to, and the protected variables with where each
// is swapped in. Settings: the upstream proxy and the log, and at its foot turning the proxy off. HTTPS inspection has
// no setting: the proxy looks inside the HTTPS of the hosts protected variables and method or path rules name, which
// they need. Credentials go on requests as protected variables, bound to hosts; the proxy adds no headers of its own.
//
// Each part shows as soon as it is read, and can be changed from then on; coming back, from what the last visit read.

import { useEffect, useMemo, useReducer, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { PageHeader } from "../../primitives/form-layout.tsx";
import { plural } from "../../primitives/format.ts";
import { PlusIcon } from "../../primitives/icons.tsx";
import { keepRead, lastRead, useLoad } from "../../primitives/load.ts";
import { type PageTab, PageTabs } from "../../primitives/page-tabs.tsx";
import { Skeleton } from "../../primitives/spinner.tsx";
import { Notice } from "../../primitives/surface.tsx";
import {
	type ComputeAccount,
	EGRESS_TABS,
	type EgressPolicy,
	type EgressTab,
	type ProxySettingsChange,
} from "../compute-model.ts";
import { ConfirmDialog } from "../confirm-dialog.tsx";
import { computePage, messageOf } from "../parts.tsx";
import { AccountLog } from "./account-egress-log.tsx";
import { BUSY_TEXT, type ChangeResult, EgressEditor, type EgressSettingsSources } from "./egress-editor.ts";
import { ALL_EGRESS, type EgressLogFilters } from "./egress-filters.ts";
import {
	type EgressOverview,
	type EgressRule,
	type LoggedEntry,
	protectedVariablesOf,
	type RuleScope,
	rulesOf,
} from "./egress-overview.ts";
import { PolicyControl, PolicySummary } from "./egress-policy.tsx";
import { AddRuleDialog, EgressRulesTable, type NewRule, ProtectedVariablesTable } from "./egress-rules-table.tsx";
import { OFF_TEXT, SettingsView, settingsKey } from "./egress-settings.tsx";

export { EGRESS_TABS, type EgressTab };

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
		// With no host allowed for every sandbox, Kantel's API reads Allowed domains back as Nothing: ask for the first.
		if (policy === "allowlist" && proxy.allow.length === 0) {
			setDialog({ kind: "first" });
			return;
		}
		void change(() => editor.choosePolicy(policy));
	};

	const removeRule = (rule: EgressRule) => void change(() => editor.removeRule(rule));

	/** A dialog's change: what went wrong is the dialog's to say. */
	const fromDialog = async (run: () => Promise<ChangeResult>): Promise<void> => {
		setNotice(undefined);
		const result = await run();
		if (result.status === "busy") throw new Error(BUSY_TEXT);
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
				unreadable === null ? (
					<Skeleton lines={2} />
				) : null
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
					// Said above, where it can't be read.
					unreadable === null ? (
						<Skeleton lines={6} />
					) : null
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
										Sandboxes hold a placeholder. Kantel swaps in the value only for these domains.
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
					action="Allow nothing"
					what="change the egress policy"
					of={account.id}
					onClose={() => setDialog(undefined)}
					onConfirm={() => fromDialog(() => editor.updateProxy("policy", { policy: "closed" }))}
				>
					<div className={confirmed}>
						<p className="m-0">
							Sandboxes may reach no domain but those an environment's or a sandbox's own rule allows. Running sandboxes
							lose the rest within a few seconds.
						</p>
						{proxy === undefined || proxy.allow.length === 0 ? null : (
							<p className="m-0">
								The {proxy.allow.length === 1 ? "rule" : plural(proxy.allow.length, "rule")} allowing domains for every
								sandbox {proxy.allow.length === 1 ? "is" : "are"} removed.
							</p>
						)}
					</div>
				</ConfirmDialog>
			) : null}
			{dialog?.kind === "off" ? (
				<ConfirmDialog
					title="Turn off the proxy?"
					action="Turn off"
					what="turn off the egress proxy"
					of={account.id}
					onClose={() => setDialog(undefined)}
					// The warning over the page says so: no notice of its own.
					onConfirm={() => fromDialog(() => editor.updateProxy("enabled", { enabled: false }))}
				>
					<div className={confirmed}>
						<p className="m-0">{OFF_TEXT}</p>
					</div>
				</ConfirmDialog>
			) : null}
		</div>
	);
}

/** What a change asked about first takes away. */
const confirmed = "flex w-(--kt-card-width) max-w-full flex-col gap-2 pt-1 text-sm text-muted";
