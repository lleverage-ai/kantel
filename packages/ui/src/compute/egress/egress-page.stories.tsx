import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import {
	API_SERVER,
	type ComputeFixtureOptions,
	createComputeFixtures,
	DEV_STACK,
	FIXTURE_NOW,
	LLEVERAGE,
	PERSONAL,
	SCRATCH,
} from "../fixtures.ts";
import { EgressPage } from "./egress-page.tsx";

export default { title: "Compute/Egress page" } satisfies StoryDefault;

// Each story keeps its own source, so Add grant and Remove change the sandbox's grants.
function Scenario({
	options,
	sandboxId = DEV_STACK.id,
	initialFilter,
	accountId = LLEVERAGE.id,
	running = true,
	pending = false,
	narrow = false,
	live = false,
	embedded = false,
}: {
	options?: ComputeFixtureOptions;
	sandboxId?: string;
	initialFilter?: "all" | "denied" | "swapped";
	accountId?: string;
	running?: boolean;
	/** Its host never takes its latest rules. */
	pending?: boolean;
	narrow?: boolean;
	/** On the browser's own time, for what comes in. */
	live?: boolean;
	/** As the sandbox page's tab, with its variables and grants ten seconds behind its log: what is done in it first has the time. */
	embedded?: boolean;
}) {
	const [source] = useState(() => {
		const { egress } = createComputeFixtures(options);
		if (embedded) {
			const late = () => new Promise((done) => setTimeout(done, 10_000));
			return { ...egress, get: (id: string) => late().then(() => egress.get(id)) };
		}
		return pending ? { ...egress, get: async (id: string) => ({ ...(await egress.get(id)), pending }) } : egress;
	});
	return (
		<EgressPage
			source={source}
			sandboxId={sandboxId}
			accountId={accountId}
			running={running}
			sandboxesHref="#sandboxes"
			environmentHref={(id) => `#${id}`}
			narrow={narrow}
			embedded={embedded}
			{...(live ? {} : { now: FIXTURE_NOW })}
			{...(initialFilter === undefined ? {} : { initialFilter })}
		/>
	);
}

/** dev-stack's log: swaps, a tunnel, its placeholder sent to the wrong host, and denials by grant. */
export const Default: Story = () => <Scenario />;

/** Only what was denied, with why. */
export const Denied: Story = () => <Scenario initialFilter="denied" />;

/** More of a log than a page: Show more reads further back, and a filter is Kantel's to answer. */
export const Long: Story = () => <Scenario options={{ egress: "long" }} />;

/** A sandbox made from an environment that hasn't sent anything yet. */
export const Empty: Story = () => <Scenario sandboxId={API_SERVER.id} />;

/** A sandbox with no environment: what the account's rules don't allow opens to offer a grant of its own. */
export const NoEnvironment: Story = () => <Scenario sandboxId={SCRATCH.id} />;

/** Its host hasn't taken a change to its grants yet: said above them until a read finds it has. */
export const HostBehind: Story = () => <Scenario sandboxId={API_SERVER.id} pending />;

/** A log to follow: with Follow on, another request every few seconds. */
export const Busy: Story = () => <Scenario options={{ egress: "busy", now: Date.now() }} live />;

/** One that isn't running logs nothing new. */
export const Stopped: Story = () => <Scenario running={false} />;

/** An older Kantel, whose log can't be followed. */
export const OlderKantel: Story = () => <Scenario options={{ egress: "older-kantel" }} />;

/** On the sandbox's page: its log first, and its variables and grants once they are read. */
export const LogFirst: Story = () => <Scenario embedded />;

/** While it loads. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** When Kantel can't be reached. */
export const Failed: Story = () => <Scenario options={{ fail: true }} />;

/** A sandbox of another account than the one selected (Back after switching): nothing to change. */
export const AnotherAccount: Story = () => <Scenario accountId={PERSONAL.id} />;

/** On a phone: two lines a request. */
export const Mobile: Story = () => <Scenario narrow />;
Mobile.meta = { width: 390 };
