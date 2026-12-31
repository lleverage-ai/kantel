// New sandbox's form as one value, and what a create sends from it. `formFrom` makes it: from nothing, or set as a
// sandbox is ("New like this"), or from a template's or a saved snapshot's page. What it's set to is kept as it was asked
// for; what these hosts, pools and templates make of it is worked out as each is read, so a read never writes to it.
// The dialog is new-sandbox.tsx's.

import { minutesText } from "../primitives/format.ts";
import {
	type CreateSandboxInput,
	customShapes,
	fitDisk,
	fitMemory,
	type HostChoice,
	onGrid,
	type Pool,
	type Sandbox,
	type SandboxKind,
	type SandboxShape,
	type SandboxShapes,
	sandboxSpec,
	shapeOffered,
	type Template,
	unlikeTemplate,
	vcpuRangeFor,
} from "./compute-model.ts";

/** What New sandbox is set to. */
export interface NewSandboxForm {
	readonly name: string;
	/** The type chosen; undefined: the snapshot's it starts from, else a microVM where one can be made. */
	readonly kind: SandboxKind | undefined;
	/** A microVM's size; undefined: its template's own, or the hosts' default. */
	readonly size: SandboxShape | undefined;
	/** The size was set by hand, so it stands even where it's the template's own. */
	readonly sizeChosen: boolean;
	/** An isolate's memory, in MB; undefined: the hosts' default. */
	readonly isolateMb: number | undefined;
	/** The saved snapshot it starts from, by ID; empty: a clean start. */
	readonly from: string;
	/** The template it's made from, by ID; empty: none. */
	readonly template: string;
	/** By ID, in the order picked: the later one wins. */
	readonly environments: readonly string[];
	/** Minutes, or `never`. */
	readonly autoStop: string;
	readonly idleStop: string;
	/** The host it goes on, by ID; empty: Kantel picks. */
	readonly host: string;
	/** The pool it goes in, by ID; empty: the default. */
	readonly pool: string;
}

/** What New sandbox starts from: a sandbox to be like, or a template, a saved snapshot or a pool, by ID, or nothing. */
export type NewSandboxStart =
	| { readonly like: Sandbox }
	| {
			readonly like?: undefined;
			readonly template?: string | undefined;
			readonly snapshot?: string | undefined;
			readonly pool?: string | undefined;
	  };

/** The form as New sandbox opens it. One like a sandbox has all of its settings, and not its name, files or host. */
export function formFrom(start: NewSandboxStart): NewSandboxForm {
	const { like } = start;
	if (like === undefined)
		return {
			name: "",
			kind: undefined,
			size: undefined,
			sizeChosen: false,
			isolateMb: undefined,
			from: start.snapshot ?? "",
			template: start.template ?? "",
			environments: [],
			autoStop: "60",
			idleStop: "never",
			host: "",
			pool: start.pool ?? "",
		};
	const spec = sandboxSpec(like);
	const memoryMb = spec === undefined ? undefined : Math.round(spec.memoryGb * 1024);
	const microvm = like.kind === "microvm";
	return {
		name: "",
		kind: like.kind,
		size:
			!microvm || spec === undefined || memoryMb === undefined
				? undefined
				: {
						vcpus: spec.vcpus,
						memoryMb,
						...(like.resources === undefined ? {} : { diskGb: like.resources.diskGb }),
					},
		sizeChosen: false,
		isolateMb: microvm ? undefined : memoryMb,
		from: "",
		template: like.template?.id ?? "",
		environments: like.environments?.map((env) => env.id) ?? [],
		autoStop: autoStopOf(like),
		idleStop: String(like.idleStopMinutes ?? "never"),
		host: "",
		pool: like.poolId ?? "",
	};
}

/** A sandbox's auto-stop as the form has it. A gateway that doesn't say it still says when a running one stops. */
function autoStopOf({ autoStopMinutes, state, stopsAt }: Sandbox): string {
	if (autoStopMinutes !== undefined) return String(autoStopMinutes ?? "never");
	return state === "running" && stopsAt === undefined ? "never" : "60";
}

/** The form once its sandbox was asked for: ready for another of the same type (`kind`, the one made), size and stops. */
export const formAfterCreate = (form: NewSandboxForm, kind: SandboxKind): NewSandboxForm => ({
	...withStart(form, "", kind),
	name: "",
	template: "",
	environments: [],
	sizeChosen: false,
});

/** The form starting from another saved snapshot, or none: of the type it shows (`kind`), where the last one gave it. */
export const withStart = (form: NewSandboxForm, from: string, kind: SandboxKind): NewSandboxForm => ({
	...form,
	from,
	kind: form.from === "" ? form.kind : kind,
});

/** The form with another template picked: its own size, or with the one it opened with, or none, the size it opened with. */
export const withTemplate = (form: NewSandboxForm, opened: NewSandboxForm, template: string): NewSandboxForm => ({
	...form,
	template,
	size: template === "" || template === opened.template ? opened.size : undefined,
	sizeChosen: false,
});

/**
 * The size New sandbox makes and shows, as these hosts can make it: the one set, else the picked template's own
 * (`own`, which a create doesn't name), else the hosts' default.
 */
export function sizeOf(
	form: Pick<NewSandboxForm, "size" | "sizeChosen" | "isolateMb">,
	kind: SandboxKind,
	shapes: SandboxShapes,
	template?: Pick<Template, "spec">,
): { readonly shape: SandboxShape; readonly own: boolean } {
	if (kind === "isolate") {
		const range = shapes.isolate.memoryMb;
		return { shape: { vcpus: 0, memoryMb: onGrid(range, form.isolateMb ?? range.default) }, own: false };
	}
	const set = form.size === undefined ? undefined : shapeOffered(shapes, "microvm", form.size);
	if (
		template !== undefined &&
		(set === undefined || (!form.sizeChosen && !unlikeTemplate(shapes, set, template.spec)))
	) {
		// Its host gives the template's machine its disk: none is shown as chosen.
		return { shape: { vcpus: template.spec.vcpus, memoryMb: template.spec.memoryMb }, own: true };
	}
	const { vcpus, memoryMb, diskGb = fitDisk(shapes) } = set ?? defaultSize(shapes);
	return { shape: { vcpus, memoryMb, ...(diskGb === undefined ? {} : { diskGb }) }, own: false };
}

/** The size the hosts give by default, on the sliders' grid, or the preset for it where only presets are made. */
function defaultSize(shapes: SandboxShapes): SandboxShape {
	const { presets, vcpus, memoryMb } = shapes.microvm;
	if (customShapes(shapes)) {
		const cpus = vcpuRangeFor(shapes).default;
		return { vcpus: cpus, memoryMb: fitMemory(shapes, cpus, memoryMb.default) };
	}
	const preset =
		presets.find((each) => each.vcpus === vcpus.default && each.memoryMb === memoryMb.default) ?? presets[0];
	return { vcpus: preset?.vcpus ?? vcpus.default, memoryMb: preset?.memoryMb ?? memoryMb.default };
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
	const stops = [
		...(set.autoStop === "never" ? [] : [`after ${minutesText(Number(set.autoStop))}`]),
		...(set.idleStop === "never" ? [] : [`after ${minutesText(Number(set.idleStop))} unused`]),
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

/** What New sandbox asks for, with what its form is set to worked out against what was read. */
export interface NewSandboxAsk {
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
export function newSandboxInput(form: NewSandboxAsk): CreateSandboxInput {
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

/**
 * The pools New sandbox's picker offers, or undefined for no picker: only once they're read and there's more than one,
 * so an account with one pool (or pools not read yet, or not read at all) sees nothing new.
 */
export const poolChoices = (pools: readonly Pool[] | undefined): readonly Pool[] | undefined =>
	pools !== undefined && pools.length > 1 ? pools : undefined;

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

/** A name as it's typed: "My box" is "my-box", which Kantel takes, rather than an error to correct. */
export const typedName = (text: string): string => text.toLowerCase().replaceAll(" ", "-");
