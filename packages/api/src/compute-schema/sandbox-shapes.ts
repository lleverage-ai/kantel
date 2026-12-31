/** What a sandbox can be: its type, size and resources. */
import Type, { type Static } from "typebox";
import { accountQuery } from "./common.ts";

export const SandboxType = Type.Union([Type.Literal("isolate"), Type.Literal("microvm")], {
	title: "SandboxType",
	description:
		"`isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. " +
		"Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, " +
		"and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, " +
		"no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other " +
		"program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. " +
		"`microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser " +
		"and SSH.",
});

export const SandboxSizeName = Type.Union(
	[Type.Literal("small"), Type.Literal("default"), Type.Literal("large"), Type.Literal("xlarge")],
	{
		title: "SandboxSizeName",
		description:
			"A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: " +
			"a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`).",
	},
);

/** An isolate's memory: 128 to 512 MB in steps of 64, 256 by default. */
export const ISOLATE_MEMORY_MB = { min: 128, max: 512, step: 64, default: 256 } as const;

export const SandboxShapeInput = Type.Object(
	{
		vcpus: Type.Optional(
			Type.Integer({
				minimum: 1,
				description: "A microVM's vCPUs. An isolate has none of its own: it shares its account's VM's CPU.",
			}),
		),
		memoryMb: Type.Optional(
			Type.Integer({
				minimum: ISOLATE_MEMORY_MB.min,
				description:
					"Memory in MB. An isolate takes 128 to 512 in steps of 64; a microVM up to what a host offers " +
					"(`getSandboxShapes`). Needed unless `diskGb` is given alone.",
			}),
		),
		diskGb: Type.Optional(
			Type.Integer({
				minimum: 1,
				description:
					"A microVM's disk in GB, chosen apart from its vCPUs and memory, within `getSandboxShapes`' " +
					"`microvm.diskGb`. Alone (with `size` or neither), the vCPUs and memory are that size's or the default's. " +
					"Default: the disk its host gives the shape. Not for an isolate. With `from`, the snapshot's disk grown to " +
					"this once the sandbox runs: at least the snapshot's disk (`resources.diskGb`), and only from a snapshot of " +
					"the disk alone, since one that holds its sandbox's memory keeps that machine's disk. Without it, a sandbox " +
					"made from a snapshot has the snapshot's disk.",
			}),
		),
	},
	{
		title: "SandboxShapeInput",
		description:
			"What a new sandbox gets. A microVM restores a template snapshot on its host: by default the one its host " +
			"keeps for its vCPU count, whatever its memory and disk, so a shape off the presets is as fast as a preset once " +
			"that count's template is made. A host with shared templates turned off keeps one per preset, and a shape off " +
			"the presets boots from scratch.",
	},
);

export const ShapeRange = Type.Object(
	{ min: Type.Integer(), max: Type.Integer(), step: Type.Integer(), default: Type.Integer() },
	{ title: "ShapeRange" },
);

export const ShapePreset = Type.Object(
	{
		name: SandboxSizeName,
		vcpus: Type.Integer(),
		memoryMb: Type.Integer(),
		diskGb: Type.Integer({
			description:
				"The disk the host gives a fresh sandbox of this size. One made from a snapshot keeps that snapshot's disk, " +
				"or a bigger one asked for with `resources.diskGb`.",
		}),
	},
	{ title: "ShapePreset" },
);

export const SandboxShapes = Type.Object(
	{
		isolate: Type.Object(
			{
				memoryMb: ShapeRange,
				enforced: Type.Boolean({
					description:
						"Whether an isolate's memory is a hard limit (its heap, ArrayBuffers and WebAssembly memory together): true " +
						"when every host the account's isolates may run on says its isolate runtime enforces it. Otherwise the " +
						"runtime records it, and the account VM's memory, shared by its isolates, is the limit.",
				}),
			},
			{ title: "IsolateShapes" },
		),
		microvm: Type.Optional(
			Type.Object(
				{
					vcpus: ShapeRange,
					memoryMb: ShapeRange,
					memoryMbPerVcpu: Type.Object(
						{ min: Type.Integer(), max: Type.Integer() },
						{ description: "Memory follows vCPUs: each vCPU has at least `min` and at most `max` MB." },
					),
					/**
					 * The disk a microVM may ask for (`resources.diskGb`), whatever its vCPUs and memory: described on
					 * `MicrovmShapes`, since a referenced range carries no description of its own.
					 */
					diskGb: Type.Optional(ShapeRange),
					presets: Type.Array(ShapePreset, {
						description:
							"Each shape a host makes by name. Hosts may give one name different shapes: each is its own entry.",
					}),
					custom: Type.Boolean({
						description:
							"Whether a host takes shapes off the presets; when false, only the presets. Unless a create asks for a " +
							"disk (`diskGb`), its host gives one; the sandbox's `resources` say what it got.",
					}),
				},
				{
					title: "MicrovmShapes",
					description:
						"Absent when no host the account may use runs microVMs. `diskGb` is the disk a microVM may ask for " +
						"(`resources.diskGb`), whatever its vCPUs and memory: within the hosts' limits and the free disk they last " +
						"reported, its `default` the default preset's. A sandbox no host has the free disk for now goes to `error` " +
						"with `placementReason` `insufficient_capacity`. `diskGb` is absent when no host takes a disk off its presets, or none has " +
						"the free disk for its least.",
				},
			),
		),
		rates: Type.Optional(
			Type.Object(
				{
					currency: Type.String(),
					microvmPerVcpuHour: Type.Number(),
					microvmPerGbHour: Type.Number(),
					isolatePerGbHour: Type.Number(),
				},
				{
					title: "ShapeRates",
					description:
						"What an hour costs, per vCPU and GB; absent where the deployment has set no prices of its own, and a `Cost` is then no real price.",
				},
			),
		),
	},
	{
		title: "SandboxShapes",
		description: "What a new sandbox in the account may be: the ranges its hosts offer, their presets and the rates.",
	},
);

export const SandboxResources = Type.Object(
	{
		vcpus: Type.Integer(),
		memoryMb: Type.Integer(),
		diskGb: Type.Integer(),
	},
	{ title: "SandboxResources" },
);

export const SandboxShape = Type.Object(
	{
		vcpus: Type.Integer({ description: "vCPUs: 0 for an isolate, which shares its account's VM's CPU." }),
		memoryMb: Type.Integer(),
	},
	{
		title: "SandboxShape",
		description:
			"The vCPUs and memory a sandbox asked for: the shape it was made with (a fork, its source's), and once its " +
			"host places it, what it runs as. Known from the moment it's made, before its host says what it got " +
			"(`resources`, with its disk). Absent: made by a named size and not yet placed, or made before shapes.",
	},
);

export const SandboxShapesQuery = Type.Object(
	{
		account: accountQuery,
		host: Type.Optional(
			Type.String({
				description:
					"The shapes a sandbox pinned to this host (`CreateSandboxBody.host`, its ID or name) may be, from that host " +
					"alone. Default: from every host the account's sandboxes may use.",
			}),
		),
		pool: Type.Optional(
			Type.String({
				description:
					"The shapes a sandbox in this pool (`CreateSandboxBody.pool`, its ID or name) may be, from its hosts. " +
					"Default: from the hosts a create naming no pool may use, in the default pools.",
			}),
		),
		hostLabel: Type.Optional(
			Type.Record(Type.String(), Type.String(), {
				description:
					"The shapes a sandbox with these `CreateSandboxBody.hostLabels` may be, from the hosts with every one: " +
					"`hostLabel.site=home`.",
			}),
		),
	},
	{ title: "SandboxShapesQuery" },
);

export type SandboxType = Static<typeof SandboxType>;
export type SandboxSizeName = Static<typeof SandboxSizeName>;
export type SandboxShapeInput = Static<typeof SandboxShapeInput>;
export type SandboxShapes = Static<typeof SandboxShapes>;
export type ShapePreset = Static<typeof ShapePreset>;
export type SandboxShapesQuery = Static<typeof SandboxShapesQuery>;
