import { useState } from "react";
import type { Story, StoryDefault } from "../workbench/ladle.ts";
import type { HostsSource } from "./compute-model.ts";
import { createComputeFixtures } from "./fixtures.ts";
import { HostJoinCommand, JoinWaiting } from "./host-join.tsx";

export default { title: "Compute/Host join" } satisfies StoryDefault;

const HOUR = 3_600_000;

/** The join command with a token that lasts `lastsMs`, and how many were made. */
function Scenario({ lastsMs = HOUR, slowMs }: { lastsMs?: number; slowMs?: number }) {
	const [made, setMade] = useState(0);
	const [source] = useState<HostsSource>(() => {
		const hosts = createComputeFixtures({ noHosts: true, publicUrl: "https://kantel.example.com" })
			.hosts as HostsSource;
		return {
			...hosts,
			join: async (input) => {
				const join = await hosts.join(input);
				setMade((count) => count + 1);
				return { ...join, expiresAt: Date.now() + lastsMs };
			},
		};
	});
	return (
		<div className="flex max-w-(--kt-content-width) flex-col gap-3">
			<HostJoinCommand
				source={source}
				onJoined={() => {}}
				after={<JoinWaiting />}
				{...(slowMs === undefined ? {} : { slowMs })}
			/>
			<p className="m-0 text-sm text-muted">Commands made: {made}</p>
		</div>
	);
}

/** A command left on screen for as long as its token lasts: another is made in its place. */
export const RanOut: Story = () => <Scenario />;

/** No host after a while: what to run on the machine to see why. */
export const WaitingLong: Story = () => <Scenario slowMs={0} />;

/** On a machine whose clock is ahead of Kantel's, where every token has run out as it is made. */
export const ClockAhead: Story = () => <Scenario lastsMs={-HOUR} />;
