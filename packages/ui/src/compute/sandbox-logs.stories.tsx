import { useState } from "react";
import type { Story, StoryDefault } from "../workbench/ladle.ts";
import type { CommandOutputSource, SandboxesSource } from "./compute-model.ts";
import {
	API_SERVER,
	type ComputeFixtureOptions,
	createComputeFixtures,
	FIXTURE_NOW,
	sampleCommandOutput,
} from "./fixtures.ts";
import { SandboxLogs } from "./sandbox-logs.tsx";

export default { title: "Compute/Sandbox logs" } satisfies StoryDefault;

/** The sample's running command's output, for those made in its likeness. */
const samplesOf = (output: CommandOutputSource): CommandOutputSource => ({
	read: (id, commandId, ...rest) => output.read(id, commandId.startsWith("cmd_6") ? "cmd_6" : commandId, ...rest),
	follow: (id, commandId, ...rest) => output.follow(id, commandId.startsWith("cmd_6") ? "cmd_6" : commandId, ...rest),
});

function Scenario({
	open = [],
	narrow = false,
	options = {},
	change = (source) => source,
}: {
	open?: readonly string[];
	narrow?: boolean;
	options?: ComputeFixtureOptions;
	change?: (source: SandboxesSource) => SandboxesSource;
}) {
	const [source] = useState(() => {
		const made = createComputeFixtures(options);
		return { ...made, sandboxes: change(made.sandboxes) };
	});
	return (
		<SandboxLogs
			source={source.sandboxes}
			snapshots={source.snapshots}
			sandbox={API_SERVER}
			now={FIXTURE_NOW}
			narrow={narrow}
			initialOpen={open}
		/>
	);
}

/** Every outcome, closed: running, passed, failed, killed, and one from before Kantel kept who ran it. */
export const Default: Story = () => <Scenario />;

/** A running one, open: its output as it comes. */
export const Running: Story = () => <Scenario open={["cmd_6"]} />;

/** A running one that has printed more than a page: what came before is a press away, and following waits meanwhile. */
export const RunningLong: Story = () => (
	<Scenario open={["cmd_6"]} change={(source) => ({ ...source, commandOutput: sampleCommandOutput(5_000) })} />
);

/** Four of them open: the three newest are followed, and the fourth's earlier output can be read all the same. */
export const FourRunning: Story = () => (
	<Scenario
		open={["cmd_6", "cmd_6b", "cmd_6c", "cmd_6d"]}
		change={(source) => ({
			...source,
			history: async (id, newer) => {
				const read = await source.history(id, newer);
				const running = read.items.filter((command) => command.id === "cmd_6");
				const more = running.flatMap((command) =>
					["b", "c", "d"].map((letter, at) => ({
						...command,
						id: `cmd_6${letter}`,
						command: `npm run dev:${letter}`,
						startedAt: command.startedAt - at - 1,
					})),
				);
				return { ...read, items: [...running, ...more, ...read.items.filter((command) => command.id !== "cmd_6")] };
			},
			commandOutput: samplesOf(sampleCommandOutput(5_000)),
		})}
	/>
);

/** One that passed, with what it printed: all of it was in the list. */
export const Passed: Story = () => <Scenario open={["cmd_5"]} />;

/** One that failed, with both streams. */
export const Failed: Story = () => <Scenario open={["cmd_4b"]} />;

/** A long one: its last page, and the ones before it a press away. */
export const LongOutput: Story = () => <Scenario open={["cmd_3"]} />;

/** The end the list had, while the rest is read. */
export const CutOutput: Story = () => (
	<Scenario
		open={["cmd_3"]}
		change={(source) => ({
			...source,
			commandOutput: { ...source.commandOutput, read: () => new Promise<never>(() => {}) },
		})}
	/>
);

/** The rest can't be read, as when its sandbox has stopped: the end stays, with why. */
export const RestUnread: Story = () => (
	<Scenario
		open={["cmd_3"]}
		change={(source) => ({
			...source,
			commandOutput: {
				...source.commandOutput,
				read: () => Promise.reject(new Error("The sandbox is stopped. Resume it first.")),
			},
		})}
	/>
);

/** One that printed nothing. */
export const NoOutput: Story = () => <Scenario open={["cmd_4a"]} />;

/** While they load. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** They can't be read. */
export const Unread: Story = () => <Scenario options={{ fail: true }} />;

/** A phone, with a failed one and a long one open. */
export const Phone: Story = () => <Scenario narrow open={["cmd_4b", "cmd_3"]} />;
Phone.meta = { width: 390 };

/** A phone, with a running one open. */
export const PhoneRunning: Story = () => <Scenario narrow open={["cmd_6"]} />;
PhoneRunning.meta = { width: 390 };
