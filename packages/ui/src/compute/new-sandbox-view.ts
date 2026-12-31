// New sandbox's rules: what its form shows, refuses and sends, from what it's set to (new-sandbox-form.ts) and what the
// account's hosts, pools, templates, environments and snapshots offer. The dialog, new-sandbox.tsx, draws it.

import {
	DEFAULT_SANDBOX_SHAPES,
	diskRangeFor,
	type Environment,
	fitMemory,
	type HostChoice,
	microvmsAvailable,
	type Pool,
	type Sandbox,
	type SandboxShape,
	type SandboxShapes,
	type SavedSnapshot,
	shapeCreatable,
} from "./compute-model.ts";
import {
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
} from "./new-sandbox-form.ts";
import { resourcesText, templatePickHint } from "./template-summary.ts";

/** What New sandbox knows of the account so far. Undefined: not read yet, or it couldn't be. */
export interface NewSandboxKnown {
	readonly accountId: string;
	/** What the hosts offer where it goes (`placeOf`). */
	readonly shapes: SandboxShapes | undefined;
	readonly saved: readonly SavedSnapshot[] | undefined;
	readonly environments: readonly Environment[] | undefined;
	readonly templates: TemplatesRead;
	readonly hosts: readonly HostChoice[] | undefined;
	readonly pools: readonly Pool[] | undefined;
	/** The sandbox it was set like, which names its environments until the account's are read. */
	readonly like?: Pick<Sandbox, "environments"> | undefined;
	/** It was opened from a template's page, so the template is in front rather than among the options. */
	readonly templateFirst: boolean;
	readonly now: number;
}

/** Where the sandbox goes: the pool and the host to ask for, empty for Kantel's pick, and what each picker offers. */
export function placeOf(
	form: Pick<NewSandboxForm, "host" | "pool">,
	{ hosts = [], pools }: Pick<NewSandboxKnown, "hosts" | "pools">,
) {
	const poolsOffered = poolChoices(pools);
	const pool = poolSent(poolsOffered, form.pool);
	const hostsOffered = hostsInPool(hosts, pool);
	// A host picked in another pool isn't this one's: Kantel picks among this pool's again.
	const host = hostsOffered.some((each) => each.id === form.host) ? form.host : "";
	return { pool, host, poolsOffered, hostsOffered };
}

/** What New sandbox shows for `form`, and `input`, what it sends: undefined while it can't be made. */
export function newSandboxView(form: NewSandboxForm, known: NewSandboxKnown) {
	const shapes = known.shapes ?? DEFAULT_SANDBOX_SHAPES;
	const saved = known.saved ?? [];
	const { pool, host, poolsOffered, hostsOffered } = placeOf(form, known);
	const pickedPool = poolsOffered?.find((each) => each.id === pool);
	const noMicrovms = known.shapes !== undefined && !microvmsAvailable(shapes);
	const wanted = saved.find((entry) => entry.id === form.from);
	// Unless a type is chosen, it's the one of the snapshot it starts from.
	const type = newSandboxType(form.kind ?? wanted?.kind, !noMicrovms);
	const { kind } = type;
	const {
		template,
		pending: templatePending,
		problem: templateProblem,
	} = requestedTemplate(form.template, known.templates, type);
	// The snapshot asked for says what may be made from it (its type, and whether it holds a machine), once it's read.
	const startUnread = form.from !== "" && template === undefined && known.saved === undefined;
	const starts = saved.filter((entry) => entry.kind === kind);
	// One since deleted, or of the other type, is a clean start, and the options say so.
	const start = template === undefined ? starts.find((entry) => entry.id === form.from) : undefined;
	const from = start?.id ?? "";
	// But never quietly a clean isolate for a microVM's snapshot, where that type was picked for them.
	const startProblem =
		template === undefined && !type.chosen && wanted !== undefined && wanted.kind !== kind
			? "It's a microVM's, and no host here runs them. Pick a clean start."
			: undefined;
	// A saved snapshot that holds memory restores only into the machine it was saved from: no slider can change it.
	const keepsMachine = kind === "microvm" && start?.memory === true;
	const { shape: sized, own: ownShape } = sizeOf(form, kind, shapes, template);
	// A sandbox from a saved snapshot keeps the snapshot's disk, so none is asked for; a template's takes no saved one.
	const diskKept = startUnread || start !== undefined;
	const { diskGb, ...withoutDisk } = sized;
	const shape: SandboxShape = diskKept ? withoutDisk : sized;
	// One since deleted isn't asked for again.
	const environments =
		known.environments === undefined
			? form.environments
			: form.environments.filter((id) => known.environments?.some((env) => env.id === id));
	const nameProblem =
		form.name === "" || /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(form.name)
			? undefined
			: "Use lowercase letters, digits and dashes, up to 40.";
	const hostRefusal = hostProblem(known.hosts ?? [], kind, host);
	// A pool with no hosts can't take a sandbox: said here rather than refused once Create is pressed.
	const poolProblem =
		pickedPool !== undefined && pickedPool.hosts === 0
			? `No host is in ${pickedPool.name} yet. Add one to it under Hosts, or pick another pool.`
			: undefined;
	const ready =
		nameProblem === undefined &&
		hostRefusal === undefined &&
		poolProblem === undefined &&
		startProblem === undefined &&
		!startUnread &&
		known.shapes !== undefined &&
		// A microVM's shape is one the hosts can make: a preset, or one within both memory bounds, and any disk in range.
		(ownShape || keepsMachine || shapeCreatable(shapes, kind, shape)) &&
		!templatePending &&
		templateProblem === undefined;
	const templates = known.templates.status === "ready" ? known.templates.value : [];
	const named = [...(known.environments ?? []), ...(known.like?.environments ?? [])];
	const options = optionsText({
		from: template?.name ?? start?.name,
		environments: environments.map((id) => named.find((env) => env.id === id)?.name ?? id),
		autoStop: form.autoStop,
		idleStop: form.idleStop,
		diskGb:
			kind === "microvm" && known.shapes !== undefined && diskRangeFor(shapes) !== undefined ? shape.diskGb : undefined,
		pool: pickedPool?.name,
		host: hostsOffered.find((each) => each.id === host)?.name,
	});
	return {
		nameProblem,
		kind,
		noMicrovms,
		typeHint: noMicrovms
			? pickedPool === undefined
				? "None of this organisation's hosts run microVMs, so only isolates can be made here."
				: poolProblem === undefined
					? `None of the hosts in ${pickedPool.name} run microVMs, so only isolates can be made in it.`
					: `No host is in ${pickedPool.name} yet, so nothing can be made in it.`
			: kind === "microvm"
				? "A whole machine, with root and Docker. Up in about a second."
				: "Node and Python only, no Docker or packages. Up in milliseconds.",
		shapes,
		/** The size the sliders show. */
		sized,
		/** It's the template's own size, which a create doesn't name. */
		ownShape,
		/** It starts from a snapshot, whose disk it keeps. */
		diskKept,
		/** The snapshot whose machine it is, so no size is chosen. */
		machineOf: keepsMachine ? start : undefined,
		startUnread,
		/** The Start from picker; undefined where a template says what it starts from. */
		start:
			template !== undefined
				? undefined
				: {
						value: startUnread || startProblem !== undefined ? form.from : from,
						problem: startProblem,
						options: [
							{ value: "", label: kind === "microvm" ? "A clean Ubuntu" : "A clean isolate" },
							// The one asked for stays picked until it's read, or refused, rather than becoming a clean start.
							...(startUnread || startProblem !== undefined
								? [{ value: form.from, label: `Saved snapshot ${wanted?.name ?? form.from}` }]
								: []),
							...starts.map((entry) => ({ value: entry.id, label: `Saved snapshot ${entry.name}` })),
						],
					},
		templatePending,
		/**
		 * The Template picker, where there is one. A requested template stays in view when an isolate was picked for the
		 * user, refused until they choose.
		 */
		template: (kind === "microvm" ? templates.length > 0 || form.template !== "" : form.template !== "" && !type.chosen)
			? {
					problem: templateProblem,
					hint:
						template !== undefined
							? templatePickHint(template, known.now, shape)
							: templatePending
								? "Reading the templates."
								: undefined,
					options: [
						{ value: "", label: "None: Kantel's base image" },
						// The one asked for, until the list has it: it stays picked rather than becoming None.
						...(form.template === "" || templates.some((entry) => entry.id === form.template)
							? []
							: [{ value: form.template, label: form.template }]),
						...templates.map((entry) => ({
							value: entry.id,
							label: `${entry.name} (v${entry.version}, ${resourcesText(entry.spec)})`,
						})),
					],
				}
			: undefined,
		environments,
		/** The Pool picker, where the account has more than one. */
		pool:
			poolsOffered === undefined
				? undefined
				: {
						value: pool === "" ? (poolsOffered.find((each) => each.default)?.id ?? "") : pool,
						problem: poolProblem,
						pools: poolsOffered,
					},
		/** The Host picker, where there are hosts to pick. */
		host:
			hostsOffered.length === 0
				? undefined
				: { value: host, problem: hostRefusal, options: hostOptions(hostsOffered, kind, host) },
		/** What the options are set to, in a sentence, while they're folded. */
		optionsText: options.charAt(0).toUpperCase() + options.slice(1),
		/** Something among the options stops Create, so they're never folded over it. */
		optionsStop:
			poolProblem !== undefined ||
			hostRefusal !== undefined ||
			startProblem !== undefined ||
			(!known.templateFirst && (templateProblem !== undefined || templatePending)),
		input: ready
			? newSandboxInput({
					accountId: known.accountId,
					name: form.name,
					kind,
					shape,
					shapeChosen: !ownShape,
					from,
					fromMemory: keepsMachine,
					environments,
					template,
					autoStop: form.autoStop,
					idleStop: form.idleStop,
					host,
					pool,
				})
			: undefined,
	};
}

export type NewSandboxView = ReturnType<typeof newSandboxView>;

/**
 * The form with its size changed, from what the sliders show: a picked template's own until one moves. Memory follows
 * the vCPUs within what they may have, unless it's given too (a preset).
 */
export function withSize(
	form: NewSandboxForm,
	{ kind, shapes, sized }: Pick<NewSandboxView, "kind" | "shapes" | "sized">,
	change: Partial<SandboxShape>,
): NewSandboxForm {
	if (kind === "isolate") return { ...form, isolateMb: change.memoryMb };
	const fitted = change.vcpus === undefined ? {} : { memoryMb: fitMemory(shapes, change.vcpus, sized.memoryMb) };
	return { ...form, size: { ...sized, ...fitted, ...change }, sizeChosen: true };
}
