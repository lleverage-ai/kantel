/**
 * A new microVM's sizing, decided in one place (`sandboxMachine`) for every way one is made (a create, from a template
 * or a snapshot or neither, and a fork): the named size it is recorded under and the shape (vCPUs and memory, and a
 * disk where one is asked for or kept) it asks its host for. Without a disk its host gives the shape's, and its
 * placement then says what it got (its `resources`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import {
	type BackendHost,
	type BackendShape,
	type BackendSize,
	CUSTOM_SHAPES_FEATURE,
	type MachineResources,
} from "./backend.ts";

/** Whether a host makes microVMs of any shape, not only its named sizes. */
export const makesCustom = (host: BackendHost): boolean => host.features?.includes(CUSTOM_SHAPES_FEATURE) === true;

/**
 * The most disk a host from before hosts said their limits is taken to give a microVM off its presets. kantel-host took
 * up to 4 TB then; offering that much in a slider says nothing useful, so a create of more goes to a host that says so.
 */
export const LEGACY_MAX_DISK_GB = 1024;

/**
 * The disk a host from before hosts said their limits makes a microVM off its presets with: what kantel-host took then
 * (`@kantel/hosts`'s `LEGACY_DISK_LIMITS`), which placement admits it to. `diskLimitsOf`'s narrower range is only what
 * New sandbox offers.
 */
export const LEGACY_DISK_LIMITS = { minGb: 1, maxGb: 4096 } as const;

/**
 * The disk `host` gives a microVM off its presets: what it says (`BackendHost.disk`), else, for a host from before it
 * said, at least its smallest preset's (the disk its shared templates are made with, so anything smaller cold-boots)
 * and at most `LEGACY_MAX_DISK_GB`.
 */
export function diskLimitsOf(
	host: BackendHost,
	deploymentSizes: readonly BackendSize[],
): { readonly minGb: number; readonly maxGb: number } {
	if (host.disk !== undefined) return host.disk;
	const disks = (host.sizes ?? deploymentSizes).map((size) => size.diskGb).filter((gb) => gb > 0);
	return { minGb: disks.length === 0 ? 1 : Math.min(...disks), maxGb: LEGACY_MAX_DISK_GB };
}

/**
 * Whether `host` can make a microVM of `shape`: one of its named sizes (its disk too, where the shape names one), or any
 * shape it has the vCPUs and memory for, and a disk within its limits, where it makes them. A create of that shape and a
 * template build of it alike. Whether it has the free disk now is placement's to say.
 */
export function makesShape(host: BackendHost, deploymentSizes: readonly BackendSize[], shape: BackendShape): boolean {
	if (!host.tiers.includes("microvm")) return false;
	const sizes = host.sizes ?? deploymentSizes;
	const named = sizes.some(
		(size) =>
			size.vcpus === shape.vcpus &&
			size.memoryMb === shape.memoryMb &&
			(shape.diskGb === undefined || size.diskGb === shape.diskGb),
	);
	if (named) return true;
	if (!makesCustom(host) || shape.vcpus > host.capacity.vcpus || shape.memoryMb > host.capacity.memoryMb) return false;
	if (shape.diskGb === undefined) return true;
	// A named size's disk, whatever its limits, as placement and kantel-host admit it: a custom shape given that disk by
	// default records it, and a copy of it asks for it again.
	if (sizes.some((size) => size.diskGb === shape.diskGb)) return true;
	// What the host admits, as placement does: a host from before it said takes what kantel-host took then.
	const disk = host.disk ?? LEGACY_DISK_LIMITS;
	return shape.diskGb >= disk.minGb && shape.diskGb <= disk.maxGb;
}

/** A machine as a sandbox or a snapshot records it: the size it is named by, and what its host gave it. */
export interface RecordedMachine {
	readonly size?: computeSchema.SandboxSizeName;
	readonly resources?: MachineResources;
}

/**
 * Whether `of` records a machine: a named size, or resources alone (a custom shape no size names). A snapshot from
 * before sizes records neither, and is taken to be of its sandbox's machine.
 */
export const recordsMachine = (of: RecordedMachine): boolean => of.size !== undefined || of.resources !== undefined;

/**
 * The machine `of` records (a sandbox, or a snapshot), as a snapshot taken of it keeps it: its size and resources, a
 * microVM's (an isolate has neither).
 */
export function recordedMachine(of: RecordedMachine): RecordedMachine {
	return {
		...(of.size === undefined ? {} : { size: of.size }),
		...(of.resources === undefined ? {} : { resources: { ...of.resources } }),
	};
}

/**
 * A new microVM's sizing: the preset it is (by name; absent for a shape no preset has) and the shape it asks for
 * (absent: its size's).
 */
export interface SandboxMachine {
	readonly size?: computeSchema.SandboxSizeName;
	readonly shape?: BackendShape;
}

/**
 * The host a copied machine's disk is on (a snapshot's, or a sandbox's forked live), which a machine made from it goes
 * to: its presets, and whether it makes shapes off them, so whether it can be asked for the copied disk.
 */
export interface CopiedOn {
	readonly presets: readonly BackendSize[];
	readonly custom: boolean;
}

/** `host` as a copied machine's (`CopiedOn`): undefined for a host not known, whose presets nothing says. */
export const copiedOn = (
	host: BackendHost | undefined,
	deploymentSizes: readonly BackendSize[],
): CopiedOn | undefined =>
	host === undefined ? undefined : { presets: host.sizes ?? deploymentSizes, custom: makesCustom(host) };

/** What a new sandbox is made from, as far as its machine goes. */
export type MachineSource =
	/** A template: its resources. */
	| { readonly template: computeSchema.TemplateResources }
	/**
	 * A snapshot (its sandbox's machine when taken), or a running sandbox forked live (its shape now), and the host its
	 * disk is on (`on`), whose presets another size or shape asked for is taken from.
	 */
	| { readonly copies: RecordedMachine & { readonly shape?: BackendShape }; readonly on?: CopiedOn }
	| undefined;

/**
 * What a create asks for: a size by name, or a shape (checked, `shapeFor`); never both. A disk alone (`diskGb`) is
 * given to the machine either makes, or the default size's.
 */
export interface AskedMachine {
	readonly size?: computeSchema.SandboxSizeName;
	readonly shape?: BackendShape;
	readonly diskGb?: number;
}

/** `shape`'s vCPUs and memory, and its disk where it has one. */
const copyShape = (shape: BackendShape, diskGb = shape.diskGb): BackendShape => ({
	vcpus: shape.vcpus,
	memoryMb: shape.memoryMb,
	...(diskGb === undefined || diskGb <= 0 ? {} : { diskGb }),
});

/**
 * The disk a host gives `shape` when it asks for none (`@kantel/hosts`'s `diskFor`): its preset's, else the smallest
 * preset's with at least its memory, else the largest's. Undefined without presets.
 */
function presetDiskOf(presets: readonly BackendSize[], shape: BackendShape): number | undefined {
	const exact = presets.find((size) => size.vcpus === shape.vcpus && size.memoryMb === shape.memoryMb);
	if (exact !== undefined) return exact.diskGb;
	const byMemory = [...presets].sort((a, b) => a.memoryMb - b.memoryMb || a.diskGb - b.diskGb);
	return (byMemory.find((size) => size.memoryMb >= shape.memoryMb) ?? byMemory.at(-1))?.diskGb;
}

/**
 * `machine` keeping a copied disk of `diskGb` on the host it is on (`on`): a host copies the snapshot's disk and grows
 * it to the machine's, never shrinking it, so where the machine's own disk there is smaller its shape asks for the
 * copied one, whatever presets have that disk too. Unchanged where the machine's own disk is at least as big, so a
 * named size stays one; and where the host makes only its presets (it is asked for one by name, and keeps the bigger
 * copied disk, as before disks were chosen) or isn't known (nothing says its presets, and no other host's are its).
 */
function keepingDisk(machine: SandboxMachine, diskGb: number | undefined, on: CopiedOn | undefined): SandboxMachine {
	if (diskGb === undefined || diskGb <= 0 || on === undefined || !on.custom) return machine;
	const { presets } = on;
	const base = machine.shape ?? presets.find((each) => each.name === machine.size);
	if (base === undefined) return machine;
	const own =
		machine.shape?.diskGb ??
		(machine.shape === undefined
			? presets.find((each) => each.name === machine.size)?.diskGb
			: presetDiskOf(presets, machine.shape));
	if (own !== undefined && own >= diskGb) return machine;
	return { ...(machine.size === undefined ? {} : { size: machine.size }), shape: copyShape(base, diskGb) };
}

/** The preset among `presets` with exactly `shape`'s vCPUs and memory, by name. */
export const presetOf = (
	presets: readonly BackendSize[],
	shape: BackendShape,
): computeSchema.SandboxSizeName | undefined =>
	presets.find((size) => size.vcpus === shape.vcpus && size.memoryMb === shape.memoryMb)?.name;

/**
 * A new microVM's sizing, from what it is made from, what it asks for (`asked`) and the presets of the hosts it may go
 * to (`presets`), each shape named by the preset it matches, so its host restores that size's template snapshot:
 * - a shape asked for: that shape, whatever it is made from (a template's snapshot is then used only when it was built
 *   as that shape);
 * - a template: as a size asked for, that size's shape (undefined when no preset has the name); else its resources;
 * - a snapshot, or a source forked live: that sandbox's machine, its disk too, unless `asked.size` names another size
 *   or `asked.shape` other vCPUs or memory, which it then is, as its snapshot's host (`on`) makes it; a live fork asks
 *   for none, so it is always its source's. Whatever shape or size it is then, it keeps the copied disk where that is
 *   bigger than the machine's own (`keepingDisk`), as its host copies it;
 * - else the size asked for, `default` when none is.
 *
 * A disk asked for alone (`asked.diskGb`) then replaces that machine's: its shape is its size's vCPUs and memory with
 * that disk (undefined when no preset has the size). A machine's preset name stays with its vCPUs and memory, whatever
 * its disk: its shape says the disk. Made from a snapshot (or a live source), its size is that host's (`on`), as the
 * rest of its machine is, not whichever host's preset of the name comes first.
 */
export function sandboxMachine(
	source: MachineSource,
	asked: AskedMachine,
	presets: readonly BackendSize[],
): SandboxMachine | undefined {
	const machine = machineOf(source, asked, presets);
	if (asked.diskGb === undefined || machine === undefined) return machine;
	const sizes = source !== undefined && "copies" in source && source.on !== undefined ? source.on.presets : presets;
	const base = machine.shape ?? sizes.find((each) => each.name === machine.size);
	if (base === undefined) return undefined;
	return { ...(machine.size === undefined ? {} : { size: machine.size }), shape: copyShape(base, asked.diskGb) };
}

/** `sandboxMachine` but for a disk asked for alone. */
function machineOf(
	source: MachineSource,
	asked: AskedMachine,
	presets: readonly BackendSize[],
): SandboxMachine | undefined {
	const shaped = (shape: BackendShape): SandboxMachine => {
		const preset = presetOf(presets, shape);
		return {
			...(preset === undefined ? {} : { size: preset }),
			shape: copyShape(shape),
		};
	};
	if (source !== undefined && "template" in source) {
		if (asked.shape !== undefined) return shaped(asked.shape);
		if (asked.size === undefined) return shaped(source.template);
		const named = presets.find((each) => each.name === asked.size);
		return named === undefined
			? undefined
			: { size: named.name, shape: { vcpus: named.vcpus, memoryMb: named.memoryMb } };
	}
	const copied = source?.copies;
	const on = source?.on;
	// Its disk is the copied machine's: what its host gave it, else what it asked for.
	const copiedBase =
		copied?.shape ??
		(copied?.resources === undefined
			? undefined
			: { vcpus: copied.resources.vcpus, memoryMb: copied.resources.memoryMb });
	const copiedDisk = copied?.resources?.diskGb ?? copiedBase?.diskGb;
	// A host that makes only its presets is asked for one of them: one off them by disk it can't make, and it keeps the
	// copied disk anyway.
	const presetOnly =
		on !== undefined &&
		!on.custom &&
		copiedBase !== undefined &&
		!on.presets.some(
			(each) => each.vcpus === copiedBase.vcpus && each.memoryMb === copiedBase.memoryMb && each.diskGb === copiedDisk,
		);
	const copiedShape = copiedBase === undefined ? undefined : copyShape(copiedBase, presetOnly ? 0 : copiedDisk);
	const copiedMachine =
		copied !== undefined && (copied.size !== undefined || copiedShape !== undefined)
			? {
					...(copied.size === undefined ? {} : { size: copied.size }),
					...(copiedShape === undefined ? {} : { shape: copiedShape }),
				}
			: undefined;
	if (asked.shape !== undefined) {
		// The copied machine's own vCPUs and memory (as the console sends them for a snapshot): that machine, its disk too.
		const own = copiedBase ?? (on?.presets ?? presets).find((each) => each.name === copied?.size);
		if (
			copiedMachine !== undefined &&
			own !== undefined &&
			own.vcpus === asked.shape.vcpus &&
			own.memoryMb === asked.shape.memoryMb
		) {
			return copiedMachine;
		}
		// Another shape: that one, named among its host's presets, with the copied disk where it is bigger than its own.
		const preset = presetOf(on?.presets ?? presets, asked.shape);
		return keepingDisk(
			{ ...(preset === undefined ? {} : { size: preset }), shape: copyShape(asked.shape) },
			copiedDisk,
			on,
		);
	}
	if (copiedMachine !== undefined && (asked.size === undefined || asked.size === copied?.size)) return copiedMachine;
	// Another size: that size on its host, with the copied disk where it is bigger than the size's own.
	return keepingDisk({ size: asked.size ?? "default" }, copiedDisk, on);
}

/**
 * What a new microVM that copies a machine (`copies`: a source forked live, or the sandbox a snapshot was taken of) will
 * be given, known before its host says: that machine's resources, disk included (its disk is a copy of that one), when
 * its sizing (`machine`, from `sandboxMachine`) is that machine's. Undefined when it asks for another size, or the
 * machine it copies records no resources, so its host's placement is the first to say.
 *
 * A fork's record carries these from the moment it is made, so it never reads as having no machine while it starts (the
 * console showed one with neither a size nor resources as its smallest size, 2 vCPU and 4 GB, until it ran).
 */
export function copiedResources(
	copies: RecordedMachine & { readonly shape?: BackendShape },
	machine: SandboxMachine | undefined,
): MachineResources | undefined {
	const own = copies.resources;
	if (machine === undefined || own === undefined) return undefined;
	const shape = machine.shape;
	const same =
		shape === undefined
			? machine.size !== undefined && machine.size === copies.size
			: shape.vcpus === own.vcpus && shape.memoryMb === own.memoryMb;
	return same ? { vcpus: own.vcpus, memoryMb: own.memoryMb, diskGb: own.diskGb } : undefined;
}

/**
 * The memory, in MB, a new microVM sized `machine` (from `sandboxMachine`) will have: its shape's, the copied machine's
 * where it is that one (`copiedResources`), else its size's among `presets` (the hosts it may go to). Undefined where
 * nothing says, or where those hosts' presets of that name differ in memory, so which it gets is placement's.
 */
export function memoryOf(
	machine: SandboxMachine | undefined,
	presets: readonly BackendSize[],
	copies?: RecordedMachine & { readonly shape?: BackendShape },
): number | undefined {
	if (machine === undefined) return undefined;
	if (machine.shape !== undefined) return machine.shape.memoryMb;
	const copied = copies === undefined ? undefined : copiedResources(copies, machine);
	if (copied !== undefined) return copied.memoryMb;
	const named = new Set(presets.filter((each) => each.name === machine.size).map((each) => each.memoryMb));
	return named.size === 1 ? [...named][0] : undefined;
}

/** A saved snapshot as far as the least memory a sandbox made from it may have goes. */
export interface SizedSnapshot {
	readonly id: string;
	readonly name?: string;
	readonly minMemoryMb?: number;
}

/**
 * Refuses (`invalid`) a microVM made or forked from `snapshot` with less memory (`memoryMb`, from `memoryOf`) than the
 * least its save gave it (`minMemoryMb`), before anything is made: a sandbox of a monorepo's checks started at 8 GB
 * would only run out of memory part of the way through. One whose memory nothing says is let through, for its host to
 * decide.
 */
export function requireMinMemory(snapshot: SizedSnapshot, memoryMb: number | undefined): void {
	const least = snapshot.minMemoryMb;
	if (least === undefined || least <= 0 || memoryMb === undefined || memoryMb >= least) return;
	const gb = (mb: number): string => `${Math.round((mb / 1024) * 100) / 100} GB`;
	throw new KantelError(
		"invalid",
		`Snapshot ${snapshot.name ?? snapshot.id} needs at least ${gb(least)} of memory (${least} MB), and this sandbox would have ${gb(memoryMb)}: ask for a bigger size, or resources with memoryMb of at least ${least}`,
	);
}

/** A snapshot as far as growing the disk of a microVM made from it goes. */
export interface GrownSnapshot extends RecordedMachine {
	readonly id: string;
	readonly name?: string;
	/** Whether it holds its sandbox's memory, which restores only into the machine it was taken of, disk too. */
	readonly memory: boolean;
}

/**
 * The disk a microVM made from `snapshot` asks for (`diskGb`, a whole number of GB that `checkDisk` has checked): the
 * snapshot's disk grown, never shrunk. Its host copies the snapshot's disk and grows it, the file and then the guest's
 * ext4 online, once the sandbox runs (kantel-host's `growDisk`), as it grows one made from a template's smaller disk.
 * Refused (`invalid`) before anything is made where it is smaller than the snapshot's disk (an ext4 can't be shrunk
 * online, so the host would keep the bigger one), where the snapshot records no disk to grow from (from before sizes),
 * or where the snapshot holds memory and the disk differs (a restore is the machine it was taken of: its host keeps that
 * disk). The snapshot's own disk is allowed, and changes nothing.
 */
export function grownDisk(snapshot: GrownSnapshot, diskGb: number): number {
	const label = snapshot.name ?? snapshot.id;
	const own = snapshot.resources?.diskGb;
	if (own === undefined || own <= 0) {
		throw new KantelError(
			"invalid",
			`Snapshot ${label} records no disk size, so a bigger disk can't be given from it: leave out diskGb`,
		);
	}
	if (diskGb === own) return diskGb;
	if (snapshot.memory) {
		throw new KantelError(
			"invalid",
			`Snapshot ${label} holds its sandbox's memory, so a sandbox made from it keeps its ${own} GB disk: leave out diskGb, or save one of the disk alone`,
		);
	}
	if (diskGb < own) {
		throw new KantelError(
			"invalid",
			`Snapshot ${label} has a ${own} GB disk, and a sandbox made from it can't have less: ask for diskGb of at least ${own}, or leave it out`,
		);
	}
	return diskGb;
}

/** A snapshot as far as what a sandbox made from it may be goes. */
export interface RestoredSnapshot extends RecordedMachine {
	readonly id: string;
	/** Whether it holds its sandbox's memory, which restores only into the machine it was taken of. */
	readonly memory: boolean;
}

/**
 * What a create from `snapshot` may ask for (`asked`). A snapshot that holds its sandbox's memory restores only into
 * the machine it was taken of, so a create from one is that machine: an ask for it (its own size by name, or its
 * recorded vCPUs and memory) is dropped, so the sandbox goes under the snapshot's own size name, which its host checks;
 * any other ask is refused (`invalid`) before anything is made. Names are never looked up in other hosts' sizes, which
 * may mean other machines by them. A snapshot of the disk alone boots, so it may be any size; so may one that records no
 * machine (from before sizes), as before.
 */
export function restoreAsked(snapshot: RestoredSnapshot, asked: AskedMachine): AskedMachine {
	if (!snapshot.memory || !recordsMachine(snapshot)) return asked;
	if (asked.shape === undefined && (asked.size === undefined || asked.size === snapshot.size)) return {};
	const own = snapshot.resources;
	if (
		asked.shape !== undefined &&
		(asked.size === undefined || asked.size === snapshot.size) &&
		own !== undefined &&
		own.vcpus === asked.shape.vcpus &&
		own.memoryMb === asked.shape.memoryMb
	) {
		return {};
	}
	const machine = [
		...(snapshot.size === undefined ? [] : [`size ${snapshot.size}`]),
		...(own === undefined ? [] : [`${own.vcpus} vCPU and ${own.memoryMb} MB of memory`]),
	].join(", ");
	throw new KantelError(
		"invalid",
		`Snapshot ${snapshot.id} holds its sandbox's memory, so a sandbox made from it has that sandbox's machine (${machine}). Leave resources and size out, or ask for that machine`,
	);
}
