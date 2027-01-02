// A sandbox: what it is, what state it's in and what that lets it do, in the words its pages use.

import { duration, MINUTE } from "../../primitives/format.ts";
import type { Status } from "../../tokens/tokens.ts";
import type { EgressGrant, EnvironmentRef } from "./environments.ts";
import type { SandboxBase } from "./images.ts";
import type { SandboxMount } from "./mounts.ts";

/**
 * Where a sandbox runs. `isolate`: a V8 isolate (kantel-isolate) running a bash written in TypeScript over its
 * /workspace, up in milliseconds. `microvm`: a Firecracker microVM with its own kernel, root, Docker and /dev/kvm
 * inside.
 */
export type SandboxKind = "isolate" | "microvm";

/** Where a sandbox's files are, and where a command runs unless it is told otherwise. */
export const homeFolder = (kind: SandboxKind): string => (kind === "isolate" ? "/workspace" : "/home/user");

/**
 * A sandbox's state. A stop keeps the disk as a snapshot; `paused` keeps memory too (microVMs only). `moving`: being
 * moved to another host in its pool (its `move` says how far), then started there. `lost`: its host never came back, and
 * its machine and disk went with it, so nothing can be done with it but delete it.
 */
export type SandboxState = "starting" | "running" | "paused" | "stopping" | "stopped" | "moving" | "error" | "lost";

/** The latest snapshot a sandbox has: what a resume or fork starts from. */
export interface SnapshotRef {
	readonly id: string;
	/** When it was taken; absent where the source doesn't say (its record gone), never a guess. */
	readonly takenAt?: number;
}

/** Who made a sandbox: a person's ID, or an API key's. */
export interface SandboxCreator {
	readonly kind: "user" | "api_key";
	readonly id: string;
}

export interface Sandbox {
	readonly id: string;
	/** The name people gave it, in any characters. */
	readonly name: string;
	/** Its address, for its public URLs: `<label>.<account>.<domain>`, its label made from the name it had at first. */
	readonly hostname: string;
	readonly accountId: string;
	readonly kind: SandboxKind;
	/**
	 * The vCPUs and memory it asked for (a fork, its source's), known from the moment it's made: the page shows this until
	 * its host says what it got (`resources`).
	 */
	readonly shape?: { readonly vcpus: number; readonly memoryGb: number };
	/** What its host gave it, where that's known: the page shows this first. */
	readonly resources?: { readonly vcpus: number; readonly memoryGb: number; readonly diskGb: number };
	readonly state: SandboxState;
	/**
	 * It was deleted: the API keeps its record a while, and a read of it says so (its `state` is then `stopped`). A
	 * sandbox's page shows it as deleted, however it learnt of it.
	 */
	readonly deleted?: boolean;
	readonly createdAt: number;
	/** Who made it, by name. */
	readonly createdBy: string;
	/**
	 * Who made it, by ID: a person, or an API key. With the viewer's ID the list says which are theirs and filters by who
	 * made them. Absent where the source doesn't say.
	 */
	readonly creator?: SandboxCreator;
	/** When it last began to run: another where it has been stopped and started since, whether or not that was seen. */
	readonly startedAt?: number;
	/** When auto-stop stops it; absent when it's always on or not running. */
	readonly stopsAt?: number;
	/**
	 * How long it may go unused before its idle stop stops it, in minutes: no command, SSH, desktop, browser or port
	 * traffic. Absent: no idle stop.
	 */
	readonly idleStopMinutes?: number;
	/** How long after each start its auto-stop stops it, in minutes; null when it's always on. Absent: not known. */
	readonly autoStopMinutes?: number | null;
	/** When its idle stop stops it if nobody uses it first; absent with none, or when it isn't running. */
	readonly idleStopsAt?: number;
	/**
	 * Why Kantel stopped or paused it, while it is: `auto-stop` (its time came), `idle-stop` (it went unused), or a
	 * rule's reason. Absent: someone stopped it.
	 */
	readonly stopReason?: string;
	readonly snapshot?: SnapshotRef;
	/** Hosted only: what it has cost this billing period, in US cents. */
	readonly costCents?: number;
	/** CPU use over the last hour, 0 to 1, oldest first: the row's sparkline. */
	readonly usage: readonly number[];
	/**
	 * The host it runs on (or last ran on), where the viewer may know it: a super-admin any host, anyone else one of the
	 * account's own hosts.
	 */
	readonly hostId?: string;
	/** That host's name, with `hostId`. */
	readonly hostName?: string;
	/** The pool it was placed in, by ID; absent for one made before pools, or where the source doesn't say. */
	readonly poolId?: string;
	/** The labels it was given (`ticket=PROJ-12`); absent or empty with none. */
	readonly labels?: Readonly<Record<string, string>>;
	/** How far its move to another host has got, while it's `moving`. */
	readonly move?: SandboxMove;
	/** What went wrong, when it's in `error`, or what became of its host, when it's `lost`. */
	readonly error?: string;
	/**
	 * Why its guest agent isn't answering (out of memory, say), while it runs but doesn't: its calls are refused, and
	 * Recover (a restart that keeps its disk) is offered. Absent while it answers.
	 */
	readonly unresponsive?: string;
	/** What Kantel says to do first about one that isn't working; absent from an older Kantel, or with nothing wrong. */
	readonly nextStep?: "resume" | "recover" | "delete" | "wait";
	/** How many processes its kernel has killed for memory since it booted, where its host says. */
	readonly oomKills?: number;
	/** It runs no commands, whoever asks. Absent: it does, or Kantel doesn't say. */
	readonly noCommands?: boolean;
	/** It can be paused, its memory kept, while it runs. */
	readonly pausable?: boolean;
	/**
	 * Its host isn't connected to Kantel: nothing reaches its machine, and `state` is only what it was last known to be.
	 * Nothing that needs the machine is offered; a stop is, and waits for the host. Absent while its host is connected,
	 * and for a `lost` one, which waits for no host.
	 */
	readonly hostUnreachable?: boolean;
	/** Shared with the organisation it belongs to (an organisation's sandboxes are shared unless made private). */
	readonly shared?: boolean;
	/** The sandbox it was forked from. */
	readonly forkedFrom?: string;
	/**
	 * Its environments, in order: where two set the same variable, secret file or repository path, the later one wins.
	 * Absent or empty: none.
	 */
	readonly environments?: readonly EnvironmentRef[];
	/** Its own egress grants, on top of its environments'. Absent or empty: none. */
	readonly grants?: readonly EgressGrant[];
	/**
	 * The base image it runs on, and how far that is behind the latest on its channel. Kantel never patches a running
	 * sandbox: it moves to the latest base when it restarts on it. Absent where Kantel doesn't say (an isolate).
	 */
	readonly base?: SandboxBase;
	/** Its read-only mounts (experimental), each with whether its files are in place. Absent: none. */
	readonly mounts?: readonly SandboxMount[];
	/** What a microVM's image has, as its guest agent found it; absent until one has said (an older host or image). */
	readonly image?: SandboxImage;
	/** The template it was made from, and whether it started from the template's snapshot or booted fresh. */
	readonly template?: {
		readonly id: string;
		readonly name: string;
		readonly version: number;
		readonly start: "snapshot" | "boot";
	};
}

/** A move to another host under way (the sandbox is `moving`). */
export interface SandboxMove {
	/**
	 * How far it has got: `copying` (its disk goes to the new host) then `starting` (it starts there). A later Kantel may
	 * say others (a running sandbox's `stopping` and `final-copy`): `movePhaseText` words any it doesn't know.
	 */
	readonly phase: string;
	/** The host it is moving to, where Kantel says, and its name where the console knows it. */
	readonly hostId?: string;
	readonly hostName?: string;
	/** Its memory moves too, so it carries on where it was; otherwise it boots on its disk there. */
	readonly keepMemory: boolean;
	/** Why it restarts there although it had memory that might have moved, as Kantel said once it chose the host. */
	readonly restartReason?: string;
	readonly startedAt: number;
}

/** A host a sandbox may move to, and what moving there does to it. */
export interface MoveTarget {
	readonly hostId: string;
	readonly hostName: string;
	/**
	 * `kept`: its memory moves too, so running programs carry on (the hosts match). `restarts`: it boots on its disk
	 * there, and running programs and memory are lost. Absent: Kantel doesn't say (no dry run yet), so it restarts.
	 */
	readonly memory?: "kept" | "restarts";
	/**
	 * How long it is expected to be unavailable while it moves there keeping its memory, in milliseconds, where Kantel
	 * estimates it: its memory's copy.
	 */
	readonly pauseMs?: number;
	/** Why it restarts there although it has memory that might have moved: the hosts' CPU or runtime differ, say. */
	readonly restartReason?: string;
}

/** What a move asks for: the host, and whether to keep its memory where that host can (`MoveTarget.memory`). */
export interface MoveChoice {
	readonly hostId: string;
	readonly keepMemory: boolean;
}

/** One thing an image has or lacks: what the guest agent found, or why it isn't there. */
export interface SandboxFeature {
	readonly available: boolean;
	/** What was found, such as "Xtigervnc, Openbox, Selkies". */
	readonly detail?: string;
	/** Why not, in a few words, such as "No desktop in this image". */
	readonly reason?: string;
}

/**
 * What a microVM's image has, as the guest agent Kantel runs in it found it when it last started: any Linux image runs,
 * and what it lacks (a desktop, a browser, Docker) is shown as missing rather than offered.
 */
export interface SandboxImage {
	/** Its OS's name, such as "Debian GNU/Linux 13 (trixie)". */
	readonly os: string;
	/** `/etc/os-release`'s ID, such as `alpine`. */
	readonly osId: string;
	/** `x86_64` or `aarch64`. */
	readonly arch: string;
	readonly libc: "glibc" | "musl" | "none";
	/** The shell commands run in; absent, there is none (argv only). */
	readonly shell?: string;
	/** PID 1: the image's systemd, or Kantel's own init. */
	readonly init: "systemd" | "kantel";
	/** Kantel put its agent into the image at boot rather than the image shipping it. */
	readonly injected: boolean;
	readonly agentVersion: string;
	readonly desktop: SandboxFeature;
	readonly browser: SandboxFeature;
	readonly docker: SandboxFeature;
	/** `/dev/kvm` opens inside, for nested VMs. */
	readonly kvm: boolean;
}

/** What the console says for each feature an image lacks when the agent gives no reason of its own. */
export const IMAGE_LACKS: Readonly<Record<"desktop" | "browser" | "docker", string>> = {
	desktop: "No desktop in this image",
	browser: "No browser in this image",
	docker: "No Docker in this image",
};

/** Why the sandbox's image lacks a feature, in a few words; undefined when it has it or nothing is known yet. */
export function imageLacks(
	sandbox: Pick<Sandbox, "image">,
	feature: "desktop" | "browser" | "docker",
): string | undefined {
	const found = sandbox.image?.[feature];
	if (found === undefined || found.available) return undefined;
	return found.reason ?? IMAGE_LACKS[feature];
}

/**
 * The one screen a sandbox offers: its desktop, where its image has one, since its browser runs on that desktop and
 * shows the same picture; otherwise its browser, where it has one; undefined for neither. Unknown counts as there.
 */
export function sandboxScreen(sandbox: Pick<Sandbox, "image">): "desktop" | "browser" | undefined {
	if (imageLacks(sandbox, "desktop") === undefined) return "desktop";
	if (imageLacks(sandbox, "browser") === undefined) return "browser";
	return undefined;
}

export const SANDBOX_STATE_LABELS: Readonly<Record<SandboxState, string>> = {
	starting: "Starting",
	running: "Running",
	paused: "Paused",
	stopping: "Stopping",
	stopped: "Stopped",
	moving: "Moving",
	error: "Error",
	lost: "Lost",
};

/** What a running sandbox whose guest agent doesn't answer shows for its state, in the error colour. */
export const UNRESPONSIVE_LABEL = "Unresponsive";

/** What a sandbox whose host isn't connected shows for its state, in the warning colour: its real state is unknown. */
export const HOST_UNREACHABLE_LABEL = "Host unreachable";

export const HOST_UNREACHABLE_STATUS: Status = "approval";

/** What the sandbox's page says of a sandbox whose host isn't connected. */
export const HOST_UNREACHABLE_NOTICE =
	"Its host isn't connected, so it can't be reached. This is what it was last known to be.";

/**
 * Whether a sandbox shows "Host unreachable" in place of its state: one with a machine that may be up (starting,
 * running, stopping, paused) whose host isn't connected. A stopped one, or one in error, keeps its state, which nothing
 * on the host can change.
 */
export const showsHostUnreachable = (sandbox: Pick<Sandbox, "state" | "hostUnreachable">): boolean =>
	sandbox.hostUnreachable === true && sandbox.state !== "stopped" && sandbox.state !== "error";

/** The status colour each state shows in. */
export const SANDBOX_STATE_STATUS: Readonly<Record<SandboxState, Status>> = {
	starting: "working",
	running: "done",
	paused: "waiting",
	stopping: "working",
	stopped: "idle",
	moving: "working",
	error: "error",
	lost: "error",
};

export const SANDBOX_KIND_LABELS: Readonly<Record<SandboxKind, string>> = {
	isolate: "Isolate",
	microvm: "MicroVM",
};

/** A sandbox is between states (moving to another host among them), so the page reads it again soon. */
export const sandboxMoving = (state: SandboxState): boolean =>
	state === "starting" || state === "stopping" || state === "moving";

/** What a move's phase says it is doing, as a sentence's start: "Copying its disk". */
const MOVE_PHASES: ReadonlyMap<string, string> = new Map([
	["copying", "Copying its disk"],
	["stopping", "Stopping it for the last copy"],
	["final-copy", "Copying its last changes"],
	["starting", "Starting it"],
]);

/**
 * A move's phase in words: "Copying its disk", "Starting it". A phase this console doesn't know reads as Kantel names
 * it, in sentence case ("final-check" is "Final check").
 */
export function movePhaseText(phase: string): string {
	const known = MOVE_PHASES.get(phase);
	if (known !== undefined) return known;
	const words = phase.replace(/[-_]+/g, " ").trim();
	return words === "" ? "Moving" : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/**
 * Why a microVM can't be moved to another host now, in the menu's few words; undefined where it can: running, stopped or
 * paused (a running or paused one boots on its disk there unless its memory can move; a running one is copied as it
 * runs, then stopped for a last copy), on a host the viewer knows (its pool's other hosts are listed from it), connected.
 */
export function whyNoMove(sandbox: Pick<Sandbox, "state" | "hostId" | "hostUnreachable">): string | undefined {
	if (sandbox.hostUnreachable === true) return HOST_UNREACHABLE_LABEL;
	if (sandbox.state !== "running" && sandbox.state !== "stopped" && sandbox.state !== "paused")
		return SANDBOX_STATE_LABELS[sandbox.state];
	return sandbox.hostId === undefined ? "Shared host" : undefined;
}

/** What of a sandbox says when it stops by itself. */
type StopsBy = Pick<Sandbox, "state" | "stopsAt" | "autoStopMinutes" | "idleStopMinutes">;

/** Whether it runs, or is about to: nothing stops any other by itself. */
const counts = ({ state }: Pick<Sandbox, "state">): boolean => state === "running" || state === "starting";

/** How long it may go unused, in the list's few words: "30m idle"; undefined with no idle stop. */
export const idleLimitText = ({ idleStopMinutes }: StopsBy): string | undefined =>
	idleStopMinutes === undefined ? undefined : `${duration(idleStopMinutes * MINUTE)} idle`;

/**
 * When it stops by itself, in the list's few words. By its auto-stop: "6h 10m", "9m", "45s" in its last minute, "Now", and
 * while it starts, when the API has no time for it yet, how long it will run ("1h"). By its idle stop alone: "30m idle".
 * By neither: "Always on". A dash where it isn't running, or nothing says yet.
 */
export function stopsInText(sandbox: StopsBy, now: number): string {
	if (!counts(sandbox)) return "–";
	const { stopsAt, autoStopMinutes } = sandbox;
	if (stopsAt === undefined) {
		const starting = sandbox.state === "starting";
		if (typeof autoStopMinutes === "number") return starting ? duration(autoStopMinutes * MINUTE) : "–";
		const idle = idleLimitText(sandbox);
		if (idle !== undefined) return idle;
		// An older gateway doesn't say its auto-stop: one running with no stop ahead has none.
		return starting && autoStopMinutes === undefined ? "–" : "Always on";
	}
	const left = stopsAt - now;
	if (left <= 0) return "Now";
	// Whole minutes until the last, the only one whose seconds matter: they would change the row every second.
	const step = left > MINUTE ? MINUTE : 1000;
	return duration(Math.ceil(left / step) * step);
}

/**
 * The same with its idle stop beside it, for a phone, which has no tooltip to name it in: "6h 10m or 30m idle". Only where
 * that is the shorter of the two. Any other time the auto-stop comes first for a sandbox in use, and "30m or 30m idle" says
 * one thing twice.
 */
export function stopsInOrIdleText(sandbox: StopsBy, now: number): string {
	const stops = stopsInText(sandbox, now);
	const { stopsAt, autoStopMinutes, idleStopMinutes } = sandbox;
	const left =
		stopsAt !== undefined ? stopsAt - now : typeof autoStopMinutes === "number" ? autoStopMinutes * MINUTE : 0;
	const shorter = counts(sandbox) && idleStopMinutes !== undefined && idleStopMinutes * MINUTE < left;
	return shorter ? `${stops} or ${idleLimitText(sandbox)}` : stops;
}

/**
 * The same as a sentence, for its page: "Stops in 52m", "Stops 1h after it starts", "Stopping now", "Always on".
 * Undefined where there's nothing to say, or its idle stop says it all (`idleStopText`).
 */
export function autoStopText(sandbox: StopsBy, now: number): string | undefined {
	const text = stopsInText(sandbox, now);
	if (text === "–" || text === idleLimitText(sandbox)) return undefined;
	if (text === "Always on") return text;
	if (text === "Now") return "Stopping now";
	return sandbox.stopsAt === undefined ? `Stops ${text} after it starts` : `Stops in ${text}`;
}

/**
 * Its idle stop, for its page: "Idle stop in 28m" while it runs, "Idle stop now" once due, "Idle stop after 30m" before
 * its time counts; undefined without one or when it isn't running.
 */
export function idleStopText(
	sandbox: Pick<Sandbox, "state" | "idleStopMinutes" | "idleStopsAt">,
	now: number,
): string | undefined {
	if (sandbox.idleStopMinutes === undefined || !counts(sandbox)) return undefined;
	if (sandbox.idleStopsAt === undefined) return `Idle stop after ${duration(sandbox.idleStopMinutes * MINUTE)}`;
	const left = sandbox.idleStopsAt - now;
	if (left <= 0) return "Idle stop now";
	return `Idle stop in ${duration(Math.ceil(left / MINUTE) * MINUTE)}`;
}

/** Why a stopped or paused sandbox stopped, in words, where Kantel stopped it: "Stopped by its idle stop". */
export function stoppedByText(sandbox: Pick<Sandbox, "state" | "stopReason" | "idleStopMinutes">): string | undefined {
	if ((sandbox.state !== "stopped" && sandbox.state !== "paused") || sandbox.stopReason === undefined) return undefined;
	const verb = sandbox.state === "paused" ? "Paused" : "Stopped";
	if (sandbox.stopReason === "idle-stop") {
		return sandbox.idleStopMinutes === undefined
			? `${verb} by its idle stop`
			: `${verb} after ${duration(sandbox.idleStopMinutes * MINUTE)} unused`;
	}
	if (sandbox.stopReason === "auto-stop") return `${verb} by its auto-stop`;
	return `${verb}: ${sandbox.stopReason}`;
}

/**
 * What a state lets a person do, in the order the actions menu lists them. A running sandbox whose guest agent doesn't
 * answer (`unresponsive`) can't be connected to or forked, only stopped or recovered. One whose host isn't connected
 * (`hostUnreachable`) can only be stopped: everything else needs its host, and a stop waits for it. A lost one takes
 * none of them.
 */
export function sandboxActions(
	state: SandboxState,
	unresponsive = false,
	hostUnreachable = false,
): {
	readonly connect: boolean;
	readonly stop: boolean;
	readonly pause: boolean;
	readonly resume: boolean;
	readonly fork: boolean;
	readonly recover: boolean;
} {
	const stop = state === "running" || state === "paused";
	if (hostUnreachable) return { connect: false, stop, pause: false, resume: false, fork: false, recover: false };
	const answering = state === "running" && !unresponsive;
	return {
		connect: answering,
		stop,
		pause: answering,
		resume: state === "stopped" || state === "paused" || state === "error",
		fork: answering || state === "stopped" || state === "paused" || state === "error",
		recover: state === "error" || (state === "running" && unresponsive),
	};
}

/**
 * Whether one that failed may start again, by the step Kantel names: a resume or a recovery, and not one only to delete,
 * one its host no longer has (`wait`), or a step this console doesn't know. An older Kantel names none. Any other may.
 */
export const mayStart = ({ state, nextStep }: Pick<Sandbox, "state" | "nextStep">): boolean =>
	state !== "error" || nextStep === undefined || nextStep === "resume" || nextStep === "recover";

/**
 * The one button that gets a sandbox running again, Resume or Recover; undefined where neither would. It is the step
 * Kantel names, or from an older one that names none, Resume wherever it can be. `recover` is whether Recover goes in its
 * menu beside a Resume, for one a resume can't bring back.
 */
export function sandboxStep(sandbox: Pick<Sandbox, "state" | "unresponsive" | "hostUnreachable" | "nextStep">): {
	readonly first: "resume" | "recover" | undefined;
	readonly recover: boolean;
} {
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const { nextStep } = sandbox;
	if (!mayStart(sandbox)) return { first: undefined, recover: false };
	const named = (nextStep === "resume" || nextStep === "recover") && can[nextStep] ? nextStep : undefined;
	const first = named ?? (can.resume ? "resume" : can.recover ? "recover" : undefined);
	return { first, recover: can.recover && first !== "recover" };
}

/**
 * Whether a sandbox is read live: only while it runs, or has just stopped answering. A stopped, paused or starting one
 * isn't read; its row draws a faint flat line, still a way into its metrics.
 */
export const showsCpu = (box: Pick<Sandbox, "state">): boolean =>
	box.state === "running" || box.state === "stopping" || box.state === "error";
