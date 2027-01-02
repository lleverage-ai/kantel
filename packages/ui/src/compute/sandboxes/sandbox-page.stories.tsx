import { useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import type {
	FileRange,
	HistoryPage,
	HostingMode,
	Sandbox,
	SandboxCommand,
	SandboxEntry,
	SandboxesSource,
	SandboxState,
} from "../compute-model.ts";
import { type ComputeFixtureOptions, createComputeFixtures, FIXTURE_NOW } from "../fixtures.ts";
import type { FilesAt } from "../snapshots/snapshot-files.tsx";
import { SandboxPage, type SandboxView } from "./sandbox-page.tsx";

export default { title: "Compute/Sandbox page" } satisfies StoryDefault;

// Each story keeps its own source and view, so the tabs, Stop, Resume and the menu all work against the fixtures.
function Scenario({
	sandboxId = "sbx_7f3k2m9qa1",
	view = "overview",
	hosting = "self-hosted",
	options,
	narrow = false,
	opened,
	filesAt,
	unavailable,
	usage = "live",
	unshaped = false,
	uncheckable = false,
	unsaved = false,
	fileLinks,
	files: given,
	onAutoStop,
	state,
	change,
	stopsIn,
}: {
	/** The time moves, and it stops this long after the story opened. */
	stopsIn?: number;
	/** The state it's in, in place of the sample's. */
	state?: SandboxState;
	/** The sandbox as it is read, changed from the sample's. */
	change?: (box: Sandbox) => Sandbox;
	/** Its auto-stop answers late, and then this is called. */
	onAutoStop?: () => void;
	sandboxId?: string;
	/** Where the Files tab opens, as the address would say. */
	filesAt?: FilesAt;
	view?: SandboxView;
	hosting?: HostingMode;
	options?: ComputeFixtureOptions;
	narrow?: boolean;
	opened?: "menu" | "rename";
	/** Why its screens can't open, as the console says it. */
	unavailable?: string;
	/**
	 * `live`: the sample's made-up usage every 5 seconds. `loading`: it never answers. `none`: no live source. `stopped`:
	 * its readings stopped 5 minutes before the story opened.
	 */
	usage?: "live" | "loading" | "none" | "stopped";
	/** Made before shapes: the API says nothing of what it was given. */
	unshaped?: boolean;
	/** Lost, whether a snapshot of it is left on another host can't be read. */
	uncheckable?: boolean;
	/** Stopped, but its host couldn't take a snapshot of it. */
	unsaved?: boolean;
	/** Files have links to download them from, or its host answers that it has none. */
	fileLinks?: "given" | "none";
	/** Its files, in place of the sample's. */
	files?: NonNullable<SandboxesSource["files"]>;
}) {
	const [source] = useState(() => {
		const made = createComputeFixtures({ hosting, ...(stopsIn === undefined ? {} : { now: Date.now() }), ...options });
		if (usage === "live") return made;
		const { usageSeries: live, ...rest } = made.sandboxes;
		if (usage === "stopped" && live !== undefined) {
			const last = Date.now() - 5 * 60_000;
			const usageSeries: typeof live = async (...asked) => {
				const read = await live(...asked);
				return { ...read, points: read.points.filter((point) => point.at <= last) };
			};
			return { ...made, sandboxes: { ...rest, usageSeries } };
		}
		return {
			...made,
			sandboxes: usage === "none" ? rest : { ...rest, usageSeries: () => new Promise<never>(() => {}) },
		};
	});
	const [sandboxes] = useState(() => {
		if (stopsIn !== undefined) {
			const stopsAt = Date.now() + stopsIn;
			return { ...source.sandboxes, get: async (id: string) => ({ ...(await source.sandboxes.get(id)), stopsAt }) };
		}
		if (change !== undefined) {
			return { ...source.sandboxes, get: async (id: string) => change(await source.sandboxes.get(id)) };
		}
		if (onAutoStop !== undefined) {
			const { setAutoStop } = source.sandboxes;
			return {
				...source.sandboxes,
				setAutoStop: async (id: string, minutes: number | undefined) => {
					const box = await setAutoStop?.(id, minutes);
					await new Promise((resolve) => setTimeout(resolve, 2_000));
					onAutoStop();
					return box as Sandbox;
				},
			};
		}
		if (unavailable === undefined && !unshaped && !unsaved && fileLinks === undefined && given === undefined) {
			return state === undefined
				? source.sandboxes
				: { ...source.sandboxes, get: async (id: string) => ({ ...(await source.sandboxes.get(id)), state }) };
		}
		const files = given ?? source.sandboxes.files;
		return {
			...source.sandboxes,
			...(files === undefined ? {} : { files }),
			...(fileLinks !== undefined && files !== undefined
				? {
						files: {
							...files,
							downloadLink: async (_id: string, path: string) =>
								fileLinks === "given" ? `data:text/plain,${path}` : undefined,
						},
					}
				: {}),
			...(unsaved
				? {
						get: async (id: string) => {
							const { snapshot: _, ...rest } = await source.sandboxes.get(id);
							return {
								...rest,
								stopReason:
									"It is stopped, its disk kept on its host, but the stop couldn't be finished: the host's disk is full",
							};
						},
					}
				: {}),
			...(unshaped
				? {
						get: async (id: string) => {
							const { resources: _, ...rest } = await source.sandboxes.get(id);
							return rest;
						},
					}
				: {}),
			...(unavailable === undefined
				? {}
				: {
						screen: async () => ({ unavailable }),
					}),
		};
	});
	const [snapshots] = useState(() =>
		uncheckable ? { ...source.snapshots, survivor: () => Promise.reject(new Error("No answer.")) } : source.snapshots,
	);
	return (
		<SandboxPage
			source={sandboxes}
			snapshots={snapshots}
			egress={source.egress}
			hosting={hosting}
			sandboxId={sandboxId}
			initialView={view}
			href={(to) => `#${sandboxId}/${to}`}
			sandboxesHref="#sandboxes"
			sandboxHref={(id) => `#${id}/overview`}
			environmentHref={(id) => `#environments/${id}`}
			// A lost one's notice offers a new sandbox, which only an app with pages can open.
			{...(options?.lost === undefined
				? {}
				: { newLikeHref: "#new-like", newFromHref: (id: string) => `#new-from/${id}`, navigate: () => {} })}
			environments={(accountId) => source.environments.list(accountId)}
			{...(stopsIn === undefined ? { now: FIXTURE_NOW } : {})}
			narrow={narrow}
			{...(opened === undefined ? {} : { opened })}
			{...(filesAt === undefined ? {} : { filesAt })}
		/>
	);
}

/**
 * A running microVM: previews of its desktop and browser, SSH, ports, live CPU and memory, details and its read-only
 * mounts.
 */
export const Overview: Story = () => <Scenario />;

/** About to stop by its auto-stop, as the time moves: counted in seconds in its last minute. */
export const StoppingSoon: Story = () => <Scenario stopsIn={140_000} />;

/** Kantel slow to answer: press Stop, and it says Stopping at once and takes no second press. */
export const AnsweringSlowly: Story = () => <Scenario options={{ slow: true }} />;

/** Kantel refuses the first of each: press Stop, then Stop again, and the failure goes as the second starts. */
export const RefusedOnce: Story = () => <Scenario options={{ refusesFirst: true }} />;

/** Its CPU and memory while their first readings load. */
export const UsageLoading: Story = () => <Scenario usage="loading" />;

/** Its readings have stopped, as when its host is away: the graphs say when the last one was, not Now. */
export const UsageStopped: Story = () => <Scenario usage="stopped" />;

/** The same on a phone. */
export const UsageStoppedMobile: Story = () => <Scenario usage="stopped" narrow />;
UsageStoppedMobile.meta = { width: 390 };

/** Where the source has no live usage: its recent CPU as listed. */
export const NoLiveUsage: Story = () => <Scenario usage="none" />;

/** The same, for its mounts: a bundle and a bucket in place, and a bundle its host couldn't mount, with why. */
export const Mounts: Story = () => <Scenario />;

/** Another's mounts while one is still pending. */
export const MountsPending: Story = () => <Scenario sandboxId="sbx_4d8n1x7pe2" />;

/** Where the deployment hasn't turned mounts on: no Mounts at all. */
export const MountsOff: Story = () => <Scenario options={{ noMounts: true }} />;

/** The same on hosted Kantel, with its cost. */
export const Hosted: Story = () => <Scenario hosting="hosted" />;

/** One its host no longer has. */
const gone = (box: Sandbox): Sandbox => ({
	...box,
	nextStep: "wait",
	error: "Its host no longer has it, so it can't start until whoever runs the host puts that right",
});

/** Its host no longer has it: why, with no Resume, and a fork of its snapshot, which starts without it. */
export const GoneFromHost: Story = () => <Scenario sandboxId="sbx_1o9p4a7se6" change={gone} />;

/** The same on a phone. */
export const GoneFromHostMobile: Story = () => <Scenario sandboxId="sbx_1o9p4a7se6" change={gone} narrow />;
GoneFromHostMobile.meta = { width: 390 };

/** Starting, with an auto-stop, whose time Kantel has only once it runs, and an idle stop. */
export const Starting: Story = () => (
	<Scenario
		change={({ stopsAt: _, ...box }) => ({ ...box, state: "starting", autoStopMinutes: 60, idleStopMinutes: 30 })}
	/>
);

/** Kept running but for an idle stop: that alone is said, not Always on. */
export const IdleStopAlone: Story = () => (
	<Scenario
		change={({ stopsAt: _, ...box }) => ({
			...box,
			autoStopMinutes: null,
			idleStopMinutes: 30,
			idleStopsAt: FIXTURE_NOW + 24 * 60_000,
		})}
	/>
);

/** ⋯ open: Fork, Save snapshot, Auto-stop, Restart on latest base and Delete. */
export const Menu: Story = () => <Scenario opened="menu" />;

/** Rename, from its ⋯: its name is a field. Enter or leaving it renames, Escape doesn't. */
export const Renaming: Story = () => <Scenario opened="rename" />;

/** The same on a phone. */
export const RenamingMobile: Story = () => <Scenario opened="rename" narrow />;
RenamingMobile.meta = { width: 390 };

/** An auto-stop that answers after two seconds with the sandbox as it was: save one, then press Stop, which stands. */
export const AnswerOvertaken: Story = () => {
	const [answers, setAnswers] = useState(0);
	return (
		<>
			<p className="text-sm text-muted">Auto-stops answered: {answers}</p>
			<Scenario onAutoStop={() => setAnswers((count) => count + 1)} />
		</>
	);
};

/**
 * On an outdated base with security fixes waiting: the notice with Restart on latest, and the base in Details. Restart
 * asks first, then the sandbox starts again on the latest.
 */
export const BaseOutdated: Story = () => <Scenario />;

/** A stopped one on an outdated base, with no security fixes waiting. */
export const BaseOutdatedStopped: Story = () => <Scenario sandboxId="sbx_2q8w5e1rz4" />;

/** Logs: commands and what happened to it, newest first, the failed build open. */
export const Logs: Story = () => <Scenario view="logs" />;

/**
 * Its Logs, with Kantel's answer to each run and each stop held until a button gives it: answered, lost on the way back
 * (what was asked for was done all the same) or refused. The page can be left and come back to meanwhile.
 */
export const LogsHeld: Story = () => {
	const [open, setOpen] = useState(true);
	const [narrow] = useState(() => window.matchMedia("(max-width: 640px)").matches);
	const [sent, setSent] = useState(0);
	const [keys, setKeys] = useState<ReadonlySet<string>>(new Set());
	/** Ends the request that is on its way, by what its page is to get for it. */
	const end = useRef<(how: "answer" | "lose" | "refuse") => void>(undefined);
	const [source] = useState(() => {
		const made = createComputeFixtures({});
		const { runCommand, stopCommand } = made.sandboxes;
		const held = <T,>(work: () => Promise<T>) =>
			new Promise<T>((resolve, reject) => {
				end.current = (how) => {
					if (how === "refuse") return reject(new Error("The sandbox is running as many commands as it may."));
					work().then((done) => (how === "answer" ? resolve(done) : reject(new TypeError("Failed to fetch"))), reject);
				};
			});
		const sandboxes: SandboxesSource = {
			...made.sandboxes,
			runCommand: (id, line, key) => {
				setSent((count) => count + 1);
				setKeys((before) => new Set(before).add(key));
				return held(() => runCommand?.(id, line, key) as Promise<SandboxCommand>);
			},
			stopCommand: (...one) => held(() => stopCommand?.(...one) as ReturnType<NonNullable<typeof stopCommand>>),
		};
		return { ...made, sandboxes };
	});
	return (
		<div className="flex flex-col gap-3">
			<div className="flex flex-wrap items-center gap-2">
				<Button onClick={() => end.current?.("answer")}>Answer it</Button>
				<Button onClick={() => end.current?.("lose")}>Lose the answer</Button>
				<Button onClick={() => end.current?.("refuse")}>Refuse it</Button>
				<Button onClick={() => setOpen((was) => !was)}>{open ? "Leave the page" : "Come back"}</Button>
				<p className="m-0 text-sm text-muted">
					Runs sent: {sent}, under keys: {keys.size}
				</p>
			</div>
			{open ? (
				<SandboxPage
					source={source.sandboxes}
					snapshots={source.snapshots}
					hosting="self-hosted"
					sandboxId="sbx_7f3k2m9qa1"
					initialView="logs"
					href={(view) => `#${view}`}
					sandboxesHref="#sandboxes"
					now={FIXTURE_NOW}
					narrow={narrow}
				/>
			) : null}
		</div>
	);
};

/** Its egress log. */
export const Egress: Story = () => <Scenario view="egress" />;

/** Its snapshots. */
export const Snapshots: Story = () => <Scenario view="snapshots" />;

/** What's in it now. */
export const Files: Story = () => <Scenario view="files" />;

/** A file too big for Download, which holds it in the page: the CLI's command for it. */
export const FileTooBig: Story = () => <Scenario view="files" filesAt={{ path: "var", file: "backup.tar.gz" }} />;

/** The same file with a link to download it from: Download, whatever its size. */
export const FileLinked: Story = () => (
	<Scenario view="files" filesAt={{ path: "var", file: "backup.tar.gz" }} fileLinks="given" />
);

/** The same file on a host that turns out to have no links: press Download for the CLI's command. */
export const FileUnlinked: Story = () => (
	<Scenario view="files" filesAt={{ path: "var", file: "backup.tar.gz" }} fileLinks="none" />
);

/** A folder that something in the sandbox is writing to: each read of it finds a longer log, a new file and one gone. */
export const FilesChanging: Story = () => {
	const [reads, setReads] = useState(0);
	const [files] = useState(() => {
		let count = 0;
		const log = () =>
			new TextEncoder().encode(Array.from({ length: count * 50 }, (_, at) => `line ${at + 1}\n`).join(""));
		const file = (name: string, sizeBytes = 120): SandboxEntry => ({
			...{ name, path: `home/user/${name}`, kind: "file", sizeBytes },
			modifiedAt: FIXTURE_NOW - 60_000 + count,
		});
		const part = (names: readonly string[]): HistoryPage<SandboxEntry> => ({
			items: names.slice(0, 20).map((name) => file(name, name === "app.log" ? log().byteLength : undefined)),
			...(names.length <= 20 ? {} : { more: async () => part(names.slice(20)) }),
		});
		return {
			list: async () => {
				count += 1;
				setReads(count);
				const names = Array.from({ length: 59 }, (_, at) => `run-${String(at + 1).padStart(2, "0")}.json`);
				return part(["app.log", ...(count > 1 ? [`made-${count}.txt`] : []), ...names.slice(count - 1)]);
			},
			read: async (_id: string, _path: string, { offset, length }: FileRange) => {
				const bytes = log();
				return { bytes: bytes.subarray(offset, offset + length), size: bytes.byteLength };
			},
		};
	});
	return (
		<>
			<p className="text-sm text-muted">Reads of the folder: {reads}</p>
			<Scenario view="files" files={files} />
		</>
	);
};

/** Its desktop, full size in the console. */
export const Desktop: Story = () => <Scenario view="desktop" />;

/** Its browser, full size in the console. */
export const Browser: Story = () => <Scenario view="browser" />;

/** Plain Alpine with Kantel's agent put in: no desktop or browser to offer, so none is; its Image section says so. */
export const NoDesktopImage: Story = () => <Scenario sandboxId="sbx_7c4x1n8ka2" />;

/** Debian with Docker and no desktop: Docker there, the screens not. */
export const DockerNoDesktopImage: Story = () => <Scenario sandboxId="sbx_2m6v9r3kd4" />;

/** The same on a phone. */
export const NoDesktopImagePhone: Story = () => <Scenario sandboxId="sbx_7c4x1n8ka2" narrow />;

/** Its address asks for a desktop the image doesn't have: Overview, never a frame onto an error. */
export const NoDesktopImageAskedForDesktop: Story = () => <Scenario sandboxId="sbx_7c4x1n8ka2" view="desktop" />;

/** The same full size, reached from its address. */
export const DesktopUnavailable: Story = () => <Scenario unavailable="Not available here yet" view="desktop" />;

/** A stopped microVM: no previews, Resume, and its files from its last snapshot. */
export const Stopped: Story = () => <Scenario sandboxId="sbx_2q8w5e1rz4" />;

/** Moving to another host: Moving, and how far it has got, with nothing to do until it runs there. */
export const Moving: Story = () => (
	<Scenario sandboxId="sbx_2q8w5e1rz4" options={{ moving: { sbx_2q8w5e1rz4: "copying" } }} />
);

/** The same on a phone, starting on its new host. */
export const MovingMobile: Story = () => (
	<Scenario sandboxId="sbx_2q8w5e1rz4" options={{ moving: { sbx_2q8w5e1rz4: "starting" } }} narrow />
);
MovingMobile.meta = { width: 390 };

/** Its menu meanwhile: what can't be done now, greyed with why. */
export const MovingMenu: Story = () => (
	<Scenario sandboxId="sbx_2q8w5e1rz4" options={{ moving: { sbx_2q8w5e1rz4: "copying" } }} opened="menu" />
);

/** The menu of a stopped microVM, with Move to host. */
export const StoppedMenu: Story = () => <Scenario sandboxId="sbx_2q8w5e1rz4" opened="menu" />;

/** A stopped one's Files: its latest snapshot's. */
export const StoppedFiles: Story = () => <Scenario sandboxId="sbx_2q8w5e1rz4" view="files" />;

/** Stopped without a snapshot: its files are on its host, and show once it runs. */
export const StoppedUnsavedFiles: Story = () => <Scenario sandboxId="sbx_2q8w5e1rz4" view="files" unsaved />;

/** One that failed: what went wrong, and Resume. */
export const Failed: Story = () => <Scenario sandboxId="sbx_1o9p4a7se6" />;

/** Its menu, with Recover for one a resume can't bring back. */
export const FailedMenu: Story = () => <Scenario sandboxId="sbx_1o9p4a7se6" opened="menu" />;

/**
 * A running microVM whose host isn't connected: Host unreachable in place of Running, why, no previews, SSH or ports,
 * and only Stop, which waits for the host.
 */
export const HostUnreachable: Story = () => <Scenario options={{ hostsAway: ["hst_hetzner_1"] }} />;

/** Its menu on a phone: Stop, and why the rest waits for its host. */
export const HostUnreachableMenuMobile: Story = () => (
	<Scenario options={{ hostsAway: ["hst_hetzner_1"] }} opened="menu" narrow />
);
HostUnreachableMenuMobile.meta = { width: 390 };

/** The same on a phone. */
export const HostUnreachableMobile: Story = () => <Scenario options={{ hostsAway: ["hst_hetzner_1"] }} narrow />;
HostUnreachableMobile.meta = { width: 390 };

/** One lost with its host: what happened, what Kantel kept of it, and only New like this and Delete. */
export const Lost: Story = () => <Scenario options={{ lost: ["sbx_7f3k2m9qa1"] }} />;

/** One lost with a snapshot saved from it on another host: a new sandbox can start from that. */
export const LostWithSnapshot: Story = () => (
	<Scenario sandboxId="sbx_4d8n1x7pe2" options={{ lost: ["sbx_4d8n1x7pe2"] }} />
);

/** One lost where whether a snapshot is left can't be read: it says so, and checks again when asked. */
export const LostUnchecked: Story = () => (
	<Scenario sandboxId="sbx_4d8n1x7pe2" options={{ lost: ["sbx_4d8n1x7pe2"] }} uncheckable />
);

/** The same as with a snapshot, on a phone. */
export const LostWithSnapshotMobile: Story = () => (
	<Scenario sandboxId="sbx_4d8n1x7pe2" options={{ lost: ["sbx_4d8n1x7pe2"] }} narrow />
);
LostWithSnapshotMobile.meta = { width: 390 };

/** Its Logs: what Kantel recorded of its commands, and what became of it. */
export const LostLogs: Story = () => <Scenario options={{ lost: ["sbx_7f3k2m9qa1"] }} view="logs" />;

/** The same on a phone. */
export const LostMobile: Story = () => <Scenario options={{ lost: ["sbx_7f3k2m9qa1"] }} narrow />;
LostMobile.meta = { width: 390 };

/** An isolate: the command for a shell in it, where a microVM has its SSH. */
export const Isolate: Story = () => <Scenario sandboxId="sbx_9a2b6c4dq3" />;

/** The same on a phone. */
export const IsolateMobile: Story = () => <Scenario sandboxId="sbx_9a2b6c4dq3" narrow />;
IsolateMobile.meta = { width: 390 };

/** Stopped, its menu open: Auto-stop and Idle stop greyed, with why. */
export const IsolateStoppedMenu: Story = () => <Scenario sandboxId="sbx_9a2b6c4dq3" state="stopped" opened="menu" />;

/** An isolate made before shapes, which the API gives no resources: shared CPU and the default memory, no disk. */
export const IsolateUnshaped: Story = () => <Scenario sandboxId="sbx_9a2b6c4dq3" unshaped usage="none" />;

/** An isolate's Files: its /workspace, its only files, where the crumbs start and Up stops. */
export const IsolateFiles: Story = () => <Scenario sandboxId="sbx_9a2b6c4dq3" view="files" />;

/** An isolate's Files from an address above /workspace (`?path=/`): clamped to /workspace, never refused. */
export const IsolateFilesFromRoot: Story = () => (
	<Scenario sandboxId="sbx_9a2b6c4dq3" view="files" filesAt={{ path: "" }} />
);

/** An isolate's folder that isn't there (an old link): a line and the way back to /workspace, not Try again. */
export const IsolateFilesGone: Story = () => (
	<Scenario sandboxId="sbx_9a2b6c4dq3" view="files" filesAt={{ path: "workspace/gone" }} />
);

/** An isolate's Files on a phone. */
export const MobileIsolateFiles: Story = () => <Scenario sandboxId="sbx_9a2b6c4dq3" view="files" narrow />;
MobileIsolateFiles.meta = { width: 390 };

/** While it loads. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** When Kantel can't be reached. */
export const Unreachable: Story = () => <Scenario options={{ fail: true }} />;

/** On a phone: no previews, Stop in ⋯, the sections stacked, its mounts last. */
export const Mobile: Story = () => <Scenario narrow />;
Mobile.meta = { width: 390 };

/** A phone's Logs. */
export const MobileLogs: Story = () => <Scenario narrow view="logs" />;
MobileLogs.meta = { width: 390 };

/** A phone's desktop. */
export const MobileDesktop: Story = () => <Scenario narrow view="desktop" />;
MobileDesktop.meta = { width: 390 };
