// The Egress page's Settings: the upstream proxy, the log, and turning the proxy off or on.

import { type ReactNode, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { TextField } from "../../primitives/controls.tsx";
import { FormActions, FormField, FormLayout, FormSection } from "../../primitives/form-layout.tsx";
import { Badge } from "../../primitives/status.tsx";
import { Switch } from "../../primitives/switch.tsx";
import type { ProxySettings, ProxySettingsChange } from "../compute-model.ts";

/**
 * The `auth` that removes an upstream proxy's credentials and keeps its URL. `ProxySettingsChange` has no other way
 * to say it: an absent `auth` keeps the credentials, and `upstream: null` drops the proxy altogether.
 */
export const REMOVE_UPSTREAM_AUTH = "";

/** What turning the proxy off loses, said where it is turned off and while it is off. */
export const OFF_TEXT =
	"The policy, the rules here and the upstream proxy stop applying. An environment's or a sandbox's own rules still do.";

/** The settings form starts again from what was saved. Not on `enabled`: turning the proxy on or off keeps the draft. */
export const settingsKey = (proxy: ProxySettings): string =>
	`${proxy.upstream?.url ?? ""}|${proxy.upstream?.authSet === true}|${proxy.logRequests ?? ""}`;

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
								hint="The domain, method, status and size of each request, on the Log tab."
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
