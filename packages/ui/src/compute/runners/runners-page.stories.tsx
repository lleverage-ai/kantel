import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import { type ComputeFixtureOptions, createComputeFixtures, FIXTURE_NOW, LLEVERAGE } from "../fixtures.ts";
import type { GithubReturn, RunnersSource } from "./runners.ts";
import { RunnersPage, type RunnersPageProps } from "./runners-page.tsx";

export default { title: "Compute/Runners page" } satisfies StoryDefault;

// Each story keeps its own source, so Add runner, Edit, Pause and Disconnect change what it lists.
function Scenario({
	options,
	...props
}: { options?: ComputeFixtureOptions } & Pick<RunnersPageProps, "initialDialog" | "narrow">) {
	const [source] = useState(
		() => createComputeFixtures({ templates: true, runners: "working", ...options }).runners as RunnersSource,
	);
	return (
		<RunnersPage
			source={source}
			account={LLEVERAGE}
			now={FIXTURE_NOW}
			sandboxHref={(id) => `/sandboxes/${id}`}
			templatesHref="/templates"
			{...props}
		/>
	);
}

/** Three kinds, one with jobs waiting for room; jobs waiting, running, ended and ignored. */
export const Default: Story = () => <Scenario />;

/** The App was made and isn't installed: nothing has come from GitHub, and what to do about it. */
export const NotInstalled: Story = () => <Scenario options={{ runners: "not-installed" }} />;

/** Connected and installed, with no runners yet. */
export const NoRunners: Story = () => <Scenario options={{ runners: "no-kinds" }} />;

/** The webhook's secret is wrong, runners failed lately and a job has waited hours with runners paused. */
export const Broken: Story = () => <Scenario options={{ runners: "broken" }} />;

/** No GitHub connected. */
export const Empty: Story = () => <Scenario options={{ empty: true }} />;

/** While it loads. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** When Kantel can't be reached. */
export const Failed: Story = () => <Scenario options={{ fail: true }} />;

/** Back from GitHub, whose App Kantel couldn't say it had connected: Try again asks with the same code. */
export const BackUnanswered: Story = () => {
	const [source] = useState((): RunnersSource => {
		const runners = createComputeFixtures({ templates: true, runners: "working", empty: true })
			.runners as RunnersSource;
		let answers = false;
		const finishApp: RunnersSource["finishApp"] = async (back) => {
			if (answers) return runners.finishApp(back);
			answers = true;
			throw new TypeError("Failed to fetch");
		};
		return { ...runners, finishApp };
	});
	const [back, setBack] = useState<GithubReturn | undefined>({ code: "sample", state: "sample" });
	return (
		<RunnersPage
			source={source}
			account={LLEVERAGE}
			now={FIXTURE_NOW}
			sandboxHref={(id) => `/sandboxes/${id}`}
			templatesHref="/templates"
			{...(back === undefined ? {} : { back })}
			onBackDone={() => setBack(undefined)}
		/>
	);
};

/** Connect GitHub: whose App, then GitHub makes it. */
export const Connect: Story = () => <Scenario options={{ empty: true }} initialDialog="connect" />;

/** Connecting an App made by hand: its ID and key. */
export const ConnectByHand: Story = () => <Scenario options={{ empty: true }} initialDialog="by-hand" />;

/** Replacing the webhook secret: Replace shows the new one, once. */
export const NewSecret: Story = () => <Scenario options={{ runners: "broken" }} initialDialog="secret" />;

/** Add runner. Try `kantel-8vcpu` to see the label refused. */
export const AddRunner: Story = () => <Scenario initialDialog="kind" />;

/** Edit: what isn't changed is left as it is. Try 1.3 GB of memory, or 32 vCPUs. */
export const EditRunner: Story = () => <Scenario initialDialog="edit" />;

/** Edit of a runner whose template is gone: another has to be chosen. */
export const EditTemplateGone: Story = () => <Scenario options={{ runners: "long-names" }} initialDialog="edit" />;

/** Labels, jobs and reasons as long as they may be. */
export const LongNames: Story = () => <Scenario options={{ runners: "long-names" }} />;

/** The webhook's secret is wrong, on a phone. */
export const MobileBroken: Story = () => <Scenario options={{ runners: "broken" }} narrow />;
MobileBroken.meta = { width: 420 };

/** On a phone. */
export const Mobile: Story = () => <Scenario narrow />;
Mobile.meta = { width: 420 };
