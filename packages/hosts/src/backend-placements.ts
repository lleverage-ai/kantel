/**
 * A host's answer about a sandbox as the placement the compute API records: what the sandbox can do, its resources, its
 * mounts and disks, and its health. It needs the hosts service, and keeps nothing.
 */
import type { BackendStickyDiskStatus, Placement } from "@kantel/compute";
import { isKantelError } from "@kantel/contracts";
import { isolateRuntime, parseMountStatuses, parseMountsAt, parseStartPhases } from "./facts.ts";
import { answerLost } from "./host-errors.ts";
import type { SandboxPlacement } from "./placing.ts";
import type { PortRouter } from "./ports.ts";
import {
	HOST_FEATURES,
	type HostGuest,
	type HostIsolateRuntime,
	type HostSandbox,
	type HostStickyDiskStatus,
	type SandboxTier,
} from "./protocol.ts";
import type { HostsService } from "./service.ts";

/**
 * What a sandbox can do. A microVM's guest report, where its host sent one, says what its image has: an image without
 * a desktop, a browser or Docker can't offer them, and `/dev/kvm` must open inside for nesting. With no report (a host
 * from before the guest agent said), a microVM is Kantel's own image, which has them all. The browser alone
 * (`browserSurface`) only where the report says so: images from before it show the browser on the desktop. A microVM
 * runs JavaScript and Python (Node and Python are in Kantel's image, and any image can install them); an isolate only
 * where its runtime says its shell has `node` and `python` (`HostIsolateRuntime`), none from a host from before.
 */
export function capabilitiesOf(
	tier: SandboxTier,
	nested: boolean,
	ports: boolean,
	guest?: HostGuest,
	isolate?: HostIsolateRuntime,
) {
	const vm = tier === "microvm";
	const report = vm ? guest : undefined;
	const runtime = vm ? undefined : isolateRuntime(isolate);
	return {
		exec: true,
		files: true,
		javascript: vm || runtime?.javascript === true,
		python: vm || runtime?.python === true,
		ssh: vm,
		desktop: vm && (report?.desktop.available ?? true),
		browser: vm && (report?.browser.available ?? true),
		browserSurface: vm && report?.browserSurface?.available === true,
		ports: vm && ports,
		docker: vm && (report?.docker.available ?? true),
		kvm: vm && nested && (report?.docker.kvm ?? true),
		pause: vm,
		...(report === undefined ? {} : { guest: report }),
	};
}

/** Whether a host's stamp (`HostSandbox.healthAt`, `bootedAt`) is one. */
const isStamp = (at: unknown): at is number => typeof at === "number" && Number.isSafeInteger(at) && at > 0;

/** A host's sticky disk statuses, those shaped as statuses. */
const stickyStatuses = (statuses: readonly HostStickyDiskStatus[]): BackendStickyDiskStatus[] =>
	statuses
		.filter((status) => typeof status.diskId === "string" && typeof status.path === "string")
		.map((status) => ({
			diskId: status.diskId,
			path: status.path,
			...(typeof status.version === "string" && status.version !== "" ? { version: status.version } : {}),
			state: status.state === "mounted" ? "mounted" : "failed",
			...(typeof status.reason === "string" ? { reason: status.reason } : {}),
		}));

/** A host the registry has none of says nothing of itself. */
const noHost = (error: unknown): undefined => {
	if (!isKantelError(error, "not_found")) throw error;
};

export interface BackendPlacementsOptions {
	readonly hosts: Pick<HostsService, "get" | "sandboxes"> & {
		readonly hub?: Pick<HostsService["hub"], "features">;
	};
	/** Serves exposed ports on the gateway's wildcard name; without it, microVMs expose none. */
	readonly ports?: PortRouter;
}

export interface BackendPlacements {
	/**
	 * The placement the compute API records, from what the registry answered with the sandbox (`known`). Where what it
	 * also reads can't be read, it rejects with `answerLost`'s, never answering a placement without it.
	 */
	placed(
		sandboxId: string,
		sandbox: HostSandbox,
		hostId: string,
		known?: Omit<SandboxPlacement, "sandbox" | "hostId">,
	): Promise<Placement>;
	/** The placement of a machine its host reports running, which no boot's answer published. */
	reportedRunning(
		sandboxId: string,
		sandbox: HostSandbox,
		placement: NonNullable<SandboxPlacement["placement"]>,
	): Promise<Placement>;
}

export function createBackendPlacements(options: BackendPlacementsOptions): BackendPlacements {
	const { hosts } = options;

	/**
	 * The placement the compute API records. What the registry answered with the sandbox (its placement as written, and
	 * whether the host nests virtualisation) is taken as it is, so neither is read back; what it didn't answer is read,
	 * both at once.
	 */
	async function placed(
		sandboxId: string,
		sandbox: HostSandbox,
		hostId: string,
		known: Omit<SandboxPlacement, "sandbox" | "hostId"> = {},
	): Promise<Placement> {
		const stamped = isStamp(sandbox.healthAt);
		const liveFeatures = hosts.hub?.features(hostId);
		// The host is read for its nested virtualisation, when not known, and for whether it stamps exits (from memory
		// when connected here, else from its stored record). Never published without either for a read that failed: a run
		// with no stamp can't tell a later boot's memory from its own.
		const readsHost =
			known.nestedVirtualisation === undefined ||
			(sandbox.state === "running" && stamped && liveFeatures === undefined);
		const [placement, host] = await Promise.all([
			known.placement ?? hosts.sandboxes.placement(sandboxId),
			readsHost ? hosts.get(hostId, { allocations: false }).catch(noHost) : undefined,
		]).catch((error: unknown) => {
			throw answerLost(error);
		});
		const nested = known.nestedVirtualisation ?? host?.nestedVirtualisation;
		const features = liveFeatures ?? host?.features;
		const tier = placement?.tier ?? (sandbox.tier as SandboxTier);
		const startup = parseStartPhases(sandbox.phases);
		return {
			hostId,
			...(placement === undefined || tier === "isolate"
				? {}
				: {
						resources: {
							vcpus: placement.vcpus,
							memoryMb: placement.memoryMiB,
							diskGb: placement.diskGiB,
						},
					}),
			capabilities: capabilitiesOf(tier, nested === true, options.ports !== undefined, sandbox.guest, sandbox.isolate),
			...(sandbox.base === undefined || sandbox.base === ""
				? {}
				: {
						base: sandbox.base,
						...(typeof sandbox.baseAt === "number" && sandbox.baseAt > 0 ? { baseAt: sandbox.baseAt } : {}),
					}),
			...(known.mounts === undefined ? {} : { mounts: known.mounts }),
			...(sandbox.stickyDisks === undefined ? {} : { stickyDisks: stickyStatuses(sandbox.stickyDisks) }),
			// A running machine's health stamp names it, from a host that stamps every exit too (`HOST_FEATURES.exitStamps`);
			// one that stamps only its health (`guestHealth`) doesn't stamp its exits, so its boots name no machine.
			...(sandbox.state === "running" && stamped && features?.includes(HOST_FEATURES.exitStamps) === true
				? { machineAt: sandbox.healthAt }
				: {}),
			...(isStamp(sandbox.bootedAt) ? { bootedAt: sandbox.bootedAt } : {}),
			...(known.mounts === undefined || parseMountsAt(sandbox.mountsAt) === undefined
				? {}
				: { mountsAt: parseMountsAt(sandbox.mountsAt) }),
			...(startup === undefined ? {} : { startup }),
			// The pool its host was in as it admitted it (a create's or fork's), which the sandbox is in.
			...(known.poolId === undefined ? {} : { poolId: known.poolId }),
		};
	}

	/**
	 * A machine its host reports running, which no boot's answer published (a create or start settled from what the host
	 * has): placed as a boot's answer is, with its mounts and its guest's health as the host has them. An unresponsive
	 * guest stays so, stamped, rather than taken for a fresh boot's.
	 */
	async function reportedRunning(
		sandboxId: string,
		sandbox: HostSandbox,
		placement: NonNullable<SandboxPlacement["placement"]>,
	): Promise<Placement> {
		const mounts = parseMountStatuses(sandbox.mounts);
		const healthAt = isStamp(sandbox.healthAt) ? sandbox.healthAt : undefined;
		const reason =
			typeof sandbox.healthReason === "string" && sandbox.healthReason !== ""
				? sandbox.healthReason.slice(0, 1000)
				: undefined;
		return {
			...(await placed(sandboxId, sandbox, placement.hostId, {
				placement,
				...(mounts === undefined ? {} : { mounts }),
			})),
			reportedHealth: {
				unresponsive: sandbox.health === "unresponsive",
				...(reason === undefined ? {} : { reason }),
				...(healthAt === undefined ? {} : { healthAt }),
			},
		};
	}

	return { placed, reportedRunning };
}
