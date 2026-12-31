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
import {
	CopyButton,
	Disclosure,
	inputClass,
	SegmentedControl,
	SelectField,
	TextField,
} from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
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
import { CloseIcon, DesktopIcon, EllipsisIcon, PlayIcon, ReconnectIcon, TrashIcon } from "../primitives/lucide.tsx";
import { Menu, type MenuEntry } from "../primitives/menu.tsx";
import { useOnScreen } from "../primitives/on-screen.ts";
import { OrderedSelectField } from "../primitives/ordered-select.tsx";
import { useShortcuts } from "../primitives/shortcuts.ts";
import { SideScroll } from "../primitives/side-scroll.tsx";
import { SliderField } from "../primitives/slider.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { SplitButton } from "../primitives/split-button.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import { BaseOutdatedBadge } from "./base-outdated.tsx";
import {
	type ComputeAccount,
	type CreateSandboxInput,
	cliSshCommand,
	costText,
	customShapes,
	DEFAULT_SANDBOX_SHAPES,
	diskRangeFor,
	type Environment,
	environmentNamesText,
	fitDisk,
	fitMemory,
	type HostChoice,
	type HostingMode,
	MAX_SANDBOX_ENVIRONMENTS,
	memoryRangeFor,
	memoryText,
	microvmsAvailable,
	movingPollMs,
	onGrid,
	type Pool,
	presetOf,
	SANDBOX_KIND_LABELS,
	type Sandbox,
	type SandboxesSource,
	type SandboxKind,
	type SandboxShape,
	type SandboxShapes,
	type SavedSnapshot,
	type SaveSnapshotOptions,
	sandboxActions,
	sandboxesPollMs,
	sandboxMachineText,
	sandboxScreen,
	sandboxSpec,
	shapeCentsPerHour,
	shapeCreatable,
	shapeOffered,
	showsCpu,
	showsHostUnreachable,
	sizeText,
	stoppedByText,
	stopsInText,
	type Template,
	unlikeTemplate,
	vcpuRangeFor,
} from "./compute-model.ts";
import { groupRows, keepSame, type RowGroup } from "./list-groups.ts";
import { keepSandboxes, ListKeeper, lastSandboxes, useFollowSandboxes } from "./live-sandboxes.ts";
import { seriesOf, useLiveUsage } from "./live-usage.ts";
import { preloadMetrics, SandboxMetricsDialog } from "./metrics-dialog.tsx";
import { ACTING_STATES, computePage, messageOf, SandboxStateLabel, tableFrame, th } from "./parts.tsx";
import { PoolPicker } from "./pool-picker.tsx";
import {
	AUTO_STOP_CHOICES,
	DeleteDialog,
	IDLE_STOP_CHOICES,
	IDLE_STOP_HINT,
	type SandboxNotice,
	useSandboxMenu,
} from "./sandbox-actions.tsx";
import {
	creatorCount,
	creatorText,
	filtered,
	NO_FILTERS,
	type SandboxFilters,
	sandboxesShown,
} from "./sandbox-filters.ts";
import { ChangeCounter, changeTaken, keepShown, retryTargets } from "./sandbox-selection.ts";
import { SandboxToolbar } from "./sandbox-toolbar.tsx";
import { buildPollMs, resourcesText, TEMPLATE_POLL_MS, templatePickHint } from "./template-summary.ts";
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

/**
 * What New makes without asking: a microVM of the deployment's default shape (no shape: the API gives it) that stops
 * after an hour, or an isolate where the hosts run no microVMs. Hosts that can't be read leave the create to say.
 */
export async function quickSandbox(source: SandboxesSource, accountId: string): Promise<CreateSandboxInput> {
	const shapes = await readShapes(source, accountId).catch(() => undefined);
	const { kind } = newSandboxType(undefined, shapes === undefined || microvmsAvailable(shapes));
	return { accountId, kind, autoStopMinutes: 60 };
}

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

/** Re-renders every `ms` while `on`, so countdowns keep up. */
function useTick(on: boolean, ms: number): void {
	const [, setTick] = useState(0);
	useEffect(() => {
		if (!on) return;
		const timer = setInterval(() => setTick((value) => value + 1), ms);
		return () => clearInterval(timer);
	}, [on, ms]);
}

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
	const { state, reload, pending } = useLoad<readonly Sandbox[]>(
		(show, signal) => source.list(account.id, show, signal),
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
	const [local, setLocal] = useState<ReadonlyMap<string, Sandbox | null>>(new Map());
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
		for (const [id, box] of local) {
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
		setLocal((current) => {
			if (current.size === 0) return current;
			const next = new Map(current);
			for (const [id, box] of current) {
				const read = listed.some((entry) => entry.id === id);
				// A change is forgotten once a read has the sandbox (or, for a delete, no longer has it); a new one's
				// placeholder stays until its create answers.
				if (box === null ? !read && !partial : read) next.delete(id);
			}
			return next.size === current.size ? current : next;
		});
	}, [listed, partial]);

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
			if (taken.show) setLocal((current) => new Map(current).set(id, box));
			if (taken.reload) keeper.changed();
		},
		[keeper, changes],
	);
	const changeRef = useRef(change);
	changeRef.current = change;
	const asked = useCallback((id: string) => changes.ask(id), [changes]);
	// One that changed elsewhere (the CLI, the API, an auto-stop, its host going or coming back) is read again by itself,
	// and several with the list: after the read under way, which they never start again.
	useFollowSandboxes(source, account.id, (changed) => keeper.changed(changed));
	// biome-ignore lint/correctness/useExhaustiveDependencies: a read that ends before `pending` is drawn changes only `state`.
	useEffect(() => keeper.reading(pending), [keeper, pending, state]);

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
	const create = async (
		input: CreateSandboxInput,
		refused?: (why: string) => void,
		/** The whole of it, where it takes a read to know: the row shows meanwhile. */
		whole: () => Promise<CreateSandboxInput> = async () => input,
	) => {
		setNewOpen(false);
		// The new row is at the top, so show it whatever was filtered.
		setFilters(NO_FILTERS);
		// The row shows at once under a temporary id; the real one replaces it when the call answers.
		const pendingId = `pending_${Date.now().toString(36)}`;
		const placeholder: Sandbox = {
			id: pendingId,
			name: input.name?.trim() || "new-sandbox",
			hostname: "",
			accountId: input.accountId,
			kind: input.kind,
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
			const made = await source.create(await whole());
			setLocal((current) => {
				const next = new Map(current);
				next.delete(pendingId);
				return next.set(made.id, made);
			});
		} catch (caught) {
			change(null, pendingId);
			const text = messageOf(caught, "Kantel couldn't create the sandbox. Try again.");
			// Back to the choices it was refused with, unless the person has moved on to another.
			if (refused !== undefined && !dialog.current.open && dialog.current.like === like) {
				refused(text);
				setNewOpen(true);
			} else setNotice({ level: "error", text });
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
				onClick={() =>
					void create({ accountId: account.id, kind: "microvm" }, undefined, () => quickSandbox(source, account.id))
				}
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
			{notice === undefined ? null : (
				<Notice
					level={notice.level}
					action={
						<Button size="xs" variant="ghost" onClick={() => setNotice(undefined)}>
							Dismiss
						</Button>
					}
				>
					{notice.text}
				</Notice>
			)}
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
	asked?: (id: string) => number;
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
	asked: (id: string) => number;
	initialTicked?: readonly string[];
} & RowCalls) {
	const [deleting, setDeleting] = useState<readonly Sandbox[]>();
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
	const [stopping, setStopping] = useState(false);
	const stopSelected = async () => {
		setStopping(true);
		// Each answer shows as it comes, unless that sandbox changed since (a row's own stop or delete).
		const results = await Promise.allSettled(
			stoppable.map(async (box) => {
				const since = asked(box.id);
				onChange(await source.stop(box.id), box.id, since);
			}),
		);
		setStopping(false);
		const failed = results.filter((result) => result.status === "rejected").length;
		if (failed > 0) onNotice({ level: "error", text: `Kantel couldn't stop ${failed} of them. Try again.` });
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
									disabled={stoppable.length === 0}
									busy={stopping}
									onClick={() => void stopSelected()}
								>
									Stop
								</Button>
								<Button size="sm" variant="danger" icon={<TrashIcon />} onClick={() => setDeleting(selected)}>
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
	const [near, watchGroups] = useNearGroups();
	const [opened] = useState(now);
	const rowsOf = (group: RowGroup<Sandbox>, at: number) => {
		// The groups beside one in view are ready before the keyboard gets to them.
		const ready = at === 0 || [groups[at - 1], group, groups[at + 1]].some((each) => each && near.has(each.key));
		return {
			group,
			ready,
			// One nobody has seen keeps the times it was made with, so the clock draws only what can be seen.
			now: ready ? now : opened,
			calls,
			ticked,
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
					onClose={() => setDeleting(undefined)}
					onDelete={async (boxes) => {
						const results = await Promise.allSettled(boxes.map((box) => source.remove(box.id)));
						const gone = boxes.filter((_, at) => results[at]?.status === "fulfilled");
						for (const box of gone) onChange(null, box.id);
						const failure = results.find((result) => result.status === "rejected");
						if (failure !== undefined) {
							// The dialog stays open on the ones that are left, so Delete again doesn't retry the deleted, unless it was
							// closed meanwhile or opened again on others.
							setDeleting((current) => retryTargets(current, boxes, results));
							throw failure.reason;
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

/** Whether the browser says when it lays out what it had skipped; where it doesn't, every row is made whole. */
const SAYS_NEAR = typeof document !== "undefined" && "oncontentvisibilityautostatechange" in document.documentElement;

/**
 * The groups of rows that have been in view or near it, by key (`data-group`), and the ref for what holds them. One
 * that has been stays: a row that scrolled away may have a dialog open or a name half typed.
 */
function useNearGroups(): readonly [
	Pick<ReadonlySet<number>, "has">,
	(list: HTMLElement | null) => (() => void) | undefined,
] {
	const [near, setNear] = useState<ReadonlySet<number>>(new Set());
	const watch = useCallback((list: HTMLElement | null) => {
		if (list === null) return undefined;
		const onChange = (event: Event) => {
			if ((event as Event & { readonly skipped?: boolean }).skipped !== false) return;
			const key = Number((event.target as HTMLElement).dataset.group);
			setNear((current) => (current.has(key) ? current : new Set(current).add(key)));
		};
		list.addEventListener("contentvisibilityautostatechange", onChange, true);
		return () => list.removeEventListener("contentvisibilityautostatechange", onChange, true);
	}, []);
	return [SAYS_NEAR ? near : { has: () => true }, watch];
}

/** What a group of rows has, on either width. */
type RowsProps = {
	group: RowGroup<Sandbox>;
	/** Near the window: its rows have their charts, menus and countdowns, which one that can't be seen has no use for. */
	ready: boolean;
	now: number;
	calls: RowCalls;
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
	useTick(
		live && running && left !== undefined && left > -1000,
		left !== undefined && left < 10 * MINUTE ? 1000 : 30_000,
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

/** A name as it's typed: "My box" is "my-box", which Kantel takes, rather than an error to correct. */
const typedName = (text: string): string => text.toLowerCase().replaceAll(" ", "-");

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
					disabled={busy}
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
		regain.current = true;
		try {
			// As the menu's: an answer overtaken by a later change to it (a Delete) is dropped.
			const since = asked?.(sandbox.id);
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
	const { sandboxHref } = calls;
	const href =
		pending || sandboxHref === undefined ? undefined : (view?: SandboxRowView) => sandboxHref(sandbox.id, view);
	const onLink = follow(calls.navigate);
	// While one of these is on its way its state says what it does, as the sandbox's page does.
	const shown = busy === undefined ? sandbox : { state: ACTING_STATES[busy] };
	return { row, shown, busy, pending, can, windows, screen, resume, recover, stop, href, onLink };
}

/** A row's ⋯: Stop, New like this, Rename and the sandbox menu's own, with their dialogs. */
function RowMenu({
	sandbox,
	calls,
	busy,
	onStop,
	onRename,
}: {
	sandbox: Sandbox;
	calls: RowCalls;
	/** One of the row's calls is on its way: Stop waits for it. */
	busy: boolean;
	onStop: () => void;
	onRename?: () => void;
}) {
	const { source, save, onChange, asked, onNotice, onLike } = calls;
	const can = sandboxActions(sandbox.state, sandbox.unresponsive !== undefined, sandbox.hostUnreachable === true);
	const menu = useSandboxMenu(sandbox, {
		source,
		...(save === undefined ? {} : { save }),
		onChange,
		...(asked === undefined ? {} : { asked }),
		onNotice,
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
	calls: RowCalls;
	ticked: boolean;
	onTick: (id: string, on: boolean) => void;
}) {
	const [editing, setEditing] = useState(false);
	const { row, shown, busy, pending, can, windows, screen, resume, recover, stop, href, onLink } = useRowActions(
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
				<Countdown sandbox={sandbox} now={now} live={!fixedNow && ready} />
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
	const { row, shown, busy, pending, href, can, recover, stop } = useRowActions(sandbox, calls);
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
						<RowMenu sandbox={sandbox} calls={calls} busy={busy !== undefined} onStop={stop} />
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

/**
 * New sandbox's size. A microVM: vCPUs, then memory, which follows the vCPUs within what each may hold; a tick marks each
 * shape the hosts offer by name. An isolate: memory alone, since it shares its account's VM's CPU. Under them its price,
 * where there is one (hosted). Where no host makes a shape off the presets (older hosts), a microVM is one of the
 * presets, chosen from a list. Its disk is `DiskField`'s.
 */
export function ShapeFields({
	kind,
	shapes,
	hosting,
	shape,
	onVcpus,
	onMemory,
	onPreset,
}: {
	kind: SandboxKind;
	shapes: SandboxShapes;
	hosting: HostingMode;
	shape: SandboxShape;
	onVcpus: (vcpus: number) => void;
	onMemory: (memoryMb: number) => void;
	/** A preset chosen whole, where only presets may be. */
	onPreset: (shape: SandboxShape) => void;
}) {
	const cents = hosting === "hosted" ? shapeCentsPerHour(shapes, kind, shape) : undefined;
	const price =
		cents === undefined ? null : (
			<p className="m-0 text-sm text-muted tabular-nums">
				<span className="text-fg">{costText(cents)}</span> an hour
			</p>
		);
	if (kind === "isolate") {
		const range = shapes.isolate.memoryMb;
		return (
			<div className="flex flex-col gap-4">
				<SliderField
					label="Memory"
					value={shape.memoryMb}
					min={range.min}
					max={range.max}
					step={range.step}
					format={memoryText}
					marks={[range.default]}
					onChange={onMemory}
				/>
				{price}
			</div>
		);
	}
	const { presets } = shapes.microvm;
	const cpuRange = vcpuRangeFor(shapes);
	const memory = memoryRangeFor(shapes, shape.vcpus);
	if (!customShapes(shapes)) {
		// An option is a whole shape: hosts may give one name different shapes, and each submits its own.
		const shapeKey = (entry: SandboxShape) => `${entry.vcpus}/${entry.memoryMb}`;
		const options = [...new Map(presets.map((entry) => [shapeKey(entry), entry])).values()];
		const chosen = presetOf(shapes, shape) ?? options[0];
		if (chosen === undefined) {
			return (
				<Notice level="warning">
					These hosts make only their named sizes, and name none this console knows, so no microVM can be made here.
					Update kantel-host, or use an isolate.
				</Notice>
			);
		}
		return (
			<div className="flex flex-col gap-4">
				<SelectField
					label="Size"
					hint="These hosts make only their named sizes; update kantel-host for any vCPUs and memory."
					value={shapeKey(chosen)}
					onChange={(event) => {
						const next = options.find((entry) => shapeKey(entry) === event.currentTarget.value);
						if (next !== undefined) onPreset({ vcpus: next.vcpus, memoryMb: next.memoryMb });
					}}
					options={options.map((entry) => ({
						value: shapeKey(entry),
						label: `${entry.vcpus} vCPU, ${memoryText(entry.memoryMb)}`,
					}))}
				/>
				{price}
			</div>
		);
	}
	return (
		<div className="flex flex-col gap-4">
			<SliderField
				label="vCPUs"
				value={shape.vcpus}
				min={cpuRange.min}
				max={cpuRange.max}
				step={cpuRange.step}
				format={(value) => `${value} vCPU`}
				marks={presets.map((entry) => entry.vcpus)}
				formatMark={String}
				onChange={onVcpus}
			/>
			<SliderField
				label="Memory"
				value={shape.memoryMb}
				min={memory.min}
				max={memory.max}
				step={memory.step}
				format={memoryText}
				marks={presets.filter((entry) => entry.vcpus === shape.vcpus).map((entry) => entry.memoryMb)}
				onChange={onMemory}
			/>
			{price}
		</div>
	);
}

/**
 * A microVM's disk, chosen only where the hosts take one off their presets and it doesn't start from a snapshot, which
 * keeps its own. Otherwise it is the host's to give, and the sandbox shows the disk it got once it runs. It isn't priced.
 */
export function DiskField({
	shapes,
	diskGb,
	kept = false,
	inherited = false,
	onDisk,
}: {
	shapes: SandboxShapes;
	diskGb: number | undefined;
	/** It starts from a snapshot, which keeps its own disk: no disk may be chosen. */
	kept?: boolean;
	/**
	 * It is a template's own machine, whose disk its host gives, until a disk is chosen (`onDisk`): no disk is shown as
	 * chosen, since none is asked for.
	 */
	inherited?: boolean;
	onDisk: (diskGb: number) => void;
}) {
	const range = diskRangeFor(shapes);
	if (range === undefined) return null;
	if (kept) return <p className="m-0 text-sm text-muted">A sandbox made from a snapshot keeps its disk.</p>;
	if (inherited)
		return (
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="m-0 text-sm text-muted">Disk: the template's own, as its host gives it.</p>
				<Button size="xs" variant="ghost" onClick={() => onDisk(onGrid(range, range.default))}>
					Choose a disk
				</Button>
			</div>
		);
	return (
		<SliderField
			label="Disk"
			value={diskGb ?? onGrid(range, range.default)}
			min={range.min}
			max={range.max}
			step={range.step}
			format={(value) => `${value} GB`}
			marks={shapes.microvm.presets.map((entry) => entry.diskGb)}
			formatMark={String}
			onChange={onDisk}
		/>
	);
}

/** The type and size of a sandbox, to make another as; undefined while its size isn't known. */
function shapeLike(box: Sandbox): { readonly kind: SandboxKind; readonly shape: SandboxShape } | undefined {
	const spec = sandboxSpec(box);
	if (spec === undefined) return undefined;
	const diskGb = box.kind === "microvm" && box.resources !== undefined ? { diskGb: box.resources.diskGb } : {};
	return { kind: box.kind, shape: { vcpus: spec.vcpus, memoryMb: Math.round(spec.memoryGb * 1024), ...diskGb } };
}

/** What New sandbox's folded options are set to, in a line: "60 GB disk, stops after 1 hour". */
export function optionsText(set: {
	/** The template or saved snapshot it starts from, by name. */
	readonly from: string | undefined;
	readonly environments: readonly string[];
	readonly autoStop: string;
	readonly idleStop: string;
	readonly diskGb: number | undefined;
	/** The pool or host picked, by name; absent, Kantel picks. */
	readonly pool: string | undefined;
	readonly host: string | undefined;
}): string {
	const words = (choices: readonly { value: string; label: string }[], value: string) =>
		choices.find((choice) => choice.value === value)?.label ?? `${value} minutes`;
	const stops = [
		...(set.autoStop === "never" ? [] : [`after ${words(AUTO_STOP_CHOICES, set.autoStop)}`]),
		...(set.idleStop === "never" ? [] : [`after ${words(IDLE_STOP_CHOICES, set.idleStop)} unused`]),
	];
	return [
		...(set.from === undefined ? [] : [`from ${set.from}`]),
		...(set.environments.length === 0 ? [] : [`with ${set.environments.join(" and ")}`]),
		stops.length === 0 ? "never stops" : `stops ${stops.join(" or ")}`,
		...(set.diskGb === undefined ? [] : [`${set.diskGb} GB disk`]),
		...(set.pool === undefined ? [] : [`in ${set.pool}`]),
		...(set.host === undefined ? [] : [`on ${set.host}`]),
	].join(", ");
}

/** Where a read New sandbox waits for is: read (or the source has none, so the defaults stand), being read, or not read. */
type FormRead = "ready" | "reading" | "failed";

/** New sandbox's read of the account's templates: loading, read, or failed with nothing read yet. */
export type TemplatesRead =
	| { readonly status: "loading" }
	| { readonly status: "failed" }
	| { readonly status: "ready"; readonly value: readonly Template[] };

/**
 * The template asked for in New sandbox (picked, or named by the page that opened it): the list's record of it, still
 * `pending` while the list is read, or a `problem` once it can't be had. Create waits on the first and shows the
 * second, so a sandbox asked for from a template is never quietly made without it.
 */
export function requestedTemplate(
	templateId: string,
	read: TemplatesRead,
	type: NewSandboxType,
): { readonly template?: Template; readonly pending: boolean; readonly problem?: string } {
	if (templateId === "") return { pending: false };
	// An isolate takes no template, but only one the user chose drops it: one picked for them keeps it, refused.
	if (type.kind === "isolate")
		return type.chosen
			? { pending: false }
			: {
					pending: false,
					problem:
						"A template makes a microVM, and none of this organisation's hosts run them. Pick None or choose Isolate to make a clean isolate.",
				};
	if (read.status === "loading") return { pending: true };
	if (read.status === "failed")
		return { pending: false, problem: "Kantel couldn't read the templates. Close this and try again, or pick None." };
	const template = read.value.find((entry) => entry.id === templateId);
	return template === undefined
		? { pending: false, problem: "That template isn't in this account. Pick another, or None." }
		: { template, pending: false };
}

/** The type New sandbox makes, and whether the user chose it rather than having it picked for them. */
export interface NewSandboxType {
	readonly kind: SandboxKind;
	readonly chosen: boolean;
}

/**
 * The type New sandbox makes: the one chosen, else a microVM. Where no host runs microVMs an isolate is all that can
 * be made, so it's an isolate, chosen only if the user chose it.
 */
export function newSandboxType(chosen: SandboxKind | undefined, microvms: boolean): NewSandboxType {
	if (!microvms) return { kind: "isolate", chosen: chosen === "isolate" };
	return { kind: chosen ?? "microvm", chosen: chosen !== undefined };
}

/** What New sandbox's form asks for. */
export interface NewSandboxForm {
	readonly accountId: string;
	readonly name: string;
	readonly kind: SandboxKind;
	readonly shape: SandboxShape;
	/** Whether the sliders were moved from the template's own vCPUs, memory and disk. */
	readonly shapeChosen: boolean;
	readonly from: string;
	/** Whether the snapshot it starts from holds memory, so the sandbox is that snapshot's machine. */
	readonly fromMemory?: boolean;
	/** The environments it starts with, by ID, in the order picked: the later one wins where two set the same thing. */
	readonly environments: readonly string[];
	/** The template a microVM is made from, resolved by `requestedTemplate`. */
	readonly template?: Template;
	readonly autoStop: string;
	/** Minutes unused before its idle stop, or `never`; absent: none. */
	readonly idleStop?: string;
	/** The host it goes on; absent or empty: Kantel picks. */
	readonly host?: string;
	/** The pool it goes in, by ID; absent or empty: the default (`CreateSandboxInput.poolId`). */
	readonly pool?: string;
}

/**
 * The create New sandbox sends. A microVM from a template whose sliders weren't moved names no shape, so the
 * template's own vCPUs and memory apply; moved, the shape overrides them, and the sandbox boots fresh (a template's
 * snapshot restores only into its own machine). A template's sandbox starts from its snapshot, not a saved one. One
 * from a saved snapshot that holds memory names no shape either: it restores only into the machine it was saved from.
 * A disk goes only with a microVM that doesn't start from a saved snapshot: one that does keeps the snapshot's disk.
 */
export function newSandboxInput(form: NewSandboxForm): CreateSandboxInput {
	const template = form.kind === "microvm" ? form.template : undefined;
	const from = form.from === "" || template !== undefined ? undefined : form.from;
	const keepsMachine = form.kind === "microvm" && from !== undefined && form.fromMemory === true;
	const { diskGb, ...withoutDisk } = form.shape;
	const shape = diskGb === undefined || form.kind === "isolate" || from !== undefined ? withoutDisk : form.shape;
	return {
		accountId: form.accountId,
		...(form.name === "" ? {} : { name: form.name }),
		kind: form.kind,
		...((template !== undefined && !form.shapeChosen) || keepsMachine ? {} : { shape }),
		...(from === undefined ? {} : { fromSnapshot: from }),
		...(form.environments.length === 0 ? {} : { environmentIds: form.environments }),
		...(template === undefined ? {} : { templateId: template.id }),
		...(form.autoStop === "never" ? {} : { autoStopMinutes: Number(form.autoStop) }),
		...(form.idleStop === undefined || form.idleStop === "never" ? {} : { idleStopMinutes: Number(form.idleStop) }),
		...(form.host === undefined || form.host === "" ? {} : { hostId: form.host }),
		...(form.pool === undefined || form.pool === "" ? {} : { poolId: form.pool }),
	};
}

/**
 * The host picker's options: Kantel's pick, then each host that can take the type now. One that can't is listed only
 * while it is the one picked, with why, so a choice never silently changes.
 */
export function hostOptions(
	hosts: readonly HostChoice[],
	kind: SandboxKind,
	picked: string,
): { value: string; label: string }[] {
	const why = (host: HostChoice) =>
		host.state !== "online" ? host.state : host.kinds.includes(kind) ? undefined : `no ${kind}s`;
	const label = (host: HostChoice) => {
		const reason = why(host);
		const name = host.shared ? `${host.name} (shared)` : host.name;
		return reason === undefined ? name : `${name}: ${reason}`;
	};
	return [
		{ value: "", label: "Any host" },
		...hosts
			.filter((host) => why(host) === undefined || host.id === picked)
			.map((host) => ({ value: host.id, label: label(host) })),
	];
}

/**
 * The hosts New sandbox's host picker offers in the pool picked: every host for the default (a host picked there goes
 * on that host, in whatever pool it is), else that pool's hosts alone.
 */
export const hostsInPool = (hosts: readonly HostChoice[], pool: string): readonly HostChoice[] =>
	pool === "" ? hosts : hosts.filter((host) => host.poolId === pool);

/** What New sandbox knows of the account's pools: being read, read, or not read (it goes in the default). */
export type PoolsRead =
	| { readonly status: "loading" }
	| { readonly status: "ready"; readonly pools: readonly Pool[] }
	| { readonly status: "failed" };

/**
 * The pools New sandbox's picker offers, or undefined for no picker: only once they're read and there's more than one,
 * so an account with one pool (or pools not read yet, or not read at all) sees nothing new.
 */
export function poolChoices(read: PoolsRead): readonly Pool[] | undefined {
	return read.status === "ready" && read.pools.length > 1 ? read.pools : undefined;
}

/**
 * The pool New sandbox sends for the one picked (`pool`, an ID; empty is the default): none for the default, or for
 * one the account no longer has, so the create goes in the default pools as it would naming none. Naming the account's
 * default pool would keep the sandbox off the deployment's shared hosts, which a create naming none may use.
 */
export function poolSent(pools: readonly Pool[] | undefined, pool: string): string {
	if (pools === undefined || pool === "") return "";
	const picked = pools.find((each) => each.id === pool);
	return picked === undefined || picked.default ? "" : picked.id;
}

/** Why the picked host can't take a sandbox of `kind` now, or undefined when it can (or none is picked). */
export function hostProblem(hosts: readonly HostChoice[], kind: SandboxKind, picked: string): string | undefined {
	if (picked === "") return undefined;
	const host = hosts.find((each) => each.id === picked);
	if (host === undefined) return "That host is gone. Pick another.";
	if (host.state !== "online") return `${host.name} is ${host.state}, so it takes no new sandboxes.`;
	if (!host.kinds.includes(kind)) return `${host.name} doesn't run ${kind}s.`;
	return undefined;
}

/**
 * Reads the account's templates each time New sandbox opens, and again while one builds so the picker's hint keeps up.
 * A failed read keeps the last list, and is shown only when there's none.
 */
function useTemplatesRead(
	open: boolean,
	templates: (() => Promise<readonly Template[]>) | undefined,
	pollMs: number,
): TemplatesRead {
	const [read, setRead] = useState<TemplatesRead>(
		templates === undefined ? { status: "ready", value: [] } : { status: "loading" },
	);
	const [generation, setGeneration] = useState(0);
	// The page passes a new function each render: the read follows the latest without reading again for it.
	const latest = useRef(templates);
	latest.current = templates;
	const offered = templates !== undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `generation` is a read again.
	useEffect(() => {
		const list = latest.current;
		if (!open || list === undefined) return;
		let live = true;
		list().then(
			(value) => {
				if (live) setRead({ status: "ready", value });
			},
			() => {
				// A fresh object keeps the polling going after a failed read of a list already shown.
				if (live) setRead((current) => (current.status === "ready" ? { ...current } : { status: "failed" }));
			},
		);
		return () => {
			live = false;
		};
	}, [open, offered, generation]);
	const wait = open && read.status === "ready" ? buildPollMs(read.value, pollMs) : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: each read schedules the next while a template builds.
	useEffect(() => {
		if (wait === undefined) return;
		const timer = setTimeout(() => setGeneration((value) => value + 1), wait);
		return () => clearTimeout(timer);
	}, [wait, read]);
	return read;
}

export function NewSandboxDialog({
	open,
	account,
	hosting,
	shapes: loadShapes,
	savedSnapshots,
	environments,
	templates,
	template: initialTemplate,
	hosts: loadHosts,
	pools: loadPools,
	pool: initialPool,
	from: initialFrom,
	like,
	now,
	onClose,
	onCreate,
}: {
	open: boolean;
	account: ComputeAccount;
	hosting: HostingMode;
	/** What the hosts offer: all the account may use, or with `hostId` that one host's, or with `poolId` that pool's. */
	shapes?: (hostId?: string, poolId?: string) => Promise<SandboxShapes>;
	/** The hosts it may be put on (`SandboxesSource.hosts`); absent or none, no picker. */
	hosts?: () => Promise<readonly HostChoice[]>;
	/** The account's pools (`SandboxesSource.pools`); absent, or one, no picker. */
	pools?: () => Promise<readonly Pool[]>;
	/** The pool picked at first, by ID; absent, the default. */
	pool?: string;
	savedSnapshots?: () => Promise<readonly SavedSnapshot[]>;
	environments?: () => Promise<readonly Environment[]>;
	templates?: () => Promise<readonly Template[]>;
	template?: string;
	/** The saved snapshot picked at first, by ID, which sets the type to its own. */
	from?: string;
	/** A sandbox the new one starts set as: its type, size, template, environments, pool and stops, not its files. */
	like?: Sandbox;
	now: number;
	onClose: () => void;
	/** `refused`: call it with why, before opening this again, when the create is refused. */
	onCreate: (input: CreateSandboxInput, refused: (why: string) => void) => void;
}) {
	const [name, setName] = useState("");
	const [chosenKind, setChosenKind] = useState<SandboxKind | undefined>(like?.kind);
	const [shapes, setShapes] = useState<SandboxShapes>(DEFAULT_SANDBOX_SHAPES);
	const [vcpus, setVcpus] = useState(DEFAULT_SANDBOX_SHAPES.microvm.vcpus.default);
	const [memoryMb, setMemoryMb] = useState(DEFAULT_SANDBOX_SHAPES.microvm.memoryMb.default);
	// A microVM's disk, where the hosts take one off their presets.
	const [diskGb, setDiskGb] = useState(fitDisk(DEFAULT_SANDBOX_SHAPES));
	const [isolateMb, setIsolateMb] = useState(DEFAULT_SANDBOX_SHAPES.isolate.memoryMb.default);
	const [autoStop, setAutoStop] = useState(like?.state === "running" && like.stopsAt === undefined ? "never" : "60");
	const [idleStop, setIdleStop] = useState<string>(
		IDLE_STOP_CHOICES.find((choice) => choice.value === String(like?.idleStopMinutes))?.value ?? "never",
	);
	const [from, setFrom] = useState(initialFrom ?? "");
	const [environmentIds, setEnvironmentIds] = useState<readonly string[]>(
		like?.environments?.map((env) => env.id) ?? [],
	);
	const [saved, setSaved] = useState<readonly SavedSnapshot[]>([]);
	const [savedRead, setSavedRead] = useState<FormRead>(savedSnapshots === undefined ? "ready" : "reading");
	const [envs, setEnvs] = useState<readonly Environment[]>([]);
	const [hostList, setHostList] = useState<readonly HostChoice[]>([]);
	const [host, setHost] = useState("");
	const [poolsRead, setPoolsRead] = useState<PoolsRead>(
		loadPools === undefined ? { status: "ready", pools: [] } : { status: "loading" },
	);
	// The pool picked, by ID; empty is the default.
	const [pool, setPool] = useState(like?.poolId ?? initialPool ?? "");
	// A source that says what its hosts offer: nothing may be chosen or created until it has, so a create never goes
	// with the sample's figures. One that can't say keeps the defaults.
	const [shapesRead, setShapesRead] = useState<FormRead>(loadShapes === undefined ? "ready" : "reading");
	const [templateId, setTemplateId] = useState(like?.template?.id ?? initialTemplate ?? "");
	const tplRead = useTemplatesRead(open, templates, TEMPLATE_POLL_MS);
	// Whether the sliders were moved from a picked template's own vCPUs, memory and disk.
	const [shapeChosen, setShapeChosen] = useState(false);
	// The microVM size of the one it is to be like, as the hosts offer it.
	const [likeShape, setLikeShape] = useState<SandboxShape>();
	const [more, setMore] = useState(false);
	// Why the last create was refused.
	const [refusal, setRefusal] = useState<string>();
	const asked = useRef(false);
	// The newest read of the shapes: one for a host picked before it lands is dropped.
	const shapesReads = useRef(0);
	const startShapes = useCallback(
		(shapesOf: SandboxShapes) => {
			// Set on each read, before any slider can move: the controls show only once this lands.
			const presets = shapesOf.microvm.presets;
			const cpus = vcpuRangeFor(shapesOf).default;
			const start = customShapes(shapesOf)
				? { vcpus: cpus, memoryMb: fitMemory(shapesOf, cpus, shapesOf.microvm.memoryMb.default) }
				: (presets.find(
						(preset) =>
							preset.vcpus === shapesOf.microvm.vcpus.default && preset.memoryMb === shapesOf.microvm.memoryMb.default,
					) ?? presets[0]);
			// The size of the one it is to be like, where these hosts can make it.
			const wanted = like === undefined ? undefined : shapeLike(like);
			const same = wanted === undefined ? undefined : shapeOffered(shapesOf, wanted.kind, wanted.shape);
			const sameMicrovm = wanted?.kind === "microvm" ? same : undefined;
			const microvm = sameMicrovm ?? start;
			setLikeShape(sameMicrovm);
			setShapes(shapesOf);
			if (microvm !== undefined) {
				setVcpus(microvm.vcpus);
				setMemoryMb(microvm.memoryMb);
			}
			setDiskGb(sameMicrovm?.diskGb ?? fitDisk(shapesOf));
			setIsolateMb(
				wanted?.kind === "isolate" && same !== undefined
					? same.memoryMb
					: onGrid(shapesOf.isolate.memoryMb, shapesOf.isolate.memoryMb.default),
			);
		},
		[like],
	);
	const readShapesNow = useCallback(
		(hostId: string, poolId: string) => {
			if (loadShapes === undefined) {
				// The defaults stand, with the size of the one it is to be like.
				if (like !== undefined) startShapes(DEFAULT_SANDBOX_SHAPES);
				return;
			}
			const read = ++shapesReads.current;
			setShapesRead("reading");
			loadShapes(hostId === "" ? undefined : hostId, poolId === "" ? undefined : poolId).then(
				(shapesOf) => {
					if (read !== shapesReads.current) return;
					startShapes(shapesOf);
					setShapesRead("ready");
				},
				() => {
					if (read === shapesReads.current) setShapesRead("failed");
				},
			);
		},
		[loadShapes, like, startShapes],
	);
	// Pools it can't read leave the sandbox to go in the default pool, and the dialog says so.
	const readPools = useCallback(() => {
		if (loadPools === undefined) return;
		setPoolsRead({ status: "loading" });
		loadPools().then(
			(pools) => setPoolsRead({ status: "ready", pools }),
			() => setPoolsRead({ status: "failed" }),
		);
	}, [loadPools]);
	const readSaved = useCallback(() => {
		if (savedSnapshots === undefined) return;
		setSavedRead("reading");
		savedSnapshots().then(
			(read) => {
				setSaved(read);
				const start = read.find((entry) => entry.id === initialFrom);
				if (start !== undefined) setChosenKind(start.kind);
				// One since deleted: a clean start, and the options say so.
				else setFrom((current) => (current === initialFrom ? "" : current));
				setSavedRead("ready");
			},
			() => setSavedRead("failed"),
		);
	}, [savedSnapshots, initialFrom]);
	// The pool the create names, and the shapes are read for: none for the default (`poolSent`).
	const choices = poolChoices(poolsRead);
	const sentPool = poolSent(choices, pool);
	// The shapes were last read for this pool: a change of pool (or the pools landing with one picked) reads them again.
	const shapesPool = useRef("");
	useEffect(() => {
		if (!open || asked.current) return;
		asked.current = true;
		readSaved();
		environments?.().then(
			(read) => {
				setEnvs(read);
				// One since deleted isn't asked for again.
				setEnvironmentIds((ids) => ids.filter((id) => read.some((env) => env.id === id)));
			},
			() => setEnvs([]),
		);
		// Hosts it can't read leave Kantel to pick, as with none.
		loadHosts?.().then(setHostList, () => setHostList([]));
		readPools();
		readShapesNow("", "");
	}, [open, readSaved, environments, loadHosts, readPools, readShapesNow]);
	useEffect(() => {
		if (!open || sentPool === shapesPool.current) return;
		shapesPool.current = sentPool;
		// A host picked in another pool isn't this one's (picked by hand, or before the pools landed with one picked at
		// first): Kantel picks among this pool's again.
		const kept = host === "" || hostsInPool(hostList, sentPool).some((each) => each.id === host) ? host : "";
		if (kept !== host) setHost(kept);
		// What that pool's hosts offer, or the default pools' again: the sliders start over from its defaults.
		setShapeChosen(false);
		readShapesNow(kept, sentPool);
	}, [open, sentPool, host, hostList, readShapesNow]);
	const valid = name === "" || /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
	const noMicrovms = shapesRead === "ready" && !microvmsAvailable(shapes);
	const type = newSandboxType(chosenKind, !noMicrovms);
	const kind = type.kind;
	const fromOptions = saved.filter((entry) => entry.kind === kind);
	const tpls = tplRead.status === "ready" ? tplRead.value : [];
	const requested = requestedTemplate(templateId, tplRead, type);
	const picked = requested.template;
	// The one it is to be like was made from this template with a size of its own: the new one has that size.
	const likeOwnSize =
		picked !== undefined &&
		picked.id === like?.template?.id &&
		likeShape !== undefined &&
		unlikeTemplate(shapes, likeShape, picked.spec);
	// Otherwise a template's sandbox gets the template's own vCPUs and memory until a slider moves.
	const ownShape = picked !== undefined && !shapeChosen && !likeOwnSize;
	// A sandbox from a saved snapshot keeps the snapshot's disk, so none is asked for; a template's takes no saved one.
	const diskKept = from !== "" && picked === undefined;
	const disk = diskKept || diskGb === undefined ? {} : { diskGb };
	// A saved snapshot that holds memory restores only into the machine it was saved from: no slider can change it.
	const startFrom =
		kind === "microvm" && picked === undefined ? fromOptions.find((entry) => entry.id === from) : undefined;
	const keepsMachine = startFrom?.memory === true;
	// The snapshot asked for says what may be made from it (its type, and whether it holds a machine), once it's read.
	const startUnread = from !== "" && from === initialFrom && picked === undefined && savedRead !== "ready";
	const shape: SandboxShape =
		kind === "isolate"
			? { vcpus: 0, memoryMb: isolateMb }
			: ownShape
				? // Its host gives the template's machine its disk: none is chosen until one is (`diskInherited`).
					{ vcpus: picked.spec.vcpus, memoryMb: picked.spec.memoryMb }
				: { vcpus, memoryMb, ...disk };
	// A microVM's shape is one the hosts can make: a preset, or one within both memory bounds, and any disk in range.
	const hostError = hostProblem(hostList, kind, host);
	const pooledHosts = hostsInPool(hostList, sentPool);
	const pickedPool = choices?.find((each) => each.id === sentPool);
	// A pool with no hosts can't take a sandbox: said here rather than refused once Create is pressed.
	const poolError =
		pickedPool !== undefined && pickedPool.hosts === 0
			? `No host is in ${pickedPool.name} yet. Add one to it under Hosts, or pick another pool.`
			: undefined;
	const ready =
		valid &&
		hostError === undefined &&
		poolError === undefined &&
		!startUnread &&
		shapesRead === "ready" &&
		(ownShape || keepsMachine || shapeCreatable(shapes, kind, shape)) &&
		!requested.pending &&
		requested.problem === undefined;
	const submit = () => {
		if (!ready) return;
		onCreate(
			newSandboxInput({
				accountId: account.id,
				name,
				kind,
				shape,
				shapeChosen: !ownShape,
				from,
				fromMemory: keepsMachine,
				environments: environmentIds,
				...(picked === undefined ? {} : { template: picked }),
				autoStop,
				idleStop,
				host,
				pool: sentPool,
			}),
			(why) => {
				setName(name);
				setFrom(from);
				setEnvironmentIds(environmentIds);
				setTemplateId(templateId);
				setShapeChosen(shapeChosen);
				setRefusal(why);
			},
		);
		setRefusal(undefined);
		setName("");
		setFrom("");
		setEnvironmentIds([]);
		setTemplateId("");
		setShapeChosen(false);
	};
	const close = () => {
		setRefusal(undefined);
		onClose();
	};
	// A template the page asked for is what this is about, so it is in front; one picked here is an option.
	const templateFirst = initialTemplate !== undefined && like === undefined;
	// A requested template stays in view when an isolate was picked for the user, refused until they choose.
	const templateField = (
		kind === "microvm"
			? tpls.length > 0 || templateId !== ""
			: templateId !== "" && !type.chosen
	) ? (
		<SelectField
			label="Template"
			value={templateId}
			onChange={(event) => {
				setTemplateId(event.currentTarget.value);
				setShapeChosen(false);
			}}
			hint={
				picked !== undefined
					? templatePickHint(picked, now, shape)
					: requested.pending
						? "Reading the templates."
						: undefined
			}
			{...(requested.problem === undefined ? {} : { error: requested.problem })}
			options={[
				{ value: "", label: "None: Kantel's base image" },
				// The one asked for, until the list has it: it stays picked rather than becoming None.
				...(templateId === "" || tpls.some((entry) => entry.id === templateId)
					? []
					: [{ value: templateId, label: templateId }]),
				...tpls.map((entry) => ({
					value: entry.id,
					label: `${entry.name} (v${entry.version}, ${resourcesText(entry.spec)})`,
				})),
			]}
		/>
	) : null;
	// What stops Create is never behind the fold.
	const moreOpen =
		more ||
		poolError !== undefined ||
		hostError !== undefined ||
		(!templateFirst && (requested.problem !== undefined || requested.pending));
	const optionsSet = optionsText({
		from: picked !== undefined ? picked.name : fromOptions.find((entry) => entry.id === from)?.name,
		environments: environmentIds.map(
			(id) => [...envs, ...(like?.environments ?? [])].find((env) => env.id === id)?.name ?? id,
		),
		autoStop,
		idleStop,
		diskGb:
			kind === "microvm" && shapesRead === "ready" && diskRangeFor(shapes) !== undefined ? shape.diskGb : undefined,
		pool: pickedPool?.name,
		host: hostList.find((each) => each.id === host)?.name,
	});
	return (
		<Dialog
			open={open}
			title={like === undefined ? "New sandbox" : `New sandbox like ${like.name}`}
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={requested.pending} disabled={!ready}>
						Create
					</Button>
				</>
			}
		>
			<div className="flex flex-col gap-4 pt-1">
				{refusal === undefined ? null : <Notice level="error">{refusal}</Notice>}
				<TextField
					label="Name"
					value={name}
					onChange={(event) => setName(typedName(event.currentTarget.value))}
					placeholder="Optional"
					{...(valid ? {} : { error: "Use lowercase letters, digits and dashes, up to 40." })}
				/>
				<div className="flex flex-col gap-1.5">
					<span className="text-sm text-muted">Type</span>
					<SegmentedControl
						label="Type"
						options={[
							{ value: "microvm", label: "MicroVM", ...(noMicrovms ? { disabled: true } : {}) },
							{ value: "isolate", label: "Isolate" },
						]}
						value={kind}
						onChange={setChosenKind}
					/>
					<span className="text-sm text-muted">
						{noMicrovms
							? pickedPool !== undefined
								? poolError !== undefined
									? `No host is in ${pickedPool.name} yet, so nothing can be made in it.`
									: `None of the hosts in ${pickedPool.name} run microVMs, so only isolates can be made in it.`
								: "None of this organisation's hosts run microVMs, so only isolates can be made here."
							: kind === "microvm"
								? "A whole machine, with root and Docker. Up in about a second."
								: "Node and Python only, no Docker or packages. Up in milliseconds."}
					</span>
				</div>
				{templateFirst ? templateField : null}
				{shapesRead === "reading" ? (
					<p className="m-0 text-sm text-muted" role="status">
						Reading what the hosts offer…
					</p>
				) : shapesRead === "failed" ? (
					<Notice
						level="error"
						action={
							<Button size="sm" onClick={() => readShapesNow(host, sentPool)}>
								Try again
							</Button>
						}
					>
						Kantel couldn't read what the hosts offer, so a size can't be chosen yet.
					</Notice>
				) : startUnread ? (
					savedRead === "reading" ? (
						<p className="m-0 text-sm text-muted" role="status">
							Reading the snapshot…
						</p>
					) : (
						<Notice
							level="error"
							action={
								<Button size="sm" onClick={readSaved}>
									Try again
								</Button>
							}
						>
							Kantel couldn't read the snapshot, so a sandbox can't be made from it yet.
						</Notice>
					)
				) : keepsMachine ? (
					<p className="m-0 text-sm text-muted">
						This snapshot holds its sandbox's memory, so the new sandbox is the machine it was saved from
						{startFrom?.machine === undefined
							? "."
							: `: ${startFrom.machine.vcpus} vCPU, ${memoryText(startFrom.machine.memoryMb)} memory.`}
					</p>
				) : (
					<ShapeFields
						kind={kind}
						shapes={shapes}
						hosting={hosting}
						shape={shape}
						onVcpus={(next) => {
							// From what the sliders show: a picked template's own shape until one moves.
							setShapeChosen(true);
							setVcpus(next);
							setMemoryMb(fitMemory(shapes, next, shape.memoryMb));
						}}
						onMemory={(next) => {
							if (kind === "isolate") {
								setIsolateMb(next);
								return;
							}
							setShapeChosen(true);
							setVcpus(shape.vcpus);
							setMemoryMb(next);
						}}
						onPreset={(next) => {
							setShapeChosen(true);
							setVcpus(next.vcpus);
							setMemoryMb(next.memoryMb);
						}}
					/>
				)}
				<div className="flex min-w-0 flex-col border-t border-border pt-3">
					<Disclosure
						open={moreOpen}
						onOpenChange={setMore}
						summary={<span className="font-medium text-fg">Options</span>}
					>
						<div className="flex flex-col gap-4 pt-2 pb-1">
							{savedSnapshots === undefined || picked !== undefined ? null : (
								<SelectField
									label="Start from"
									value={from}
									onChange={(event) => setFrom(event.currentTarget.value)}
									options={[
										{ value: "", label: kind === "microvm" ? "A clean Ubuntu" : "A clean isolate" },
										// The one asked for, until it's read: it stays picked rather than becoming a clean start.
										...(startUnread ? [{ value: from, label: `Saved snapshot ${from}` }] : []),
										...fromOptions.map((entry) => ({ value: entry.id, label: `Saved snapshot ${entry.name}` })),
									]}
								/>
							)}
							{templateFirst ? null : templateField}
							{envs.length === 0 ? null : (
								<OrderedSelectField
									label="Environments"
									value={environmentIds}
									onChange={setEnvironmentIds}
									options={envs.map((env) => ({ value: env.id, label: env.name }))}
									placeholder="Pick an environment"
									max={MAX_SANDBOX_ENVIRONMENTS}
									hint={environmentIds.length > 1 ? "Where two set the same thing, the later one wins." : undefined}
								/>
							)}
							<SelectField
								label="Stop after"
								value={autoStop}
								onChange={(event) => setAutoStop(event.currentTarget.value)}
								options={AUTO_STOP_CHOICES}
							/>
							<SelectField
								label="Stop when unused for"
								value={idleStop}
								onChange={(event) => setIdleStop(event.currentTarget.value)}
								options={IDLE_STOP_CHOICES}
								hint={IDLE_STOP_HINT}
							/>
							{kind === "isolate" || shapesRead !== "ready" ? null : (
								<DiskField
									shapes={shapes}
									diskGb={shape.diskGb}
									kept={diskKept}
									inherited={ownShape}
									onDisk={(next) => {
										setShapeChosen(true);
										setVcpus(shape.vcpus);
										setMemoryMb(shape.memoryMb);
										setDiskGb(next);
									}}
								/>
							)}
							{choices === undefined ? null : (
								<PoolPicker
									pools={choices}
									value={sentPool === "" ? (choices.find((each) => each.default)?.id ?? "") : sentPool}
									onChange={(picked) => {
										const next = choices.find((each) => each.id === picked)?.default === true ? "" : picked;
										setPool(next);
									}}
									{...(poolError === undefined ? {} : { error: poolError })}
								/>
							)}
							{pooledHosts.length === 0 ? null : (
								<SelectField
									label="Host"
									value={host}
									onChange={(event) => {
										const picked = event.currentTarget.value;
										setHost(picked);
										// What that host offers, or every host's again: the sliders start over from its defaults.
										setShapeChosen(false);
										readShapesNow(picked, sentPool);
									}}
									options={hostOptions(pooledHosts, kind, host)}
									hint="It stays on the host it starts on."
									{...(hostError === undefined ? {} : { error: hostError })}
								/>
							)}
						</div>
					</Disclosure>
					{/* What is set in it, whole, while it's folded. */}
					{moreOpen ? null : (
						<p className="kt-options-set m-0 pl-4 text-sm text-muted">
							{optionsSet.charAt(0).toUpperCase() + optionsSet.slice(1)}
						</p>
					)}
				</div>
				{poolsRead.status === "failed" ? (
					<Notice
						level="warning"
						action={
							<Button size="sm" onClick={readPools}>
								Try again
							</Button>
						}
					>
						Kantel couldn't read the pools, so the sandbox goes in the default pool.
					</Notice>
				) : null}
			</div>
		</Dialog>
	);
}
