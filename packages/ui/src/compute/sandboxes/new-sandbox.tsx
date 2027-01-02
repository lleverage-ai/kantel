// New sandbox (compute console): the dialog that makes one, from nothing, from a template or a saved snapshot, or like
// another sandbox. A name, a type and a size stand in front; the rest is folded, with what it's set to in a line. What
// it's set to is one value (new-sandbox-form.ts); what that shows and sends, against what the account's hosts, pools,
// templates, environments and snapshots offer, is new-sandbox-view.ts's. This reads those when it first opens, and draws.

import { memo, useEffect, useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { Disclosure, SegmentedControl, SelectField, TextField } from "../../primitives/controls.tsx";
import { Dialog } from "../../primitives/dialog.tsx";
import { type Loaded, useLoad } from "../../primitives/load.ts";
import { OrderedSelectField } from "../../primitives/ordered-select.tsx";
import { useOnScreenTimer } from "../../primitives/page-shown.ts";
import { doublings, SliderField } from "../../primitives/slider.tsx";
import { Notice } from "../../primitives/surface.tsx";
import {
	type ComputeAccount,
	type CreateSandboxInput,
	costText,
	customShapes,
	DEFAULT_SANDBOX_SHAPES,
	diskRangeFor,
	type Environment,
	type HostChoice,
	type HostingMode,
	MAX_SANDBOX_ENVIRONMENTS,
	memoryRangeFor,
	memoryText,
	onGrid,
	type Pool,
	presetOf,
	type Sandbox,
	type SandboxKind,
	type SandboxShape,
	type SandboxShapes,
	type SavedSnapshot,
	shapeCentsPerHour,
	type Template,
	vcpuRangeFor,
} from "../compute-model.ts";
import { PoolPicker } from "../hosts/pool-picker.tsx";
import { buildPollMs, TEMPLATE_POLL_MS } from "../templates/template-summary.ts";
import {
	formAfterCreate,
	formFrom,
	type NewSandboxForm,
	type TemplatesRead,
	withStart,
	withTemplate,
} from "./new-sandbox-form.ts";
import { newSandboxView, placeOf, withSize } from "./new-sandbox-view.ts";
import { AUTO_STOP_CHOICES, IDLE_STOP_CHOICES, IDLE_STOP_HINT, stopChoices } from "./sandbox-stops.tsx";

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
				marks={doublings(memory.min, memory.max)}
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
	useOnScreenTimer(() => setGeneration((value) => value + 1), wait, read);
	return read;
}

export const NewSandboxDialog = memo(function NewSandboxDialog({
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
	const envs = readyOf(useLoad(async () => environments?.() ?? NONE, [], { skip: !asked }).state);
	const hosts = readyOf(useLoad(async () => loadHosts?.() ?? NONE, [], { skip: !asked }).state);
	const poolsRead = useLoad(async () => loadPools?.() ?? NONE, [], { skip: !asked });
	const pools = readyOf(poolsRead.state);
	const tplRead = useTemplatesRead(open, templates, TEMPLATE_POLL_MS);
	const place = placeOf(form, { hosts, pools });
	const shapesRead = useLoad(
		async () => loadShapes?.(place.host || undefined, place.pool || undefined) ?? DEFAULT_SANDBOX_SHAPES,
		[place.host, place.pool],
		{ skip: !asked, initial: loadShapes === undefined ? DEFAULT_SANDBOX_SHAPES : undefined },
	);
	// Keep the component mounted while closed (so an in-flight create's refusal can still reopen it with its form),
	// but skip building `newSandboxView` and the dialog tree until it is open.
	if (!open) return null;
	// A template the page asked for is what this is about, so it is in front; one picked here is an option.
	const templateFirst = initialTemplate !== undefined && like === undefined;
	const view = newSandboxView(form, {
		accountId: account.id,
		shapes: readyOf(shapesRead.state),
		saved: readyOf(saved.state),
		environments: envs,
		templates: tplRead,
		hosts,
		pools,
		like,
		templateFirst,
		now,
	});
	const { kind, shapes, sized, input } = view;
	const resize = (change: Partial<SandboxShape>) => setForm((current) => withSize(current, view, change));
	const submit = () => {
		if (input === undefined) return;
		const left = formAfterCreate(form, kind);
		onCreate(input, (why) => {
			if (latest.current !== left) return false;
			setForm(form);
			setRefusal(why);
			return true;
		});
		setRefusal(undefined);
		setForm(left);
	};
	const close = () => {
		setRefusal(undefined);
		onClose();
	};
	const templateField =
		view.template === undefined ? null : (
			<SelectField
				label="Template"
				value={form.template}
				onChange={(event) => setForm(withTemplate(form, opened, event.currentTarget.value))}
				hint={view.template.hint}
				error={view.template.problem}
				options={view.template.options}
			/>
		);
	const optionsOpen = more || view.optionsStop;
	return (
		<Dialog
			open={open}
			title={like === undefined ? "New sandbox" : `New sandbox like ${like.name}`}
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={view.templatePending} disabled={input === undefined}>
						Create
					</Button>
				</>
			}
		>
			<div className="flex flex-col gap-4 pt-1">
				{refusal === undefined ? null : <Notice level="error">{refusal}</Notice>}
				<TextField
					label="Name"
					value={form.name}
					onChange={(event) => set({ name: event.currentTarget.value })}
					placeholder="Optional"
					error={view.nameProblem}
				/>
				<div className="flex flex-col gap-1.5">
					<span className="text-sm text-muted">Type</span>
					<SegmentedControl
						label="Type"
						options={[
							{ value: "microvm", label: "MicroVM", disabled: view.noMicrovms },
							{ value: "isolate", label: "Isolate" },
						]}
						value={kind}
						onChange={(next) => set({ kind: next })}
					/>
					<span className="text-sm text-muted">{view.typeHint}</span>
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
				) : view.startUnread ? (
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
				) : view.machineOf !== undefined ? (
					<p className="m-0 text-sm text-muted">
						This snapshot holds its sandbox's memory, so the new sandbox is the machine it was saved from
						{view.machineOf.machine === undefined
							? "."
							: `: ${view.machineOf.machine.vcpus} vCPU, ${memoryText(view.machineOf.machine.memoryMb)} memory.`}
					</p>
				) : (
					<ShapeFields
						kind={kind}
						shapes={shapes}
						hosting={hosting}
						shape={sized}
						onVcpus={(vcpus) => resize({ vcpus })}
						onMemory={(memoryMb) => resize({ memoryMb })}
						onPreset={resize}
					/>
				)}
				<div className="flex min-w-0 flex-col border-t border-border pt-3">
					<Disclosure
						open={optionsOpen}
						onOpenChange={setMore}
						summary={<span className="font-medium text-fg">Options</span>}
					>
						<div className="flex flex-col gap-4 pt-2 pb-1">
							{savedSnapshots === undefined || view.start === undefined ? null : (
								<SelectField
									label="Start from"
									value={view.start.value}
									error={view.start.problem}
									onChange={(event) => setForm(withStart(form, event.currentTarget.value, kind))}
									options={view.start.options}
								/>
							)}
							{templateFirst ? null : templateField}
							{envs === undefined || envs.length === 0 ? null : (
								<OrderedSelectField
									label="Environments"
									value={view.environments}
									onChange={(ids) => set({ environments: ids })}
									options={envs.map((env) => ({ value: env.id, label: env.name }))}
									placeholder="Pick an environment"
									max={MAX_SANDBOX_ENVIRONMENTS}
									hint={view.environments.length > 1 ? "Where two set the same thing, the later one wins." : undefined}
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
							{kind === "isolate" || shapesRead.state.status !== "ready" ? null : (
								<DiskField
									shapes={shapes}
									diskGb={sized.diskGb}
									kept={view.diskKept}
									inherited={view.ownShape}
									onDisk={(diskGb) => resize({ diskGb })}
								/>
							)}
							{view.pool === undefined ? null : (
								<PoolPicker
									pools={view.pool.pools}
									value={view.pool.value}
									onChange={(pool) => set({ pool })}
									hint="It stays in the pool it starts in."
									error={view.pool.problem}
								/>
							)}
							{view.host === undefined ? null : (
								<SelectField
									label="Host"
									value={view.host.value}
									onChange={(event) => set({ host: event.currentTarget.value })}
									options={view.host.options}
									hint="It stays on the host it starts on."
									error={view.host.problem}
								/>
							)}
						</div>
					</Disclosure>
					{/* What is set in it, whole, while it's folded. */}
					{optionsOpen ? null : <p className="kt-options-set m-0 pl-5 text-sm text-muted">{view.optionsText}</p>}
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
});
