/**
 * A sandbox as the API answers it: its record, with what its host, its usage and image patching say of it now. It needs
 * those parts and the deployment's rates, and keeps nothing.
 */
import type { computeSchema } from "@kantel/api";
import type { Principal } from "./auth.ts";
import { copyGrant } from "./environments/environment-forms.ts";
import { environmentFields, environmentIdsOf } from "./environments/environment-resolution.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import { pooled } from "./hosts/pools.ts";
import { nextStepOf, withSources } from "./next-step.ts";
import type { ComputeStore, ListedSandbox, StoredHost } from "./store.ts";
import type { ImagePatching } from "./templates/image-patching.ts";
import { type RateTable, round, runningMs, type Usage } from "./usage/usage.ts";

type Sandbox = computeSchema.Sandbox;
type SandboxState = computeSchema.SandboxState;
type SandboxType = computeSchema.SandboxType;

/** When a running sandbox was last used, for its idle stop: its latest recorded use, else its start. */
function lastUse(sandbox: Pick<ListedSandbox, "lastActiveAt" | "startedAt">): number | undefined {
	return sandbox.lastActiveAt ?? sandbox.startedAt;
}

/**
 * A sandbox's capabilities with `javascript` and `python`, which a sandbox recorded before them lacks: a microVM has
 * both, and an isolate placed before its host said has neither (its next placement says).
 */
function withLanguages(
	type: SandboxType,
	capabilities: computeSchema.SandboxCapabilities,
): computeSchema.SandboxCapabilities {
	if (typeof capabilities.javascript === "boolean" && typeof capabilities.python === "boolean") return capabilities;
	const vm = type === "microvm";
	return { ...capabilities, javascript: capabilities.javascript ?? vm, python: capabilities.python ?? vm };
}

export interface SandboxViewsOptions {
	readonly store: Pick<ComputeStore, "snapshots">;
	readonly now: () => number;
	readonly rates: RateTable;
	readonly hosts: Pick<HostRegistry, "hostOfView" | "hostReachableOf">;
	readonly usage: Pick<
		Usage,
		"costOf" | "guestMemoryView" | "meanCpu" | "peakOf" | "peakView" | "rateOf" | "sparklines"
	>;
	readonly baseView: ImagePatching["baseView"];
}

export interface SandboxViews {
	publicState(sandbox: ListedSandbox): SandboxState;
	/** `hosts` and `reach`: what was read for the others of a list, shared by them. Those of a list are read `withSources`. */
	sandboxView(
		sandbox: ListedSandbox,
		principal: Principal,
		hosts?: Map<string, Promise<StoredHost | undefined>>,
		reach?: Map<string, Promise<boolean | undefined>>,
	): Promise<Sandbox>;
}

export function createSandboxViews(options: SandboxViewsOptions): SandboxViews {
	const { store, now, rates, baseView } = options;
	const { hostOfView, hostReachableOf } = options.hosts;
	const { costOf, guestMemoryView, meanCpu, peakOf, peakView, rateOf, sparklines } = options.usage;

	/** Its idle stop, and while it runs with one, its last use and when the stop comes if nothing uses it first. */
	function idleView(sandbox: ListedSandbox): Pick<Sandbox, "idleStopMinutes" | "lastActiveAt" | "idleStopsAt"> {
		const minutes = sandbox.idleStopMinutes ?? null;
		if (minutes === null || sandbox.state !== "running") return { idleStopMinutes: minutes };
		const last = lastUse(sandbox);
		return last === undefined
			? { idleStopMinutes: minutes }
			: { idleStopMinutes: minutes, lastActiveAt: last, idleStopsAt: last + minutes * 60_000 };
	}

	/**
	 * Whether a sandbox is moving as the API answers it: a move under way is `starting` here, as a boot is, and `running`
	 * while a running sandbox's first copy is made.
	 */
	const movingNow = (sandbox: ListedSandbox): boolean =>
		sandbox.moving !== undefined && (sandbox.state === "starting" || sandbox.state === "running");

	/** Its state as the API answers it: a move under way is answered `moving`. */
	function publicState(sandbox: ListedSandbox): SandboxState {
		return movingNow(sandbox) ? "moving" : sandbox.state;
	}

	/** A move under way, as the API answers it: its target only where the caller may know the host. */
	function moveView(sandbox: ListedSandbox, host: { readonly hostId?: string }): { readonly move?: Sandbox["move"] } {
		const moving = sandbox.moving;
		if (moving === undefined || !movingNow(sandbox)) return {};
		// Its new host only for a caller who may know its host.
		const to = moving.to !== undefined && host.hostId !== undefined ? moving.to : undefined;
		return {
			move: {
				phase: moving.phase,
				keepMemory: moving.keepMemory === true,
				...(moving.restartReason === undefined ? {} : { restartReason: moving.restartReason }),
				startedAt: moving.at,
				...(to === undefined ? {} : { hostId: to }),
			},
		};
	}

	async function sandboxView(
		sandbox: ListedSandbox,
		principal: Principal,
		hosts?: Map<string, Promise<StoredHost | undefined>>,
		reach?: Map<string, Promise<boolean | undefined>>,
	): Promise<Sandbox> {
		const [host, reachable, [told = sandbox]] = await Promise.all([
			hostOfView(sandbox, principal, hosts),
			hostReachableOf(sandbox, reach),
			withSources(store.snapshots, [sandbox]),
		]);
		const at = now();
		const seconds = runningMs(sandbox.runs, 0, at) / 1000;
		const rate = rateOf(sandbox);
		return {
			id: sandbox.id,
			accountId: sandbox.accountId,
			name: sandbox.name,
			subdomain: sandbox.subdomain,
			type: sandbox.type,
			size: sandbox.size,
			// What it asked for, so a sandbox of a shape no size names reads as that shape while it starts.
			shape: sandbox.shape === undefined ? undefined : { ...sandbox.shape },
			resources: sandbox.resources,
			image: sandbox.image,
			state: publicState(sandbox),
			...moveView(sandbox, host),
			health: sandbox.health,
			reason: sandbox.reason,
			nextStep: movingNow(sandbox) ? undefined : nextStepOf(told),
			placementReason: sandbox.placementReason,
			visibility: sandbox.visibility,
			capabilities: withLanguages(sandbox.type, sandbox.capabilities),
			labels: sandbox.labels,
			autoStopMinutes: sandbox.autoStopMinutes,
			stopsAt: sandbox.state === "running" ? sandbox.stopsAt : undefined,
			...idleView(sandbox),
			...(sandbox.autoUpgrade === true ? { autoUpgrade: true } : {}),
			...(sandbox.autoUpgradeFrom === undefined ? {} : { autoUpgradeFrom: sandbox.autoUpgradeFrom }),
			...(sandbox.onHostLost === "recreate" ? { onHostLost: "recreate" as const } : {}),
			...(sandbox.upgradedFrom === undefined ? {} : { upgradedFrom: { ...sandbox.upgradedFrom } }),
			...(sandbox.moved === undefined ? {} : { moved: { ...sandbox.moved } }),
			latestSnapshotId: sandbox.latestSnapshotId,
			latestSnapshotAt: sandbox.latestSnapshotId === undefined ? undefined : sandbox.latestSnapshotAt,
			source: sandbox.source,
			...environmentFields(environmentIdsOf(sandbox)),
			template: sandbox.template === undefined ? undefined : { ...sandbox.template },
			grants: (sandbox.grants ?? []).map(copyGrant),
			createdBy: sandbox.createdBy,
			createdAt: sandbox.createdAt,
			startedAt: sandbox.startedAt,
			stoppedAt: sandbox.stoppedAt,
			...(sandbox.mounts === undefined
				? {}
				: { mounts: sandbox.mounts.map((mount) => ({ ...mount, source: { ...mount.source } })) }),
			...(sandbox.stickyDisks === undefined ? {} : { stickyDisks: sandbox.stickyDisks.map((disk) => ({ ...disk })) }),
			cost: { currency: rates.currency, total: round(costOf(sandbox, 0, at)), ratePerHour: rate },
			usage: {
				runningSeconds: round(seconds),
				cpuSeconds: round(seconds * meanCpu(sandbox)),
				...sparklines(sandbox),
				...(sandbox.state === "running" ? guestMemoryView(sandbox.id) : {}),
				...peakView(peakOf(sandbox)),
			},
			...host,
			...pooled(sandbox.poolId),
			...reachable,
			base: baseView(sandbox.base),
			...(sandbox.startup === undefined ? {} : { startup: { ...sandbox.startup } }),
		};
	}

	return { publicState, sandboxView };
}
