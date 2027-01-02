import { useState } from "react";
import { Button } from "../../primitives/button.tsx";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import type {
	CommandEnd,
	CommandOutputSource,
	Sandbox,
	SandboxCommand,
	SandboxesSource,
	SandboxSnapshot,
	SnapshotsSource,
} from "../compute-model.ts";
import {
	API_SERVER,
	type ComputeFixtureOptions,
	createComputeFixtures,
	FIXTURE_NOW,
	sampleCommandOutput,
} from "../fixtures.ts";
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
	snapshots,
	sandbox = API_SERVER,
}: {
	/** Those a person has opened; or the one that opens by itself, with none opened yet. */
	open?: readonly string[] | "newest failure";
	narrow?: boolean;
	options?: ComputeFixtureOptions;
	change?: (source: SandboxesSource) => SandboxesSource;
	snapshots?: SnapshotsSource["history"];
	sandbox?: Sandbox;
}) {
	const [source] = useState(() => {
		const made = createComputeFixtures(options);
		const history = snapshots ?? made.snapshots.history;
		return { sandboxes: change(made.sandboxes), snapshots: { ...made.snapshots, history } };
	});
	return (
		<SandboxLogs
			source={source.sandboxes}
			snapshots={source.snapshots}
			sandbox={sandbox}
			now={FIXTURE_NOW}
			narrow={narrow}
			{...(open === "newest failure" ? {} : { initialOpen: open })}
		/>
	);
}

/** Every outcome, closed: running, passed, failed, killed, and one from before Kantel kept who ran it. */
export const Default: Story = () => <Scenario />;

/** Five hundred commands: what is typed over them draws only the box it is typed in. */
export const Many: Story = () => (
	<Scenario
		change={(source) => ({
			...source,
			history: async (id, newer) => {
				const read = await source.history(id, newer);
				const last = read.items.at(-1);
				if (newer !== undefined || last === undefined) return read;
				const more = Array.from({ length: 500 - read.items.length }, (_, at) => ({
					...last,
					id: `cmd_many_${at}`,
					command: `npm run check -- --shard ${at + 1}`,
					startedAt: last.startedAt - (at + 1) * 1_000,
				}));
				return { ...read, items: [...read.items, ...more] };
			},
		})}
	/>
);

/** Every outcome on a phone, with Run a command over them. */
export const RunMobile: Story = () => <Scenario narrow />;
RunMobile.meta = { width: 390 };

/** Each line but `ls` starts, and the answer to its first run is lost. */
const losingFirst = (source: SandboxesSource): SandboxesSource => {
	const lost = new Set<string>();
	return {
		...source,
		runCommand: async (id, line, key) => {
			const started = (await source.runCommand?.(id, line, key)) as SandboxCommand;
			if (lost.has(line.command) || line.command === "ls") return started;
			lost.add(line.command);
			throw new TypeError("Failed to fetch");
		},
	};
};

/** One that has just been made: what is run waits for it to be up, and is its first. */
export const RunFirst: Story = () => (
	<Scenario
		sandbox={{ ...API_SERVER, state: "starting" }}
		change={(source) => ({
			...source,
			history: async (id, newer) => {
				const read = await source.history(id, newer);
				return {
					items: read.items.filter((command) => command.by === "Tom Davies" && command.startedAt === FIXTURE_NOW),
				};
			},
			events: async () => ({ items: [] }),
		})}
		snapshots={async () => ({ items: [] })}
	/>
);

/** Kantel takes its time to start it: Run is busy, and takes no second press. */
export const RunSlow: Story = () => (
	<Scenario change={(source) => ({ ...source, runCommand: () => new Promise<never>(() => {}) })} />
);

/** Its first run is refused: why is said, and what was typed is kept. */
export const RunRefused: Story = () => (
	<Scenario
		change={(source) => {
			let asked = 0;
			return {
				...source,
				runCommand: (...one) => {
					asked += 1;
					if (asked === 1) return Promise.reject(new Error("The sandbox is running as many commands as it may."));
					return source.runCommand?.(...one) as Promise<SandboxCommand>;
				},
			};
		}}
	/>
);

/**
 * Each line's first run starts, and its answer is lost: the page says it may have, and keeps offering to find out while
 * others run. Any later try, by Try again or by running the same line, is answered the one that started.
 */
export const RunUnanswered: Story = () => <Scenario change={losingFirst} />;

/** The same on a phone. */
export const RunUnansweredMobile: Story = () => <Scenario narrow change={losingFirst} />;
RunUnansweredMobile.meta = { width: 390 };

/** Each line's first run never finishes starting, and Kantel can't say whether it did: it isn't run again unasked. */
export const RunUnknowable: Story = () => (
	<Scenario
		change={(source) => {
			const held = new Set<string>();
			return {
				...source,
				runCommand: (id, line, key) => {
					if (held.has(line.command)) return source.runCommand?.(id, line, key) as Promise<SandboxCommand>;
					held.add(line.command);
					const said = new Error("Kantel didn't finish starting it, and it may have run.");
					return Promise.reject(Object.assign(said, { status: 409, details: { idempotencyKey: "held" } }));
				},
			};
		}}
	/>
);

/** Someone else's starts just before one run from here does, and is there with the next read of what is new. */
export const RunBetween: Story = () => (
	<Scenario
		change={(source) => {
			let ran = false;
			const theirs: SandboxCommand = {
				...{ id: "cmd_theirs", command: "theirs", startedAt: FIXTURE_NOW - 1_000, state: "exited", exitCode: 0 },
				...{ durationMs: 10, by: "ci-runner", stdout: "", stderr: "", outputCut: false },
			};
			return {
				...source,
				runCommand: (...one) => {
					ran = true;
					return source.runCommand?.(...one) as Promise<SandboxCommand>;
				},
				history: async (id, newer) => {
					const read = await source.history(id, newer);
					const has = ran && (newer === undefined || theirs.startedAt >= newer.since);
					return has ? { ...read, items: [...read.items, theirs] } : read;
				},
			};
		}}
	/>
);

/** Its host goes and comes back as someone types, or as one is on its way: what was typed stays, and isn't sent twice. */
export const RunHostAway: Story = () => {
	const [away, setAway] = useState(false);
	const [asked, setAsked] = useState(0);
	return (
		<div className="flex flex-col items-start gap-3">
			<Button onClick={() => setAway((was) => !was)}>{away ? "Host back" : "Host away"}</Button>
			<p className="m-0 text-sm text-muted">Runs asked for: {asked}</p>
			<div className="w-full">
				<Scenario
					sandbox={away ? { ...API_SERVER, hostUnreachable: true } : API_SERVER}
					change={(source) => ({
						...source,
						runCommand: () => {
							setAsked((count) => count + 1);
							return new Promise<never>(() => {});
						},
					})}
				/>
			</div>
		</div>
	);
};

/** One that runs no commands, or whose host is away: nothing is offered. */
export const RunsNone: Story = () => <Scenario sandbox={{ ...API_SERVER, noCommands: true }} />;

/** A running one, open: its output as it comes. */
export const Running: Story = () => <Scenario open={["cmd_6"]} />;

/** Press Stop on the running one: its row keeps it busy until Kantel answers, which here it never does. */
export const Stopping: Story = () => (
	<Scenario change={(source) => ({ ...source, stopCommand: () => new Promise<never>(() => {}) })} />
);

/** The running one as `end` has it, from the moment there is one. */
const endedAs =
	(history: SandboxesSource["history"], end: () => Partial<SandboxCommand> | undefined): SandboxesSource["history"] =>
	async (...call) => {
		const read = await history(...call);
		return { ...read, items: read.items.map((item) => (item.id === "cmd_6" ? { ...item, ...end() } : item)) };
	};

/**
 * Press Stop: it is recorded as killed, but its host couldn't be told. Logs says so when it is opened again too, until
 * it is stopped again, though what it printed keeps the first failure.
 */
export const StopUndelivered: Story = () => {
	const [opened, setOpened] = useState(1);
	const [change] = useState(() => {
		let asked = 0;
		const end = (): CommandEnd => ({
			...{ state: "killed", exitCode: 137, durationMs: 120_000 },
			...(asked > 1 ? {} : { mayBeRunning: true }),
		});
		const stderr = "Kantel marked this command killed but couldn't stop it, so it may still be running: no answer\n";
		return (source: SandboxesSource): SandboxesSource => ({
			...source,
			history: endedAs(source.history, () => (asked === 0 ? undefined : { ...end(), stderr })),
			stopCommand: async () => {
				asked += 1;
				return end();
			},
		});
	});
	return (
		<div className="flex flex-col items-start gap-3">
			<Button onClick={() => setOpened((count) => count + 1)}>Open Logs again</Button>
			<div className="w-full">
				<Scenario key={opened} change={change} />
			</div>
		</div>
	);
};

/** Press Stop: Follow reads how it ended before Stop is answered, and what it printed last is read all the same. */
export const StopSeenFirst: Story = () => (
	<Scenario
		change={(source) => {
			let asked = false;
			const end = { state: "killed", exitCode: 137, durationMs: 120_000 } as const;
			return {
				...source,
				history: endedAs(source.history, () => (asked ? end : undefined)),
				stopCommand: async () => {
					asked = true;
					await new Promise((resolve) => setTimeout(resolve, 8_000));
					return end;
				},
				commandOutput: {
					...source.commandOutput,
					read: async (_id, _commandId, stream) => {
						const bytes = new TextEncoder().encode(stream === "stdout" ? "ready\nits last words\n" : "");
						return { bytes, offset: 0, size: bytes.length, truncated: false };
					},
				},
			};
		}}
	/>
);

/** Press Stop: Kantel can't be reached, so it runs on. */
export const StopFailed: Story = () => (
	<Scenario
		change={(source) => ({ ...source, stopCommand: () => Promise.reject(new Error("Kantel can't be reached.")) })}
	/>
);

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

/** One that ended as it was followed, its answer without stderr, which can't be read since: what came stays, the last with it, with why. */
export const EndUnread: Story = () => (
	<Scenario
		open={["cmd_6"]}
		change={(source) => {
			let ended = false;
			return {
				...source,
				commandOutput: {
					read: (...call) =>
						ended
							? Promise.reject(new Error("The sandbox is stopped. Resume it first."))
							: source.commandOutput.read(...call),
					follow: async (...call) => {
						await source.commandOutput.follow(...call);
						ended = true;
						const bytes = new TextEncoder().encode("\nthe last line\n");
						const offset = call[2].stdout;
						return {
							end: { state: "killed", durationMs: 60_000 },
							stdout: { bytes, offset, size: offset + bytes.length, truncated: false },
						};
					},
				},
			};
		}}
	/>
);

/** An earlier page that is slow to come, and how many such reads were let go. */
export const EarlierSlow: Story = () => {
	const [letGo, setLetGo] = useState(0);
	return (
		<>
			<Scenario
				open={["cmd_3"]}
				change={(source) => ({
					...source,
					commandOutput: {
						...source.commandOutput,
						read: (id, commandId, stream, range, signal) => {
							if (range.last !== undefined) return source.commandOutput.read(id, commandId, stream, range, signal);
							signal.addEventListener("abort", () => setLetGo((count) => count + 1));
							return new Promise<never>(() => {});
						},
					},
				})}
			/>
			<p className="text-sm text-muted">Reads let go: {letGo}</p>
		</>
	);
};

/** Its newest snapshots are all from since its commands ran: Commands shows those all the same, and Events has more. */
export const HistoriesApart: Story = () => (
	<Scenario
		snapshots={async (sandboxId) => {
			const taken = (from: number): SandboxSnapshot[] =>
				[0, 1, 2].map((at) => ({
					id: `snap_apart_${from + at}`,
					sandboxId,
					takenAt: FIXTURE_NOW - (from + at + 1) * 1000,
					reason: "manual",
					sizeBytes: 1024 ** 3,
					expiresAt: FIXTURE_NOW + 3_600_000,
				}));
			return { items: taken(0), more: async () => ({ items: taken(3) }) };
		}}
	/>
);

const unread = () => Promise.reject(new Error("Kantel can't be reached right now."));

/** Its snapshots can't be read: All says so, and Commands shows what ran all the same. */
export const EventsUnread: Story = () => <Scenario snapshots={unread} />;

/** Its commands can't be read: All says so, and Events shows what happened all the same. */
export const CommandsUnread: Story = () => <Scenario change={(source) => ({ ...source, history: unread })} />;

/** Opened as its sandbox was lost, its command still recorded as running: killed, until how it ended is recorded. */
export const LostSince: Story = () => (
	<Scenario
		open={["cmd_6"]}
		sandbox={{ ...API_SERVER, state: "lost" }}
		change={(source) => {
			const writtenAt = Date.now() + 20_000;
			return {
				...source,
				history: async (id, newer) => {
					const read = await source.history(id, newer);
					if (Date.now() < writtenAt) return read;
					const ended = { state: "exited", exitCode: 7, durationMs: 9_000, stdout: "Its last words" } as const;
					return { ...read, items: read.items.map((item) => (item.id === "cmd_6" ? { ...item, ...ended } : item)) };
				},
				commandOutput: {
					...source.commandOutput,
					follow: () => Promise.reject(new Error("A lost sandbox's command was followed.")),
				},
			};
		}}
	/>
);

/** One in a sandbox that runs, whose event is written well after its page last changed. */
export const EventLate: Story = () => (
	<Scenario
		change={(source) => {
			const writtenAt = Date.now() + 30_000;
			return {
				...source,
				events: async (id, accountId) => {
					const read = await source.events(id, accountId);
					const late = { id: "evt_late", type: "sandbox.degraded", at: FIXTURE_NOW, reason: "Written late" };
					return Date.now() < writtenAt ? read : { ...read, items: [late, ...read.items] };
				},
			};
		}}
	/>
);

/** How often `Arriving` has a new command, and when its running one ends. */
const EVERY_MS = 10_000;
const RUNS_MS = 25_000;

/**
 * Logs as they are asked for: how many times, of each kind. `busy`: a command starts every ten seconds, and the running
 * one ends after a while. `quiet`: that one runs on. `idle`: nothing runs. `fails`: one read of what is new
 * fails, and the whole read again after it.
 */
function Counted({
	kind,
	fails = false,
	narrow = false,
}: {
	kind: "busy" | "quiet" | "idle";
	fails?: boolean;
	narrow?: boolean;
}) {
	const [asked, setAsked] = useState({ commands: 0, events: 0, snapshots: 0, output: 0 });
	const [{ change, snapshots }] = useState(() => {
		const made = createComputeFixtures({});
		const began = Date.now();
		let left = fails ? 2 : 0;
		const count = (what: keyof typeof asked) => setAsked((so) => ({ ...so, [what]: so[what] + 1 }));
		const started = (): SandboxCommand[] =>
			Array.from({ length: kind === "busy" ? Math.floor((Date.now() - began) / EVERY_MS) : 0 }, (_, at) => ({
				id: `cmd_new_${at + 1}`,
				command: `echo ${at + 1}`,
				startedAt: FIXTURE_NOW + (at + 1) * EVERY_MS,
				state: "exited" as const,
				exitCode: at === 0 ? 1 : 0,
				durationMs: 40,
				by: "Claude Code",
				stdout: `${at + 1}\n`,
				stderr: "",
				outputCut: false,
			})).reverse();
		const ended = { state: "exited", exitCode: 0, durationMs: 145_000 } as const;
		const over = () => kind === "idle" || (kind === "busy" && Date.now() - began > RUNS_MS);
		return {
			change: (source: SandboxesSource): SandboxesSource => ({
				...source,
				history: async (id, newer) => {
					count("commands");
					const read = await source.history(id, newer);
					if (left > 0 && Date.now() - began > 2 * EVERY_MS) {
						left -= 1;
						throw new TypeError("Failed to fetch");
					}
					const items = [...started(), ...read.items].map((item) =>
						item.id === "cmd_6" && over() ? { ...item, ...ended } : item,
					);
					return {
						...read,
						items: items.filter(
							({ id, startedAt }) => newer === undefined || startedAt >= newer.since || newer.also.includes(id),
						),
					};
				},
				events: (...call) => {
					count("events");
					return source.events(...call);
				},
				commandOutput: {
					read: (...call) => {
						count("output");
						return source.commandOutput.read(...call);
					},
					follow: (...call) => {
						count("output");
						return source.commandOutput.follow(...call);
					},
				},
			}),
			snapshots: (...call: Parameters<SnapshotsSource["history"]>) => {
				count("snapshots");
				return made.snapshots.history(...call);
			},
		};
	});
	return (
		<>
			<p className="text-sm text-muted">
				Asked for: commands {asked.commands}, events {asked.events}, snapshots {asked.snapshots}, output {asked.output}
			</p>
			<Scenario open="newest failure" narrow={narrow} change={change} snapshots={snapshots} />
		</>
	);
}

/** Followed from the start: what starts elsewhere arrives, and a running one's row says how it ended. */
export const Arriving: Story = () => <Counted kind="busy" />;

/** The same in a column that scrolls, as the console's page does. */
export const ArrivingInColumn: Story = () => (
	<main className="h-96 overflow-y-auto">
		<Counted kind="busy" />
	</main>
);

/** The same on a phone. */
export const PhoneArriving: Story = () => <Counted kind="busy" narrow />;
PhoneArriving.meta = { width: 390 };

/** Neither a read of what is new nor the whole read again gets an answer: what had arrived stays. */
export const ArrivingUnread: Story = () => <Counted kind="busy" fails />;

/** One command running, and none starting. */
export const Quiet: Story = () => <Counted kind="quiet" />;

/** Nothing running. */
export const Idle: Story = () => <Counted kind="idle" />;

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
