// How big a sandbox may be, and how big one is.

import { SANDBOX_KIND_LABELS, type Sandbox, type SandboxKind } from "./sandbox.ts";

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
