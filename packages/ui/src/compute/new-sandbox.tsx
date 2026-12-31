// New sandbox (compute console): the dialog that makes one, from nothing, from a template or a saved snapshot, or like
// another sandbox. A name, a type and a size stand in front; the rest is folded, with what it's set to in a line. What
// it's set to is one value (new-sandbox-form.ts); this draws it against what the account's hosts, pools, templates,
// environments and snapshots offer, read when it first opens.

import { useEffect, useRef, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { Disclosure, SegmentedControl, SelectField, TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import { type Loaded, useLoad } from "../primitives/load.ts";
import { OrderedSelectField } from "../primitives/ordered-select.tsx";
import { SliderField } from "../primitives/slider.tsx";
import { Notice } from "../primitives/surface.tsx";
import {
	type ComputeAccount,
	type CreateSandboxInput,
	costText,
	customShapes,
	DEFAULT_SANDBOX_SHAPES,
	diskRangeFor,
	type Environment,
	fitMemory,
	type HostChoice,
	type HostingMode,
	MAX_SANDBOX_ENVIRONMENTS,
	memoryRangeFor,
	memoryText,
	microvmsAvailable,
	onGrid,
	type Pool,
	presetOf,
	type Sandbox,
	type SandboxKind,
	type SandboxShape,
	type SandboxShapes,
	type SavedSnapshot,
	shapeCentsPerHour,
	shapeCreatable,
	type Template,
	vcpuRangeFor,
} from "./compute-model.ts";
import {
	formAfterCreate,
	formFrom,
	hostOptions,
	hostProblem,
	hostsInPool,
	type NewSandboxForm,
	newSandboxInput,
	newSandboxType,
	optionsText,
	poolChoices,
	poolSent,
	requestedTemplate,
	sizeOf,
	type TemplatesRead,
	typedName,
	withStart,
	withTemplate,
} from "./new-sandbox-form.ts";
import { PoolPicker } from "./pool-picker.tsx";
import { AUTO_STOP_CHOICES, IDLE_STOP_CHOICES, IDLE_STOP_HINT, stopChoices } from "./sandbox-actions.tsx";
import { buildPollMs, resourcesText, TEMPLATE_POLL_MS, templatePickHint } from "./template-summary.ts";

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

const NONE: readonly never[] = [];

const readyOf = <T,>(read: Loaded<T>): T | undefined => (read.status === "ready" ? read.value : undefined);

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
	shapes?: ((hostId?: string, poolId?: string) => Promise<SandboxShapes>) | undefined;
	/** The hosts it may be put on (`SandboxesSource.hosts`); absent or none, no picker. */
	hosts?: (() => Promise<readonly HostChoice[]>) | undefined;
	/** The account's pools (`SandboxesSource.pools`); absent, or one, no picker. */
	pools?: (() => Promise<readonly Pool[]>) | undefined;
	/** The pool picked at first, by ID; absent, the default. */
	pool?: string | undefined;
	savedSnapshots?: (() => Promise<readonly SavedSnapshot[]>) | undefined;
	environments?: (() => Promise<readonly Environment[]>) | undefined;
	templates?: (() => Promise<readonly Template[]>) | undefined;
	template?: string | undefined;
	/** The saved snapshot picked at first, by ID, which sets the type to its own. */
	from?: string | undefined;
	/** A sandbox the new one starts set as: its type, size, template, environments, pool and stops, not its files. */
	like?: Sandbox | undefined;
	now: number;
	onClose: () => void;
	/**
	 * `refused`: call it with why when the create is refused. It answers whether the form is as it was asked for again, to
	 * open: not once the person has set it for, or made, another.
	 */
	onCreate: (input: CreateSandboxInput, refused: (why: string) => boolean) => void;
}) {
	// What it was opened with, which stays on offer: a time or a size none of the presets is.
	const [opened] = useState(() =>
		formFrom(like === undefined ? { template: initialTemplate, snapshot: initialFrom, pool: initialPool } : { like }),
	);
	const [form, setForm] = useState(opened);
	// The form as it is now, for a create's answer to find; none once this is another's.
	const latest = useRef<NewSandboxForm>(undefined);
	useEffect(() => {
		latest.current = form;
		return () => {
			latest.current = undefined;
		};
	}, [form]);
	const set = (change: Partial<NewSandboxForm>) => setForm((current) => ({ ...current, ...change }));
	const { name, template: templateId } = form;
	const [more, setMore] = useState(false);
	// Why the last create was refused.
	const [refusal, setRefusal] = useState<string>();
	// Everything it offers is read when it first opens. What can't be read leaves its field out, or says so where it
	// matters; a create waits for the sizes, so it never goes with the sample's figures.
	const [asked, setAsked] = useState(open);
	if (open && !asked) setAsked(true);
	const saved = useLoad(async () => savedSnapshots?.() ?? NONE, [], {
		skip: !asked,
		initial: savedSnapshots === undefined ? NONE : undefined,
	});
	const envsRead = readyOf(useLoad(async () => environments?.() ?? NONE, [], { skip: !asked }).state);
	const hostList = readyOf(useLoad(async () => loadHosts?.() ?? NONE, [], { skip: !asked }).state) ?? NONE;
	const poolsRead = useLoad(async () => loadPools?.() ?? NONE, [], { skip: !asked });
	const tplRead = useTemplatesRead(open, templates, TEMPLATE_POLL_MS);
	const choices = poolChoices(readyOf(poolsRead.state));
	const sentPool = poolSent(choices, form.pool);
	const pooledHosts = hostsInPool(hostList, sentPool);
	// A host picked in another pool isn't this one's: Kantel picks among this pool's again.
	const host = pooledHosts.some((each) => each.id === form.host) ? form.host : "";
	const shapesRead = useLoad(
		async () => loadShapes?.(host || undefined, sentPool || undefined) ?? DEFAULT_SANDBOX_SHAPES,
		[host, sentPool],
		{ skip: !asked, initial: loadShapes === undefined ? DEFAULT_SANDBOX_SHAPES : undefined },
	);
	const shapesReady = shapesRead.state.status === "ready";
	const shapes = readyOf(shapesRead.state) ?? DEFAULT_SANDBOX_SHAPES;
	// One since deleted isn't asked for again.
	const environmentIds =
		envsRead === undefined
			? form.environments
			: form.environments.filter((id) => envsRead.some((env) => env.id === id));
	const envs = envsRead ?? NONE;
	const valid = name === "" || /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(name);
	const noMicrovms = shapesReady && !microvmsAvailable(shapes);
	const savedList = readyOf(saved.state) ?? NONE;
	const wanted = savedList.find((entry) => entry.id === form.from);
	// Unless a type is chosen, it's the one of the snapshot it starts from.
	const type = newSandboxType(form.kind ?? wanted?.kind, !noMicrovms);
	const kind = type.kind;
	const fromOptions = savedList.filter((entry) => entry.kind === kind);
	const tpls = tplRead.status === "ready" ? tplRead.value : [];
	const requested = requestedTemplate(templateId, tplRead, type);
	const picked = requested.template;
	// The snapshot asked for says what may be made from it (its type, and whether it holds a machine), once it's read.
	const startUnread = form.from !== "" && picked === undefined && saved.state.status !== "ready";
	// One since deleted, or of the other type, is a clean start, and the options say so.
	const startFrom = picked === undefined ? fromOptions.find((entry) => entry.id === form.from) : undefined;
	const from = startFrom?.id ?? "";
	// But never quietly a clean isolate for a microVM's snapshot, where that type was picked for them.
	const fromProblem =
		picked === undefined && !type.chosen && wanted !== undefined && wanted.kind !== kind
			? "It's a microVM's, and no host here runs them. Pick a clean start."
			: undefined;
	// A saved snapshot that holds memory restores only into the machine it was saved from: no slider can change it.
	const keepsMachine = kind === "microvm" && startFrom?.memory === true;
	const { shape: sized, own: ownShape } = sizeOf(form, kind, shapes, picked);
	// A sandbox from a saved snapshot keeps the snapshot's disk, so none is asked for; a template's takes no saved one.
	const diskKept = startUnread || startFrom !== undefined;
	const { diskGb, ...withoutDisk } = sized;
	const shape: SandboxShape = diskKept ? withoutDisk : sized;
	const size = (next: SandboxShape) => set({ size: next, sizeChosen: true });
	// A microVM's shape is one the hosts can make: a preset, or one within both memory bounds, and any disk in range.
	const hostError = hostProblem(hostList, kind, host);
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
		fromProblem === undefined &&
		!startUnread &&
		shapesReady &&
		(ownShape || keepsMachine || shapeCreatable(shapes, kind, shape)) &&
		!requested.pending &&
		requested.problem === undefined;
	const submit = () => {
		if (!ready) return;
		const left = formAfterCreate(form, kind);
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
				autoStop: form.autoStop,
				idleStop: form.idleStop,
				host,
				pool: sentPool,
			}),
			(why) => {
				if (latest.current !== left) return false;
				setForm(form);
				setRefusal(why);
				return true;
			},
		);
		setRefusal(undefined);
		setForm(left);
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
			onChange={(event) => setForm(withTemplate(form, opened, event.currentTarget.value))}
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
		fromProblem !== undefined ||
		(!templateFirst && (requested.problem !== undefined || requested.pending));
	const optionsSet = optionsText({
		from: picked?.name ?? startFrom?.name,
		environments: environmentIds.map(
			(id) => [...envs, ...(like?.environments ?? [])].find((env) => env.id === id)?.name ?? id,
		),
		autoStop: form.autoStop,
		idleStop: form.idleStop,
		diskGb: kind === "microvm" && shapesReady && diskRangeFor(shapes) !== undefined ? shape.diskGb : undefined,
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
					onChange={(event) => set({ name: typedName(event.currentTarget.value) })}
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
						onChange={(next) => set({ kind: next })}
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
				{shapesRead.state.status === "loading" ? (
					<p className="m-0 text-sm text-muted" role="status">
						Reading what the hosts offer…
					</p>
				) : shapesRead.state.status === "error" ? (
					<Notice
						level="error"
						action={
							<Button size="sm" busy={shapesRead.pending} onClick={shapesRead.reload}>
								Try again
							</Button>
						}
					>
						Kantel couldn't read what the hosts offer, so a size can't be chosen yet.
					</Notice>
				) : startUnread ? (
					saved.state.status === "loading" ? (
						<p className="m-0 text-sm text-muted" role="status">
							Reading the snapshot…
						</p>
					) : (
						<Notice
							level="error"
							action={
								<Button size="sm" busy={saved.pending} onClick={saved.reload}>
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
						onVcpus={(next) =>
							// From what the sliders show: a picked template's own shape until one moves.
							size({ ...sized, vcpus: next, memoryMb: fitMemory(shapes, next, sized.memoryMb) })
						}
						onMemory={(next) => (kind === "isolate" ? set({ isolateMb: next }) : size({ ...sized, memoryMb: next }))}
						onPreset={size}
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
									value={startUnread || fromProblem !== undefined ? form.from : from}
									{...(fromProblem === undefined ? {} : { error: fromProblem })}
									onChange={(event) => setForm(withStart(form, event.currentTarget.value, kind))}
									options={[
										{ value: "", label: kind === "microvm" ? "A clean Ubuntu" : "A clean isolate" },
										// The one asked for stays picked until it's read, or refused, rather than becoming a clean start.
										...(startUnread || fromProblem !== undefined
											? [{ value: form.from, label: `Saved snapshot ${wanted?.name ?? form.from}` }]
											: []),
										...fromOptions.map((entry) => ({ value: entry.id, label: `Saved snapshot ${entry.name}` })),
									]}
								/>
							)}
							{templateFirst ? null : templateField}
							{envs.length === 0 ? null : (
								<OrderedSelectField
									label="Environments"
									value={environmentIds}
									onChange={(ids) => set({ environments: ids })}
									options={envs.map((env) => ({ value: env.id, label: env.name }))}
									placeholder="Pick an environment"
									max={MAX_SANDBOX_ENVIRONMENTS}
									hint={environmentIds.length > 1 ? "Where two set the same thing, the later one wins." : undefined}
								/>
							)}
							<SelectField
								label="Stop after"
								value={form.autoStop}
								onChange={(event) => set({ autoStop: event.currentTarget.value })}
								options={stopChoices(AUTO_STOP_CHOICES, opened.autoStop)}
							/>
							<SelectField
								label="Stop when unused for"
								value={form.idleStop}
								onChange={(event) => set({ idleStop: event.currentTarget.value })}
								options={stopChoices(IDLE_STOP_CHOICES, opened.idleStop)}
								hint={IDLE_STOP_HINT}
							/>
							{kind === "isolate" || !shapesReady ? null : (
								<DiskField
									shapes={shapes}
									diskGb={shape.diskGb}
									kept={diskKept}
									inherited={ownShape}
									onDisk={(diskGb) => size({ ...sized, diskGb })}
								/>
							)}
							{choices === undefined ? null : (
								<PoolPicker
									pools={choices}
									value={sentPool === "" ? (choices.find((each) => each.default)?.id ?? "") : sentPool}
									onChange={(picked) => {
										const next = choices.find((each) => each.id === picked)?.default === true ? "" : picked;
										set({ pool: next });
									}}
									hint="It stays in the pool it starts in."
									{...(poolError === undefined ? {} : { error: poolError })}
								/>
							)}
							{pooledHosts.length === 0 ? null : (
								<SelectField
									label="Host"
									value={host}
									onChange={(event) => set({ host: event.currentTarget.value })}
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
				{poolsRead.state.status === "error" ? (
					<Notice
						level="warning"
						action={
							<Button size="sm" busy={poolsRead.pending} onClick={poolsRead.reload}>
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
