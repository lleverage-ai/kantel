// The Sandboxes page (compute console): an account's sandboxes, for finding one, seeing its state and getting into it. A
// condensed table on a wide screen, after boat.dev's (Tom, 5 Nov 2026), one line a sandbox and nothing said twice: the
// name (renamed in place), state, machine, when it was made and who by, a countdown to its auto-stop, its cost (hosted),
// its CPU, memory, disk and IO as one small chart, which opens its metrics, and its actions. What has no column at a
// width (its ID and latest snapshot under 1440px, and more as the window narrows: `data-from`, table.css) is in the
// name's tooltip, with its address, environments and host. A failed one says what went wrong under its row, whole, with
// Recover beside it. The search and filters over it are sandbox-toolbar.tsx's; `/` goes to the search, Enter in it to
// what it found, and `n` opens New sandbox. Rows on a phone; each row opens the sandbox's page. Copy SSH command and
// Desktop (or Browser) show on a running microVM's row under the pointer or in focus, Resume on a stopped one's, and ⋯
// has Stop, New like this and the sandbox menu's own. New makes a sandbox at once with the defaults (a medium microVM
// that stops after an hour); its caret opens New sandbox to choose. Either way the new row shows at once, starting, at
// the top, and the page follows it until it's running. Rows can be ticked (Select all is the table's head, or on a
// phone over the rows once one is) to stop or delete several at once. Every call goes through the `SandboxesSource` the
// host binds; stories bind it to fixtures.

import {
	type KeyboardEvent,
	type MouseEvent,
	memo,
	type ReactNode,
	type RefObject,
	startTransition,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button, buttonClass, buttonLabelClass, IconButton } from "../primitives/button.tsx";
import { useNow } from "../primitives/clock.ts";
import { CopyButton, inputClass } from "../primitives/controls.tsx";
import { focusLost, keepingFocus } from "../primitives/focus.ts";
import { compactAge, HOUR, MINUTE } from "../primitives/format.ts";
import {
	ChevronRightIcon,
	ClockIcon,
	GlobeIcon,
	PencilIcon,
	PlusIcon,
	StopIcon,
	TerminalIcon,
} from "../primitives/icons.tsx";
import { useLoad } from "../primitives/load.ts";
import {
	CloseIcon,
	DesktopIcon,
	EllipsisIcon,
	PauseIcon,
	PlayIcon,
	ReconnectIcon,
	TrashIcon,
} from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { useOnScreen } from "../primitives/on-screen.ts";
import { useShortcuts } from "../primitives/shortcuts.ts";
import { SideScroll } from "../primitives/side-scroll.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { SplitButton } from "../primitives/split-button.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import { ActionNotice } from "./action-notice.tsx";
import { BaseOutdatedBadge } from "./base-outdated.tsx";
import {
	type ComputeAccount,
	type CreateSandboxInput,
	cliSshCommand,
	costText,
	DEFAULT_SANDBOX_SHAPES,
	type Environment,
	environmentNamesText,
	type HostingMode,
	memoryText,
	movingPollMs,
	SANDBOX_KIND_LABELS,
	type Sandbox,
	type SandboxesSource,
	type SandboxShapes,
	type SavedSnapshot,
	type SaveSnapshotOptions,
	sandboxActions,
	sandboxesPollMs,
	sandboxMachineText,
	sandboxScreen,
	sandboxSpec,
	showsCpu,
	showsHostUnreachable,
	sizeText,
	stoppedByText,
	stopsInText,
	type Template,
} from "./compute-model.ts";
import { groupRows, keepSame, type RowGroup, ticksOf } from "./list-groups.ts";
import {
	keepSandboxes,
	ListKeeper,
	type LocalChange,
	lastSandboxes,
	localLeft,
	useFollowSandboxes,
} from "./live-sandboxes.ts";
import { seriesOf, useLiveUsage } from "./live-usage.ts";
import { preloadMetrics, SandboxMetricsDialog } from "./metrics-dialog.tsx";
import { NewSandboxDialog } from "./new-sandbox.tsx";
import { typedName } from "./new-sandbox-form.ts";
import { ACTING_STATES, computePage, messageOf, SandboxStateLabel, tableFrame, th } from "./parts.tsx";
import { DeleteDialog, type SandboxNotice, useSandboxMenu } from "./sandbox-actions.tsx";
import {
	creatorCount,
	creatorText,
	filtered,
	NO_FILTERS,
	type SandboxFilters,
	sandboxesShown,
} from "./sandbox-filters.ts";
import {
	ChangeCounter,
	changeTaken,
	failuresText,
	keepShown,
	retryTargets,
	settledInTurns,
	stillToDo,
	unlessAskedSince,
} from "./sandbox-selection.ts";
import { SandboxToolbar } from "./sandbox-toolbar.tsx";
import { ROW_USAGE_SPAN_MS, UsageSparkline } from "./usage-sparkline.tsx";

export { sandboxesShown } from "./sandbox-filters.ts";
export { showsCpu };

/** A view of one sandbox's page that a row links to. */
export type SandboxRowView = "overview" | "desktop" | "browser";

export interface SandboxesPageProps {
	readonly source: SandboxesSource;
	readonly account: ComputeAccount;
	/** The signed-in person's ID: their sandboxes say "You", and Created by offers them first. */
	readonly viewerId?: string;
	readonly hosting: HostingMode;
	/** Saved snapshots a new sandbox can start from, and saving one from a sandbox. */
	readonly snapshots?: {
		saved(accountId: string): Promise<readonly SavedSnapshot[]>;
		save(sandboxId: string, name: string, options?: SaveSnapshotOptions): Promise<SavedSnapshot>;
	};
	/** The address of a sandbox's page, or of its desktop or browser there. Without it rows open nothing. */
	readonly sandboxHref?: (sandboxId: string, view?: SandboxRowView) => string;
	/** Goes to a path in the app; without it a row's link is followed. */
	readonly navigate?: (path: string) => void;
	/** The account's environments, which New sandbox offers to start from. */
	readonly environments?: (accountId: string) => Promise<readonly Environment[]>;
	/** The account's templates (experimental), which New sandbox offers to make the machine from. */
	readonly templates?: (accountId: string) => Promise<readonly Template[]>;
	/** The template New sandbox starts with picked: a template page's New sandbox. */
	readonly template?: string;
	/** The pool New sandbox starts with picked, by ID, where the account has it; absent, the default. */
	readonly pool?: string;
	/** The saved snapshot New sandbox starts from, by ID: a snapshot's Start. */
	readonly from?: string;
	/** Opens New sandbox set as one of its sandboxes is, by ID, once they're read: a sandbox page's New like this. */
	readonly like?: string;
	/** The sandboxes ticked at first, by ID, for a story. */
	readonly initialTicked?: readonly string[];
	/** A fixed time, for stories. */
	readonly now?: number;
	/** How often the list is read again while a sandbox is starting or stopping. Default `movingPollMs`. */
	readonly pollMs?: number;
	/** Open New sandbox when the page opens, for a story or a `?new` link. */
	readonly creating?: boolean;
	/** The filters and search, where the app keeps them (the address), and how it's told of a change. */
	readonly filters?: SandboxFilters;
	readonly onFilters?: (filters: SandboxFilters) => void;
	/** The filters and search it opens with where the page keeps them itself, for a story. */
	readonly initialFilters?: SandboxFilters;
	/** The sandbox whose metrics it opens with, by ID, for a story. */
	readonly metricsOf?: string;
	/** A phone: rows rather than the table. */
	readonly narrow?: boolean;
	/**
	 * The deployment has no host yet, and the person may add one: there is no New (nothing could run it), and with no
	 * sandboxes the page says sandboxes need a host and links here (the Hosts page's Add a host).
	 */
	readonly addHostHref?: string;
	/**
	 * The person's account has no host of its own yet, and may add one. The deployment may still have shared hosts the
	 * account can use, so with no sandboxes New stays the action, with a link here to add a host beside it.
	 */
	readonly ownHostHref?: string;
	/**
	 * With `addHostHref`, what the page shows in place of its list while there are no sandboxes: the first run, which
	 * adds the host right here. Without it, a link to Hosts' Add host.
	 */
	readonly firstRun?: ReactNode;
}

/** What New makes without asking: a microVM, or an isolate where the hosts run none, that stops after an hour. */
export const quickSandbox = (accountId: string): CreateSandboxInput => ({
	accountId,
	kind: "auto",
	autoStopMinutes: 60,
});

/**
 * The time left before auto-stop stops it: "4:07" under 10 minutes, ticking each second, "52m" or "6h 10m" above,
 * "Always on", "Now", or a dash when it isn't running.
 */
export function countdownText(box: Pick<Sandbox, "state" | "stopsAt">, now: number): string {
	const text = stopsInText(box, now);
	if (box.stopsAt === undefined || !/^\d/.test(text)) return text;
	const left = box.stopsAt - now;
	if (left >= 10 * MINUTE) return text;
	const seconds = Math.ceil(left / 1000);
	return `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, "0")}`;
}

const NO_SANDBOXES: readonly Sandbox[] = [];
const NO_TICKS: ReadonlySet<string> = new Set();

export function SandboxesPage({
	source,
	account,
	viewerId,
	hosting,
	snapshots,
	sandboxHref,
	navigate,
	environments,
	templates,
	template,
	pool,
	from,
	like: likeId,
	initialTicked,
	now: fixedNow,
	pollMs = movingPollMs(source),
	creating = false,
	filters: givenFilters,
	onFilters,
	initialFilters,
	metricsOf,
	narrow = false,
	addHostHref,
	ownHostHref,
	firstRun,
}: SandboxesPageProps) {
	const [last] = useState(() => lastSandboxes(source, account.id));
	// The list's reads, counted as each begins, and which one each answer came from.
	const reads = useRef({ begun: 0, of: new WeakMap<readonly Sandbox[], number>() }).current;
	const { state, reload, pending } = useLoad<readonly Sandbox[]>(
		async (show, signal) => {
			reads.begun += 1;
			const read = reads.begun;
			const answered = (boxes: readonly Sandbox[]) => {
				reads.of.set(boxes, read);
				return boxes;
			};
			return answered(await source.list(account.id, (soFar) => show(answered(soFar)), signal));
		},
		[source, account.id],
		{ last: last?.sandboxes },
	);
	// The account's pools, only to name them in the Pool filter: without them it goes by ID.
	const poolsRead = useLoad(() => source.pools?.(account.id) ?? Promise.resolve([]), [source, account.id]);
	// Every host name the list has said, so a chosen host keeps its name once no sandbox is on it.
	const hostNames = useRef(new Map<string, string>()).current;
	const poolNames = useMemo(
		() => new Map(poolsRead.state.status === "ready" ? poolsRead.state.value.map((each) => [each.id, each.name]) : []),
		[poolsRead.state],
	);
	// Sandboxes made or changed here, ahead of the next read: a new one shows the moment New is pressed.
	const [local, setLocal] = useState<ReadonlyMap<string, LocalChange>>(new Map());
	const [ownFilters, setOwnFilters] = useState<SandboxFilters>(initialFilters ?? NO_FILTERS);
	const filters = givenFilters ?? ownFilters;
	const setFilters = onFilters ?? setOwnFilters;
	const [newOpen, setNewOpen] = useState(creating && likeId === undefined);
	// The sandbox a new one is to be like (its row's New like this); absent, the defaults.
	const [like, setLike] = useState<Sandbox>();
	// Counts New like this, so each starts a form of its own, the same sandbox's again too.
	const [likes, setLikes] = useState(0);
	const searchRef = useRef<HTMLInputElement>(null);
	// The sandbox whose metrics are open, by ID, so the dialog follows it as the list is read again.
	const [metricsId, setMetricsId] = useState(metricsOf);
	const [notice, setNotice] = useState<SandboxNotice>();
	// Moves on every 30 seconds rather than with every render, which would draw every row again.
	const [clock, setClock] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setClock(Date.now()), 30_000);
		return () => clearInterval(timer);
	}, []);
	const now = fixedNow ?? clock;

	const listed = state.status === "ready" ? state.value : undefined;
	// More is on its way: of this read, or of the last visit's, which was left before its end.
	const partial =
		state.status === "ready" && (state.partial === true || (last?.partial === true && listed === last.sandboxes));
	const drawn = useRef(NO_SANDBOXES);
	const sandboxes = useMemo(() => {
		if (listed === undefined) return undefined;
		const byId = new Map(listed.map((box) => [box.id, box]));
		for (const [id, { box }] of local) {
			if (box === null) byId.delete(id);
			else byId.set(id, box);
		}
		drawn.current = keepSame(
			drawn.current,
			[...byId.values()].sort((a, b) => b.createdAt - a.createdAt),
		);
		return drawn.current;
	}, [listed, local]);
	useEffect(() => {
		if (sandboxes !== undefined) keepSandboxes(source, account.id, { sandboxes, partial });
	}, [source, account.id, sandboxes, partial]);

	// Read again while anything is between states, and, less often, while any runs or has its host away: the backstop to
	// the live feed (`sandboxesPollMs`). Then forget what this page changed: the list has it now.
	const wait = sandboxes === undefined ? undefined : sandboxesPollMs(sandboxes, pollMs, fixedNow !== undefined);
	// biome-ignore lint/correctness/useExhaustiveDependencies: each read schedules the next while something moves.
	useEffect(() => {
		if (wait === undefined || pending) return;
		const timer = setTimeout(reload, wait);
		return () => clearTimeout(timer);
	}, [wait, pending, reload, listed]);
	useEffect(() => {
		if (listed === undefined) return;
		setLocal((current) => localLeft(current, listed, partial, reads.of.get(listed) ?? 0));
	}, [listed, partial, reads]);

	// What this page changed shows at once. A bulk stop's answer passes what it asked, so it doesn't undo a change (a
	// delete) that came after it.
	const changes = useRef(new ChangeCounter()).current;
	const keeper = useMemo(
		() =>
			new ListKeeper({
				readList: reload,
				read: async (id) => {
					const asked = changes.ask(id);
					const box = await source.get(id);
					changeRef.current(box.deleted === true ? null : box, id, asked);
				},
				gone: (id) => changeRef.current(null, id),
			}),
		[source, reload, changes],
	);
	const change = useCallback(
		(box: Sandbox | null, id: string, asked?: number) => {
			const taken = changeTaken(changes, id, asked);
			if (taken.show) setLocal((current) => new Map(current).set(id, { box, read: reads.begun }));
			if (taken.reload) keeper.changed();
		},
		[keeper, changes, reads],
	);
	const changeRef = useRef(change);
	changeRef.current = change;
	const asked = useCallback(
		(id: string, runs = false) => {
			if (runs) changes.runs(id);
			return changes.ask(id);
		},
		[changes],
	);
	// One that changed elsewhere (the CLI, the API, an auto-stop, its host going or coming back) is read again by itself,
	// and several with the list: after the read under way, which they never start again.
	useFollowSandboxes(source, account.id, (changed) => keeper.changed(changed));
	// biome-ignore lint/correctness/useExhaustiveDependencies: a read that ends before `pending` is drawn changes only `state`.
	useEffect(() => {
		keeper.reading(pending);
		// Left, or about to say again.
		return () => keeper.reading(true);
	}, [keeper, pending, state]);

	const openNew = useCallback((as?: Sandbox) => {
		setLike(as);
		if (as !== undefined) setLikes((count) => count + 1);
		setNewOpen(true);
	}, []);
	// The address's sandbox, once the list has it; one that has gone since leaves the defaults.
	const wantsLike = useRef(likeId);
	useEffect(() => {
		if (listed === undefined || wantsLike.current === undefined) return;
		const box = listed.find((each) => each.id === wantsLike.current);
		if (box === undefined && pending) return;
		wantsLike.current = undefined;
		setLike(box);
		setNewOpen(true);
	}, [listed, pending]);
	const shortcutsOn = useShortcuts({
		"/": () => searchRef.current?.focus(),
		...(addHostHref === undefined ? { n: () => openNew() } : {}),
	});

	// Which New sandbox shows now, for a create's answer to tell whether it is still the one it came from, closed.
	const dialog = useRef({ open: newOpen, like });
	dialog.current = { open: newOpen, like };
	const create = async (input: CreateSandboxInput, refused?: (why: string) => boolean) => {
		setNewOpen(false);
		setNotice(undefined);
		// The new row is at the top, so show it whatever was filtered.
		setFilters(NO_FILTERS);
		// The row shows at once under a temporary id; the real one replaces it when the call answers.
		const pendingId = `pending_${Date.now().toString(36)}`;
		const placeholder: Sandbox = {
			id: pendingId,
			name: input.name?.trim() || "new-sandbox",
			hostname: "",
			accountId: input.accountId,
			// Most likely, until Kantel answers with what it made.
			kind: input.kind === "auto" ? "microvm" : input.kind,
			size: "medium",
			...(input.shape === undefined
				? {}
				: {
						resources: {
							vcpus: input.shape.vcpus,
							memoryGb: input.shape.memoryMb / 1024,
							diskGb: input.shape.diskGb ?? 0,
						},
					}),
			state: "starting",
			createdAt: Date.now(),
			createdBy: "",
			...(viewerId === undefined ? {} : { creator: { kind: "user", id: viewerId } }),
			usage: [],
		};
		change(placeholder, pendingId);
		try {
			const made = await source.create(input);
			setLocal((current) => {
				const next = new Map(current);
				next.delete(pendingId);
				return next.set(made.id, { box: made, read: reads.begun });
			});
		} catch (caught) {
			change(null, pendingId);
			const text = messageOf(caught, "Kantel couldn't create the sandbox. Try again.");
			// Back to the choices it was refused with, unless the person has moved on to another.
			if (!dialog.current.open && dialog.current.like === like && refused?.(text) === true) setNewOpen(true);
			else setNotice({ level: "error", text });
		}
	};

	const shown = useMemo(
		() => (sandboxes === undefined ? undefined : sandboxesShown(sandboxes, filters, now)),
		[sandboxes, filters, now],
	);
	// Who made each one tells apart only where others can make them too.
	const saysCreator = sandboxes !== undefined && (account.kind === "organisation" || creatorCount(sandboxes) > 1);
	const creatorOf = useMemo(
		() => (saysCreator ? (box: Sandbox) => creatorText(box, viewerId) : undefined),
		[saysCreator, viewerId],
	);
	const metricsBox = metricsId === undefined ? undefined : sandboxes?.find((box) => box.id === metricsId);

	// Enter in the search opens the one sandbox it found, or goes to the first of several, where Up and Down take over.
	const page = useRef<HTMLDivElement>(null);
	const toFound = () => {
		const rows = page.current?.querySelectorAll("[data-sandbox]") ?? [];
		const first = rows[0]?.querySelector<HTMLElement>("a[href]:not([tabindex='-1'])");
		if (rows.length === 1 && !partial) first?.click();
		else first?.focus();
	};

	// With no host anywhere, nothing could run a new sandbox: no New until one is added.
	const newButton =
		addHostHref === undefined ? (
			<SplitButton
				label="New"
				icon={<PlusIcon size="sm" />}
				onClick={() => void create(quickSandbox(account.id))}
				hint="Stops after an hour"
				moreLabel="New sandbox with options"
				onMore={() => openNew()}
				{...(shortcutsOn ? { moreShortcut: "n" } : {})}
			/>
		) : undefined;

	return (
		<div ref={page} className={computePage}>
			{/* The title and New on one line, on a phone too, where PageHeader would put New under the title. */}
			<header className="kt-page-header flex min-h-(--kt-page-header-height) min-w-0 items-center justify-between gap-4 border-b border-border pb-3">
				<h1 className={`kt-page-header-title m-0 truncate font-strong leading-tight text-fg text-heading`}>
					Sandboxes
				</h1>
				{newButton}
			</header>
			{notice === undefined ? null : <ActionNotice notice={notice} onDismiss={() => setNotice(undefined)} />}
			{state.status === "error" && sandboxes === undefined ? (
				<Notice
					level="error"
					action={
						<Button size="sm" onClick={reload}>
							Try again
						</Button>
					}
				>
					{messageOf(state.error, "Kantel couldn't read the sandboxes.")}
				</Notice>
			) : sandboxes === undefined ? (
				<SandboxesSkeleton />
			) : sandboxes.length === 0 && addHostHref !== undefined && firstRun !== undefined ? (
				firstRun
			) : sandboxes.length === 0 && addHostHref !== undefined ? (
				<EmptyState
					title="Add a host to run sandboxes on"
					action={
						<a className={`${buttonClass("primary", "sm")} no-underline`} href={addHostHref}>
							<PlusIcon size="sm" />
							<span className={buttonLabelClass}>Add host</span>
						</a>
					}
				>
					Any Linux machine with outbound HTTPS. It dials out, so it needs no open ports.
				</EmptyState>
			) : sandboxes.length === 0 ? (
				<EmptyState
					title="No sandboxes yet"
					action={
						ownHostHref === undefined ? undefined : (
							<a className="text-sm text-accent-text" href={ownHostHref}>
								Add a host of your own
							</a>
						)
					}
				>
					A Linux machine for an agent: an isolate that starts in milliseconds, or a microVM with root, Docker and its
					own kernel. Press New, or run kantel new.
				</EmptyState>
			) : (
				<SandboxList
					toolbar={(selection) => (
						<SandboxToolbar
							sandboxes={sandboxes}
							filters={filters}
							viewerId={viewerId}
							poolNames={poolNames}
							hostNames={hostNames}
							now={now}
							narrow={narrow}
							left={shown?.length ?? 0}
							searchRef={searchRef}
							onEnter={toFound}
							selection={selection}
							onChange={setFilters}
						/>
					)}
					sandboxes={shown ?? []}
					{...(creatorOf === undefined ? {} : { creatorOf })}
					hosting={hosting}
					now={now}
					fixedNow={fixedNow !== undefined}
					narrow={narrow}
					filtered={filtered(filters)}
					onClearFilters={() => setFilters(NO_FILTERS)}
					onMetrics={setMetricsId}
					{...(initialTicked === undefined ? {} : { initialTicked })}
					{...(addHostHref === undefined ? { onLike: openNew } : {})}
					source={source}
					{...(snapshots === undefined ? {} : { save: snapshots.save })}
					{...(sandboxHref === undefined ? {} : { sandboxHref })}
					{...(navigate === undefined ? {} : { navigate })}
					onChange={change}
					asked={asked}
					changes={changes}
					onNotice={setNotice}
				/>
			)}
			{partial ? (
				<p role="status" className="m-0 text-sm text-muted">
					Loading more
				</p>
			) : null}
			<NewSandboxDialog
				// A form of its own each time it starts like a sandbox, so it's set as that one is, whatever was made before.
				key={like === undefined ? "" : `${like.id} ${likes}`}
				open={newOpen}
				{...(like === undefined ? {} : { like })}
				account={account}
				hosting={hosting}
				{...(source.shapes === undefined
					? {}
					: { shapes: (hostId, poolId) => readShapes(source, account.id, hostId, poolId) })}
				{...(source.hosts === undefined ? {} : { hosts: () => source.hosts?.(account.id) ?? Promise.resolve([]) })}
				{...(source.pools === undefined ? {} : { pools: () => source.pools?.(account.id) ?? Promise.resolve([]) })}
				{...(pool === undefined ? {} : { pool })}
				{...(from === undefined ? {} : { from })}
				{...(snapshots === undefined ? {} : { savedSnapshots: () => snapshots.saved(account.id) })}
				{...(environments === undefined ? {} : { environments: () => environments(account.id) })}
				{...(templates === undefined ? {} : { templates: () => templates(account.id) })}
				{...(template === undefined ? {} : { template })}
				now={now}
				onClose={() => setNewOpen(false)}
				onCreate={(input, refused) => void create(input, refused)}
			/>
			{metricsBox === undefined ? null : (
				<SandboxMetricsDialog sandbox={metricsBox} source={source} onClose={() => setMetricsId(undefined)} />
			)}
		</div>
	);
}

function SandboxesSkeleton() {
	return (
		<div className={tableFrame} aria-busy="true">
			<div className="flex flex-col gap-3 p-4">
				{[0, 1, 2, 3].map((row) => (
					<Skeleton key={row} />
				))}
			</div>
		</div>
	);
}

type RowCalls = {
	source: SandboxesSource;
	save?: (sandboxId: string, name: string, options?: SaveSnapshotOptions) => Promise<SavedSnapshot>;
	sandboxHref?: (sandboxId: string, view?: SandboxRowView) => string;
	navigate?: (path: string) => void;
	onChange: (box: Sandbox | null, id: string, asked?: number) => void;
	/** What to pass `onChange` with a call's answer, read as the call is made, so a later change to it wins. */
	asked?: (id: string, runs?: boolean) => number;
	onNotice: (notice: SandboxNotice | undefined) => void;
	/** Opens a sandbox's metrics dialog. */
	onMetrics?: (id: string) => void;
	/** Opens New sandbox set as this one is. */
	onLike?: (box: Sandbox) => void;
};

/**
 * The filters, the table on a wide screen or rows on a phone, and what acts on the ticked ones, which takes the filters'
 * place, so ticking a row doesn't move the list under the pointer.
 */
function SandboxList({
	toolbar,
	sandboxes,
	hosting,
	now,
	fixedNow,
	narrow,
	filtered: narrowed,
	onClearFilters,
	creatorOf,
	onMetrics,
	onLike,
	source,
	save,
	sandboxHref,
	navigate,
	onChange,
	asked,
	changes,
	onNotice,
	initialTicked = [],
}: {
	/** The search and filters, with what acts on the ticked sandboxes in the filters' place while any are. */
	toolbar: (selection: ReactNode | undefined) => ReactNode;
	sandboxes: readonly Sandbox[];
	hosting: HostingMode;
	now: number;
	/** The time is fixed (a story): countdowns don't tick. */
	fixedNow: boolean;
	narrow: boolean;
	/** Something narrows the list, so an empty one says so and offers to clear it. */
	filtered: boolean;
	onClearFilters: () => void;
	/** Who made a sandbox, as its row says it under when; without it rows don't say. */
	creatorOf?: (box: Sandbox) => string;
	/** Where a sandbox's changes have got to, for `onChange` from an answer that may be overtaken. */
	asked: (id: string, runs?: boolean) => number;
	changes: ChangeCounter;
	initialTicked?: readonly string[];
} & RowCalls) {
	const [deleting, setDeleting] = useState<readonly Sandbox[]>();
	const asking = useRef(deleting);
	asking.current = deleting;
	// The sandboxes ticked, by ID. One a search, a filter or a delete hides is dropped, so it can't come back ticked.
	const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(initialTicked));
	const selectable = sandboxes.filter((box) => !box.id.startsWith("pending_"));
	useEffect(
		() =>
			setTicked((current) =>
				current.size === 0
					? current
					: keepShown(
							current,
							sandboxes.map((box) => box.id),
						),
			),
		[sandboxes],
	);
	const selected = selectable.filter((box) => ticked.has(box.id));
	const allTicked = selectable.length > 0 && selected.length === selectable.length;
	const someTicked = selected.length > 0 && !allTicked;
	const tickAll = (on: boolean) => setTicked(on ? new Set(selectable.map((box) => box.id)) : new Set());
	const tick = useCallback(
		(id: string, on: boolean) =>
			setTicked((current) => {
				const next = new Set(current);
				if (on) next.add(id);
				else next.delete(id);
				return next;
			}),
		[],
	);
	const stoppable = selected.filter(
		(box) => sandboxActions(box.state, box.unresponsive !== undefined, box.hostUnreachable === true).stop,
	);
	/** How far a bulk stop or delete under way is. */
	const [bulk, setBulk] = useState<{ readonly what: "stop" | "delete"; readonly ended: number; readonly of: number }>();
	const inBulk = async (what: "stop" | "delete", boxes: readonly Sandbox[], call: (box: Sandbox) => Promise<void>) => {
		setBulk({ what, ended: 0, of: boxes.length });
		onNotice(undefined);
		const results = await settledInTurns(boxes, call, (ended) => setBulk({ what, ended, of: boxes.length }));
		setBulk(undefined);
		return results;
	};
	const stopSelected = async () => {
		// Each answer shows as it comes, unless that sandbox changed since (a row's own stop or delete).
		const stop = async ({ id }: Sandbox) => {
			const since = asked(id);
			onChange(await source.stop(id), id, since);
		};
		const results = await inBulk("stop", stoppable, unlessAskedSince(changes, stoppable, stop));
		// Only those that failed stay ticked, with any ticked meanwhile.
		const failed = stillToDo(stoppable, results);
		const over = new Set(selected.filter((box) => !failed.includes(box)).map((box) => box.id));
		keepingFocus(() => setTicked((current) => new Set([...current].filter((id) => !over.has(id)))));
		if (failed.length > 0) onNotice({ level: "error", text: failuresText("stop", stoppable, results) });
	};
	const filterRow = (
		<>
			<span className="kt-sr-only" aria-live="polite">
				{selected.length === 0 ? "" : `${selected.length} selected`}
			</span>
			{toolbar(
				selected.length === 0 ? undefined : (
					<SelectionBar
						narrow={narrow}
						count={selected.length}
						all={allTicked}
						some={someTicked}
						onAll={tickAll}
						actions={
							<>
								<Button
									size="sm"
									icon={<StopIcon size="sm" />}
									disabled={stoppable.length === 0 || bulk?.what === "delete"}
									busy={bulk?.what === "stop"}
									onClick={() => void stopSelected()}
								>
									{bulk?.what === "stop" ? `Stopping, ${bulk.ended} of ${bulk.of}` : "Stop"}
								</Button>
								<Button
									size="sm"
									variant="danger"
									icon={<TrashIcon />}
									disabled={bulk !== undefined}
									onClick={() => setDeleting(selected)}
								>
									Delete
								</Button>
							</>
						}
					/>
				),
			)}
		</>
	);
	const calls = useMemo<RowCalls>(
		() => ({
			source,
			...(onMetrics === undefined ? {} : { onMetrics }),
			...(onLike === undefined ? {} : { onLike }),
			...(save === undefined ? {} : { save }),
			...(sandboxHref === undefined ? {} : { sandboxHref }),
			...(navigate === undefined ? {} : { navigate }),
			onChange,
			asked,
			onNotice,
		}),
		[source, onMetrics, onLike, save, sandboxHref, navigate, onChange, asked, onNotice],
	);
	// The rows in view are made at once, and the rest of a long list a step at a time, as the browser has time.
	const [made, setMade] = useState(FIRST_ROWS);
	const wanted = Math.max(sandboxes.length, FIRST_ROWS);
	useEffect(() => {
		if (made !== wanted) startTransition(() => setMade(Math.min(made + MORE_ROWS, wanted)));
	}, [made, wanted]);
	const groupOf = useRef(new Map<string, number>()).current;
	const lastGroups = useRef<readonly RowGroup<Sandbox>[]>([]);
	const groups = useMemo(() => {
		// The last few come with the rest, so one made at the top never takes one off the end for a moment.
		const rows = sandboxes.length - made > MORE_ROWS ? sandboxes.slice(0, made) : sandboxes;
		lastGroups.current = groupRows(rows, groupOf, lastGroups.current);
		return lastGroups.current;
	}, [sandboxes, made, groupOf]);
	const [near, seen, watchGroups] = useNearGroups();
	const lastTicks = useRef<ReadonlyMap<number, ReadonlySet<string>>>(new Map());
	const ticks = useMemo(() => {
		lastTicks.current = ticksOf(groups, ticked, lastTicks.current);
		return lastTicks.current;
	}, [groups, ticked]);
	const [opened] = useState(now);
	const rowsOf = (group: RowGroup<Sandbox>, at: number) => {
		// The groups beside one in view are ready before the keyboard gets to them.
		const ready = at === 0 || [groups[at - 1], group, groups[at + 1]].some((each) => each && seen.has(each.key));
		return {
			group,
			ready,
			ticking: near.has(group.key),
			// One nobody has seen keeps the times it was made with, so the clock draws only what can be seen.
			now: ready ? now : opened,
			calls,
			ticked: ticks.get(group.key) ?? NO_TICKS,
			onTick: tick,
			...(creatorOf === undefined ? {} : { creatorOf }),
		};
	};
	if (sandboxes.length === 0) {
		return (
			<>
				{filterRow}
				<p className="m-0 flex items-center gap-2 text-sm text-muted">
					No sandboxes match.
					{narrowed ? (
						<Button size="xs" variant="ghost" onClick={onClearFilters}>
							Clear search and filters
						</Button>
					) : null}
				</p>
			</>
		);
	}
	const widths: Widths = {
		state: sandboxes.some(showsHostUnreachable) ? "w-42" : "w-30",
		created: creatorOf === undefined ? "w-22" : "w-43",
	};
	const list = narrow ? (
		<div ref={watchGroups} className="kt-sandbox-rows flex flex-col">
			{groups.map((group, at) => (
				<PhoneRows key={group.key} {...rowsOf(group, at)} />
			))}
		</div>
	) : (
		<SideScroll className={tableFrame} fill>
			{/* Rows of flex, their columns a width each, rather than a table's own layout: that one reads every row of the list
			    whenever a word in one changes. Still a table to a screen reader. */}
			<table ref={watchGroups} className="block w-full min-w-fit text-left text-md" onKeyDown={moveBetweenRows}>
				<thead className="sticky top-0 z-2 block bg-raised">
					<tr className="flex">
						<th className={`${head} ${column.tick}`} scope="col">
							<TickBox
								label="Select all sandboxes"
								checked={allTicked}
								indeterminate={someTicked}
								disabled={selectable.length === 0}
								onChange={tickAll}
							/>
						</th>
						<th className={`${head} ${column.name}`} scope="col">
							Name
						</th>
						<th className={`${head} ${widths.state}`} scope="col">
							State
						</th>
						<th className={`${head} ${column.machine}`} scope="col" data-from="half">
							Machine
						</th>
						<th className={`${head} ${widths.created}`} scope="col" data-from="page">
							Created
						</th>
						<th className={`${head} ${column.stops}`} scope="col" data-from="half">
							<HeadHint label="Stops in">
								When auto-stop stops it, and saves a snapshot to start from again. Its page can push this back or make
								it always on.
							</HeadHint>
						</th>
						<th className={`${head} ${column.snapshot}`} scope="col" data-from="wide">
							<HeadHint label="Snapshot">
								When its latest snapshot was saved: on stop, every so often while it runs, or by a fork. It starts again
								from this one.
							</HeadHint>
						</th>
						{hosting === "hosted" ? (
							<th className={`${head} ${column.cost}`} scope="col" data-from="page">
								<HeadHint label="Cost">What it has cost this billing period. Billing has the account's total.</HeadHint>
							</th>
						) : null}
						<th className={`${head} ${column.usage}`} scope="col">
							<HeadHint label="Usage">
								CPU, memory, disk and IO over the last 10 minutes, as a share of what it has. Click a chart for its
								metrics over an hour, a day or a week, and its busiest processes.
							</HeadHint>
						</th>
						<th className={`${head} ${column.actions}`} scope="col">
							<span className="kt-sr-only">Actions</span>
						</th>
					</tr>
				</thead>
				{groups.map((group, at) => (
					<TableRows key={group.key} {...rowsOf(group, at)} {...widths} hosting={hosting} fixedNow={fixedNow} />
				))}
			</table>
		</SideScroll>
	);
	return (
		<>
			{filterRow}
			{/* The table fills the room under the header and filters (`kt-fill`, base.css), so New and the filters stay in
			    view down a long list, and measures it for the columns it has room for (`kt-table-fit`, table.css). */}
			<div className={`kt-fill flex min-w-0 flex-col ${narrow ? "" : "kt-table-fit"}`}>
				{list}
				<DeleteDialog
					sandboxes={deleting}
					{...(bulk?.what === "delete" && bulk.of > 1 ? { progress: `Deleting, ${bulk.ended} of ${bulk.of}` } : {})}
					onClose={() => setDeleting(undefined)}
					onDelete={async (boxes) => {
						const results = await inBulk("delete", boxes, async (box) => {
							await source.remove(box.id);
							onChange(null, box.id);
						});
						const gone = boxes.filter((_, at) => results[at]?.status === "fulfilled");
						if (gone.length < boxes.length) {
							const text = failuresText("delete", boxes, results);
							// The dialog stays open on the ones that are left, so Delete again doesn't retry the deleted, unless it was
							// closed meanwhile or opened again on others: the page says so then.
							if (asking.current !== boxes) onNotice({ level: "error", text });
							setDeleting((current) => retryTargets(current, boxes, results));
							throw new Error(text);
						}
						onNotice({
							level: "info",
							text:
								gone.length === 1
									? `Deleted ${gone[0]?.name} and its snapshots.`
									: `Deleted ${gone.length} sandboxes and their snapshots.`,
						});
					}}
				/>
			</div>
		</>
	);
}

/** The table's cells, a step closer than another page's: more columns on a line, and one line a sandbox. */
const head = `${th} block content-center px-2.5`;
const cell = "block content-center px-2.5 whitespace-nowrap";

/** Each column's width: its longest usual value's. The name takes the room they leave, and truncates. */
const column = {
	tick: "flex! w-7.5 flex-none items-center pr-0",
	name: "min-w-32 flex-1",
	machine: "w-34 flex-none",
	stops: "w-22 flex-none",
	snapshot: "w-22 flex-none",
	cost: "w-22 flex-none text-right",
	usage: "w-30 flex-none",
	actions: "w-26 flex-none",
} as const;

/** The two whose usual values depend on the list: whether a host is away, and whether it says who made each. */
type Widths = { readonly state: string; readonly created: string };

/** How many rows a list makes at once, more than a window has, and how many more each time after. */
const FIRST_ROWS = 100;
const MORE_ROWS = 250;

const ALL_NEAR = { has: () => true };

/** Whether the browser says when it lays out what it had skipped; where it doesn't, every row is made whole. */
const SAYS_NEAR = typeof document !== "undefined" && "oncontentvisibilityautostatechange" in document.documentElement;

/**
 * The groups of rows in view or near it, those that have been, by key (`data-group`), and the ref for what holds them.
 * One that has been keeps its rows whole: one that scrolled away may have a dialog open or a name half typed.
 */
function useNearGroups(): readonly [
	Pick<ReadonlySet<number>, "has">,
	Pick<ReadonlySet<number>, "has">,
	(list: HTMLElement | null) => (() => void) | undefined,
] {
	const [near, setNear] = useState<ReadonlySet<number>>(new Set());
	const [seen, setSeen] = useState<ReadonlySet<number>>(new Set());
	const watch = useCallback((list: HTMLElement | null) => {
		if (list === null) return undefined;
		const onChange = (event: Event) => {
			const { skipped } = event as Event & { readonly skipped?: boolean };
			const key = Number((event.target as HTMLElement).dataset.group);
			if (skipped === true) {
				setNear((current) => (current.has(key) ? new Set([...current].filter((other) => other !== key)) : current));
				return;
			}
			const withKey = (current: ReadonlySet<number>) => (current.has(key) ? current : new Set(current).add(key));
			setNear(withKey);
			setSeen(withKey);
		};
		list.addEventListener("contentvisibilityautostatechange", onChange, true);
		return () => list.removeEventListener("contentvisibilityautostatechange", onChange, true);
	}, []);
	return SAYS_NEAR ? [near, seen, watch] : [ALL_NEAR, ALL_NEAR, watch];
}

/** What a group of rows has, on either width. */
type RowsProps = {
	group: RowGroup<Sandbox>;
	/** Near the window: its rows have their charts, menus and countdowns, which one that can't be seen has no use for. */
	ready: boolean;
	/** In view or nearly: its countdowns move. */
	ticking: boolean;
	now: number;
	calls: RowCalls;
	/** Its rows that are ticked. */
	ticked: ReadonlySet<string>;
	onTick: (id: string, on: boolean) => void;
	/** Who made a sandbox, as its row says it; without it rows don't say. */
	creatorOf?: (box: Sandbox) => string;
};

/**
 * What the browser skips laying out while it's away from the window. It keeps the room its rows take, near enough that
 * the list doesn't move as they are laid out: `row` each, and `failure` more for one that says what went wrong, in
 * steps of the spacing scale.
 */
const skipped = ({ key, rows }: RowGroup<Sandbox>, row: number, failure: number) => {
	const failed = rows.filter((box) => failureOf(box) !== undefined).length;
	const room = `calc(var(--kt-spacing) * ${row * rows.length + failure * failed})`;
	return {
		"data-group": key,
		style: { contentVisibility: "auto", containIntrinsicBlockSize: `auto ${room}` } as const,
	};
};

const TableRows = memo(function TableRows({
	group,
	creatorOf,
	ticked,
	...row
}: RowsProps & Widths & { hosting: HostingMode; fixedNow: boolean }) {
	return (
		<tbody className="group/rows block" {...skipped(group, 10, 9)}>
			{group.rows.map((box) => (
				<SandboxRow
					key={box.id}
					sandbox={box}
					{...(creatorOf === undefined ? {} : { creator: creatorOf(box) })}
					ticked={ticked.has(box.id)}
					{...row}
				/>
			))}
		</tbody>
	);
});

const PhoneRows = memo(function PhoneRows({ group, creatorOf, ticked, ...row }: RowsProps) {
	return (
		<ul className="m-0 flex list-none flex-col p-0" {...skipped(group, 17, 12)}>
			{group.rows.map((box) => (
				<SandboxPhoneRow
					key={box.id}
					sandbox={box}
					{...(creatorOf === undefined ? {} : { creator: creatorOf(box) })}
					ticked={ticked.has(box.id)}
					{...row}
				/>
			))}
		</ul>
	);
});

/** A column's heading that says what it means in a tooltip: a Tab stop, underlined, so a keyboard reaches it too. */
function HeadHint({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Tooltip content={children}>
			<button
				type="button"
				className="kt-focusable cursor-help border-0 bg-transparent p-0 text-inherit underline decoration-border-strong decoration-dotted underline-offset-4 label-caps hover:text-fg"
			>
				{label}
			</button>
		</Tooltip>
	);
}

/**
 * Up and Down move between rows, to the same column's control in the next or the last one, so a list is walked without
 * Tabbing through every control of every row. A field and a menu's button keep the keys for themselves.
 */
function moveBetweenRows(event: KeyboardEvent<HTMLTableElement>): void {
	if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
	const from = event.target;
	if (event.defaultPrevented || !(from instanceof HTMLElement) || !event.currentTarget.contains(from)) return;
	if (from.matches("input:not([type=checkbox])") || from.closest("dialog") !== null) return;
	const column = from.closest("td");
	const row = from.closest("tr[data-sandbox]");
	if (column === null || row === null) return;
	const rows = [...event.currentTarget.querySelectorAll("tr[data-sandbox]")];
	const next = rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)];
	const beside = next?.children[[...row.children].indexOf(column)];
	const control = beside?.querySelector<HTMLElement>("input, a[href]:not([tabindex='-1']), button:not(:disabled)");
	event.preventDefault();
	control?.focus();
}

/**
 * The time left to its auto-stop, ticking each second in its last 10 minutes and each 30 seconds before. Its tooltip
 * has the time it stops at.
 */
function Countdown({ sandbox, now: listNow, live }: { sandbox: Sandbox; now: number; live: boolean }) {
	const left = sandbox.stopsAt === undefined ? undefined : sandbox.stopsAt - Date.now();
	const running = sandbox.state === "running" || sandbox.state === "starting";
	useNow(
		left !== undefined && left < 10 * MINUTE ? 1000 : 30_000,
		live && running && left !== undefined && left > -1000,
	);
	const now = live ? Date.now() : listNow;
	const text = countdownText(sandbox, now);
	const soon = sandbox.stopsAt !== undefined && running && sandbox.stopsAt - now < 10 * MINUTE;
	const tone =
		text === "–" ? "text-faint" : soon ? "text-status-waiting" : text === "Always on" ? "text-fg" : "text-muted";
	const shown = <span className={`tabular-nums ${tone}`}>{text}</span>;
	if (sandbox.stopsAt === undefined || !running) return shown;
	return (
		<Tooltip content={<StopsAt at={sandbox.stopsAt} now={now} />}>
			<span className="relative z-1">{shown}</span>
		</Tooltip>
	);
}

// What a tooltip says of a time is a component, written only once the tooltip shows: a browser takes a while to word a
// date, and a long list has three in every row.

/** "Stops at 14:05", with the day when it's over 12 hours away. */
function StopsAt({ at, now }: { at: number; now: number }) {
	const date = new Date(at);
	const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
	const day = date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
	return `Stops at ${time}${at - now > 12 * HOUR ? `, ${day}` : ""}`;
}

/** A date and time in full: "28 Dec 2026, 09:12". */
const Moment = ({ at }: { at: number }) =>
	new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

/** When it was made, and who made it: "3h Alex Kemp"; the date and the whole name in a tooltip. */
function Created({ sandbox, creator, now }: { sandbox: Sandbox; creator: string | undefined; now: number }) {
	const by = creator === undefined || creator === "" ? "" : ` by ${creator === "You" ? "you" : creator}`;
	return (
		<Tooltip
			content={
				<>
					<Moment at={sandbox.createdAt} />
					{by}
				</>
			}
		>
			<span className="relative z-1 inline-flex items-baseline gap-2">
				<span className="min-w-8 text-muted tabular-nums">{compactAge(sandbox.createdAt, now)}</span>
				{creator === undefined ? null : (
					<span className={`max-w-32 truncate text-sm ${creator === "You" ? "text-fg" : "text-muted"}`}>{creator}</span>
				)}
			</span>
		</Tooltip>
	);
}

/** "sbx_9f2k…7d1q": an ID's start and end, which tell them apart; the whole of it in a tooltip. */
export function shortId(id: string): string {
	const [prefix, rest] = id.includes("_")
		? [id.slice(0, id.indexOf("_") + 1), id.slice(id.indexOf("_") + 1)]
		: ["", id];
	return rest.length <= 10 ? id : `${prefix}${rest.slice(0, 4)}…${rest.slice(-4)}`;
}

/** Its ID, shortened: a click copies the whole of it, and says so in its place. */
function IdButton({ sandbox }: { sandbox: Sandbox }) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<Tooltip content="Copy ID">
			<button
				type="button"
				className="kt-focusable grid cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left font-mono text-code text-muted hover:text-fg"
				aria-label={`Copy ${sandbox.name}'s ID, ${sandbox.id}`}
				onClick={() => void navigator.clipboard?.writeText(sandbox.id).then(() => setCopied(true))}
			>
				{/* Both in one place, so the row doesn't move as the words change. */}
				<span className={`col-start-1 row-start-1 ${copied ? "invisible" : ""}`}>{shortId(sandbox.id)}</span>
				<span className={`col-start-1 row-start-1 ${copied ? "" : "invisible"}`} aria-live="polite">
					{copied ? "Copied" : ""}
				</span>
			</button>
		</Tooltip>
	);
}

/** Its latest snapshot's age, or None; its tooltip has when. */
function SnapshotCell({ sandbox, now }: { sandbox: Sandbox; now: number }) {
	const { snapshot } = sandbox;
	if (snapshot === undefined) return <span className="text-faint">None</span>;
	if (snapshot.takenAt === undefined) return <span className="text-muted">Saved</span>;
	return (
		<Tooltip content={<Moment at={snapshot.takenAt} />}>
			<span className="relative z-1 text-muted tabular-nums">{compactAge(snapshot.takenAt, now)}</span>
		</Tooltip>
	);
}

/** What a row leaves out, in its name's tooltip: the whole name, its address, ID, making, snapshot and where it runs. */
function SandboxFacts({ sandbox, creator, now }: { sandbox: Sandbox; creator: string | undefined; now: number }) {
	const { snapshot } = sandbox;
	const by = creator === undefined || creator === "" ? "" : ` by ${creator === "You" ? "you" : creator}`;
	const age = (at: number) => (compactAge(at, now) === "now" ? "just now" : `${compactAge(at, now)} ago`);
	const facts: readonly (readonly [string, string | undefined, boolean?])[] = [
		["ID", sandbox.id, true],
		["Created", `${age(sandbox.createdAt)}${by}`],
		["Snapshot", snapshot === undefined ? "None" : snapshot.takenAt === undefined ? "Saved" : age(snapshot.takenAt)],
		["Environments", environmentNamesText(sandbox.environments)],
		["Host", sandbox.hostName],
	];
	return (
		<span className="flex flex-col gap-1.5">
			<span className="flex flex-col">
				<span className="font-medium">{sandbox.name}</span>
				{sandbox.hostname === "" ? null : <span className="text-muted">{sandbox.hostname}</span>}
			</span>
			<span className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-0.5">
				{facts.map(([name, value, mono]) =>
					value === undefined ? null : (
						<span key={name} className="contents">
							<span className="text-muted">{name}</span>
							<span className={mono === true ? "font-mono text-code" : ""}>{value}</span>
						</span>
					),
				)}
			</span>
		</span>
	);
}

/** The longest name, in characters, with room for its ID beside it: a longer one has the ID's room too. */
const NAME_BESIDE_ID = 22;

/**
 * The name, a link to its page, truncated, with what the row leaves out in its tooltip, and its ID where there's room.
 * A pencil shows beside it under the pointer or in focus and turns it into a field: Enter or leaving it renames, Escape
 * doesn't. Where the ID has no room, a button to copy it shows with the pencil.
 */
function NameCell({
	sandbox,
	creator,
	now,
	href,
	onLink,
	editing,
	setEditing,
	ready,
	calls,
}: {
	sandbox: Sandbox;
	creator: string | undefined;
	now: number;
	/** It has its buttons, for a pointer over the row or focus in it. */
	ready: boolean;
	/** Its name is a field, from the pencil or the row's Rename. */
	editing: boolean;
	setEditing: (editing: boolean) => void;
	href: string | undefined;
	onLink: (event: LinkClick) => void;
	calls: RowCalls;
}) {
	const [draft, setDraft] = useState(sandbox.name);
	const [busy, setBusy] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const link = useRef<HTMLSpanElement>(null);
	const rename = calls.source.rename;
	const pending = sandbox.id.startsWith("pending_");
	const idShown = sandbox.name.length <= NAME_BESIDE_ID;
	const edited = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: only opening the field starts it from the name; a read while someone types doesn't.
	useEffect(() => {
		if (editing) {
			setDraft(sandbox.name);
			// After the menu that asked for it has given its button focus back.
			requestAnimationFrame(() => input.current?.select());
		}
		// The field had focus and is gone: its name takes it.
		else if (edited.current && focusLost()) link.current?.querySelector("a")?.focus();
		edited.current = editing;
	}, [editing]);
	const save = async () => {
		const name = draft.trim();
		if (rename === undefined || busy) return;
		if (name === "" || name === sandbox.name) {
			setEditing(false);
			return;
		}
		setBusy(true);
		calls.onNotice(undefined);
		try {
			const since = calls.asked?.(sandbox.id);
			calls.onChange(await rename(sandbox.id, name), sandbox.id, since);
			setEditing(false);
		} catch (caught) {
			calls.onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't rename ${sandbox.name}. Try again.`) });
			input.current?.focus();
		} finally {
			setBusy(false);
		}
	};
	if (editing)
		return (
			<span className="relative z-1 block min-w-0 flex-1">
				<input
					ref={input}
					className={`${inputClass} h-control-xs py-0 font-medium`}
					aria-label={`New name for ${sandbox.name}`}
					value={draft}
					// Not disabled, which would take its focus.
					readOnly={busy}
					spellCheck={false}
					autoCapitalize="off"
					onChange={(event) => setDraft(typedName(event.currentTarget.value))}
					onKeyDown={(event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							void save();
						} else if (event.key === "Escape") {
							event.preventDefault();
							setDraft(sandbox.name);
							setEditing(false);
						}
					}}
					title="Enter renames it, and its address stays. Escape leaves it."
					onBlur={() => void save()}
				/>
			</span>
		);
	const name =
		href === undefined ? (
			<span className="block truncate font-medium text-fg">{sandbox.name}</span>
		) : (
			<a
				className="kt-focusable relative z-1 block truncate font-medium text-fg no-underline hover:underline"
				href={href}
				onClick={onLink}
			>
				{sandbox.name}
			</a>
		);
	return (
		<span className="flex min-w-0 flex-1 items-center gap-2">
			<span ref={link} className="flex min-w-0">
				<Tooltip content={<SandboxFacts sandbox={sandbox} creator={creator} now={now} />}>{name}</Tooltip>
			</span>
			{pending || !ready ? null : (
				<span className={`relative z-1 flex-none gap-0.5 ${inHover}`}>
					{rename === undefined || sandbox.state === "lost" ? null : (
						<IconButton
							size="xs"
							variant="ghost"
							label={`Rename ${sandbox.name}`}
							icon={<PencilIcon size="sm" />}
							onClick={() => setEditing(true)}
						/>
					)}
					<span {...(idShown ? { "data-below": "wide" } : {})}>
						<CopyButton text={sandbox.id} label={`Copy ${sandbox.name}'s ID`} iconOnly size="xs" variant="ghost" />
					</span>
				</span>
			)}
			{pending || !idShown ? null : (
				<span className="relative z-1 ml-auto flex-none" data-from="wide">
					<IdButton sandbox={sandbox} />
				</span>
			)}
		</span>
	);
}

/** Follows a link in the app without reloading, unless it's a modified click (a new tab). */
const follow = (navigate: ((path: string) => void) | undefined) => (event: LinkClick) => {
	if (navigate === undefined || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
	event.preventDefault();
	navigate(event.currentTarget.getAttribute("href") ?? "");
};

/** The click on an anchor, as much of it as `follow` reads. */
type LinkClick = Pick<
	MouseEvent<HTMLAnchorElement>,
	"button" | "metaKey" | "ctrlKey" | "shiftKey" | "preventDefault"
> & {
	readonly currentTarget: Pick<HTMLAnchorElement, "getAttribute">;
};

/** What went wrong with a sandbox, to say under its row: its error, what lost it, or why its guest agent doesn't answer. */
export function failureOf(
	sandbox: Pick<Sandbox, "state" | "error" | "unresponsive" | "hostUnreachable">,
): string | undefined {
	if (sandbox.state === "error") return sandbox.error ?? "It stopped working.";
	if (sandbox.state === "lost") return sandbox.error ?? "Its host was lost, and it went with it.";
	// A host that's away is the reason, and its state says so.
	return sandbox.state === "running" && sandbox.hostUnreachable !== true ? sandbox.unresponsive : undefined;
}

/** What a row can do: its buttons, and what its state says while one is on its way. */
function useRowActions(sandbox: Sandbox, calls: RowCalls) {
	const { source, onChange, asked, onNotice } = calls;
	const row = useRef<HTMLElement | null>(null);
	const [busy, setBusy] = useState<keyof typeof ACTING_STATES>();
	const pending = sandbox.id.startsWith("pending_");
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const windows = can.connect && sandbox.kind === "microvm";
	// Its one screen: the desktop, where it has one (the browser runs on it), or else its browser.
	const screen = sandboxScreen(sandbox);

	// A button that goes once it has worked (Recover, Resume) leaves focus on nothing: the row's menu, or its link, has it.
	const regain = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a change of state is what takes the button away.
	useEffect(() => {
		if (!regain.current || !focusLost()) return;
		row.current?.querySelector<HTMLElement>(".kt-menu-trigger, a[href]:not([tabindex='-1'])")?.focus();
		regain.current = false;
	}, [sandbox.state, sandbox.unresponsive]);

	const act = async (what: keyof typeof ACTING_STATES, call: () => Promise<Sandbox>) => {
		if (busy !== undefined) return;
		setBusy(what);
		onNotice(undefined);
		regain.current = true;
		try {
			// As the menu's: an answer overtaken by a later change to it (a Delete) is dropped.
			const since = asked?.(sandbox.id, true);
			const box = await call();
			onChange(box, box.id, since);
		} catch (caught) {
			regain.current = false;
			onNotice({ level: "error", text: messageOf(caught, `Kantel couldn't ${what} ${sandbox.name}. Try again.`) });
		} finally {
			setBusy(undefined);
		}
	};
	const resume = () => void act("resume", () => source.resume(sandbox.id));
	const recover = () => void act("recover", () => source.recover(sandbox.id));

	const stop = () => void act("stop", () => source.stop(sandbox.id));
	const pause = () => void act("pause", () => source.pause(sandbox.id));
	const { sandboxHref } = calls;
	const href =
		pending || sandboxHref === undefined ? undefined : (view?: SandboxRowView) => sandboxHref(sandbox.id, view);
	const onLink = follow(calls.navigate);
	// While one of these is on its way its state says what it does, as the sandbox's page does.
	const shown = busy === undefined ? sandbox : { state: ACTING_STATES[busy] };
	return { row, shown, busy, pending, can, windows, screen, resume, recover, stop, pause, href, onLink };
}

/** A row's ⋯: Stop, Pause, New like this, Rename and the sandbox menu's own, with their dialogs. */
function RowMenu({
	sandbox,
	calls,
	busy,
	onStop,
	onPause,
	onRename,
}: {
	sandbox: Sandbox;
	calls: RowCalls;
	/** One of the row's calls is on its way: Stop and Pause wait for it. */
	busy: boolean;
	onStop: () => void;
	onPause: () => void;
	onRename?: () => void;
}) {
	const { source, save, onChange, asked, onNotice, onLike, sandboxHref } = calls;
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const menu = useSandboxMenu(sandbox, {
		source,
		...(save === undefined ? {} : { save }),
		onChange,
		...(asked === undefined ? {} : { asked }),
		onNotice,
		...(sandboxHref === undefined ? {} : { sandboxHref }),
	});
	const lost = sandbox.state === "lost";
	const entries: MenuEntry[] = [
		...(lost
			? []
			: [
					{
						kind: "item" as const,
						id: "stop",
						label: "Stop",
						icon: <StopIcon size="sm" />,
						disabled: !can.stop || busy,
						onSelect: onStop,
					},
					...(sandbox.pausable === true
						? [
								{
									kind: "item" as const,
									id: "pause",
									label: "Pause",
									icon: <PauseIcon size="sm" />,
									disabled: !can.pause || busy,
									onSelect: onPause,
								},
							]
						: []),
					{ kind: "separator" as const, id: "sep-stop" },
				]),
		...(onLike === undefined
			? []
			: [
					{
						kind: "item" as const,
						id: "like",
						label: "New like this",
						icon: <PlusIcon size="sm" />,
						onSelect: () => onLike(sandbox),
					},
				]),
		...(onRename === undefined || source.rename === undefined || lost
			? []
			: [
					{
						kind: "item" as const,
						id: "rename",
						label: "Rename",
						icon: <PencilIcon size="sm" />,
						onSelect: onRename,
					},
				]),
		...menu.entries,
	];
	return (
		<>
			<Menu label={`Actions for ${sandbox.name}`} icon={<EllipsisIcon />} entries={entries} align="end" />
			{menu.dialogs}
		</>
	);
}

/**
 * Its CPU, RAM, disk and IO over the last 10 minutes as one small chart, read again every few seconds while it runs
 * and the row is in view; a click opens its metrics. Without a live source it's its recent CPU as listed, which doesn't move. One that isn't
 * running, or a row in error, is a faint flat line, still a way into its history.
 */
function Usage({ sandbox, calls }: { sandbox: Sandbox; calls: RowCalls }) {
	const running = showsCpu(sandbox) && sandbox.state !== "error";
	const [ref, shown] = useOnScreen<HTMLSpanElement>();
	const live = useLiveUsage(running ? calls.source.usageSeries : undefined, sandbox.id, {
		keepMs: ROW_USAGE_SPAN_MS,
		shown,
	});
	if (sandbox.id.startsWith("pending_")) return null;
	const { onMetrics } = calls;
	return (
		<span ref={ref} className="inline-flex">
			<UsageSparkline
				name={sandbox.name}
				series={seriesOf(live)}
				fallback={live.status === "off" ? sandbox.usage : []}
				loading={live.status === "loading"}
				running={running}
				{...(onMetrics === undefined ? {} : { onOpen: () => onMetrics(sandbox.id), onIntent: preloadMetrics })}
			/>
		</span>
	);
}

/** Shown under the pointer or keyboard focus on the row, and always on a touch screen; its room is kept. */
const onHover =
	"opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100 transition-opacity";

/**
 * The same, but taking its room only while it shows: beside a name, which has it the rest of the time, and always on a
 * touch screen, where ⋯ has Rename and the sandbox's page its ID.
 */
const inHover = "hidden pointer-fine:group-hover/row:flex pointer-fine:group-focus-within/row:flex";

/** What went wrong, whole, with Recover beside it. */
function Failure({
	sandbox,
	text,
	recover,
	busy,
	className = "",
}: {
	sandbox: Sandbox;
	text: string;
	/** Absent, it can't be recovered now. */
	recover: (() => void) | undefined;
	busy: boolean;
	className?: string;
}) {
	return (
		<div className={`flex min-w-0 items-center gap-x-3 gap-y-2 text-sm text-status-error ${className}`}>
			<span className="min-w-0 wrap-anywhere">{text}</span>
			{recover === undefined ? null : (
				<Button
					size="xs"
					busy={busy}
					icon={<ReconnectIcon size="sm" />}
					aria-label={`Recover ${sandbox.name}`}
					onClick={recover}
				>
					Recover
				</Button>
			)}
		</div>
	);
}

const SandboxRow = memo(function SandboxRow({
	sandbox,
	creator,
	hosting,
	now,
	fixedNow,
	ready,
	ticking,
	state: stateWidth,
	created: createdWidth,
	calls,
	ticked,
	onTick,
}: Widths & {
	sandbox: Sandbox;
	/** Who made it, said under when it was made; absent, the row doesn't say. */
	creator?: string;
	hosting: HostingMode;
	now: number;
	fixedNow: boolean;
	/** It has its chart, menu and buttons: it is near the window. */
	ready: boolean;
	/** Its countdown moves. */
	ticking: boolean;
	calls: RowCalls;
	ticked: boolean;
	onTick: (id: string, on: boolean) => void;
}) {
	const [editing, setEditing] = useState(false);
	const { row, shown, busy, pending, can, windows, screen, resume, recover, stop, pause, href, onLink } = useRowActions(
		sandbox,
		calls,
	);
	// What went wrong gets a line of its own under the row, across the columns, rather than being cut short in one.
	const failure = failureOf(sandbox);
	const tone = ticked ? "bg-selected" : "hover:bg-hover";
	const spec = sandboxSpec(sandbox);
	const envNames = environmentNamesText(sandbox.environments);
	const stoppedBy = stoppedByText(sandbox);
	const state = (
		<span className="relative z-1 inline-flex items-center gap-2">
			<SandboxStateLabel sandbox={shown} />
			<BaseOutdatedBadge base={sandbox.base} now={now} compact />
		</span>
	);
	const line = (
		// A link under the whole row opens the sandbox; the tick box, the name, the ID, the chart and the buttons sit above
		// it, and so do the bits with tooltips.
		<tr
			ref={row as RefObject<HTMLTableRowElement | null>}
			className={`kt-sandbox-row group/row relative flex h-10 ${tone} ${failure === undefined ? hairline : ""}`}
			data-sandbox={sandbox.id}
		>
			<td className={`${cell} ${column.tick}`}>
				{href === undefined ? null : (
					// biome-ignore lint/a11y/useAnchorContent: a pointer's way in only; the name is the link a keyboard and a screen reader use.
					<a className="absolute inset-0" href={href()} tabIndex={-1} aria-hidden="true" onClick={onLink} />
				)}
				<TickBox
					label={`Select ${sandbox.name}`}
					checked={ticked}
					disabled={pending}
					onChange={(on) => onTick(sandbox.id, on)}
				/>
			</td>
			{/* The name takes the room the other columns leave, and truncates, so the row's actions never go off the edge. */}
			<td className={`${cell} ${column.name}`}>
				<NameCell
					sandbox={sandbox}
					creator={creator}
					now={now}
					href={href?.()}
					onLink={onLink}
					editing={editing}
					setEditing={setEditing}
					ready={ready}
					calls={calls}
				/>
			</td>
			<td className={`${cell} ${stateWidth} flex-none`}>
				{stoppedBy === undefined ? state : <Tooltip content={stoppedBy}>{state}</Tooltip>}
			</td>
			<td className={`${cell} ${column.machine}`} data-from="half">
				<Tooltip content={`${sandboxMachineText(sandbox)}${envNames === undefined ? "" : `, using ${envNames}`}`}>
					<span className="relative z-1 tabular-nums">
						{/* A microVM is the usual, so only an isolate says what it is. */}
						{sandbox.kind === "isolate" && spec !== undefined
							? `${SANDBOX_KIND_LABELS.isolate}, ${memoryText(Math.round(spec.memoryGb * 1024))}`
							: sizeText(spec)}
					</span>
				</Tooltip>
			</td>
			<td className={`${cell} ${createdWidth} flex-none`} data-from="page">
				<Created sandbox={sandbox} creator={creator} now={now} />
			</td>
			<td className={`${cell} ${column.stops}`} data-from="half">
				<Countdown sandbox={sandbox} now={now} live={!fixedNow && ticking} />
			</td>
			<td className={`${cell} ${column.snapshot}`} data-from="wide">
				<SnapshotCell sandbox={sandbox} now={now} />
			</td>
			{hosting === "hosted" ? (
				<td className={`${cell} ${column.cost} tabular-nums`} data-from="page">
					{costText(sandbox.costCents ?? 0)}
				</td>
			) : null}
			<td className={`${cell} ${column.usage}`}>{ready ? <Usage sandbox={sandbox} calls={calls} /> : null}</td>
			<td className={`${cell} ${column.actions}`}>
				{/* Icons under the pointer or in focus; ⋯ is always there. */}
				{!ready || pending ? null : (
					<span className="relative z-1 flex items-center justify-end gap-0.5">
						{can.connect && sandbox.kind === "microvm" ? (
							<CopyButton
								text={cliSshCommand(sandbox.id)}
								label={`Copy ${sandbox.name}'s SSH command`}
								copyIcon={<TerminalIcon size="sm" />}
								iconOnly
								size="xs"
								variant="ghost"
								className={onHover}
							/>
						) : null}
						{windows && screen !== undefined && href !== undefined ? (
							<Tooltip
								content={screen === "desktop" ? "Open its desktop in a new tab" : "Open its browser in a new tab"}
							>
								<a
									className={`${buttonClass("ghost", "xs", true)} no-underline ${onHover}`}
									href={href(screen)}
									target="_blank"
									rel="noopener"
									aria-label={`${screen === "desktop" ? "Desktop" : "Browser"} of ${sandbox.name}`}
								>
									{screen === "desktop" ? <DesktopIcon size="sm" /> : <GlobeIcon size="sm" />}
								</a>
							</Tooltip>
						) : null}
						{can.resume ? (
							<IconButton
								size="xs"
								variant="ghost"
								label={`Resume ${sandbox.name}`}
								icon={<PlayIcon size="sm" />}
								busy={busy === "resume"}
								className={busy === "resume" ? "" : onHover}
								onClick={resume}
							/>
						) : null}
						<RowMenu
							sandbox={sandbox}
							calls={calls}
							busy={busy !== undefined}
							onStop={stop}
							onPause={pause}
							onRename={() => setEditing(true)}
						/>
					</span>
				)}
			</td>
		</tr>
	);
	if (failure === undefined) return line;
	return (
		<>
			{line}
			<tr className={`kt-sandbox-row-failure flex ${hairline} ${ticked ? "bg-selected" : ""}`}>
				<td className={column.tick} />
				<td className="min-w-0 flex-1 px-2.5 pb-2.5" colSpan={hosting === "hosted" ? 9 : 8}>
					<Failure
						sandbox={sandbox}
						text={failure}
						recover={can.recover ? recover : undefined}
						busy={busy === "recover"}
					/>
				</td>
			</tr>
		</>
	);
});

/** A line under every row but the list's last, which has the frame's. */
const hairline = "border-b border-border group-last/rows:last:border-b-0";

/**
 * A phone's row, a link to the sandbox's page: the name with its state beside it, the machine, who made it and when it
 * stops on a line under it, then its usage chart and a chevron. A failed one says why instead, whole, with Recover. The
 * page has the other actions. The tick box and the usage chart (a button that opens its metrics) are beside the link,
 * not in it.
 */
const SandboxPhoneRow = memo(function SandboxPhoneRow({
	sandbox,
	creator,
	now,
	ready,
	calls,
	ticked,
	onTick,
}: {
	sandbox: Sandbox;
	/** Who made it, said with the machine; absent, the row doesn't say. */
	creator?: string;
	now: number;
	/** It has its chart: it is near the window. */
	ready: boolean;
	calls: RowCalls;
	ticked: boolean;
	onTick: (id: string, on: boolean) => void;
}) {
	const { row, shown, busy, pending, href, can, recover, stop, pause } = useRowActions(sandbox, calls);
	const stops = stopsInText(sandbox, now);
	const failure = failureOf(sandbox);
	const spec = sandboxSpec(sandbox);
	const made = creator === "" ? undefined : creator;
	const body = (
		<div className="flex min-w-0 flex-1 flex-col gap-0.5">
			{/* A phone has no tooltip, so the name is whole: a long one takes a line, or two, with the state under it. */}
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
				<span className="min-w-0 wrap-anywhere text-md font-medium text-fg">{sandbox.name}</span>
				<SandboxStateLabel sandbox={shown} />
				<BaseOutdatedBadge base={sandbox.base} now={now} compact />
			</div>
			<span className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
				<span className="flex-none">
					{sandbox.kind === "isolate" && spec !== undefined
						? `${SANDBOX_KIND_LABELS.isolate}, ${memoryText(Math.round(spec.memoryGb * 1024))}`
						: sizeText(spec)}
				</span>
				{stops === "–" ? null : (
					<span className="inline-flex flex-none items-center gap-1 tabular-nums">
						<ClockIcon size="sm" />
						<span className="kt-sr-only">{/^\d/.test(stops) ? "Stops in " : ""}</span>
						{stops}
					</span>
				)}
				{/* On a line of its own where there's no room beside the rest, and whole either way. */}
				{made === undefined ? null : <span className="min-w-0 wrap-anywhere">{made}</span>}
			</span>
		</div>
	);
	const usage = ready ? <Usage sandbox={sandbox} calls={calls} /> : null;
	return (
		<li
			ref={row as RefObject<HTMLLIElement | null>}
			className={`kt-sandbox-row flex min-w-0 flex-wrap items-center gap-x-3 border-b border-border ${ticked ? "bg-selected" : ""}`}
			data-sandbox={sandbox.id}
		>
			<TickBox
				touch
				label={`Select ${sandbox.name}`}
				checked={ticked}
				disabled={pending}
				onChange={(on) => onTick(sandbox.id, on)}
			/>
			{href === undefined ? (
				<div className="flex min-w-0 flex-1 items-center gap-2 py-3">
					{body}
					{usage}
					{pending || !ready ? null : (
						<RowMenu sandbox={sandbox} calls={calls} busy={busy !== undefined} onStop={stop} onPause={pause} />
					)}
				</div>
			) : (
				<>
					<a
						className="kt-focusable flex min-w-0 flex-1 items-center gap-2 py-3 text-inherit no-underline"
						href={href()}
						onClick={follow(calls.navigate)}
					>
						{body}
					</a>
					{usage}
					<ChevronRightIcon size="sm" className="flex-none text-faint" />
				</>
			)}
			{failure === undefined ? null : (
				<Failure
					sandbox={sandbox}
					text={failure}
					recover={can.recover ? recover : undefined}
					busy={busy === "recover"}
					className="basis-full flex-wrap pb-3 pl-6.5"
				/>
			)}
		</li>
	);
});

/**
 * A row's checkbox, or the head's for all of them: `indeterminate` when some are ticked. Above a row's link, which a
 * near miss would open, so its target reaches past it into the space around it, taking none: 34px, or 46px for a thumb
 * (`touch`).
 */
function TickBox({
	id,
	label,
	checked,
	indeterminate = false,
	disabled = false,
	touch = false,
	onChange,
}: {
	id?: string;
	touch?: boolean;
	label: string;
	checked: boolean;
	indeterminate?: boolean;
	disabled?: boolean;
	onChange: (on: boolean) => void;
}) {
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (ref.current !== null) ref.current.indeterminate = indeterminate;
	}, [indeterminate]);
	return (
		<label className={`relative z-1 inline-grid flex-none ${touch ? "-m-4 p-4" : "-m-2.5 p-2.5"}`}>
			<input
				ref={ref}
				id={id}
				type="checkbox"
				className="kt-checkbox kt-focusable m-0 grid size-3.5 cursor-pointer disabled:cursor-default"
				aria-label={label}
				checked={checked}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
			/>
		</label>
	);
}

/**
 * What acts on the ticked sandboxes, in the filters' place while any are. On a phone it has Select all too, which the
 * table's head has on a wide screen.
 */
function SelectionBar({
	narrow,
	count,
	all,
	some,
	onAll,
	actions,
}: {
	narrow: boolean;
	count: number;
	all: boolean;
	some: boolean;
	onAll: (on: boolean) => void;
	actions: ReactNode;
}) {
	const allId = useId();
	const words = <span className="whitespace-nowrap text-fg tabular-nums">{count} selected</span>;
	return (
		<div className="kt-selection-bar flex min-w-0 flex-wrap items-center gap-2 text-sm">
			{narrow ? (
				<span className="mr-auto flex min-w-0 items-center gap-3">
					<TickBox touch id={allId} label="Select all" checked={all} indeterminate={some} onChange={onAll} />
					<label htmlFor={allId} className="cursor-pointer">
						{words}
					</label>
				</span>
			) : (
				<span className="pr-2 pl-1">{words}</span>
			)}
			{actions}
			{narrow ? (
				<IconButton
					variant="ghost"
					label="Clear selection"
					icon={<CloseIcon size="sm" />}
					onClick={() => keepingFocus(() => onAll(false))}
				/>
			) : (
				<Button variant="ghost" onClick={() => keepingFocus(() => onAll(false))}>
					Clear
				</Button>
			)}
		</div>
	);
}

/** The account's shapes from its source, or one host's or pool's; the dialog asks only where the source can say. */
const readShapes = (
	source: SandboxesSource,
	accountId: string,
	hostId?: string,
	poolId?: string,
): Promise<SandboxShapes> =>
	source.shapes === undefined ? Promise.resolve(DEFAULT_SANDBOX_SHAPES) : source.shapes(accountId, hostId, poolId);
