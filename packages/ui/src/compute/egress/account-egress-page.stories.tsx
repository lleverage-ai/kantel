import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import type { ComputeAccount, ComputeSource } from "../compute-model.ts";
import { type ComputeFixtureOptions, createComputeFixtures, FIXTURE_NOW, LLEVERAGE, PERSONAL } from "../fixtures.ts";
import { AccountEgressPage, type EgressTab } from "./account-egress-page.tsx";

export default { title: "Compute/Egress (account)" } satisfies StoryDefault;

// Each story keeps its own source, so a policy, a rule or a setting changes what the page reads next.
function Scenario({
	options,
	account = LLEVERAGE,
	tab,
	narrow = false,
	live = false,
	slowly,
	failing,
}: {
	options?: ComputeFixtureOptions;
	account?: ComputeAccount;
	tab?: EgressTab;
	narrow?: boolean;
	/** On the browser's own time, for what comes in. */
	live?: boolean;
	/** The part that is never answered, or that fails. */
	slowly?: "log" | "settings";
	failing?: "log" | "sandboxes" | "proxy";
}) {
	const [source] = useState((): ComputeSource => {
		const whole = createComputeFixtures(options);
		const never = () => new Promise<never>(() => {});
		const down = () => Promise.reject(new Error("Kantel can't be reached."));
		const log = slowly === "log" ? never : failing === "log" ? down : whole.egress.log;
		return {
			...whole,
			egress: { ...whole.egress, log },
			...(slowly === "settings" ? { proxy: { ...whole.proxy, get: never } } : {}),
			...(failing === "proxy" ? { proxy: { ...whole.proxy, get: down } } : {}),
			...(failing === "sandboxes" ? { sandboxes: { ...whole.sandboxes, list: down } } : {}),
		};
	});
	return (
		<AccountEgressPage
			source={source}
			account={account}
			{...(tab === undefined ? {} : { tab })}
			tabHref={(each) => `#${each}`}
			environmentHref={(id) => `#${id}`}
			sandboxHref={(id) => `#${id}`}
			narrow={narrow}
			{...(live ? {} : { now: FIXTURE_NOW })}
		/>
	);
}

/** The organisation's log: every sandbox's requests, newest first; open a denial for why and its fixes. */
export const Log: Story = () => <Scenario />;

/** Every rule, from the account, its environments and its sandboxes, and where protected variables are swapped in. */
export const Rules: Story = () => <Scenario tab="rules" />;

/** The upstream proxy, the log, and turning the proxy off at the foot. */
export const Settings: Story = () => <Scenario tab="settings" />;

/** A personal account that hasn't set up its proxy: off, every host allowed, nothing logged. */
export const ProxyOff: Story = () => <Scenario account={PERSONAL} />;

/** The settings of a proxy that is off: Turn on at the foot. */
export const ProxyOffSettings: Story = () => <Scenario account={PERSONAL} tab="settings" />;

/** No sandboxes or environments yet. */
export const Empty: Story = () => <Scenario options={{ empty: true }} />;

/** While it loads. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** When Kantel can't be reached. */
export const Failed: Story = () => <Scenario options={{ fail: true }} />;

/** More of a log than a page: Show more reads further back. */
export const LongLog: Story = () => <Scenario options={{ egress: "long" }} />;

/** A log to follow: with Follow on, another request every few seconds. */
export const Busy: Story = () => <Scenario options={{ egress: "busy", now: Date.now() }} live />;

/** An older Kantel, asked for each sandbox's log: nothing to follow, and one it couldn't read. */
export const OlderKantel: Story = () => <Scenario options={{ egress: "older-kantel" }} />;

/** The settings are read and the log is on its way: a rule can be added already. */
export const LogLoading: Story = () => <Scenario slowly="log" />;

/** The log is read and the settings are on their way. */
export const SettingsLoading: Story = () => <Scenario slowly="settings" />;

/** The log can't be read; the rest can. */
export const LogFailed: Story = () => <Scenario failing="log" />;

/** The sandboxes' own rules can't be read; the rest can. */
export const RulesPartly: Story = () => <Scenario tab="rules" failing="sandboxes" />;

/** The settings can't be read: said so, with the log there all the same. */
export const SettingsUnread: Story = () => <Scenario failing="proxy" />;

/** On a phone: the log as two-line rows. */
export const Mobile: Story = () => <Scenario narrow />;
Mobile.meta = { width: 390 };

/** A long log on a phone, followed. */
export const MobileLongLog: Story = () => <Scenario options={{ egress: "long" }} narrow />;
MobileLongLog.meta = { width: 390 };

/** The rules on a phone. */
export const MobileRules: Story = () => <Scenario tab="rules" narrow />;
MobileRules.meta = { width: 390 };

/** Settings on a phone. */
export const MobileSettings: Story = () => <Scenario tab="settings" narrow />;
MobileSettings.meta = { width: 390 };
