/** What sandboxes, accounts and hosts use, and a sandbox's processes. */
import Type, { type Static } from "typebox";
import { Timestamp } from "../schema.ts";

export const Cost = Type.Object(
	{
		currency: Type.String({ description: "ISO 4217, such as `USD`." }),
		total: Type.Number({ description: "What it has cost so far, in `currency`." }),
		ratePerHour: Type.Number({ description: "What an hour of running costs at its size, in `currency`." }),
	},
	{
		title: "Cost",
		description:
			"What a sandbox costs at the deployment's rates. A deployment that has set none (`getSandboxShapes` then answers no " +
			"`rates`) works it out from placeholder ones, which are not real prices.",
	},
);

export const GuestMemory = Type.Object(
	{
		at: Timestamp,
		oomKills: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"How many processes its kernel has killed for memory since it booted (its `oom_kill`). It grows until the VM " +
					"boots again: a stop and start, or a recovery.",
			}),
		),
		pressureSome: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"The share of the last 10 seconds in which at least one of its tasks was stalled waiting for memory (its " +
					"kernel's memory pressure, `some` avg10).",
			}),
		),
		pressureFull: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"The share of the last 10 seconds in which every task that wanted to run was stalled waiting for memory " +
					"(`full` avg10). Near 1, the machine does little but reclaim memory and stops answering.",
			}),
		),
	},
	{
		title: "GuestMemory",
		description:
			"A microVM's newest memory figures from inside its guest, as of `at`: each absent where its guest's agent doesn't " +
			"send it (an image from before them) or its kernel has none.",
	},
);

export const UsageSummary = Type.Object(
	{
		runningSeconds: Type.Number(),
		cpuSeconds: Type.Number(),
		recentCpu: Type.Array(Type.Number({ minimum: 0, maximum: 1 }), {
			description:
				"CPU utilisation, 0 to 1, over the last 24 intervals of 5 minutes, oldest first: a sparkline. The last may be " +
				"the interval under way.",
		}),
		recentMemory: Type.Array(Type.Number({ minimum: 0 }), {
			description: "Memory in use, in bytes, over the same intervals as `recentCpu` (the same length), oldest first.",
		}),
		memory: Type.Optional(GuestMemory),
		peakMemoryBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"The most memory it has used in one reading since it was made (5 s apart from a current host), kept after the " +
					"readings themselves are gone and after it is deleted. Absent until a reading is kept.",
			}),
		),
		peakMemoryAt: Type.Optional(Timestamp),
		peakCpu: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description: "Its highest CPU utilisation in one reading since it was made, 0 to 1 of its own vCPUs.",
			}),
		),
	},
	{ title: "UsageSummary" },
);

export const UsageSparklines = Type.Object(
	{
		recentCpu: Type.Array(Type.Number({ minimum: 0, maximum: 1 }), {
			description:
				"CPU utilisation, 0 to 1, over the last 24 intervals of 5 minutes, oldest first. The last may be the interval " +
				"under way.",
		}),
		recentMemory: Type.Array(Type.Number({ minimum: 0 }), {
			description: "Memory in use, in bytes, over the same intervals as `recentCpu` (the same length), oldest first.",
		}),
	},
	{ title: "UsageSparklines", description: "A host's recent CPU and memory, for sparklines." },
);

export const SandboxUsagePoint = Type.Object(
	{
		at: Timestamp,
		cpu: Type.Number({ minimum: 0, maximum: 1, description: "CPU utilisation over the interval." }),
		memoryMb: Type.Number(),
		cpuMax: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"The highest CPU reading in the interval, where `measured`. From a mean kept before peaks were, its mean.",
			}),
		),
		memoryMbMax: Type.Optional(
			Type.Number({
				description:
					"The most memory in use in one reading in the interval, where `measured`: a sandbox's peak can be twice its " +
					"mean or more, so size it from this. From a mean kept before peaks were, its mean.",
			}),
		),
		runningSeconds: Type.Number(),
		cost: Type.Number(),
		measured: Type.Optional(
			Type.Boolean({
				description:
					"Whether any kept reading covers the interval: false where there is none (stopped, or older than the week kept), " +
					"and `cpu` and `memoryMb` are then 0 for want of a figure, not measured as 0. Absent from a gateway before it.",
			}),
		),
		diskUsedBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"The sandbox's own disk in use, its mean over the interval; absent where its host doesn't send it.",
			}),
		),
		ioPressure: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"The share of the interval in which at least one of its tasks waited on IO, its mean; absent where its guest " +
					"has no pressure figures.",
			}),
		),
	},
	{
		title: "SandboxUsagePoint",
		description:
			"One interval's means, and its highest CPU and memory. A sandbox keeps a day of 5-minute means and hourly ones for the six days before, so an " +
			"interval within the day can be as fine as 5 minutes, and one before it is an hour's mean at best.",
	},
);

export const SandboxSeriesPoint = Type.Object(
	{
		at: Timestamp,
		cpu: Type.Number({
			minimum: 0,
			maximum: 1,
			description: "CPU utilisation over the interval ending at `at`, 0 to 1 of the sandbox's own vCPUs.",
		}),
		memUsedBytes: Type.Integer({
			minimum: 0,
			description:
				"Memory in use at `at`. For a microVM, what its guest counts as used (total less available, page cache not " +
				"counted), so it falls when the guest frees memory; from a host or VM that can't report that, the memory " +
				"the VM holds on its host, which stays near its high point. For an isolate, its share of its account's runtime.",
		}),
		diskUsedBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"A microVM's own disk in use at `at`, as its guest counts it (df's used). Absent for an isolate, and where the " +
					"host or the guest's agent doesn't send it.",
			}),
		),
		ioPressure: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"The share of the interval ending at `at` in which at least one of a microVM's tasks waited on IO (its " +
					"guest kernel's IO pressure, `some`). Absent where the guest has no pressure figures.",
			}),
		),
		oomKills: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"How many processes a microVM's kernel had killed for memory since it booted, at `at`. Absent where its " +
					"guest's agent doesn't send it or didn't answer in time.",
			}),
		),
		memPressureSome: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"A microVM's memory pressure at `at`: the share of the 10 seconds before it in which at least one of its " +
					"tasks was stalled waiting for memory (`some` avg10). Absent where the guest has no pressure figures.",
			}),
		),
		memPressureFull: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description:
					"As `memPressureSome`, for the share in which every task that wanted to run was stalled (`full` avg10).",
			}),
		),
	},
	{ title: "SandboxSeriesPoint" },
);

export const SandboxUsageSeries = Type.Object(
	{
		intervalMs: Type.Integer({
			minimum: 1,
			description:
				"How far apart the points are: 5000 from a host that sends its readings, longer from one that doesn't yet.",
		}),
		points: Type.Array(SandboxSeriesPoint, {
			description: "Oldest first, at most the last hour; with `since`, only those after it.",
		}),
	},
	{
		title: "SandboxUsageSeries",
		description:
			"The sandbox's readings as they came, for a live graph: poll with `since` set to the last point's `at` for only " +
			"the newer ones.",
	},
);

export const SandboxUsage = Type.Object(
	{
		sandboxId: Type.String(),
		intervalSeconds: Type.Integer(),
		points: Type.Array(SandboxUsagePoint),
		totals: Type.Object({ runningSeconds: Type.Number(), cpuSeconds: Type.Number(), cost: Cost }),
		memLimitBytes: Type.Optional(
			Type.Integer({ minimum: 0, description: "The memory it may use, when its host reports it or its size sets it." }),
		),
		diskTotalBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "Its own disk's size, as its guest counts it, when its host sends disk figures.",
			}),
		),
		peakMemoryBytes: Type.Optional(
			Type.Integer({
				minimum: 0,
				description:
					"The most memory it has used in one reading since it was made (5 s apart from a current host), kept after the " +
					"readings themselves are gone and after it is deleted. Absent until a reading is kept.",
			}),
		),
		peakMemoryAt: Type.Optional(Timestamp),
		peakCpu: Type.Optional(
			Type.Number({
				minimum: 0,
				maximum: 1,
				description: "Its highest CPU utilisation in one reading since it was made, 0 to 1 of its own vCPUs.",
			}),
		),
		series: SandboxUsageSeries,
		memory: Type.Optional(GuestMemory),
	},
	{ title: "SandboxUsage" },
);

/** At most this many sandboxes or hosts in one read of their usage: more than a screen shows. */
export const MAX_USAGE_READ = 100;

const usageSince = (what: string) =>
	Type.Record(Type.String(), Type.Integer(), {
		minProperties: 1,
		maxProperties: MAX_USAGE_READ,
		description:
			`Each ${what} to read, by ID, with the time (epoch milliseconds) its points are wanted after: ` +
			`\`since.<id>=<time>\`. At most ${MAX_USAGE_READ}.`,
	});

/** Unlike `accountQuery`, it narrows nothing: signing the caller in reads their place in it, which saves reading it apart. */
const usageAccount = (what: string) =>
	Type.Optional(
		Type.String({
			description: `The account the ${what} are in, for a quicker answer. One in another account is answered all the same.`,
		}),
	);

export const SandboxReadingsQuery = Type.Object(
	{ since: usageSince("sandbox"), account: usageAccount("sandboxes") },
	{ title: "SandboxReadingsQuery" },
);

export const SandboxReadings = Type.Object(
	{
		sandboxId: Type.String(),
		memLimitBytes: Type.Optional(Type.Integer({ minimum: 0, description: "As `SandboxUsage`'s." })),
		diskTotalBytes: Type.Optional(Type.Integer({ minimum: 0, description: "As `SandboxUsage`'s." })),
		series: SandboxUsageSeries,
	},
	{ title: "SandboxReadings" },
);

export const SandboxReadingsList = Type.Object(
	{ items: Type.Array(SandboxReadings) },
	{ title: "SandboxReadingsList" },
);

export const SandboxProcess = Type.Object(
	{
		pid: Type.Integer({ minimum: 1 }),
		command: Type.String({
			description:
				"Its command line, its arguments joined by spaces (at most 1 KiB of it), or its name in brackets where it has " +
				"none, as `ps` writes a kernel thread's.",
		}),
		cpuPercent: Type.Number({
			minimum: 0,
			description: "Its CPU over a short sample, as a share of one vCPU in percent: 150 is one and a half.",
		}),
		memoryBytes: Type.Integer({ minimum: 0, description: "Its resident memory (RSS)." }),
	},
	{ title: "SandboxProcess" },
);

export const SandboxProcessList = Type.Object(
	{
		items: Type.Array(SandboxProcess, { description: "By CPU, then memory, most first." }),
		total: Type.Integer({ minimum: 0, description: "How many processes the sandbox has." }),
	},
	{ title: "SandboxProcessList" },
);

export const SandboxProcessesQuery = Type.Object(
	{
		limit: Type.Optional(
			Type.Integer({ minimum: 1, maximum: 50, description: "How many to list: default 10, at most 50." }),
		),
	},
	{ title: "SandboxProcessesQuery" },
);

export const UsageQuery = Type.Object(
	{
		since: Type.Optional(
			Type.Integer({
				description:
					"From this time; default 24 hours ago. `series` then holds only the points after it, so a client polls with " +
					"the last point's `at`.",
			}),
		),
		intervalSeconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 86400, description: "Default 300." })),
	},
	{ title: "UsageQuery" },
);

export const AccountUsage = Type.Object(
	{
		accountId: Type.String(),
		since: Timestamp,
		running: Type.Integer({ description: "Sandboxes running now." }),
		runningSeconds: Type.Number(),
		cost: Cost,
		limits: Type.Optional(
			Type.Object(
				{
					concurrentSandboxes: Type.Optional(Type.Integer()),
					startsPerMinute: Type.Optional(Type.Integer()),
					savedSnapshots: Type.Optional(Type.Integer()),
				},
				{ title: "AccountLimits", description: "The account's limits, where the deployment sets any." },
			),
		),
	},
	{ title: "AccountUsage" },
);

export const HostUsagePoint = Type.Object(
	{
		at: Timestamp,
		cpu: Type.Number({
			minimum: 0,
			maximum: 1,
			description: "CPU utilisation over the interval ending at `at`, 0 to 1 of all the host's CPUs.",
		}),
		memUsedBytes: Type.Integer({ minimum: 0 }),
		diskUsedBytes: Type.Integer({ minimum: 0 }),
	},
	{ title: "HostUsagePoint" },
);

export const HostUsage = Type.Object(
	{
		hostId: Type.String(),
		intervalMs: Type.Integer({ minimum: 1, description: "How far apart the points are: 5000 from a current host." }),
		memTotalBytes: Type.Integer({ minimum: 0, description: "0 until the host has sent a reading." }),
		diskTotalBytes: Type.Integer({ minimum: 0, description: "0 until the host has sent a reading." }),
		points: Type.Array(HostUsagePoint, {
			description:
				"Oldest first, at most the last hour; with `since`, only those after it. Empty for a host that doesn't send " +
				"its readings yet (an older kantel-host).",
		}),
	},
	{
		title: "HostUsage",
		description:
			"A host's readings as they came, for a live graph: poll with `since` set to the last point's `at` for only the " +
			"newer ones.",
	},
);

export const HostUsageQuery = Type.Object(
	{
		since: Type.Optional(Type.Integer({ description: "Only the points after this time (epoch milliseconds)." })),
	},
	{ title: "HostUsageQuery" },
);

export const HostReadingsQuery = Type.Object(
	{ since: usageSince("host"), account: usageAccount("hosts") },
	{ title: "HostReadingsQuery" },
);

export const HostUsageList = Type.Object({ items: Type.Array(HostUsage) }, { title: "HostUsageList" });

export type HostUsage = Static<typeof HostUsage>;
export type HostUsagePoint = Static<typeof HostUsagePoint>;
export type SandboxUsage = Static<typeof SandboxUsage>;
export type SandboxReadings = Static<typeof SandboxReadings>;
export type SandboxProcess = Static<typeof SandboxProcess>;
export type SandboxProcessList = Static<typeof SandboxProcessList>;
export type SandboxProcessesQuery = Static<typeof SandboxProcessesQuery>;
export type SandboxUsagePoint = Static<typeof SandboxUsagePoint>;
export type SandboxSeriesPoint = Static<typeof SandboxSeriesPoint>;
export type GuestMemory = Static<typeof GuestMemory>;
export type UsageSparklines = Static<typeof UsageSparklines>;
