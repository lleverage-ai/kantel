// The compute console's model (experimental): what its pages show about accounts, sandboxes, snapshots, API keys, the
// egress proxy, webhooks, OpenTelemetry export, hosts and the plan, and the calls they make. These are the pages'
// own records, shaped for what they show; the console maps the public compute API's records onto them, and stories
// and the console's sample data serve them from `./fixtures.ts`. A page takes only the part of `ComputeSource` it
// calls, so a host can bind one page at a time as the API grows.

import { DAY, duration, HOUR, MINUTE } from "../primitives/format.ts";
import type { Status } from "../tokens/tokens.ts";
import type { AccountsSource } from "./model/accounts.ts";
import type { BillingSource } from "./model/billing.ts";
import type { DeviceLoginsSource } from "./model/devices.ts";
import type { EgressSource, ProxySource } from "./model/egress.ts";
import type {
	EgressGrant,
	EnvironmentRef,
	EnvironmentsSource,
	SandboxEnvironmentsSource,
} from "./model/environments.ts";
import type { HostState, HostsSource, Pool } from "./model/hosts.ts";
import type { BaseImagesSource, SandboxBase } from "./model/images.ts";
import type { ApiKeysSource, PersonalTokensSource } from "./model/keys.ts";
import type { MountsSource, SandboxMount } from "./model/mounts.ts";
import type { StickyDisksSource } from "./model/sticky-disks.ts";
import type { TelemetrySource } from "./model/telemetry.ts";
import type { TemplatesSource } from "./model/templates.ts";
import type { WebhooksSource } from "./model/webhooks.ts";
import type { RunnersSource } from "./runners.ts";

export * from "./model/accounts.ts";
export * from "./model/billing.ts";
export * from "./model/devices.ts";
export * from "./model/egress.ts";
export * from "./model/environments.ts";
export * from "./model/hosts.ts";
export * from "./model/images.ts";
export * from "./model/keys.ts";
export * from "./model/mounts.ts";
export * from "./model/sticky-disks.ts";
export * from "./model/telemetry.ts";
export * from "./model/templates.ts";
export * from "./model/webhooks.ts";

/**
 * How this Kantel is run. `self-hosted`: an operator runs the control plane and adds their own hosts; there's no
 * plan or bill, and the super-admin manages hosts. `hosted`: Kantel runs it as a paid service, with plans, limits and
 * a cost per sandbox (a demo: no payment is taken).
 */
export type HostingMode = "self-hosted" | "hosted";

// ---------------------------------------------------------------------------------------------------------------------
// Sandboxes

/**
 * Where a sandbox runs. `isolate`: a V8 isolate (kantel-isolate) running a bash written in TypeScript over its /workspace, up in milliseconds. `microvm`: a
 * Firecracker microVM with its own kernel, root, Docker and /dev/kvm inside.
 */
export type SandboxKind = "isolate" | "microvm";

/**
 * A sandbox's state. A stop keeps the disk as a snapshot; `paused` keeps memory too (microVMs only). `moving`: being
 * moved to another host in its pool (its `move` says how far), then started there. `lost`: its host never came back, and
 * its machine and disk went with it, so nothing can be done with it but delete it.
 */
export type SandboxState = "starting" | "running" | "paused" | "stopping" | "stopped" | "moving" | "error" | "lost";

export type SandboxSize = "small" | "medium" | "large" | "xlarge";

export interface SandboxSizeSpec {
	readonly size: SandboxSize;
	readonly label: string;
	readonly vcpus: number;
	readonly memoryGb: number;
	readonly diskGb: number;
	/** Hosted only: US cents an hour while it runs. */
	readonly centsPerHour?: number;
}

export const SANDBOX_SIZES: readonly SandboxSizeSpec[] = [
	{ size: "small", label: "Small", vcpus: 2, memoryGb: 4, diskGb: 40, centsPerHour: 2 },
	{ size: "medium", label: "Medium", vcpus: 4, memoryGb: 8, diskGb: 60, centsPerHour: 4 },
	{ size: "large", label: "Large", vcpus: 8, memoryGb: 16, diskGb: 120, centsPerHour: 8 },
	{ size: "xlarge", label: "Extra large", vcpus: 16, memoryGb: 32, diskGb: 240, centsPerHour: 20 },
];

/** What a new sandbox gets. An isolate's `vcpus` is 0: it shares its account's VM's CPU. */
export interface SandboxShape {
	readonly vcpus: number;
	readonly memoryMb: number;
	/** A microVM's disk in GB, chosen apart from its vCPUs and memory. Absent: the disk its host gives the shape. */
	readonly diskGb?: number;
}

/** A slider's range: its ends, its step and where it starts. */
export interface ShapeRange {
	readonly min: number;
	readonly max: number;
	readonly step: number;
	readonly default: number;
}

/** A shape the hosts offer by name. */
export interface ShapePreset extends SandboxShape {
	readonly name: string;
	readonly diskGb: number;
}

/** What New sandbox's sliders may choose. */
export interface SandboxShapes {
	readonly isolate: { readonly memoryMb: ShapeRange };
	readonly microvm: {
		readonly vcpus: ShapeRange;
		readonly memoryMb: ShapeRange;
		/** Memory follows vCPUs: each vCPU has at least `min` and at most `max` MB. */
		readonly memoryMbPerVcpu: { readonly min: number; readonly max: number };
		/**
		 * The disk a microVM may ask for in GB, whatever its vCPUs and memory, its default the default preset's. Absent
		 * where no host takes a disk off its presets (older hosts), or none has the free disk for its least: each host gives
		 * the disk its shape has. A sandbox made
		 * from a snapshot keeps the snapshot's disk.
		 */
		readonly diskGb?: ShapeRange;
		readonly presets: readonly ShapePreset[];
		/**
		 * Whether some host makes a shape off the presets. False (every host is an older kantel-host): only the presets
		 * may be chosen. Absent: true.
		 */
		readonly custom?: boolean;
		/**
		 * False: no host the account may use runs microVMs, so none can be made (the ranges above are placeholders).
		 * Absent: true.
		 */
		readonly available?: boolean;
	};
	/** Hosted only: US cents an hour while it runs, per vCPU and per GB of memory. */
	readonly rates?: {
		readonly microvmCentsPerVcpuHour: number;
		readonly microvmCentsPerGbHour: number;
		readonly isolateCentsPerGbHour: number;
	};
}

/** Isolates: 128 to 512 MB in 64 MB steps, 256 by default. */
export const ISOLATE_MEMORY: ShapeRange = { min: 128, max: 512, step: 64, default: 256 };

/** The sample data's shapes: its sizes as presets. */
export const DEFAULT_SANDBOX_SHAPES: SandboxShapes = {
	isolate: { memoryMb: ISOLATE_MEMORY },
	microvm: {
		vcpus: { min: 1, max: 16, step: 1, default: 4 },
		memoryMb: { min: 512, max: 32768, step: 512, default: 8192 },
		memoryMbPerVcpu: { min: 512, max: 8192 },
		// The default (4 vCPU, 8 GB) is the medium preset: its disk is the default.
		diskGb: { min: 20, max: 500, step: 1, default: 60 },
		presets: [
			{ name: "small", vcpus: 2, memoryMb: 4096, diskGb: 40 },
			{ name: "medium", vcpus: 4, memoryMb: 8192, diskGb: 60 },
			{ name: "large", vcpus: 8, memoryMb: 16384, diskGb: 120 },
			{ name: "xlarge", vcpus: 16, memoryMb: 32768, diskGb: 240 },
		],
	},
	rates: { microvmCentsPerVcpuHour: 0.75, microvmCentsPerGbHour: 0.125, isolateCentsPerGbHour: 2 },
};

/**
 * `value` on `range`'s grid (whole steps, as the API counts them) and within its ends, as its slider shows it: what
 * New sandbox keeps is what its controls show, and what it sends. Where the range is empty, its top, never past it.
 */
export function onGrid(range: Pick<ShapeRange, "min" | "max" | "step">, value: number): number {
	const stepped = Math.round(value / range.step) * range.step;
	return Math.min(range.max, Math.max(range.min, stepped));
}

/**
 * The vCPUs a microVM may have: the range, cut to the most that some memory on the grid fits (32 vCPUs at 512 MB each
 * need 16 GB, so hosts with 8 GB stop at 16).
 */
export function vcpuRangeFor(shapes: SandboxShapes): ShapeRange {
	const { vcpus } = shapes.microvm;
	const fits = (count: number) => {
		const memory = memoryRangeFor(shapes, count);
		return memory.min <= memory.max;
	};
	let max = vcpus.max;
	while (max > vcpus.min && !fits(max)) max -= vcpus.step;
	const range = { ...vcpus, max };
	return { ...range, default: onGrid(range, vcpus.default) };
}

/**
 * The memory a microVM of `vcpus` may have: the range, narrowed to what that many vCPUs may hold, with both ends on
 * the step grid and never past the memory's top. Empty (`min` above `max`) where that many vCPUs can't be had at all.
 */
export function memoryRangeFor(shapes: SandboxShapes, vcpus: number): ShapeRange {
	const { memoryMb, memoryMbPerVcpu } = shapes.microvm;
	const step = memoryMb.step;
	const min = Math.ceil(Math.max(memoryMb.min, vcpus * memoryMbPerVcpu.min) / step) * step;
	const max = Math.floor(Math.min(memoryMb.max, vcpus * memoryMbPerVcpu.max) / step) * step;
	return { min, max, step, default: onGrid({ min, max, step }, memoryMb.default) };
}

/**
 * The disk New sandbox may ask for a microVM: undefined where none may be chosen, as no host takes a disk off its
 * presets or has the free disk for its least, or only the presets may be chosen (then each host gives its preset's disk).
 */
export function diskRangeFor(shapes: SandboxShapes): ShapeRange | undefined {
	return customShapes(shapes) ? shapes.microvm.diskGb : undefined;
}

/**
 * `diskGb` on the disk slider's grid and within its ends, as it shows it; the range's default where none is given.
 * Undefined where no disk may be chosen.
 */
export function fitDisk(shapes: SandboxShapes, diskGb?: number): number | undefined {
	const range = diskRangeFor(shapes);
	return range === undefined ? undefined : onGrid(range, diskGb ?? range.default);
}

/**
 * Whether New sandbox may ask for a microVM of `shape`: a preset, or (where hosts make them) one in the ranges. A disk,
 * where it names one, must be in the disk's range, and there must be one.
 */
export function shapeAllowed(shapes: SandboxShapes, shape: SandboxShape): boolean {
	if (shape.diskGb !== undefined) {
		const disk = diskRangeFor(shapes);
		if (disk === undefined || disk.min > disk.max || shape.diskGb < disk.min || shape.diskGb > disk.max) return false;
	}
	if (presetOf(shapes, shape) !== undefined) return true;
	if (!customShapes(shapes)) return false;
	const cpus = vcpuRangeFor(shapes);
	const memory = memoryRangeFor(shapes, shape.vcpus);
	return (
		shape.vcpus >= cpus.min &&
		shape.vcpus <= cpus.max &&
		memory.min <= memory.max &&
		shape.memoryMb >= memory.min &&
		shape.memoryMb <= memory.max
	);
}

/**
 * `memoryMb` moved onto the grid and into what `vcpus` may hold, as the memory slider shows it when the vCPU slider
 * moves. Never past the memory's top: where `vcpus` can't be had at all, below its least, and not allowed.
 */
export function fitMemory(shapes: SandboxShapes, vcpus: number, memoryMb: number): number {
	return onGrid(memoryRangeFor(shapes, vcpus), memoryMb);
}

/** The preset a microVM shape is, if it is one: by its vCPUs and memory, whatever disk it asks for. */
export function presetOf(shapes: SandboxShapes, shape: SandboxShape): ShapePreset | undefined {
	return shapes.microvm.presets.find((preset) => preset.vcpus === shape.vcpus && preset.memoryMb === shape.memoryMb);
}

/**
 * `shape` as these hosts can make it: without its disk where they take none, or not that one. Undefined where they can't
 * make its vCPUs and memory.
 */
export function shapeOffered(shapes: SandboxShapes, kind: SandboxKind, shape: SandboxShape): SandboxShape | undefined {
	if (shapeCreatable(shapes, kind, shape)) return shape;
	const { diskGb: _, ...withoutDisk } = shape;
	return shapeCreatable(shapes, kind, withoutDisk) ? withoutDisk : undefined;
}

/** The disk a host gives a microVM that asks for none: its preset's, else the smallest preset's with its memory. */
export function diskGiven(shapes: SandboxShapes, shape: SandboxShape): number | undefined {
	const bySize = [...shapes.microvm.presets].sort((a, b) => a.memoryMb - b.memoryMb || a.diskGb - b.diskGb);
	return (presetOf(shapes, shape) ?? bySize.find((preset) => preset.memoryMb >= shape.memoryMb) ?? bySize.at(-1))
		?.diskGb;
}

/** Whether `shape` is another machine than the one a template of `spec` makes by itself. */
export const unlikeTemplate = (shapes: SandboxShapes, shape: SandboxShape, spec: SandboxShape): boolean =>
	shape.vcpus !== spec.vcpus ||
	shape.memoryMb !== spec.memoryMb ||
	(shape.diskGb !== undefined && shape.diskGb !== diskGiven(shapes, spec));

/** Whether New sandbox offers any vCPUs and memory, or only the presets (no host makes custom shapes; maybe none). */
export const customShapes = (shapes: SandboxShapes): boolean => shapes.microvm.custom !== false;

/** Whether a microVM can be made at all: some host the account may use runs them. */
export const microvmsAvailable = (shapes: SandboxShapes): boolean => shapes.microvm.available !== false;

/** Whether New sandbox may ask for this: an isolate, or a microVM some host makes (a preset, or within the bounds). */
export const shapeCreatable = (shapes: SandboxShapes, kind: SandboxKind, shape: SandboxShape): boolean =>
	kind === "isolate" || (microvmsAvailable(shapes) && shapeAllowed(shapes, shape));

/** US cents an hour for a sandbox of `shape`, at the shapes' rates; undefined where there are none (self-hosted). */
export function shapeCentsPerHour(shapes: SandboxShapes, kind: SandboxKind, shape: SandboxShape): number | undefined {
	const rates = shapes.rates;
	if (rates === undefined) return undefined;
	const gb = shape.memoryMb / 1024;
	return kind === "isolate"
		? gb * rates.isolateCentsPerGbHour
		: shape.vcpus * rates.microvmCentsPerVcpuHour + gb * rates.microvmCentsPerGbHour;
}

/** "512 MB", "2 GB", "1.5 GB": memory in the unit that reads best. */
export function memoryText(memoryMb: number): string {
	if (memoryMb < 1024) return `${memoryMb} MB`;
	const gb = memoryMb / 1024;
	return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
}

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
	/** The name people gave it, also its subdomain. */
	readonly name: string;
	/** Its address, for its public URLs: `<name>.<account>.<domain>`. */
	readonly hostname: string;
	readonly accountId: string;
	readonly kind: SandboxKind;
	/** The size it was made as, by name. Absent: a shape no size names, or an isolate. Never what the page shows. */
	readonly size?: SandboxSize;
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
	/** How many processes its kernel has killed for memory since it booted, where its host says. */
	readonly oomKills?: number;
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

/** A command that ran in a sandbox, for its history. */
export interface SandboxCommand {
	readonly id: string;
	readonly command: string;
	readonly startedAt: number;
	readonly state: CommandEnd["state"];
	readonly durationMs?: number;
	readonly exitCode?: number;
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

/** The one line that installs the Kantel CLI (`kantel`), from kantel.dev: it pastes the same into bash, zsh and fish. */
export const CLI_INSTALL_COMMAND = "curl -fsSL https://kantel.dev/cli.sh | sh";

/** The hosted gateway, where `kantel login` signs in when it isn't given `--url`. */
const HOSTED_ORIGIN = "https://app.kantel.dev";

/** Signs the CLI in to the Kantel at `url` (its gateway's public origin), with no `--url` for the hosted one. */
export function cliLoginCommand(url: string): string {
	return url.replace(/\/+$/, "") === HOSTED_ORIGIN ? "kantel login" : `kantel login --url ${url}`;
}

/** The CLI's command that SSHes into a sandbox. */
export const cliSshCommand = (sandboxId: string): string => `kantel ssh ${sandboxId}`;

/** SSH without the CLI: a key let in for a while, and the plain `ssh` command that connects with it. */
export interface SandboxSshKey {
	/** The command that connects, with the key's file in it when Kantel made the key. */
	readonly command: string;
	/** The private half of a key pair Kantel made, shown once: absent when a public key was given. */
	readonly privateKey?: string;
	/** Where the command expects the private key, and the name it downloads as. */
	readonly keyFile?: { readonly name: string; readonly path: string };
	/** The sandbox's SSH host key, as ssh shows it the first time (`SHA256:…`). */
	readonly hostKeyFingerprint?: string;
	/** The time a connection must start by; one started stays open. */
	readonly expiresAt?: number;
}

/** Where `sshWithoutCliCommand` connects: the API's answer to `POST /v1/sandboxes/{id}/ssh`. */
export interface SshTarget {
	readonly sandboxId: string;
	readonly user: string;
	/** The relay's WebSocket URL, when there's no SSH gateway to dial. */
	readonly proxyUrl?: string;
	readonly host: string;
	readonly port: number;
}

/** A word as a POSIX shell (and fish) reads it back unchanged. */
const shellWord = (word: string): string =>
	/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/**
 * The plain `ssh` command for a sandbox, for someone without the CLI: through the relay with websocat as its
 * ProxyCommand (any WebSocket client that pipes stdin and stdout as binary frames does), or to the SSH gateway. With
 * `identityFile`, ssh offers that key only; a downloaded key is readable by others, which ssh refuses, so its mode is
 * set first. It reads the same in bash, zsh and fish.
 */
export function sshWithoutCliCommand(target: SshTarget, identityFile?: string): string {
	const key = identityFile === undefined ? [] : ["-i", identityFile, "-o", "IdentitiesOnly=yes"];
	const ssh =
		target.proxyUrl === undefined
			? ["ssh", ...key, "-p", String(target.port), `${target.user}@${target.host}`]
			: [
					"ssh",
					...key,
					"-o",
					// ssh expands %-tokens in a ProxyCommand: a literal % is %%.
					`ProxyCommand=websocat --binary ${target.proxyUrl.replaceAll("%", "%%")}`,
					`${target.user}@${target.sandboxId}`,
				];
	const line = ssh.map(shellWord).join(" ");
	return identityFile === undefined ? line : `chmod 600 ${shellWord(identityFile)} && ${line}`;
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

/** A running sandbox's folder: what Kantel read of it, and whether it has more than that (a very big folder). */
export interface SandboxFolder {
	readonly entries: readonly SandboxEntry[];
	readonly more: boolean;
}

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
 * point they have, so an answer is only what's new.
 */
export type UsageRead = (id: string, since: number) => Promise<UsageSeries>;

/** Part of a history, newest first: `more` reads the next part, and is absent from the last. */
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
	/** A new sandbox from this one's latest snapshot. */
	fork(id: string): Promise<Sandbox>;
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
	 * already read up to date.
	 */
	history(
		id: string,
		newer?: { readonly since: number; readonly also: readonly string[] },
	): Promise<HistoryPage<SandboxCommand>>;
	/** What happened to it, of every type. */
	events(id: string, accountId: string): Promise<HistoryPage<SandboxEvent>>;
	readonly commandOutput: CommandOutputSource;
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
	 * A running sandbox's files, read from its host on demand: one folder's entries at a time (folders first, then files,
	 * by name), and one part of a file at a time. Absent: the Files tab shows its latest snapshot.
	 */
	files?: {
		list(id: string, path: string): Promise<SandboxFolder>;
		read(id: string, path: string, range: FileRange): Promise<FilePart>;
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// Snapshots

/** Why a snapshot was taken: on a stop, on the regular save while running, or before a fork. */
export type SnapshotReason = "stop" | "periodic" | "fork";

/** A snapshot in a sandbox's own history, kept for a while then dropped. */
export interface SandboxSnapshot {
	readonly id: string;
	readonly sandboxId: string;
	readonly takenAt: number;
	readonly reason: SnapshotReason;
	readonly sizeBytes: number;
	/** When it is dropped. */
	readonly expiresAt: number;
}

/** A snapshot saved under a name: kept until deleted, and new sandboxes start from it. */
export interface SavedSnapshot {
	readonly id: string;
	readonly name: string;
	readonly accountId: string;
	/** The sandbox it was saved from, if it still exists. */
	readonly sandboxId?: string;
	readonly sandboxName: string;
	readonly kind: SandboxKind;
	/** What it holds, in its saver's words. */
	readonly description?: string;
	/** Its saver's own labels, such as `git.base` for the commit a checkout in it is at. */
	readonly labels?: { readonly [key: string]: string };
	readonly createdAt: number;
	/** Who saved it: unknown for one saved before Kantel kept that. */
	readonly createdBy?: string;
	readonly sizeBytes: number;
	/** Sandboxes started from it. */
	readonly uses: number;
	/**
	 * The base image it was saved on. Sandboxes started from an outdated one start on the old base; a snapshot saved
	 * from a sandbox restarted on the latest refreshes it.
	 */
	readonly base?: SandboxBase;
	/**
	 * Whether it holds its sandbox's memory as well as its disk. A sandbox made from one that does is the machine it was
	 * saved from, whatever New sandbox's sliders say.
	 */
	readonly memory?: boolean;
	/** The vCPUs and memory of the microVM it was saved from, where the source says. */
	readonly machine?: { readonly vcpus: number; readonly memoryMb: number };
}

/**
 * A host a saved snapshot is on, as its hosts last reported: the one it was saved on first, then each with a copy or
 * fetching one. Kantel names only the hosts the viewer may know of: a shared host, for anyone but a super-admin, has
 * no ID or name.
 */
export interface SnapshotHost {
	readonly hostId?: string;
	/** Its name, where `hostId` is given. */
	readonly hostName?: string;
	/** `held`: the host has the snapshot's disk. `fetching`: it is copying it from another host. */
	readonly state: "held" | "fetching";
	/** Whether a sandbox made from it there restores its memory. Always false for a snapshot without memory. */
	readonly memory: boolean;
}

/** A file or folder in a snapshot. */
export interface SnapshotEntry {
	readonly name: string;
	/** From the snapshot's root, with no leading slash: `home/user/app/package.json`. */
	readonly path: string;
	readonly kind: "file" | "folder";
	readonly sizeBytes?: number;
	readonly modifiedAt?: number;
}

/** Where a part of a file starts, and the most it holds, in bytes. */
export interface FileRange {
	readonly offset: number;
	readonly length: number;
}

/**
 * A part of a file as read: its bytes from the range's offset, and the whole file's size. It may hold more than the
 * range asked for where the file can only be read whole (a snapshot's, up to 1 MiB).
 */
export interface FilePart {
	readonly bytes: Uint8Array;
	readonly size: number;
}

/** A file the source won't read for a preview (a snapshot's over the API's 1 MiB): its name and size, no contents. */
export class FileTooLargeError extends Error {
	override readonly name = "FileTooLargeError";
	constructor(readonly size?: number) {
		super("This file is too big to show here.");
	}
}

/**
 * A folder or file the sandbox won't read: outside what it has (an isolate has only /workspace), or not there. Trying
 * again won't change it, so the browser says so in a line, never as an error to try again.
 */
export class FilesRefusedError extends Error {
	override readonly name = "FilesRefusedError";
}

/** How a running sandbox is saved. */
export interface SaveSnapshotOptions {
	/**
	 * Keep its memory as well as its disk: a sandbox made from it carries on where it was, but only on the same machine.
	 * Absent: the disk alone.
	 */
	readonly memory?: boolean;
}

export interface SnapshotsSource {
	/** The account's saved snapshots. `show` gets those read so far, where they come in parts. */
	saved(accountId: string, show?: (soFar: readonly SavedSnapshot[]) => void): Promise<readonly SavedSnapshot[]>;
	/** Each sandbox's own snapshots. Without its account, the sandbox is asked for that first. */
	history(sandboxId: string, accountId?: string): Promise<HistoryPage<SandboxSnapshot>>;
	save(sandboxId: string, name: string, options?: SaveSnapshotOptions): Promise<SavedSnapshot>;
	removeSaved(id: string): Promise<void>;
	removeSnapshot(id: string): Promise<void>;
	/** A folder in a snapshot, saved or historical: folders first, then files, by name. */
	list(snapshotId: string, path: string): Promise<SandboxFolder>;
	/** A part of a file, read when it's opened. */
	read(snapshotId: string, path: string, range: FileRange): Promise<FilePart>;
	/** A link to download a file or folder (as a tarball), or undefined where there is none: no Download then. */
	downloadUrl(snapshotId: string, path: string): string | undefined;
	/**
	 * The kind of sandbox a snapshot is of, which says where its files start (an isolate's at /workspace), for a link to
	 * its files that doesn't say. Absent: such a link shows the whole of the snapshot from its root.
	 */
	kindOf?(snapshotId: string): Promise<SandboxKind>;
	/**
	 * The hosts a saved snapshot is on, or undefined where the source doesn't list them (a gateway from before it).
	 * Absent: a saved snapshot's menu doesn't offer Hosts.
	 */
	hosts?(snapshotId: string): Promise<readonly SnapshotHost[] | undefined>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Everything

export interface ComputeSource {
	readonly hosting: HostingMode;
	/** The domain sandbox addresses are under: `kantel.example.com`. */
	readonly domain: string;
	readonly accounts: AccountsSource;
	readonly sandboxes: SandboxesSource;
	readonly snapshots: SnapshotsSource;
	readonly keys: ApiKeysSource;
	/** The person's own personal access tokens; absent when signed in with a key, or on a gateway without them. */
	readonly personalTokens?: PersonalTokensSource;
	readonly proxy: ProxySource;
	readonly environments: EnvironmentsSource;
	/** Templates: only where the deployment has turned them on (experimental, `KANTEL_TEMPLATES`). */
	readonly templates?: TemplatesSource;
	readonly egress: EgressSource;
	readonly webhooks: WebhooksSource;
	readonly telemetry: TelemetrySource;
	/** The deployment's hosts: only for a super-admin. */
	readonly hosts?: HostsSource;
	/** The deployment's base images, their scans, and its templates: only for a super-admin. */
	readonly images?: BaseImagesSource;
	/**
	 * An account's own hosts, which run only its sandboxes: for everyone else, where the deployment lets accounts add
	 * machines of their own (experimental). Absent, it doesn't.
	 */
	readonly ownHosts?: (accountId: string) => HostsSource;
	/** Read-only mounts' bundles and bucket sources (experimental). Absent, the deployment hasn't turned mounts on. */
	readonly mounts?: MountsSource;
	/** Sticky disks (experimental). Absent, the deployment hasn't turned them on. */
	readonly stickyDisks?: StickyDisksSource;
	/** GitHub Actions runners (experimental). Absent, the deployment doesn't offer them. */
	readonly runners?: RunnersSource;
	/** Only when hosted. */
	readonly billing?: BillingSource;
	/** Approving a command line's sign-in, at `/device`. Absent where nothing can sign in that way. */
	readonly devices?: DeviceLoginsSource;
}

// ---------------------------------------------------------------------------------------------------------------------
// Words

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

/**
 * How often a page reads again while a sandbox it shows runs, or has its host away, and no live feed is there to say when
 * a host goes or comes back.
 */
export const HOST_CHECK_POLL_MS = 15_000;

/**
 * How often a page reads again while its live feed is alive: only for what the feed doesn't say, none of it urgent (a
 * name, a label or a stop time changed elsewhere, an idle stop put off by use, the latest snapshot, the cost).
 */
export const FOLLOWED_POLL_MS = 2 * MINUTE;

/**
 * How often a page reads again while a sandbox it shows is between states and its live feed, which says when it gets
 * there, isn't alive; more often where the source has none.
 */
export const movingPollMs = (source: Pick<SandboxesSource, "watch">): number =>
	source.watch === undefined ? 1_000 : 5_000;

/**
 * How long a page showing `sandboxes` waits before it reads them again: `movingMs` while any is between states, else
 * `HOST_CHECK_POLL_MS` while any runs or has its host away (not for a page frozen at one time, `frozen`, a story's),
 * else never. While the live feed is alive, `readOnTimer` leaves most of these out.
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
		: undefined;
}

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

/**
 * Every state but an error keeps its words quiet beside the coloured dot (a change under way has the dot's pulse), so
 * colour in words means one thing: something failed.
 */
export const quietState = (state: SandboxState): boolean => state !== "error";

export const SANDBOX_KIND_LABELS: Readonly<Record<SandboxKind, string>> = {
	isolate: "Isolate",
	microvm: "MicroVM",
};

export const sizeSpec = (size: SandboxSize): SandboxSizeSpec =>
	SANDBOX_SIZES.find((spec) => spec.size === size) ?? (SANDBOX_SIZES[1] as SandboxSizeSpec);

/** A sandbox's machine as the page shows it. No `diskGb`: its host hasn't said yet (a disk is the host's to give). */
export interface SandboxSpecFigures {
	readonly vcpus: number;
	readonly memoryGb: number;
	readonly diskGb?: number;
}

/**
 * What a sandbox was given: what its host said, else the shape it asked for (no disk yet). An isolate made before shapes
 * says nothing, so it counts as the default isolate (shared CPU, 256 MB, no disk), as Kantel bills it. Undefined for a
 * microVM that says neither, such as one made by a named size that hasn't started yet: never `SANDBOX_SIZES`' sample
 * figures, which are no host's, so the page shows its size as unknown until its host says.
 */
export const sandboxSpec = (sandbox: Pick<Sandbox, "kind" | "shape" | "resources">): SandboxSpecFigures | undefined => {
	if (sandbox.resources !== undefined) return sandbox.resources;
	if (sandbox.kind === "isolate") {
		return sandbox.shape === undefined
			? { vcpus: 0, memoryGb: ISOLATE_MEMORY.default / 1024, diskGb: 0 }
			: { vcpus: 0, memoryGb: sandbox.shape.memoryGb, diskGb: 0 };
	}
	return sandbox.shape === undefined ? undefined : { vcpus: sandbox.shape.vcpus, memoryGb: sandbox.shape.memoryGb };
};

/**
 * "4 vCPU, 8 GB" ("Shared CPU, 256 MB" for an isolate): a size, or what a sandbox was given, in a line. "–" where it isn't
 * known yet (`sandboxSpec` undefined).
 */
export const sizeText = (
	size: SandboxSize | { readonly vcpus: number; readonly memoryGb: number } | undefined,
): string => {
	if (size === undefined) return "–";
	const spec = typeof size === "string" ? sizeSpec(size) : size;
	const memory = memoryText(Math.round(spec.memoryGb * 1024));
	return spec.vcpus === 0 ? `Shared CPU, ${memory}` : `${spec.vcpus} vCPU, ${memory}`;
};

/** "MicroVM, 4 vCPU, 16 GB": a sandbox's type and machine, as its row in the list says them ("MicroVM, –" until known). */
export const sandboxMachineText = (sandbox: Pick<Sandbox, "kind" | "shape" | "resources">): string =>
	`${SANDBOX_KIND_LABELS[sandbox.kind]}, ${sizeText(sandboxSpec(sandbox))}`;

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
 * Whether a sandbox can be moved to another host now: a microVM, running, stopped or paused (a running or paused one
 * boots on its disk there unless its memory can move; a running one is copied as it runs, then stopped for a last
 * copy), on a host the viewer knows (its pool's other hosts are listed from it), connected.
 */
export const canMove = (sandbox: Pick<Sandbox, "kind" | "state" | "hostId" | "hostUnreachable">): boolean =>
	sandbox.kind === "microvm" &&
	sandbox.hostId !== undefined &&
	sandbox.hostUnreachable !== true &&
	(sandbox.state === "running" || sandbox.state === "stopped" || sandbox.state === "paused");

/** "52m", "6h 10m", "Always on", or a dash when it isn't running. */
export function stopsInText(sandbox: Pick<Sandbox, "state" | "stopsAt">, now: number): string {
	if (sandbox.state !== "running" && sandbox.state !== "starting") return "–";
	if (sandbox.stopsAt === undefined) return "Always on";
	const left = sandbox.stopsAt - now;
	if (left <= 0) return "Now";
	// Whole minutes: a countdown in seconds would change the row every second.
	return duration(Math.ceil(left / MINUTE) * MINUTE);
}

/**
 * Its idle stop, for its page: "Idle stop in 28m" while it runs, "Idle stop now" once due; undefined without one or
 * when it isn't running.
 */
export function idleStopText(
	sandbox: Pick<Sandbox, "state" | "idleStopMinutes" | "idleStopsAt">,
	now: number,
): string | undefined {
	if (sandbox.idleStopMinutes === undefined || sandbox.state !== "running") return undefined;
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

export { bytesText } from "../primitives/format.ts";

/** "Expires in 3 days", "Expires in 5h", "Expired". */
export function expiresText(expiresAt: number, now: number): string {
	const left = untilText(expiresAt, now);
	return left === undefined ? "Expired" : `Expires ${left}`;
}

/** "in 69 days", "in 5h", "in 3m": how long until `at`, or undefined once it has passed. */
export function untilText(at: number, now: number): string | undefined {
	const left = at - now;
	if (left <= 0) return undefined;
	if (left >= 2 * DAY) return `in ${Math.floor(left / DAY)} days`;
	if (left >= HOUR) return `in ${Math.floor(left / HOUR)}h`;
	return `in ${Math.max(1, Math.floor(left / MINUTE))}m`;
}

/** The ssh command for a sandbox, by its id, through the account's gateway. */
export const sshCommand = (sandbox: Pick<Sandbox, "id">, domain: string): string => `ssh ${sandbox.id}@ssh.${domain}`;

/** A sandbox's id, shortened for a table: the prefix and its first characters. */
export const shortId = (id: string): string => {
	const at = id.indexOf("_");
	return at === -1 ? id.slice(0, 10) : id.slice(0, at + 9);
};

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
		fork: answering || state === "stopped" || state === "paused",
		recover: state === "error" || (state === "running" && unresponsive),
	};
}

/**
 * Whether a sandbox is read live: only while it runs, or has just stopped answering. A stopped, paused or starting one
 * isn't read; its row draws a faint flat line, still a way into its metrics.
 */
export const showsCpu = (box: Pick<Sandbox, "state">): boolean =>
	box.state === "running" || box.state === "stopping" || box.state === "error";

/** A sandbox page's tabs and full-window screen views, kept here so the console router doesn't import SandboxPage. */
export type SandboxTab = "overview" | "logs" | "egress" | "snapshots" | "files";

export type SandboxScreenView = "desktop" | "watch" | "browser";

export type SandboxView = SandboxTab | SandboxScreenView;

/** Whether a sandbox's view is one of its screens, its desktop or browser: a page of its own, the whole window. */
export const isScreen = (view: SandboxView | undefined): view is SandboxScreenView =>
	view === "desktop" || view === "watch" || view === "browser";

export const SANDBOX_VIEWS: readonly SandboxView[] = [
	"overview",
	"logs",
	"egress",
	"snapshots",
	"files",
	"desktop",
	"watch",
	"browser",
];

/** Plain error text for an unknown thrown value, falling back to `fallback`. */
export const messageOf = (caught: unknown, fallback: string): string =>
	caught instanceof Error ? caught.message : fallback;
