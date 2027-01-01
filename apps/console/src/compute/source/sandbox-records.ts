// A sandbox as the API answers it, and what comes with it, as the UI's records.

import type {
	MountSource as ApiMountSource,
	SandboxMount as ApiSandboxMount,
	SandboxProcess as ApiSandboxProcess,
	SandboxShapes as ApiSandboxShapes,
	Command,
	CommandOutput,
	CommandStatus,
	ExposedPort,
	Sandbox,
	SandboxSizeName,
	SandboxState,
} from "@kantel/api/sdk";
import {
	type CommandEnd,
	type CommandOutputPart,
	DEFAULT_SANDBOX_SHAPES,
	type EnvironmentRef,
	type SandboxesSource,
	type SandboxImage as UiSandboxImage,
	type SandboxProcess as UiSandboxProcess,
	type SandboxShapes as UiSandboxShapes,
} from "@kantel/ui";
import { grantOf } from "./environments.ts";
import { contentBytes } from "./files.ts";
import { baseFieldOf } from "./images.ts";
import { actorName, type Context, isCode, type UiSandbox } from "./shared.ts";

type UiSandboxSize = UiSandbox["size"];
type UiSandboxState = UiSandbox["state"];
type UiSandboxMove = NonNullable<UiSandbox["move"]>;
type UiCommand = Awaited<ReturnType<SandboxesSource["history"]>>["items"][number];
type UiPort = Awaited<ReturnType<NonNullable<SandboxesSource["ports"]>>>[number];
type UiSandboxMount = NonNullable<UiSandbox["mounts"]>[number];

const UI_SIZES: Readonly<Record<SandboxSizeName, UiSandboxSize>> = {
	small: "small",
	default: "medium",
	large: "large",
	xlarge: "xlarge",
};

const UI_STATES: Readonly<Record<SandboxState, UiSandboxState>> = {
	starting: "starting",
	running: "running",
	stopping: "stopping",
	stopped: "stopped",
	paused: "paused",
	moving: "moving",
	error: "error",
	lost: "lost",
	// The UI has no deleting or deleted: one being erased is on its way out, and a deleted one is gone.
	deleting: "stopping",
	deleted: "stopped",
};

/** Kantel's reason, a clause ("its host stayed disconnected"), as a sentence of its own. */
const asSentence = (reason: string): string =>
	`${reason.charAt(0).toUpperCase()}${reason.slice(1)}${/[.!?]$/.test(reason) ? "" : "."}`;

/** A sandbox's environments' IDs, in order: `environmentIds`, or the one `environmentId` of a gateway from before. */
const environmentIdsOf = (sandbox: Sandbox): readonly string[] =>
	sandbox.environmentIds ?? (sandbox.environmentId === undefined ? [] : [sandbox.environmentId]);

/**
 * A sandbox's environments, in order, each by its name where the console knows it and by its ID where it doesn't (a
 * caller that can't list the account's environments).
 */
function environmentRefsOf(sandbox: Sandbox, context: Context): { readonly environments?: readonly EnvironmentRef[] } {
	const ids = environmentIdsOf(sandbox);
	if (ids.length === 0) return {};
	return { environments: ids.map((id) => ({ id, name: context.environmentNames.get(id) ?? id })) };
}

/**
 * Reads the names of the environments and bucket sources these sandboxes name, where the console hasn't. They are only
 * shown: a caller that can't list them (a key without `account:read`) still gets its sandboxes, with their IDs. Each is
 * asked about once, so one that has gone, or can't be listed, doesn't have them read again with every sandbox read.
 * `waiting` is called before any are read, to show the sandboxes meanwhile.
 */
export async function learnNames(
	context: Context,
	accountId: string,
	sandboxes: readonly Sandbox[],
	waiting?: () => void,
): Promise<void> {
	const { api, environmentNames, bucketSources, unnamed } = context;
	const learn = async (ids: readonly string[], known: ReadonlyMap<string, unknown>, read: () => Promise<void>) => {
		const unknown = ids.filter((id) => !known.has(id) && !unnamed.has(id));
		if (unknown.length === 0) return;
		waiting?.();
		try {
			await read();
		} catch (caught) {
			// One that failed for now is asked again with the next read.
			if (!isCode(caught, "forbidden")) return;
		}
		for (const id of unknown) if (!known.has(id)) unnamed.add(id);
	};
	await Promise.all([
		learn(sandboxes.flatMap(environmentIdsOf), environmentNames, async () => {
			for (const { id, name } of (await api.listEnvironments({ account: accountId })).items)
				environmentNames.set(id, name);
		}),
		learn(
			sandboxes
				.flatMap((sandbox) => sandbox.mounts ?? [])
				.flatMap(({ source }) => (source.kind === "bundle" ? [] : [source.bucketSourceId])),
			bucketSources,
			async () => {
				for (const { id, name, bucket } of (await api.listBucketSources({ account: accountId })).items) {
					bucketSources.set(id, { name, bucket });
				}
			},
		),
	]);
}

/** What a mount's files come from; a bucket source's name and bucket where the console has read them. */
function mountSourceOf(source: ApiMountSource, context: Context): UiSandboxMount["source"] {
	if (source.kind === "bundle") return { kind: "bundle", digest: source.digest };
	const known = context.bucketSources.get(source.bucketSourceId);
	if (source.kind === "manifest") {
		return {
			kind: "manifest",
			bucketSourceId: source.bucketSourceId,
			manifestKey: source.manifestKey,
			...(known === undefined ? {} : { bucketSourceName: known.name, bucket: known.bucket }),
		};
	}
	return {
		kind: "bucket",
		bucketSourceId: source.bucketSourceId,
		prefix: source.prefix,
		...(source.refreshTtlSeconds === undefined ? {} : { refreshTtlSeconds: source.refreshTtlSeconds }),
		...(known === undefined ? {} : { bucketSourceName: known.name, bucket: known.bucket }),
	};
}

function mountOf(mount: ApiSandboxMount, context: Context): UiSandboxMount {
	return {
		path: mount.path,
		source: mountSourceOf(mount.source, context),
		status: mount.status,
		...(mount.error === undefined ? {} : { error: mount.error }),
	};
}

/** A sandbox's read-only mounts (experimental); none where it has none, or the deployment has mounts off. */
function mountsOf(sandbox: Sandbox, context: Context): { readonly mounts?: readonly UiSandboxMount[] } {
	if (sandbox.mounts === undefined || sandbox.mounts.length === 0) return {};
	return { mounts: sandbox.mounts.map((mount) => mountOf(mount, context)) };
}

/**
 * What New sandbox's sliders may choose, as the API says. With no host for microVMs, the sample's microVM ranges stand
 * in, marked unavailable, so the page offers no microVM; the API's rates are a currency's units an hour, the page's
 * US cents.
 */
export function shapesOf(shapes: ApiSandboxShapes): UiSandboxShapes {
	const microvm = shapes.microvm;
	return {
		isolate: { memoryMb: { ...shapes.isolate.memoryMb } },
		microvm:
			microvm === undefined
				? { ...DEFAULT_SANDBOX_SHAPES.microvm, available: false }
				: {
						vcpus: { ...microvm.vcpus },
						memoryMb: { ...microvm.memoryMb },
						memoryMbPerVcpu: { ...microvm.memoryMbPerVcpu },
						// Absent where no host takes a disk off its presets: then no disk may be chosen.
						...(microvm.diskGb === undefined ? {} : { diskGb: { ...microvm.diskGb } }),
						presets: microvm.presets.map((preset) => ({ ...preset })),
						// Older hosts only: then just the presets may be chosen.
						custom: microvm.custom,
					},
		...(shapes.rates === undefined
			? {}
			: {
					rates: {
						microvmCentsPerVcpuHour: shapes.rates.microvmPerVcpuHour * 100,
						microvmCentsPerGbHour: shapes.rates.microvmPerGbHour * 100,
						isolateCentsPerGbHour: shapes.rates.isolatePerGbHour * 100,
					},
				}),
	};
}

/** What the guest agent found in a microVM's image, where it has said (a newer host and agent). */
function imageOf(sandbox: Sandbox): { image?: UiSandboxImage } {
	const guest = sandbox.capabilities.guest;
	if (guest === undefined) return {};
	const feature = (found: { available: boolean; detail?: string; reason?: string }) => ({
		available: found.available,
		...(found.detail === undefined ? {} : { detail: found.detail }),
		...(found.reason === undefined ? {} : { reason: found.reason }),
	});
	return {
		image: {
			os: guest.os.name,
			osId: guest.os.id,
			arch: guest.arch,
			libc: guest.libc,
			...(guest.shell === undefined ? {} : { shell: guest.shell }),
			init: guest.init,
			injected: guest.agent.injected,
			agentVersion: guest.agent.version,
			desktop: feature(guest.desktop),
			browser: feature(guest.browser),
			docker: feature(guest.docker),
			// The sandbox's own `kvm` is the host's nesting and the image's /dev/kvm together.
			kvm: sandbox.capabilities.kvm && guest.docker.kvm,
		},
	};
}

/** A moving sandbox's `move`, its target named where the console has read that host. */
function moveOf(sandbox: Sandbox, context: Context): { readonly move?: UiSandboxMove } {
	if (sandbox.hostId !== undefined && sandbox.hostName !== undefined) {
		context.hostNames.set(sandbox.hostId, sandbox.hostName);
	}
	const { move } = sandbox;
	if (sandbox.state !== "moving" || move === undefined) return {};
	const hostName = move.hostId === undefined ? undefined : context.hostNames.get(move.hostId);
	return {
		move: {
			// Phases a later Kantel adds (a running sandbox's) pass through: the UI words any it doesn't know.
			phase: move.phase,
			...(move.hostId === undefined ? {} : { hostId: move.hostId }),
			...(hostName === undefined ? {} : { hostName }),
			keepMemory: move.keepMemory,
			...(move.restartReason === undefined ? {} : { restartReason: move.restartReason }),
			startedAt: move.startedAt,
		},
	};
}

export function sandboxOf(sandbox: Sandbox, context: Context): UiSandbox {
	context.sandboxNames.set(sandbox.id, sandbox.name);
	return {
		id: sandbox.id,
		name: sandbox.name,
		hostname: `${sandbox.subdomain}.${context.domain()}`,
		accountId: sandbox.accountId,
		kind: sandbox.type,
		// Isolates and shapes no size names have none: nothing stands in, since the page shows only the figures below.
		...(sandbox.size === undefined ? {} : { size: UI_SIZES[sandbox.size] }),
		// What it asked for, so one that is starting (a custom shape, or a fork) shows that rather than nothing.
		...(sandbox.shape === undefined
			? {}
			: { shape: { vcpus: sandbox.shape.vcpus, memoryGb: sandbox.shape.memoryMb / 1024 } }),
		// What the host gave it, which the backend decides: the page shows this first.
		...(sandbox.resources === undefined
			? {}
			: {
					resources: {
						vcpus: sandbox.resources.vcpus,
						// Unrounded: an isolate's 384 MB is 0.375 GB, which the page shows as MB.
						memoryGb: sandbox.resources.memoryMb / 1024,
						diskGb: sandbox.resources.diskGb,
					},
				}),
		state: UI_STATES[sandbox.state],
		...(sandbox.state === "deleted" ? { deleted: true } : {}),
		createdAt: sandbox.createdAt,
		createdBy: actorName(sandbox.createdBy),
		creator: { kind: sandbox.createdBy.kind, id: sandbox.createdBy.id },
		...(sandbox.startedAt === undefined ? {} : { startedAt: sandbox.startedAt }),
		...(sandbox.stopsAt === undefined ? {} : { stopsAt: sandbox.stopsAt }),
		autoStopMinutes: sandbox.autoStopMinutes,
		...(sandbox.idleStopMinutes === undefined || sandbox.idleStopMinutes === null
			? {}
			: { idleStopMinutes: sandbox.idleStopMinutes }),
		...(sandbox.idleStopsAt === undefined ? {} : { idleStopsAt: sandbox.idleStopsAt }),
		...((sandbox.state === "stopped" || sandbox.state === "paused") && sandbox.reason !== undefined
			? { stopReason: sandbox.reason }
			: {}),
		...(sandbox.latestSnapshotId === undefined
			? {}
			: {
					snapshot: {
						id: sandbox.latestSnapshotId,
						// When the snapshot itself was taken, not a guess from its starts and stops (a running sandbox's can be new).
						...(sandbox.latestSnapshotAt === undefined ? {} : { takenAt: sandbox.latestSnapshotAt }),
					},
				}),
		// Hosted only: the API's cost is in its currency's units, the UI's in cents.
		...(context.hosting === "hosted" ? { costCents: Math.round(sandbox.cost.total * 100) } : {}),
		usage: sandbox.usage.recentCpu,
		...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
		...(sandbox.hostName === undefined ? {} : { hostName: sandbox.hostName }),
		...(sandbox.poolId === undefined ? {} : { poolId: sandbox.poolId }),
		...(Object.keys(sandbox.labels).length === 0 ? {} : { labels: sandbox.labels }),
		...moveOf(sandbox, context),
		...(sandbox.state === "error" && sandbox.reason !== undefined ? { error: sandbox.reason } : {}),
		...(sandbox.state === "lost" && sandbox.reason !== undefined ? { error: asSentence(sandbox.reason) } : {}),
		// Running, but its guest agent doesn't answer: why, for the page's notice and its Recover.
		...(sandbox.state === "running" && sandbox.health === "unresponsive"
			? { unresponsive: sandbox.reason ?? "Its guest agent isn't answering. Recover it: a restart that keeps its disk" }
			: {}),
		...(sandbox.nextStep === undefined ? {} : { nextStep: sandbox.nextStep }),
		...(sandbox.usage.memory?.oomKills === undefined ? {} : { oomKills: sandbox.usage.memory.oomKills }),
		shared: sandbox.visibility === "organisation",
		...(sandbox.source?.sandboxId === undefined ? {} : { forkedFrom: sandbox.source.sandboxId }),
		...environmentRefsOf(sandbox, context),
		...(sandbox.grants.length === 0 ? {} : { grants: sandbox.grants.map(grantOf) }),
		// What its machine is and how it is reached: nothing of a lost one, whose machine is gone for certain.
		...(sandbox.state === "lost"
			? {}
			: {
					// Its host isn't connected: its state is only the last known, and nothing reaches its machine.
					...(sandbox.hostReachable === false ? { hostUnreachable: true } : {}),
					...(sandbox.capabilities.pause ? { pausable: true } : {}),
					...baseFieldOf(sandbox),
					...mountsOf(sandbox, context),
					...imageOf(sandbox),
				}),
		...(sandbox.template === undefined
			? {}
			: {
					template: {
						id: sandbox.template.id,
						name: sandbox.template.name,
						version: sandbox.template.version,
						start: sandbox.template.start,
					},
				}),
	};
}

export const endOf = (command: CommandStatus): CommandEnd => ({
	state: command.state,
	...(command.durationMs === undefined ? {} : { durationMs: command.durationMs }),
	...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }),
	...(command.mayBeRunning === undefined ? {} : { mayBeRunning: command.mayBeRunning }),
});

export function commandOf(command: Command): UiCommand {
	return {
		id: command.id,
		command: command.command,
		startedAt: command.startedAt,
		...endOf(command),
		by: command.createdBy === undefined ? "" : actorName(command.createdBy),
		stdout: command.stdout,
		stderr: command.stderr,
		outputCut: command.outputCut === true,
	};
}

export const outputPartOf = (part: CommandOutput): CommandOutputPart => ({
	bytes: contentBytes(part),
	offset: part.offset,
	size: part.size,
	truncated: part.truncated,
});

export function portOf(port: ExposedPort): UiPort {
	return { port: port.port, url: port.url, public: port.public, createdAt: port.createdAt };
}

/** A process as the API answers it. */
export const processOf = (process: ApiSandboxProcess): UiSandboxProcess => ({
	pid: process.pid,
	command: process.command,
	cpuPercent: process.cpuPercent,
	memoryBytes: process.memoryBytes,
});
