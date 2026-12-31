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
	memo,
	type ReactNode,
	startTransition,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import { Button, buttonClass, buttonLabelClass, IconButton } from "../primitives/button.tsx";
import { keepingFocus } from "../primitives/focus.ts";
import { PlusIcon, StopIcon } from "../primitives/icons.tsx";
import { useLoad } from "../primitives/load.ts";
import { CloseIcon, TrashIcon } from "../primitives/lucide.tsx";
import { useShortcuts } from "../primitives/shortcuts.ts";
import { SideScroll } from "../primitives/side-scroll.tsx";
import { Skeleton } from "../primitives/spinner.tsx";
import { SplitButton } from "../primitives/split-button.tsx";
import { EmptyState, Notice } from "../primitives/surface.tsx";
import { Tooltip } from "../primitives/tooltip.tsx";
import { ActionNotice } from "./action-notice.tsx";
import {
	type ComputeAccount,
	type CreateSandboxInput,
	DEFAULT_SANDBOX_SHAPES,
	type Environment,
	type HostingMode,
	movingPollMs,
	type Sandbox,
	type SandboxesSource,
	type SandboxShapes,
	type SavedSnapshot,
	type SaveSnapshotOptions,
	sandboxActions,
	sandboxesPollMs,
	sandboxMoving,
	showsHostUnreachable,
	type Template,
} from "./compute-model.ts";
import { groupRows, keepSame, type RowGroup, ticksOf } from "./list-groups.ts";
import {
	isPlaceholder,
	keepSandboxes,
	ListKeeper,
	type LocalChange,
	lastSandboxes,
	localLeft,
	placeholderId,
	useFollowSandboxes,
	useReadOnTimer,
} from "./live-sandboxes.ts";
import { SandboxMetricsDialog } from "./metrics-dialog.tsx";
import { NewSandboxDialog } from "./new-sandbox.tsx";
import { computePage, messageOf, tableFrame } from "./parts.tsx";
import { unlessAskedSince } from "./run-requests.ts";
import { DeleteDialog, type SandboxNotice } from "./sandbox-actions.tsx";
import { column, head, type Widths } from "./sandbox-columns.ts";
import {
	creatorCount,
	creatorText,
	filtered,
	NO_FILTERS,
	type SandboxFilters,
	sandboxesShown,
} from "./sandbox-filters.ts";
import { SandboxPhoneRow } from "./sandbox-phone-row.tsx";
import { SandboxRow } from "./sandbox-row.tsx";
import type { RowCalls, SandboxRowView } from "./sandbox-row-actions.tsx";
import { failureOf } from "./sandbox-row-failure.tsx";
import {
	ChangeCounter,
	changeTaken,
	failuresText,
	keepShown,
	retryTargets,
	settledInTurns,
	stillToDo,
} from "./sandbox-selection.ts";
import { SandboxToolbar } from "./sandbox-toolbar.tsx";
import { TickBox } from "./tick-box.tsx";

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

	// Read again on a timer, the backstop to the live feed. Then forget what this page changed: the list has it now.
	useReadOnTimer(source, account.id, reload, {
		wait: sandboxes === undefined || pending ? undefined : sandboxesPollMs(sandboxes, pollMs, fixedNow !== undefined),
		read: listed,
		answered: [...local.values()].some(({ box }) => box !== null && sandboxMoving(box.state)),
	});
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
	const asked = useCallback((id: string) => changes.ask(id), [changes]);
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
		const pendingId = placeholderId();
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
	const asking = useRef(deleting);
	asking.current = deleting;
	// The sandboxes ticked, by ID. One a search, a filter or a delete hides is dropped, so it can't come back ticked.
	const [ticked, setTicked] = useState<ReadonlySet<string>>(() => new Set(initialTicked));
	const selectable = sandboxes.filter((box) => !isPlaceholder(box.id));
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
		const results = await inBulk("stop", stoppable, unlessAskedSince(stoppable, stop));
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
				<SandboxRow key={box.id} sandbox={box} creator={creatorOf?.(box)} ticked={ticked.has(box.id)} {...row} />
			))}
		</tbody>
	);
});

const PhoneRows = memo(function PhoneRows({ group, creatorOf, ticked, ...row }: RowsProps) {
	return (
		<ul className="m-0 flex list-none flex-col p-0" {...skipped(group, 17, 12)}>
			{group.rows.map((box) => (
				<SandboxPhoneRow key={box.id} sandbox={box} creator={creatorOf?.(box)} ticked={ticked.has(box.id)} {...row} />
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
