import { useState } from "react";
import type { Story, StoryDefault } from "../workbench/ladle.ts";
import { BillingPage } from "./billing-page.tsx";
import { type ComputeFixtureOptions, createComputeFixtures, FIXTURE_NOW, LLEVERAGE } from "./fixtures.ts";

export default { title: "Compute/Billing page" } satisfies StoryDefault;

const unread = () => Promise.reject(new Error("Kantel can't be reached"));

// Each story keeps its own hosted source, so switching plans changes what the page reads back.
function Scenario({ options, unpriced = false }: { options?: ComputeFixtureOptions; unpriced?: boolean }) {
	const [source] = useState(() => createComputeFixtures({ ...options, hosting: "hosted" }));
	if (source.billing === undefined) return null;
	return (
		<BillingPage
			source={source.billing}
			shapes={unpriced ? unread : source.sandboxes.shapes}
			account={LLEVERAGE}
			now={FIXTURE_NOW}
		/>
	);
}

/** Lleverage on the Team plan, three days into November. */
export const Billing: Story = () => <Scenario />;

/** An account with no sandboxes yet: nothing used this period. */
export const BillingEmpty: Story = () => <Scenario options={{ empty: true }} />;

/** The plan and usage while they load. */
export const BillingLoading: Story = () => <Scenario options={{ hang: true }} />;

/** The plan and usage when Kantel can't be reached. */
export const BillingFailed: Story = () => <Scenario options={{ fail: true }} />;

/** The sizes' rates couldn't be read: the plan and usage are shown without them. */
export const BillingWithoutRates: Story = () => <Scenario unpriced />;

/** On a phone: the plans stack and the rates table scrolls sideways. */
export const BillingMobile: Story = () => <Scenario />;
BillingMobile.meta = { width: 420 };
