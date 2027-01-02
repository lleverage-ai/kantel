import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import {
	DEFAULT_SANDBOX_SHAPES,
	type HostingMode,
	type Sandbox,
	type SandboxesSource,
	type SandboxShapes,
} from "../compute-model.ts";
import {
	API_SERVER,
	type ComputeFixtureOptions,
	createComputeFixtures,
	FIXTURE_NOW,
	LLEVERAGE,
	PERSONAL,
	VIEWER,
} from "../fixtures.ts";
import { labelValue, NO_FILTERS, type SandboxFilters } from "./sandbox-filters.ts";
import { SandboxesPage } from "./sandboxes-page.tsx";

/** `source` with its list read twenty at a time, a second apart (or never, `stalls`), each page as it was when the read began. */
function inPages(source: SandboxesSource, stalls: boolean): SandboxesSource {
	const stopped = new Map<string, Sandbox>();
	const read = async (id: string) => (await source.list(id)).map((box) => stopped.get(box.id) ?? box);
	return {
		...source,
		list: async (id, show) => {
			const all = await read(id);
			for (let shown = 20; shown < all.length; shown += 20) {
				show?.(all.slice(0, shown));
				await new Promise((resolve) => (stalls ? undefined : setTimeout(resolve, 1000)));
			}
			return all;
		},
		stop: async (id) => {
			const box = (await read(LLEVERAGE.id)).find((each) => each.id === id);
			if (box === undefined) throw new Error("No such sandbox");
			const { stopsAt: _, ...rest } = box;
			stopped.set(id, { ...rest, state: "stopped" });
			return { ...rest, state: "stopped" };
		},
	};
}

/** `source`, where a stop, a delete and a rename take a moment, and are refused for api-server. */
function refusingOne(source: SandboxesSource): SandboxesSource {
	const slowly = async (id: string) => {
		await new Promise((resolve) => setTimeout(resolve, 400));
		if (id === API_SERVER.id) throw new Error("Its host is busy.");
	};
	return {
		...source,
		stop: (id) => slowly(id).then(() => source.stop(id)),
		remove: (id) => slowly(id).then(() => source.remove(id)),
		rename: (id, name) => slowly(id).then(() => source.rename?.(id, name) as Promise<Sandbox>),
	};
}

export default { title: "Compute/Sandboxes page" } satisfies StoryDefault;

// Each story keeps its own source, so New, Stop, Resume, Fork and Delete move its sandboxes through their states.
function Scenario({
	hosting = "self-hosted",
	options,
	personal = false,
	creating = false,
	narrow = false,
	usage = "live",
	filters,
	metricsOf,
	shapes,
	olderGuest = false,
	pool,
	poolsLoading = false,
	ticked,
	like,
	from,
	savedRead = "ready",
	change,
	paged = false,
	refuses,
	refusesOne = false,
	live = false,
}: {
	/** The time moves, from when the story opened. */
	live?: boolean;
	/** Every stop, delete and rename of api-server is refused, and each takes a moment. */
	refusesOne?: boolean;
	/** Why every create is refused. */
	refuses?: string;
	/** The sandboxes ticked at first, by ID. */
	ticked?: readonly string[];
	/** Opens New sandbox like this one, by ID. */
	like?: string;
	/** The saved snapshot New sandbox starts from, by ID. */
	from?: string;
	/** The saved snapshots' read: `loading` never answers, `fails-once` answers when it's tried again. */
	savedRead?: "ready" | "loading" | "fails-once";
	/** Changes the sample's list as it is read: more rows, longer names, another failure. */
	change?: (sandboxes: readonly Sandbox[]) => readonly Sandbox[];
	/** The list comes twenty at a time, a second apart, as it was when its read began; `stalls`: only the first twenty come. */
	paged?: boolean | "stalls";
	/** The pool New sandbox starts with picked, by ID. */
	pool?: string;
	/** The account's pools are never read: New sandbox shows no picker meanwhile. */
	poolsLoading?: boolean;
	/** Its sandboxes' guest agents are from before processes could be listed: the source answers none. */
	olderGuest?: boolean;
	filters?: SandboxFilters;
	metricsOf?: string;
	hosting?: HostingMode;
	options?: ComputeFixtureOptions;
	personal?: boolean;
	creating?: boolean;
	narrow?: boolean;
	/** `live`: the sample's made-up CPU every 5 seconds. `loading`: it never answers. `none`: no live source. */
	usage?: "live" | "loading" | "none";
	/** What New sandbox's hosts offer, in place of the sample's. `unsaid`: the source can't say, so the defaults stand. */
	shapes?: SandboxShapes | "unsaid";
}) {
	const [source] = useState(() => createComputeFixtures({ hosting, ...(live ? { now: Date.now() } : {}), ...options }));
	const { templates } = source;
	const [sandboxes] = useState(() => {
		const listed =
			change === undefined
				? refusesOne
					? refusingOne(source.sandboxes)
					: source.sandboxes
				: { ...source.sandboxes, list: async (id: string) => change(await source.sandboxes.list(id)) };
		const coming = paged === false ? listed : inPages(listed, paged === "stalls");
		const made =
			refuses === undefined ? coming : { ...coming, create: () => Promise.reject<Sandbox>(new Error(refuses)) };
		const pooled = poolsLoading ? { ...made, pools: () => new Promise<never>(() => {}) } : made;
		const { shapes: _shapes, ...unsaid } = pooled;
		const shaped =
			shapes === undefined
				? pooled
				: shapes === "unsaid"
					? unsaid
					: { ...pooled, shapes: () => Promise.resolve(shapes) };
		const offered = olderGuest ? { ...shaped, processes: () => Promise.resolve(undefined) } : shaped;
		if (usage === "live") return offered;
		const { usageSeries: _, ...rest } = offered;
		const hang = () => new Promise<never>(() => {});
		return usage === "none" ? rest : { ...rest, usageSeries: hang, usageHistory: hang, processes: hang };
	});
	const [snapshots] = useState(() => {
		let reads = 0;
		return {
			...source.snapshots,
			saved: (id: string) => {
				if (savedRead === "loading") return new Promise<never>(() => {});
				if (savedRead === "fails-once" && reads++ === 0) return Promise.reject(new Error("Kantel isn't answering"));
				return source.snapshots.saved(id);
			},
		};
	});
	return (
		<SandboxesPage
			source={sandboxes}
			snapshots={snapshots}
			account={personal ? PERSONAL : LLEVERAGE}
			viewerId={VIEWER.id}
			hosting={hosting}
			{...(live ? {} : { now: FIXTURE_NOW })}
			sandboxHref={(id, view) => `#sandbox/${id}${view === undefined || view === "overview" ? "" : `/${view}`}`}
			creating={creating}
			narrow={narrow}
			{...(filters === undefined ? {} : { initialFilters: filters })}
			{...(metricsOf === undefined ? {} : { metricsOf })}
			{...(pool === undefined ? {} : { pool })}
			{...(ticked === undefined ? {} : { initialTicked: ticked })}
			{...(like === undefined ? {} : { like })}
			{...(from === undefined ? {} : { from })}
			{...(templates === undefined ? {} : { templates: (id: string) => templates.list(id) })}
		/>
	);
}

/**
 * An organisation's sandboxes on a self-hosted Kantel: every state, both types, no cost column. Each row's Usage is
 * its CPU, memory, disk and IO over the last 10 minutes; click one for its metrics. Hover a name for the
 * rest of what is known and its pencil (rename), and an underlined heading for what it means. Press New.
 */
export const SelfHosted: Story = () => <Scenario />;

/** Every create is refused: press Create and New sandbox comes back as it was filled in, saying why. */
export const CreateRefused: Story = () => (
	<Scenario creating refuses="Every host is full. Stop a sandbox or add a host." />
);

/** Kantel slow to answer: a row's Resume or Stop shows in its state at once, and takes no second press. */
export const AnsweringSlowly: Story = () => <Scenario options={{ slow: true }} />;

/** Kantel refuses the first of each: try Resume or New again, and the failure goes as the second starts. */
export const RefusedOnce: Story = () => <Scenario options={{ refusesFirst: true }} />;

/** The first create is refused after a while: its New sandbox comes back, unless another was set or made meanwhile. */
export const RefusedLate: Story = () => <Scenario options={{ refusesFirst: "late" }} />;

/** Each running sandbox's usage while its first readings load. */
export const UsageLoading: Story = () => <Scenario usage="loading" />;

/** Where the source has no live usage: each running sandbox's recent CPU as listed, which doesn't move. */
export const NoLiveUsage: Story = () => <Scenario usage="none" />;

const LONG = "eval-runner-for-the-nightly-regression-suite";

/** Sixty sandboxes, some with names as long as one may be: the table scrolls under its header, and names are cut short. */
const crowdOf =
	(count: number) =>
	(sandboxes: readonly Sandbox[]): readonly Sandbox[] =>
		Array.from({ length: count }, (_, at) => {
			const box = sandboxes[at % sandboxes.length] as Sandbox;
			const name = at % 3 === 0 ? `${LONG.slice(0, 37)}-${at}` : `${box.name}-${at}`;
			return {
				...box,
				id: `${box.id}${at}`,
				name,
				hostname: `${name}.lleverage.kantel.example.com`,
				createdAt: box.createdAt - at,
			};
		});

const crowd = crowdOf(60);

/** What went wrong at length, a sandbox whose agent stopped answering, an error with nothing said, and one only to delete. */
const failing = (sandboxes: readonly Sandbox[]): readonly Sandbox[] =>
	sandboxes.map((box, at) => {
		if (at === 2)
			return {
				...box,
				unresponsive:
					"Its guest agent isn't answering: the machine ran out of memory. Recover restarts it and keeps its disk.",
			};
		if (at === 3)
			return {
				...box,
				error:
					"The host refused to start it: its disk is on /var/lib/kantel/volumes/2f1c8e7a5b, which is full (3,840 of 3,840 GB). Free some space on the host, then try again.",
			};
		if (at === 4) {
			const { error: _, ...rest } = box;
			return { ...rest, state: "error" };
		}
		if (at === 5)
			return {
				...box,
				state: "error",
				nextStep: "delete",
				error: "Its host was revoked, so it can't be reached; delete it to write it off",
			};
		return box;
	});

const GONE = "Its host no longer has it, so it can't start until whoever runs the host puts that right";

/** Each stopping by itself in another way, and two their host no longer has. */
const stopping = (sandboxes: readonly Sandbox[]): readonly Sandbox[] =>
	sandboxes.map((box, at) => {
		const { stopsAt: _, autoStopMinutes: ____, idleStopMinutes: __, idleStopsAt: ___, ...rest } = box;
		const idle = { idleStopMinutes: 30, idleStopsAt: FIXTURE_NOW + 24 * 60_000 };
		const auto = { autoStopMinutes: 480, stopsAt: FIXTURE_NOW + 52 * 60_000 };
		const cases: readonly Sandbox[] = [
			{ ...rest, state: "starting", autoStopMinutes: 480 },
			{ ...rest, state: "starting", autoStopMinutes: null, idleStopMinutes: 90 },
			{ ...rest, state: "running", ...auto },
			{ ...rest, state: "running", ...auto, ...idle },
			{ ...rest, state: "running", autoStopMinutes: null, ...idle },
			{ ...rest, state: "error", nextStep: "wait", error: GONE },
			{ ...rest, state: "running", autoStopMinutes: null },
		];
		if (at === 7) {
			const { snapshot: _, ...unsaved } = rest;
			return { ...unsaved, state: "error", nextStep: "wait", error: GONE };
		}
		return cases[at] ?? box;
	});

/**
 * What the Stops in column says: starting, with an auto-stop and with an idle stop alone; running with an auto-stop, with
 * both, with an idle stop alone and with neither (Always on). And two their host no longer has: one to fork from its
 * snapshot, and one with none.
 */
export const StopsAndGone: Story = () => <Scenario change={stopping} />;

/** The same on a phone. */
export const StopsAndGoneMobile: Story = () => <Scenario narrow change={stopping} />;
StopsAndGoneMobile.meta = { width: 390 };

/** A search that finds nothing in what has been read of a long list, with the rest on its way. */
export const NoMatchSoFar: Story = () => (
	<Scenario change={crowd} paged="stalls" filters={{ ...NO_FILTERS, search: "nightly-43" }} />
);

/** Many sandboxes with long names. Up and Down move between rows; `/` goes to the search and `n` opens New sandbox. */
export const Many: Story = () => <Scenario hosting="hosted" change={crowd} />;

/** A long list still being read: stop one of the first and it stays stopped as the rest come. */
export const ComingInPages: Story = () => <Scenario change={crowd} paged />;

/** The same on a phone. */
export const ManyMobile: Story = () => <Scenario narrow change={crowd} />;
ManyMobile.meta = { width: 390 };

/** Two hundred and fifty sandboxes: the first hundred mount at once, with Showing 100 of 250 and Show more below. */
export const Hundreds: Story = () => <Scenario change={crowdOf(250)} />;

/** Sandboxes that failed: each says why under its row, whole, with Resume or Recover beside it. */
export const Failing: Story = () => <Scenario change={failing} />;

/** The same on a phone. */
export const FailingMobile: Story = () => <Scenario narrow change={failing} />;
FailingMobile.meta = { width: 390 };

const TICKED = ["sbx_7f3k2m9qa1", "sbx_4d8n1x7pe2"];

/** Two ticked: Stop, Delete and Clear take the filters' place, and the table stays where it was. */
export const Selected: Story = () => <Scenario ticked={TICKED} />;

/** Three ticked, one of which is refused: Stop, or Delete, says how far it is, then names it and leaves it ticked. */
export const SomeRefused: Story = () => <Scenario ticked={[...TICKED, "sbx_7c4x1n8ka2"]} refusesOne />;

/** The same on a phone, where they take the search's place too, with Select all. */
export const SelectedMobile: Story = () => <Scenario narrow ticked={TICKED} />;
SelectedMobile.meta = { width: 390 };

/** Searched and filtered: running microVMs with "dev" in their name, address or ID, and Clear filters. */
export const Filtered: Story = () => (
	<Scenario filters={{ state: "running", snapshot: "all", type: "microvm", search: "dev" }} />
);

/** Only the viewer's own: Created by You, the others' left out. Each row says who made it under when. */
export const CreatedByYou: Story = () => (
	<Scenario filters={{ state: "all", snapshot: "all", type: "all", creator: VIEWER.id, search: "" }} />
);

/** Only the ci pool's sandboxes with the label team=platform: the Pool, Host and Label filters, and Clear filters. */
export const ByPoolAndLabel: Story = () => (
	<Scenario filters={{ ...NO_FILTERS, pool: "pool_ci", label: labelValue("team", "platform") }} />
);

/** On a phone, filtered by pool and label: the filters in force show under the search. */
export const ByPoolAndLabelMobile: Story = () => (
	<Scenario narrow filters={{ ...NO_FILTERS, pool: "pool_ci", label: labelValue("team", "platform") }} />
);

/** On one host: the Host filter, the other hosts' sandboxes left out. */
export const OnOneHost: Story = () => <Scenario filters={{ ...NO_FILTERS, host: "hst_home" }} />;

/** Filters that leave nothing: says so, and offers to clear them. */
export const NoMatch: Story = () => <Scenario filters={{ state: "error", snapshot: "day", type: "all", search: "" }} />;

/**
 * api-server's metrics: CPU, memory, disk and IO now, the four over the last hour (24h and 1w in the heading), a legend
 * that hides a line, a reading under the pointer, and its busiest processes, each read again every few seconds.
 */
export const Metrics: Story = () => <Scenario metricsOf="sbx_7f3k2m9qa1" />;

/** A desktop sandbox's metrics: Chrome and the stream at the top of its processes. */
export const MetricsDesktop: Story = () => <Scenario metricsOf="sbx_4d8n1x7pe2" />;

/**
 * On an older host that measures CPU and memory alone: Disk and IO say they aren't measured, the legend greys them,
 * the chart has the hour it keeps live, and it can't list processes.
 */
export const MetricsOlderHost: Story = () => (
	<Scenario options={{ metrics: "cpu-memory" }} metricsOf="sbx_7f3k2m9qa1" />
);

/** On a current host, but the sandbox's guest agent is from before processes could be listed: it says so. */
export const MetricsOlderGuest: Story = () => <Scenario olderGuest metricsOf="sbx_7f3k2m9qa1" />;

/** An isolate's metrics: CPU and memory; disk, IO and its processes aren't measured for an isolate. */
export const MetricsIsolate: Story = () => <Scenario metricsOf="sbx_9a2b6c4dq3" />;

/** A stopped sandbox's metrics: its history up to when it stopped, and no processes. */
export const MetricsStopped: Story = () => <Scenario metricsOf="sbx_2q8w5e1rz4" />;

/** The metrics while they load. */
export const MetricsLoading: Story = () => <Scenario usage="loading" metricsOf="sbx_7f3k2m9qa1" />;

/** The metrics dialog on a phone. */
export const MetricsMobile: Story = () => <Scenario narrow metricsOf="sbx_7f3k2m9qa1" />;
MetricsMobile.meta = { width: 390 };

/** The same on hosted Kantel, with each sandbox's cost this period. */
export const Hosted: Story = () => <Scenario hosting="hosted" />;

/** A personal account's own sandboxes. */
export const Personal: Story = () => <Scenario personal />;

/**
 * Sandboxes on an outdated base image: api-server's has security fixes waiting, render-farm's doesn't.
 * Each badge's tooltip has the versions; ⋯ has Restart on latest base.
 */
export const BaseOutdated: Story = () => <Scenario />;

/**
 * New's caret: New sandbox, open, with its vCPU, memory and disk sliders. Choose Isolate for its memory slider. Pick a
 * saved snapshot in Start from: the disk slider goes, as a sandbox made from a snapshot keeps its disk. The account has
 * three pools, so there's a Pool picker on the default; pick ci and the host picker offers only ci's hosts.
 */
export const Create: Story = () => <Scenario creating />;

/** A row's New like this: New sandbox set as api-server is, its environments, size and pool, with a name to choose. */
export const CreateLike: Story = () => <Scenario like="sbx_7f3k2m9qa1" />;

/** A saved snapshot's Start: New sandbox with it picked, in the type it was saved from. */
export const CreateFromSnapshot: Story = () => <Scenario creating from="ssn_py_tools" />;

/** The same while the snapshot is being read: what may be made from it isn't known, so Create waits. */
export const CreateFromSnapshotLoading: Story = () => (
	<Scenario creating from="ssn_dev_stack_warm" savedRead="loading" />
);

/** The same when the snapshot can't be read: Create waits, and Try again reads it. */
export const CreateFromSnapshotFailed: Story = () => (
	<Scenario creating from="ssn_dev_stack_warm" savedRead="fails-once" />
);

/** New sandbox in an account with one pool: no Pool picker, and the sandbox goes in it. */
export const CreateOnePool: Story = () => <Scenario creating options={{ pools: "one" }} />;

/** New sandbox with ci picked: the sizes are what ci's hosts offer, and the host picker has only ci's hosts. */
export const CreateInPool: Story = () => <Scenario creating pool="pool_ci" />;

/** New sandbox with an empty pool picked: the picker says no host is in it yet, and Create waits for another. */
export const CreateEmptyPool: Story = () => <Scenario creating pool="pool_workflows" />;

/**
 * New sandbox in ci while ci's hosts are away. Press Create: Kantel refuses it, and the notice over the list says which
 * pool had no host for it.
 */
export const CreatePoolRefused: Story = () => (
	<Scenario creating pool="pool_ci" options={{ hostsAway: ["hst_hetzner_1", "hst_hetzner_2"] }} />
);

/** New sandbox while the pools are still being read: no picker yet, and a sandbox made now goes in the default pool. */
export const CreatePoolsLoading: Story = () => <Scenario creating poolsLoading />;

/** New sandbox when the pools can't be read: a notice says the sandbox goes in the default pool, with Try again. */
export const CreatePoolsFailed: Story = () => <Scenario creating options={{ pools: "fail" }} />;

/** New sandbox with pool names as long as a name may be: each option and the picked one wrap or are cut short. */
export const CreatePoolLongNames: Story = () => <Scenario creating options={{ pools: "long-names" }} />;

/** The same on a phone. */
export const CreatePoolLongNamesMobile: Story = () => (
	<Scenario creating narrow options={{ pools: "long-names" }} pool="pool_ci" />
);
CreatePoolLongNamesMobile.meta = { width: 390 };

/** New sandbox on hosted Kantel: the price follows the vCPUs and memory chosen; the disk isn't priced. */
export const CreateHosted: Story = () => <Scenario hosting="hosted" creating />;

// Older hosts: none takes a disk off its presets.
const { diskGb: _disk, ...noDisk } = DEFAULT_SANDBOX_SHAPES.microvm;

/** New sandbox where the hosts make any vCPUs and memory but no disk off their presets: no disk slider. */
export const CreateNoDisk: Story = () => <Scenario creating shapes={{ ...DEFAULT_SANDBOX_SHAPES, microvm: noDisk }} />;

/** New sandbox where the hosts make only their named sizes: a Size list, each size with its own disk. */
export const CreatePresetsOnly: Story = () => (
	<Scenario creating shapes={{ ...DEFAULT_SANDBOX_SHAPES, microvm: { ...noDisk, custom: false } }} />
);

/** New like this on one that stops after 90 minutes, or 45 unused, neither a preset: both are copied as they are. */
export const CreateLikeOtherStops: Story = () => (
	<Scenario
		like="sbx_7f3k2m9qa1"
		change={(sandboxes) => sandboxes.map((box) => ({ ...box, autoStopMinutes: 90, idleStopMinutes: 45 }))}
	/>
);

/** The snapshot asked for is a microVM's, and no host runs them: it's refused, not made into a clean isolate. */
export const CreateFromSnapshotNoMicrovms: Story = () => (
	<Scenario
		creating
		from="ssn_node22_base"
		shapes={{ ...DEFAULT_SANDBOX_SHAPES, microvm: { ...DEFAULT_SANDBOX_SHAPES.microvm, available: false } }}
	/>
);

/**
 * New like this on a sandbox made from a template with a size of its own (api-server's, for the sample): the new one has
 * the template and that size, not the template's.
 */
export const CreateLikeSizedTemplate: Story = () => <LikeSizedTemplate />;

/** The same where the source can't say what its hosts offer: the size is still copied, from the defaults. */
export const CreateLikeSizedTemplateUnsaid: Story = () => <LikeSizedTemplate shapes="unsaid" />;

const LikeSizedTemplate = ({ shapes }: { shapes?: "unsaid" }) => (
	<Scenario
		like="sbx_7f3k2m9qa1"
		options={{ templates: true }}
		{...(shapes === undefined ? {} : { shapes })}
		change={(sandboxes) =>
			sandboxes.map((box) =>
				box.id === "sbx_7f3k2m9qa1"
					? { ...box, template: { id: "tpl_ci", name: "ci-tools", version: 1, start: "snapshot" } }
					: box,
			)
		}
	/>
);

/** New like this where the hosts make only their named sizes: the size is copied, and its disk is left to the host. */
export const CreateLikePresetsOnly: Story = () => (
	<Scenario like="sbx_7f3k2m9qa1" shapes={{ ...DEFAULT_SANDBOX_SHAPES, microvm: { ...noDisk, custom: false } }} />
);

/** New sandbox on a phone. */
export const CreateMobile: Story = () => <Scenario creating narrow />;
CreateMobile.meta = { width: 390 };

/** No sandboxes yet. */
export const Empty: Story = () => <Scenario options={{ empty: true }} />;

/** The list while it loads. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** The list when Kantel can't be reached. */
export const Failed: Story = () => <Scenario options={{ fail: true }} />;

/** A host that went away: its running sandboxes say Host unreachable, its stopped ones keep their state. */
export const HostUnreachable: Story = () => <Scenario options={{ hostsAway: ["hst_hetzner_1", "hst_hetzner_2"] }} />;

/** The same on a phone. */
export const HostUnreachableMobile: Story = () => (
	<Scenario options={{ hostsAway: ["hst_hetzner_1", "hst_hetzner_2"] }} narrow />
);
HostUnreachableMobile.meta = { width: 390 };

/** One lost with its host: Lost, what happened under its row, with New like this, and only that and Delete in its menu. */
export const Lost: Story = () => <Scenario options={{ lost: ["sbx_7f3k2m9qa1"] }} />;

/** The same on a phone. */
export const LostMobile: Story = () => <Scenario options={{ lost: ["sbx_7f3k2m9qa1"] }} narrow />;
LostMobile.meta = { width: 390 };

/** Seconds from the story's opening to each of these sandboxes' auto-stop. */
const STOP_IN: Readonly<Record<string, number>> = {
	sbx_7f3k2m9qa1: 540,
	sbx_4d8n1x7pe2: 140,
	sbx_9a2b6c4dq3: 50,
	sbx_7c4x1n8ka2: 0,
};

const stoppingSoon = () => {
	const opened = Date.now();
	return (sandboxes: readonly Sandbox[]): readonly Sandbox[] =>
		sandboxes.map((box) => {
			const seconds = STOP_IN[box.id];
			return seconds === undefined ? box : { ...box, stopsAt: opened + seconds * 1000 };
		});
};

/** Auto-stops coming up, as the time moves: coloured under 10 minutes, and counted in seconds in the last. */
export const StoppingSoon: Story = () => <Scenario live change={stoppingSoon()} />;

/** The same on a phone. */
export const StoppingSoonMobile: Story = () => <Scenario live narrow change={stoppingSoon()} />;
StoppingSoonMobile.meta = { width: 390 };

/** One moving to another host: Moving in its row while it does. */
export const Moving: Story = () => <Scenario options={{ moving: { sbx_2q8w5e1rz4: "copying" } }} />;

/** On a phone: a row for each, its CPU beside its state. */
export const Mobile: Story = () => <Scenario narrow />;
Mobile.meta = { width: 390 };
