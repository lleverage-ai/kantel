/**
 * Which host a create goes on, and what it is then admitted as and asked of that host, from the create and the hosts as
 * read for it. Nothing here reads, writes or asks a host: the rules are in one place for `placing.ts` to carry out, and
 * for `test/placing-choice.test.ts` to go through one by one.
 */
import { KantelError, type PlacementReason, placementError } from "@kantel/contracts";
import type { CreateSandboxInput } from "./placing.ts";
import { HOST_FEATURES, type HostTemplateBoot, needsEgressPolicy, type SandboxTier } from "./protocol.ts";
import { buildsTemplateImages, enforcesPolicy, runsTemplates, sane, supportsGitSigning } from "./reported-host.ts";
import {
	bootsFreshInstead,
	type Candidate,
	type Placement as HostPlacement,
	isRefusal,
	makesCustomShapes,
	place,
	type Shape,
} from "./scheduler.ts";
import type { HostRecord, PlacementRecord } from "./store.ts";

/** A shape as asked: whole vCPUs (0 for an isolate) and memory in MiB, at least 128, and a microVM's whole GiB of disk. */
export function shapeIn(shape: Shape, tier: SandboxTier): Shape {
	const { vcpus, memoryMiB, diskGiB } = shape;
	if (!Number.isInteger(vcpus) || !Number.isInteger(memoryMiB) || memoryMiB < 128) {
		throw new KantelError("invalid", "A shape is whole vCPUs and at least 128 MiB of memory");
	}
	if (tier === "microvm" ? vcpus < 1 : vcpus !== 0) {
		throw new KantelError("invalid", tier === "microvm" ? "A microVM has at least 1 vCPU" : "An isolate has no vCPUs");
	}
	if (diskGiB === undefined) return { vcpus, memoryMiB };
	if (tier !== "microvm") throw new KantelError("invalid", "An isolate has no disk of its own");
	if (!Number.isInteger(diskGiB) || diskGiB < 1) throw new KantelError("invalid", "A disk is whole GiB, at least 1");
	return { vcpus, memoryMiB, diskGiB };
}

/** What of a create says which hosts can take it. */
export type HostAsk = Pick<
	CreateSandboxInput,
	"tier" | "shape" | "hostIds" | "from" | "template" | "freshHosts" | "owner" | "egress" | "stickyDisks" | "gitSigning"
>;

/** A create's tier and shape, checked, and the hosts that can take it. */
export interface Takers {
	readonly tier: SandboxTier;
	readonly shape: Shape | undefined;
	readonly hosts: readonly HostRecord[];
	/** Those of them without its template's snapshot, by ID, which may boot it fresh instead. */
	readonly fresh: ReadonlySet<string>;
}

const wantsDisks = ({ stickyDisks }: Pick<CreateSandboxInput, "stickyDisks">): boolean =>
	(stickyDisks?.length ?? 0) > 0;

/** Those of `hosts` that are `able`: refused where there were some and none is. */
function able(
	hosts: readonly HostRecord[],
	isAble: (host: HostRecord) => boolean,
	reason: PlacementReason,
	why: string,
): readonly HostRecord[] {
	const left = hosts.filter(isAble);
	if (left.length === 0 && hosts.length > 0) {
		throw placementError("not_supported", reason, `No host that could take it ${why}; upgrade kantel-host`);
	}
	return left;
}

/**
 * The hosts that can take a create, of `listed`: those it may use (`hostIds`, `freshHosts`) that run what it needs
 * (templates, egress policy, sticky disks, Git signing). Refused where it isn't a create any host could take, or where
 * none of those it may use runs something it needs.
 */
export function takersOf(input: HostAsk, listed: readonly HostRecord[]): Takers {
	const { tier, template } = input;
	if (tier !== "microvm" && tier !== "isolate") throw new KantelError("invalid", "tier is microvm or isolate");
	const shape = input.shape === undefined ? undefined : shapeIn(input.shape, tier);
	const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
	// A sandbox's snapshot is on the hosts named: the one it was taken on and those with a copy, or one about to fetch it.
	if (input.from !== undefined && (only === undefined || only.size === 0)) {
		throw new KantelError("invalid", "A sandbox made from a snapshot goes on a host that holds it");
	}
	// The hosts without the template snapshot that may boot it fresh instead.
	const fresh = new Set(
		template?.snapshot === undefined || only === undefined
			? []
			: (input.freshHosts ?? []).filter((hostId) => !only.has(hostId)),
	);
	if (template !== undefined && tier !== "microvm") {
		throw new KantelError("invalid", "A sandbox made from a template is a microVM");
	}
	// A template snapshot is on the hosts named: the one that built it and those with a copy, any of which restores it.
	if (template?.snapshot !== undefined && (only === undefined || only.size === 0)) {
		throw new KantelError("invalid", "A sandbox made from a template snapshot goes on a host that holds it");
	}
	let hosts: readonly HostRecord[] = listed
		.map(sane)
		.filter((host) => only === undefined || only.has(host.id) || fresh.has(host.id))
		// An account's own host takes only that account's sandboxes, whatever the caller named.
		.filter((host) => host.accountId === undefined || host.accountId === input.owner);
	// A template goes only to a host that runs templates; a custom image's only to one that builds them.
	if (template !== undefined) {
		const runs = template.image === undefined ? runsTemplates : buildsTemplateImages;
		hosts = able(hosts, runs, "no_host_for_template", "runs templates");
	}
	// Grants and protected variables go only where they are enforced.
	if (needsEgressPolicy(input.egress)) {
		const why = "enforces egress grants or protected variables";
		hosts = able(hosts, enforcesPolicy, "no_host_enforces_egress", why);
	}
	// Sticky disks go only where they can be attached.
	if (wantsDisks(input)) {
		if (tier !== "microvm") throw new KantelError("invalid", "Sticky disks are a microVM's");
		const attaches = (host: HostRecord) => host.facts?.features?.includes(HOST_FEATURES.stickyDisks) === true;
		hosts = able(hosts, attaches, "no_host_for_type", "runs sticky disks");
	}
	// Host-side Git signing goes only to microVM hosts that support it.
	if (input.gitSigning !== undefined && tier === "microvm") {
		hosts = able(hosts, supportsGitSigning, "no_host_for_type", "supports host-side Git signing");
	}
	return { tier, shape, hosts, fresh };
}

/** Where a create goes. */
export interface Chosen {
	readonly chosen: HostPlacement;
	/** Its template as the host chosen boots it: without its snapshot where an emptier host boots it fresh. */
	readonly template: HostTemplateBoot | undefined;
}

/**
 * The host placement prefers (`place`), of the `candidates` that can take a create (`takersOf`): one with its template's
 * snapshot, unless that host would be much fuller than the emptiest without it, which boots the template fresh instead
 * (`bootsFreshInstead`). Refused `exhausted` (a refusal's reason) when none has room, or of the hosts named, none is up:
 * with no room on any host with the template's snapshot, the caller boots it fresh elsewhere.
 */
export function chosenHost(
	input: Pick<
		CreateSandboxInput,
		"size" | "owner" | "labels" | "stickyDisks" | "from" | "template" | "templateSnapshots"
	>,
	{ tier, shape, fresh }: Pick<Takers, "tier" | "shape" | "fresh">,
	candidates: readonly Candidate[],
): Chosen {
	const { template } = input;
	const request = {
		tier,
		...(input.size === undefined ? {} : { size: input.size }),
		...(shape === undefined ? {} : { shape }),
		...(input.owner === undefined ? {} : { owner: input.owner }),
		...(input.labels === undefined ? {} : { labels: input.labels }),
		// A host holding each disk's head (the version asked for) is preferred.
		...(wantsDisks(input) ? { stickyDisks: input.stickyDisks } : {}),
	};
	const chosen = place(
		request,
		candidates.filter(({ host }) => !fresh.has(host.id)),
	);
	if (isRefusal(chosen)) {
		// From a snapshot it goes only on the hosts that hold it: those not being up is the reason, not a lack of hosts.
		const pinned = input.from !== undefined || template?.snapshot !== undefined;
		const reason = pinned && chosen.code === "no_host" ? "host_unavailable" : chosen.code;
		throw placementError("exhausted", reason, chosen.reason);
	}
	if (template === undefined) return { chosen, template };
	if (fresh.size > 0) {
		const instead = place(
			request,
			candidates.filter(({ host }) => fresh.has(host.id)),
		);
		if (!isRefusal(instead) && bootsFreshInstead(chosen, instead)) {
			const { snapshot: _restore, ...boot } = template;
			return { chosen: instead, template: boot };
		}
	}
	const snapshot = input.templateSnapshots?.[chosen.host.id];
	return { chosen, template: snapshot === undefined ? template : { ...template, snapshot } };
}

/** What a create is admitted as on the host chosen for it. `owed`: a lost host's copy it takes over (`lostCopyOf`). */
export function admissionOf(
	input: Pick<CreateSandboxInput, "tier" | "owner" | "attempt" | "template" | "templateSnapshotImages">,
	{ chosen, template }: Chosen,
	{
		owed,
		...named
	}: { readonly sandboxId: string; readonly admission: string; readonly owed: PlacementRecord["cleanup"] },
	now: number,
): PlacementRecord {
	const { host, size } = chosen;
	const restores = template?.snapshot;
	const image = restores === undefined ? undefined : input.templateSnapshotImages?.[host.id];
	return {
		...named,
		hostId: host.id,
		tier: input.tier,
		size: size.name,
		...(input.owner === undefined ? {} : { owner: input.owner }),
		vcpus: size.vcpus,
		memoryMiB: size.memoryMiB,
		diskGiB: size.diskGiB,
		state: "starting",
		createdAt: now,
		updatedAt: now,
		...(input.attempt === undefined ? {} : { attempt: input.attempt }),
		...(restores === undefined ? {} : { templateSnapshotId: restores }),
		...(image === undefined ? {} : { templateImage: image }),
		...(input.template?.snapshot !== undefined && restores === undefined ? { templateBootedFresh: true as const } : {}),
		...(owed === undefined ? {} : { cleanup: owed }),
	};
}

/** What the host chosen for a create is sent of it, but its mounts (`mountsParam`). */
export function createParams(
	input: CreateSandboxInput,
	{ sandboxId, admission }: Pick<PlacementRecord, "sandboxId" | "admission">,
	{ tier, shape, chosen, template }: Pick<Takers, "tier" | "shape"> & Chosen,
): object {
	const { host, size, custom } = chosen;
	return {
		sandboxId,
		admission,
		tier,
		// A custom shape goes as its numbers (the host names it); a named size by its name.
		size: tier === "isolate" || custom ? "" : size.name,
		...(custom ? { vcpus: size.vcpus, memoryMiB: size.memoryMiB, diskGiB: size.diskGiB } : {}),
		// What an isolate asked for, recorded by a host that knows of it.
		...(tier === "isolate" && shape !== undefined && makesCustomShapes(host) ? { memoryMiB: shape.memoryMiB } : {}),
		...(input.from === undefined ? {} : { from: input.from }),
		// Its template boots as the size or custom shape placed, restoring its snapshot only if built as that.
		...(template === undefined ? {} : { template }),
		...(input.owner === undefined ? {} : { owner: input.owner }),
		...(input.env === undefined ? {} : { env: input.env }),
		...(input.sshAuthorizedKeys === undefined ? {} : { sshAuthorizedKeys: input.sshAuthorizedKeys }),
		...(input.egress === undefined ? {} : { egress: input.egress }),
		...(input.revision === undefined ? {} : { revision: input.revision }),
		...(input.gitSigning === undefined || tier !== "microvm" ? {} : { gitSigning: input.gitSigning }),
		...(input.signingVersion === undefined || tier !== "microvm" ? {} : { signingVersion: input.signingVersion }),
		...(wantsDisks(input) ? { stickyDisks: input.stickyDisks } : {}),
	};
}
