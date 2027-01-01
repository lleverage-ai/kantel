/**
 * What a sandbox may ask its host for: the vCPUs, memory and disk that can be asked for at all, those the hosts a
 * caller may use offer (`getSandboxShapes`), and the shape a create's call comes to. `machine.ts` then decides what the
 * sandbox is recorded and made with.
 */
import { computeSchema } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { BackendHost, BackendShape, BackendSize } from "./backend.ts";
import {
	type AskedMachine,
	diskLimitsOf,
	type MachineSource,
	makesCustom,
	makesShape,
	memoryOf,
	type RecordedMachine,
	requireMinMemory,
	type SandboxMachine,
	type SizedSnapshot,
	sandboxMachine,
} from "./machine.ts";

/** A microVM's memory may be this much per vCPU, at least and at most. */
export const MEMORY_MB_PER_VCPU = { min: 512, max: 8192 } as const;
/** A microVM's memory moves in steps of this. */
const MICROVM_MEMORY_STEP_MB = 512;
/** No host takes more vCPUs than this (Firecracker's limit). */
const MAX_VCPUS = 32;
/** No host takes a disk larger than this (`kantel-host`'s most for a custom shape). */
const MAX_DISK_GB = 4096;

/** What a named size stood for before hosts reported theirs (`kantel-host`'s defaults), to price an old sandbox by. */
export const LEGACY_SIZES: { readonly [size: string]: { readonly vcpus: number; readonly memoryMb: number } } & {
	readonly default: { readonly vcpus: number; readonly memoryMb: number };
} = {
	small: { vcpus: 1, memoryMb: 1024 },
	default: { vcpus: 4, memoryMb: 2048 },
	large: { vcpus: 4, memoryMb: 8192 },
	xlarge: { vcpus: 16, memoryMb: 32768 },
};

/** `value` down to a multiple of `step`. */
const floorTo = (value: number, step: number) => Math.floor(value / step) * step;

/**
 * What a microVM may be on `hosts` (those the account may use that run microVMs): their presets, and, where a host
 * makes custom shapes, any vCPUs and memory it has. Undefined with no such host.
 *
 * A preset is a name and its whole shape: hosts that give one name different shapes each keep theirs. A disk may be
 * asked for apart from the vCPUs and memory where a host makes custom shapes: from the least its hosts give to the most
 * any gives, no more than the free disk it last reported, the default preset's by default. Without one, a custom
 * shape's disk is its host's to give, and the sandbox's resources say what it got.
 */
export function microvmShapes(
	hosts: readonly BackendHost[],
	deploymentSizes: readonly BackendSize[],
): computeSchema.SandboxShapes["microvm"] {
	if (hosts.length === 0) return undefined;
	const presets = new Map<string, computeSchema.ShapePreset>();
	let maxVcpus = 1;
	let maxMemory = MICROVM_MEMORY_STEP_MB;
	let minDisk: number | undefined;
	let maxDisk: number | undefined;
	for (const host of hosts) {
		const sizes = host.sizes ?? deploymentSizes;
		for (const size of sizes) {
			const key = `${size.name}/${size.vcpus}/${size.memoryMb}/${size.diskGb}`;
			presets.set(key, { name: size.name, vcpus: size.vcpus, memoryMb: size.memoryMb, diskGb: size.diskGb });
			maxVcpus = Math.max(maxVcpus, size.vcpus);
			maxMemory = Math.max(maxMemory, size.memoryMb);
		}
		if (makesCustom(host)) {
			maxVcpus = Math.max(maxVcpus, Math.min(MAX_VCPUS, host.capacity.vcpus));
			maxMemory = Math.max(maxMemory, floorTo(host.capacity.memoryMb, MICROVM_MEMORY_STEP_MB));
			const limits = diskLimitsOf(host, deploymentSizes);
			// No more than it had free when it last reported (none free is none), else when it started, else its own limit: a
			// create of more waits for room, so the slider doesn't offer it. A host without room for its least offers none.
			const reported = host.freeDiskGb ?? (host.capacity.diskGb > 0 ? host.capacity.diskGb : undefined);
			const free = reported === undefined ? limits.maxGb : Math.min(limits.maxGb, Math.max(0, reported));
			if (free >= limits.minGb) {
				minDisk = Math.min(minDisk ?? limits.minGb, limits.minGb);
				maxDisk = Math.max(maxDisk ?? 0, free);
			}
		}
	}
	const list = [...presets.values()].sort(
		(a, b) => a.vcpus - b.vcpus || a.memoryMb - b.memoryMb || a.diskGb - b.diskGb || a.name.localeCompare(b.name),
	);
	const preferred = list.find((preset) => preset.name === "default") ?? list[0];
	const minMemory = Math.min(MEMORY_MB_PER_VCPU.min, ...list.map((preset) => preset.memoryMb));
	const disk =
		minDisk === undefined || maxDisk === undefined
			? undefined
			: {
					min: minDisk,
					max: Math.min(MAX_DISK_GB, maxDisk),
					step: 1,
					default: Math.min(Math.min(MAX_DISK_GB, maxDisk), Math.max(minDisk, preferred?.diskGb ?? minDisk)),
				};
	return {
		vcpus: { min: 1, max: maxVcpus, step: 1, default: preferred?.vcpus ?? Math.min(2, maxVcpus) },
		memoryMb: {
			min: minMemory,
			max: maxMemory,
			step: MICROVM_MEMORY_STEP_MB,
			default: preferred?.memoryMb ?? Math.min(2048, maxMemory),
		},
		memoryMbPerVcpu: { ...MEMORY_MB_PER_VCPU },
		...(disk === undefined ? {} : { diskGb: disk }),
		presets: list,
		custom: hosts.some(makesCustom),
	};
}

/**
 * Checks a create's `resources` for its type: an isolate's memory is 128 to 512 MB in steps of 64 and it has no vCPUs;
 * a microVM's is whole vCPUs (at most 32) and memory in steps of 512 MB that its vCPUs may hold, unless it is one of
 * the presets. Whether a host has room is placement's to say.
 */
export function checkShape(
	type: computeSchema.SandboxType,
	shape: computeSchema.SandboxShapeInput,
	presets: readonly { readonly vcpus: number; readonly memoryMb: number }[] = [],
): { readonly vcpus: number; readonly memoryMb: number } {
	const { memoryMb } = shape;
	if (memoryMb === undefined) {
		throw new KantelError("invalid", "resources need memoryMb, unless they give a microVM's diskGb alone");
	}
	if (type === "isolate") {
		const range = computeSchema.ISOLATE_MEMORY_MB;
		if (shape.diskGb !== undefined) {
			throw new KantelError("invalid", "An isolate has no disk of its own: it shares its account's VM");
		}
		if (shape.vcpus !== undefined && shape.vcpus !== 0) {
			throw new KantelError("invalid", "An isolate has no vCPUs of its own: it shares its account's VM's CPU");
		}
		if (memoryMb < range.min || memoryMb > range.max || memoryMb % range.step !== 0) {
			throw new KantelError("invalid", "An isolate's memory is 128 to 512 MB in steps of 64");
		}
		return { vcpus: 0, memoryMb };
	}
	const vcpus = shape.vcpus;
	if (vcpus === undefined) throw new KantelError("invalid", "A microVM's resources need vcpus as well as memoryMb");
	if (vcpus < 1 || vcpus > MAX_VCPUS) throw new KantelError("invalid", `A microVM has 1 to ${MAX_VCPUS} vCPUs`);
	if (presets.some((preset) => preset.vcpus === vcpus && preset.memoryMb === memoryMb)) return { vcpus, memoryMb };
	if (memoryMb % MICROVM_MEMORY_STEP_MB !== 0) {
		throw new KantelError("invalid", `A microVM's memory is in steps of ${MICROVM_MEMORY_STEP_MB} MB`);
	}
	if (memoryMb < vcpus * MEMORY_MB_PER_VCPU.min || memoryMb > vcpus * MEMORY_MB_PER_VCPU.max) {
		throw new KantelError(
			"invalid",
			`A microVM's memory is ${MEMORY_MB_PER_VCPU.min} MB to ${MEMORY_MB_PER_VCPU.max / 1024} GB a vCPU`,
		);
	}
	return { vcpus, memoryMb };
}

/**
 * A microVM's disk as a create asks for it (`resources.diskGb`), checked: a whole number of GB, at least 1 and at most
 * `MAX_DISK_GB`. Whether a host gives that much, and has it free, is `machineFor`'s and placement's to say.
 */
export function checkDisk(type: computeSchema.SandboxType, diskGb: number | undefined): number | undefined {
	if (diskGb === undefined) return undefined;
	if (type === "isolate") {
		throw new KantelError("invalid", "An isolate has no disk of its own: it shares its account's VM");
	}
	if (!Number.isInteger(diskGb) || diskGb < 1 || diskGb > MAX_DISK_GB) {
		throw new KantelError("invalid", `A microVM's disk is 1 to ${MAX_DISK_GB} GB, in whole GB`);
	}
	return diskGb;
}

/** `resources` without its disk: its vCPUs and memory, or undefined where it names neither. */
export function withoutDisk(
	resources: computeSchema.SandboxShapeInput | undefined,
): computeSchema.SandboxShapeInput | undefined {
	if (resources === undefined || (resources.vcpus === undefined && resources.memoryMb === undefined)) return undefined;
	return {
		...(resources.vcpus === undefined ? {} : { vcpus: resources.vcpus }),
		...(resources.memoryMb === undefined ? {} : { memoryMb: resources.memoryMb }),
	};
}

/**
 * A create's shape, checked: what it asked for, against the hosts it may go to (`hosts`), however full they are now.
 * An isolate that asks for nothing gets the default 256 MB; a microVM, its deployment's default size (undefined), as
 * one that asks for a disk alone does (its disk is `checkDisk`'s). A microVM shape none of them can make is
 * `not_supported` before anything is stored, unless `checkHosts` is false (a create from a snapshot, which goes to the
 * snapshot's host and boots as it was).
 */
export function shapeFor(
	type: computeSchema.SandboxType,
	resources: computeSchema.SandboxShapeInput | undefined,
	hosts: readonly BackendHost[],
	deploymentSizes: readonly BackendSize[],
	checkHosts = true,
): BackendShape | undefined {
	if (resources === undefined) {
		return type === "isolate" ? { vcpus: 0, memoryMb: computeSchema.ISOLATE_MEMORY_MB.default } : undefined;
	}
	const diskGb = checkDisk(type, resources.diskGb);
	if (resources.vcpus === undefined && resources.memoryMb === undefined && diskGb !== undefined) return undefined;
	const presets = hosts.flatMap((host) => host.sizes ?? deploymentSizes);
	const checked = checkShape(type, resources, presets);
	const shape: BackendShape = diskGb === undefined ? checked : { ...checked, diskGb };
	if (type === "microvm" && checkHosts) requireMaker(hosts, deploymentSizes, shape);
	return shape;
}

/** `not_supported` unless one of `hosts` can make a microVM of `shape` (`makesShape`), however full it is now. */
export function requireMaker(
	hosts: readonly BackendHost[],
	deploymentSizes: readonly BackendSize[],
	shape: BackendShape,
): void {
	if (hosts.some((host) => makesShape(host, deploymentSizes, shape))) return;
	const disk = shape.diskGb === undefined ? "" : ` and a ${shape.diskGb} GB disk`;
	throw placementError(
		"not_supported",
		"no_host_offers_size",
		`No host this sandbox may use can make a microVM of ${shape.vcpus} vCPU and ${shape.memoryMb} MB${disk}; see getSandboxShapes`,
	);
}

/** Refuses a size beside vCPUs or memory: a size takes a disk beside it (`resources.diskGb` alone), but not those. */
export function refuseSizeAndShape({ size, resources }: SizeAsked): void {
	if (size !== undefined && (resources?.vcpus !== undefined || resources?.memoryMb !== undefined)) {
		throw new KantelError("invalid", "Give resources or a size, not both");
	}
}

/** What a create or an upgrade's call asks of its machine. */
export interface SizeAsked {
	readonly size?: computeSchema.SandboxSizeName | undefined;
	readonly resources?: computeSchema.SandboxShapeInput | undefined;
}

/**
 * Refuses a size no host names. That of the snapshot a sandbox is made from (`from`) is its machine, whatever the hosts
 * name now (`restoreAsked` decides a snapshot's).
 */
export function requireSizeOffered(
	{ size }: SizeAsked,
	from: Pick<RecordedMachine, "size"> | undefined,
	sizes: readonly BackendSize[],
): void {
	if (size === undefined || size === from?.size || sizes.some((each) => each.name === size)) return;
	throw placementError("not_supported", "no_host_offers_size", `This deployment doesn't offer the size ${size}`);
}

/** What Kantel's own microVM image (apps/host/guest/Dockerfile) is called. */
export const KANTEL_IMAGE = "ubuntu-26.04";

/**
 * Refuses an image other than the one the deployment's microVMs are on, as a host boots the image it has and is told no
 * name. Where its hosts don't say which that is (`offered` undefined), Kantel's own name is taken, and not recorded: a
 * host's operator may have given it another.
 */
export function requireImage(image: string | undefined, offered: string | undefined): void {
	if (image === undefined || image === (offered ?? KANTEL_IMAGE)) return;
	throw new KantelError(
		"invalid",
		"There is no image by that name. Leave image out for the one this deployment's microVMs are on, or start from a saved snapshot (from) or a template (template) with what you need in it",
	);
}

/** The disk asked for alone, checked, which goes to the machine the rest of the call comes to; else undefined. */
export function diskAskedAlone(
	type: computeSchema.SandboxType,
	resources: computeSchema.SandboxShapeInput | undefined,
): number | undefined {
	if (resources === undefined || resources.vcpus !== undefined || resources.memoryMb !== undefined) return undefined;
	return checkDisk(type, resources.diskGb);
}

/**
 * A new microVM's machine (`sandboxMachine`) on the hosts it may go to (`hosts`), refused before anything is stored
 * where none of them offers it. `wanted` is what the call wants of it, and `asked` what is asked of its source for that
 * (`restoreAsked`). Made from a snapshot (`from`), not with less memory than its save asked for (`minMemoryMb`). A disk
 * asked for alone is one some host must give on the machine it went to, as `shapeFor` checks a whole shape.
 */
export function requireMachine({
	source,
	from,
	wanted,
	asked,
	hosts,
	deploymentSizes,
}: {
	readonly source: MachineSource;
	readonly from: (RecordedMachine & SizedSnapshot) | undefined;
	readonly wanted: AskedMachine;
	readonly asked: AskedMachine;
	readonly hosts: readonly BackendHost[];
	readonly deploymentSizes: readonly BackendSize[];
}): SandboxMachine {
	const presets = hosts.flatMap((host) => host.sizes ?? deploymentSizes);
	const machine = sandboxMachine(source, asked, presets);
	if (machine === undefined) {
		throw placementError(
			"not_supported",
			"no_host_offers_size",
			`No host this sandbox may use offers the size ${wanted.size ?? "default"}`,
		);
	}
	if (from !== undefined) {
		const on = source !== undefined && "copies" in source ? source.on : undefined;
		requireMinMemory(from, memoryOf(machine, on?.presets ?? presets, from));
	}
	if (wanted.diskGb !== undefined && machine.shape !== undefined) requireMaker(hosts, deploymentSizes, machine.shape);
	return machine;
}
