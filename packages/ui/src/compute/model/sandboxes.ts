// Reading and changing sandboxes: making one, its commands, ports, files and usage, and how often a page reads again.

import { MINUTE } from "../../primitives/format.ts";
import type { SandboxSshKey } from "./cli.ts";
import type { SandboxEnvironmentsSource } from "./environments.ts";
import type { HostState, Pool } from "./hosts.ts";
import { type MoveChoice, type MoveTarget, type Sandbox, type SandboxKind, sandboxMoving } from "./sandbox.ts";
import type { SandboxShape, SandboxShapes } from "./sandbox-shapes.ts";
import type { SandboxScreenView } from "./sandbox-views.ts";
import type { FilePart, FileRange, FileUpload, SnapshotEntry } from "./snapshots.ts";

export interface CreateSandboxInput {
	readonly accountId: string;
	readonly name?: string;
	/** `auto`: a microVM where a host it may go on runs them, else an isolate, as Kantel finds when it places it. */
	readonly kind: SandboxKind | "auto";
	/**
	 * What it gets: vCPUs and memory for a microVM, and a disk where one was chosen; memory alone for an isolate (it
	 * shares its account's VM's CPU). Absent: the deployment's default.
	 */
	readonly shape?: SandboxShape;
	/** A saved snapshot to start from. */
	readonly fromSnapshot?: string;
	/** Minutes until auto-stop; undefined is always on. */
	readonly autoStopMinutes?: number;
	/** Minutes unused before its idle stop; undefined is none. */
	readonly idleStopMinutes?: number;
	/** The environments it starts with, by ID, in order: the later one wins where two set the same thing. */
	readonly environmentIds?: readonly string[];
	/** The template it is made from (experimental): its newest built snapshot, or a fresh boot of its image. */
	readonly templateId?: string;
	/** The host it goes on, which it then stays on. Absent: Kantel picks. */
	readonly hostId?: string;
	/**
	 * The pool it goes in (`Pool`'s ID), one of the account's other than its default: its host is that pool's. Absent: the
	 * default, which is the account's default pool for its own hosts and the deployment's for shared ones.
	 */
	readonly poolId?: string;
}

/** A host New sandbox may put a sandbox on: one of the account's own, or for a super-admin a shared one. */
export interface HostChoice {
	readonly id: string;
	readonly name: string;
	readonly state: HostState;
	/** The sandbox types it runs. */
	readonly kinds: readonly SandboxKind[];
	/** One of the deployment's shared hosts, rather than the account's own. */
	readonly shared: boolean;
	/** The pool it is in (`Pool`'s ID), where Kantel says. */
	readonly poolId?: string;
}

/** Something that happened to a sandbox, as Kantel recorded it. */
export interface SandboxEvent {
	readonly id: string;
	readonly at: number;
	/** The API's `EventType`, such as `sandbox.oom_kill`. */
	readonly type: string;
	/** Why, where Kantel says. */
	readonly reason?: string;
}

/** A command line to run, and the folder to run it in: the sandbox's home folder where it names none. */
export interface CommandLine {
	readonly command: string;
	readonly cwd?: string;
}

/** A command that ran in a sandbox, for its history. */
export interface SandboxCommand extends CommandLine {
	readonly id: string;
	readonly startedAt: number;
	readonly state: CommandEnd["state"];
	readonly durationMs?: number;
	readonly exitCode?: number;
	readonly mayBeRunning?: CommandEnd["mayBeRunning"];
	/** Who or what ran it: a person, an API key's name. Empty where Kantel doesn't say. */
	readonly by: string;
	/** The end of what it printed: a few kilobytes of each stream, or all of it. */
	readonly stdout: string;
	readonly stderr: string;
	/** There is more of it than that, to read with `CommandOutputSource`. */
	readonly outputCut: boolean;
}

export type CommandStream = "stdout" | "stderr";

/** Where a command has got to: how it ended, or that it runs. */
export interface CommandEnd {
	readonly state: "running" | "exited" | "killed" | "timed_out";
	readonly durationMs?: number;
	readonly exitCode?: number;
	/** Killed, but its host hasn't been told, so it may still run: stopped again, it is told again. */
	readonly mayBeRunning?: true;
}

/** Bytes of a stream from `offset`, how many there are of it now, and whether it went on past what Kantel keeps. */
export interface CommandOutputPart {
	readonly bytes: Uint8Array;
	readonly offset: number;
	readonly size: number;
	readonly truncated: boolean;
}

/** Part of a stream: with `last`, its last so many bytes, but for a gateway from before that, which answers the range. */
export interface OutputRange extends FileRange {
	readonly last?: number;
}

/** What a command printed, a part at a time, and as it prints it. `signal` lets go of a call. */
export interface CommandOutputSource {
	read(
		sandboxId: string,
		commandId: string,
		stream: CommandStream,
		range: OutputRange,
		signal: AbortSignal,
	): Promise<CommandOutputPart>;
	/** Answers once there is more of a stream than `from`, or it has ended, or after a while with neither. */
	follow(
		sandboxId: string,
		commandId: string,
		from: { readonly [stream in CommandStream]: number },
		signal: AbortSignal,
	): Promise<{ readonly end: CommandEnd } & { readonly [stream in CommandStream]?: CommandOutputPart }>;
}

/** One of a sandbox's screens, opened for a frame in the console. */
export interface SandboxScreen {
	/** Its address, whose token is short-lived. Absent where there's nothing real to show: the console draws a stand-in. */
	readonly url?: string;
	/** Why it can't open, in a few words ("Not available here yet"). */
	readonly unavailable?: string;
}

/** A port in a sandbox with an HTTPS URL of its own. */
export interface SandboxPort {
	readonly port: number;
	/** Its URL, without the token a private one's link carries when it's first exposed. */
	readonly url: string;
	/** Anyone with the URL may open it. Private: only with the token from when it was exposed. */
	readonly public: boolean;
	readonly createdAt: number;
}

/** A file or folder in a running sandbox, as a snapshot's are: its path from the root, with no leading slash. */
export type SandboxEntry = SnapshotEntry;

/** What a sandbox or a host used over one interval. */
export interface UsagePoint {
	/** When the reading was taken, at the end of its interval, in ms since the epoch. */
	readonly at: number;
	/** CPU use over it, 0 to 1 of what it has: a sandbox's vCPUs, a host's. The unit of `Sandbox.usage`. */
	readonly cpu: number;
	readonly memUsedBytes: number;
	/**
	 * Where the point is a mean over its interval (a day's or a week's): the highest CPU and memory reading in it, which
	 * can be twice the mean or more. Absent on a reading as it came, which is its own highest.
	 */
	readonly cpuMax?: number;
	readonly memMaxBytes?: number;
	/** Its disk in use, where its host says: a host's always, a sandbox's where its host reads its filesystem. */
	readonly diskUsedBytes?: number;
	/**
	 * How much of the interval its work waited on disk IO, 0 to 1 (Linux's IO pressure, `some`): a sandbox's where its
	 * host reads it. Absent: not measured, not none.
	 */
	readonly ioPressure?: number;
}

/** Usage points at a steady interval, oldest first, with what they're measured against. */
export interface UsageSeries {
	readonly intervalMs: number;
	/** The most memory there is: a sandbox's limit, a host's total. */
	readonly memLimitBytes?: number;
	/** Its disk: a host's, or a sandbox's where its host reads its filesystem. */
	readonly diskTotalBytes?: number;
	readonly points: readonly UsagePoint[];
}

/** How far back a sandbox's metrics look: the last hour, day or week. */
export type UsageRange = "1h" | "24h" | "1w";

/** One of the busiest processes in a running sandbox, as `ps` says. */
export interface SandboxProcess {
	readonly pid: number;
	/** Its command line, whole. */
	readonly command: string;
	/** Its CPU, as a share of one vCPU in percent: 150 is one and a half. */
	readonly cpuPercent: number;
	/** Its resident memory, in bytes. */
	readonly memoryBytes: number;
}

/**
 * Reads the points newer than `since` (ms since the epoch). The live graphs call it every few seconds with the newest
 * point they have, so an answer is only what's new. `accountId`: the account it is in, where the graph knows it.
 */
export type UsageRead = (id: string, since: number, accountId?: string) => Promise<UsageSeries>;

/** Part of a history, newest first, or of a folder: `more` reads the next part, and is absent from the last. */
export interface HistoryPage<T> {
	readonly items: readonly T[];
	readonly more?: () => Promise<HistoryPage<T>>;
}

export interface SandboxesSource {
	/**
	 * What New sandbox's sliders may choose, from the hosts the account may use (with `hostId` that one host, with
	 * `poolId` that pool's hosts), and what each costs. Absent: `DEFAULT_SANDBOX_SHAPES`.
	 */
	shapes?(accountId: string, hostId?: string, poolId?: string): Promise<SandboxShapes>;
	/**
	 * The account's pools, for New sandbox's pool picker, which it shows only for more than one. Absent: no picker, and
	 * a sandbox goes in the default pool.
	 */
	pools?(accountId: string): Promise<readonly Pool[]>;
	/**
	 * The hosts New sandbox may put a sandbox on, for its host picker: the account's own, and for a super-admin the
	 * shared ones. Absent, or none: no picker, and Kantel picks.
	 */
	hosts?(accountId: string): Promise<readonly HostChoice[]>;
	/** The account's sandboxes. `show` gets those read so far, where they come in parts; `signal` stops the read. */
	list(
		accountId: string,
		show?: (soFar: readonly Sandbox[]) => void,
		signal?: AbortSignal,
	): Promise<readonly Sandbox[]>;
	/**
	 * Follows the account's sandboxes live: `changed` with a sandbox's ID each time one changes state, whoever changed it
	 * (the CLI, the API, an auto-stop), and `deleted` when it was deleted; with none each time the feed reconnects, when
	 * anything may have changed meanwhile. The pages read what changed again on each. Answers a function that stops.
	 * Absent: the pages read again on a timer alone (`sandboxesPollMs`).
	 */
	watch?(accountId: string, changed: (sandboxId?: string, deleted?: boolean) => void): () => void;
	/**
	 * Whether that feed is alive now, so `watch` says whatever changes: the pages then read again on a timer only every
	 * `FOLLOWED_POLL_MS`. Absent: it never is.
	 */
	following?(accountId: string): boolean;
	create(input: CreateSandboxInput): Promise<Sandbox>;
	stop(id: string): Promise<Sandbox>;
	/** Stops its machine and keeps its memory, for `resume` to carry on from. */
	pause(id: string): Promise<Sandbox>;
	resume(id: string): Promise<Sandbox>;
	/** A copy of it: as it is now while it runs, else from its newest snapshot, or from the one of its own given. */
	fork(id: string, snapshotId?: string): Promise<Sandbox>;
	/** Restarts a sandbox's machine that doesn't answer; the disk is kept. */
	recover(id: string): Promise<Sandbox>;
	/**
	 * Makes an isolate a microVM with the same ID, its files (in `/home/user/workspace`, with `/workspace` linked there),
	 * env, environments and grants, and answers it once it runs; a stopped one comes back running. A failure leaves the
	 * isolate as it was. Absent: the console doesn't offer it.
	 */
	upgrade?(id: string): Promise<Sandbox>;
	/**
	 * Restarts a sandbox on the latest version of its base image: Kantel saves its disk, stops it and starts it again,
	 * so running processes and memory are lost and its files stay. Absent: the console doesn't offer it.
	 */
	restartOnLatest?(id: string): Promise<Sandbox>;
	/**
	 * The hosts a microVM may move to: the other hosts of its pool that can run it, each with what a move there does to
	 * its memory where Kantel says. Absent, or without `move`: the console doesn't offer Move to host.
	 */
	moveTargets?(sandbox: Sandbox): Promise<readonly MoveTarget[]>;
	/**
	 * Moves a sandbox to another host in its pool, with its ID, settings and URLs, and answers it once it runs there. It
	 * is `moving` meanwhile. A failure leaves it where and as it was, and says why.
	 */
	move?(id: string, choice: MoveChoice): Promise<Sandbox>;
	/** Deletes the sandbox and every snapshot of it, for good. */
	remove(id: string): Promise<void>;
	/** Opens one of a microVM's screens, for the page that shows it: a gateway may ask the sandbox's machine for it. */
	screen(id: string, view: SandboxScreenView): Promise<SandboxScreen>;
	/**
	 * Signs the CLI in to the Kantel this console belongs to, once, before `kantel ssh` works: `kantel login --url
	 * <gateway>`. Absent where there's no gateway to name (a page with no origin).
	 */
	readonly cliLogin?: string;
	/**
	 * SSH without the CLI: lets `publicKey` (one OpenSSH public key) in, or, without one, a key pair Kantel makes and
	 * answers once. Absent: the page offers the CLI's command only.
	 */
	sshKey?(id: string, publicKey?: string): Promise<SandboxSshKey>;
	/**
	 * The commands run in it. `newer`: only those started since then, and these by ID as they are now, to bring a history
	 * already read up to date; `except`, those of them it has the end of, which needn't be read again but may be.
	 */
	history(
		id: string,
		newer?: { readonly since: number; readonly also: readonly string[]; readonly except?: readonly string[] },
	): Promise<HistoryPage<SandboxCommand>>;
	/** What happened to it, of every type. */
	events(id: string, accountId: string): Promise<HistoryPage<SandboxEvent>>;
	readonly commandOutput: CommandOutputSource;
	/**
	 * Starts a command line in its shell, and answers it as it starts: it runs on whoever looks. One starting runs it once
	 * it is up. `key` is this run's own (`newRequestKey`): asked again under it, for the same line, it is answered the one
	 * that started, if it did, and never runs a second. Absent: the console runs none.
	 */
	runCommand?(id: string, line: CommandLine, key: string): Promise<SandboxCommand>;
	/**
	 * Ends a running command and what it started, or tells its host again (`mayBeRunning`); one that has ended answers how
	 * it did. Absent: the console offers no Stop.
	 */
	stopCommand?(id: string, commandId: string): Promise<CommandEnd>;
	/** One sandbox, for its page. */
	get(id: string): Promise<Sandbox>;
	/** Its environments, with what each loses to a later one, and attaching and detaching them. Absent: none offered. */
	readonly environments?: SandboxEnvironmentsSource;
	/** Minutes until auto-stop stops it, from now; undefined keeps it always on. */
	setAutoStop?(id: string, minutes: number | undefined): Promise<Sandbox>;
	/**
	 * Minutes unused before its idle stop stops it, counting from now; undefined turns it off. Absent: the console
	 * offers no idle stop.
	 */
	setIdleStop?(id: string, minutes: number | undefined): Promise<Sandbox>;
	/** Its CPU, memory and disk every few seconds, for the live graphs. Absent: they draw `usage` and don't move. */
	readonly usageSeries?: UsageRead;
	/**
	 * Its metrics over the last hour, day or week, for its metrics dialog: points at an interval that suits the range.
	 * Absent: the dialog draws what the live read has.
	 */
	usageHistory?(id: string, range: UsageRange): Promise<UsageSeries>;
	/**
	 * A running microVM's busiest processes, by CPU, most first; undefined where its host or guest agent is from before
	 * they could be listed. Absent, or undefined: the dialog says its host can't list them yet. An isolate's aren't asked
	 * for.
	 */
	processes?(id: string): Promise<readonly SandboxProcess[] | undefined>;
	/** Gives it a new name; its address (subdomain) stays as it was. Absent: the list offers no rename. */
	rename?(id: string, name: string): Promise<Sandbox>;
	/** Its ports with a URL. Absent where the host can't list them: the page has no Ports. */
	ports?(id: string): Promise<readonly SandboxPort[]>;
	/** Gives a port a URL, or changes whether it's public. A private port's answer has its token in the URL, once. */
	exposePort?(id: string, port: number, isPublic: boolean): Promise<SandboxPort>;
	/** Its URL stops working at once. */
	hidePort?(id: string, port: number): Promise<void>;
	/**
	 * A running sandbox's files, read from its host on demand: a part of one folder's entries at a time, in any order, and
	 * one part of a file at a time. Absent: the Files tab shows its latest snapshot.
	 */
	files?: {
		list(id: string, path: string): Promise<HistoryPage<SandboxEntry>>;
		read(id: string, path: string, range: FileRange): Promise<FilePart>;
		/** A link the browser downloads a file from as it is, of any size. Absent where the deployment has none. */
		downloadLink?(id: string, path: string): Promise<string | undefined>;
		/**
		 * Puts a file at a path, whole or not at all. Fails with `FileThereError` where one is there, and with
		 * `FileTooLargeError` for one this can't take. Absent: the console offers no upload.
		 */
		upload?(id: string, path: string, file: Blob, how: FileUpload): Promise<void>;
	};
}

/**
 * How often a page reads again while a sandbox it shows runs, or has its host away, and no live feed is there to say when
 * a host goes or comes back.
 */
export const HOST_CHECK_POLL_MS = 15_000;

/**
 * How often a single sandbox's page reads again while its live feed is alive (and an idle list with no live feed): only
 * for what the feed doesn't say (a name, a label or a stop time changed elsewhere, an idle stop put off by use, the
 * latest snapshot, the cost).
 */
export const FOLLOWED_POLL_MS = 2 * MINUTE;

/**
 * How often the account's full Sandboxes list reads again while its live feed is alive: state, health, moves, creates
 * and deletes arrive on the SSE feed (and any missed burst triggers a non-resumed `hello` resync), so a full re-page is
 * only a backstop for non-state metadata changed outside this tab.
 */
export const FOLLOWED_LIST_POLL_MS = 10 * MINUTE;

/**
 * How often a page reads again while a sandbox it shows is between states and its live feed, which says when it gets
 * there, isn't alive; more often where the source has none.
 */
export const movingPollMs = (source: Pick<SandboxesSource, "watch">): number =>
	source.watch === undefined ? 1_000 : 5_000;

/**
 * How long a page showing `sandboxes` waits before it reads them again: `movingMs` while any is between states, else
 * `HOST_CHECK_POLL_MS` while any runs or has its host away, else `FOLLOWED_POLL_MS`, as one may have been made or
 * resumed with nothing here told of it. A page frozen at one time (`frozen`, a story's) waits for the first alone.
 * While the live feed is alive, `readOnTimer` leaves most of these out.
 */
export function sandboxesPollMs(
	sandboxes: readonly Pick<Sandbox, "state" | "hostUnreachable">[],
	movingMs: number,
	frozen = false,
): number | undefined {
	if (sandboxes.some((box) => sandboxMoving(box.state))) return movingMs;
	if (frozen) return undefined;
	return sandboxes.some((box) => box.state === "running" || box.hostUnreachable === true)
		? HOST_CHECK_POLL_MS
		: FOLLOWED_POLL_MS;
}
