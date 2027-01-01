import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import type { HostsSource } from "../compute-model.ts";
import { createComputeFixtures } from "../fixtures.ts";
import { HostJoinCommand, JoinWaiting } from "./host-join.tsx";

export default { title: "Compute/Host join" } satisfies StoryDefault;

const HOUR = 3_600_000;

/** The join command with a token that lasts `lastsMs`, how many were made, and how often the hosts were read. */
function Scenario({
	lastsMs = HOUR,
	slowMs,
	unread = false,
}: {
	lastsMs?: number;
	slowMs?: number;
	/** Every read of the hosts after the first fails. */
	unread?: boolean;
}) {
	const [made, setMade] = useState(0);
	const [read, setRead] = useState(0);
	const [source] = useState<HostsSource>(() => {
		const hosts = createComputeFixtures({ noHosts: true, publicUrl: "https://kantel.example.com" })
			.hosts as HostsSource;
		let reads = 0;
		return {
			...hosts,
			list: async () => {
				reads += 1;
				setRead(reads);
				if (unread && reads > 1) throw new Error("The gateway didn't answer.");
				return hosts.list();
			},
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
			<p className="m-0 text-sm text-muted">Hosts read: {read}</p>
		</div>
	);
}

/** A command left on screen for as long as its token lasts: another is made in its place. */
export const RanOut: Story = () => <Scenario />;

/** No host after a while: what to run on the machine to see why. */
export const WaitingLong: Story = () => <Scenario slowMs={0} />;

/** The wait while the hosts can't be read: each try comes later than the one before. */
export const Unread: Story = () => <Scenario unread />;

/** On a machine whose clock is ahead of Kantel's, where every token has run out as it is made. */
export const ClockAhead: Story = () => <Scenario lastsMs={-HOUR} />;
