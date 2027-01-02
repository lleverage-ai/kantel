/**
 * Joins the hosts service to the compute service, for both gateways (`apps/selfhosted`, `apps/cloudflare`): everything
 * hosts and placement ask of the sandboxes' records (`HostComputeLink`) is asked of the compute service here, so one
 * that is added is there on both, and one that isn't joined doesn't compile.
 */
import { type BaseImages, type ComputeService, hostImageChannel } from "@kantel/compute";
import type { HostComputeLink } from "./compute-link.ts";
import type { HostsService } from "./service.ts";

/** Every callback of the link, optional or not: `undefined` says one is left out. */
type EveryCallback = { readonly [K in keyof Required<HostComputeLink>]: HostComputeLink[K] };

/** What differs between gateways, which each says: `undefined` for nothing. */
export interface JoinComputeOptions {
	/** The deployment's read of the base image index: absent (image patching off), hosts are told and asked of no bases. */
	readonly baseImages: BaseImages | undefined;
	/** What hosts sign their attribution to accounts' upstreams with (`HostBackendOptions.attributionKey`). */
	readonly attributionKey: string | undefined;
	/**
	 * A host connected or went, before the compute service hears of it: what was due on one that is back is this gateway's
	 * to have done (`ComputeService.sweepHost`), at a time that suits it.
	 */
	readonly onConnection: (hostId: string, connected: boolean) => void;
	/** Sandboxes' readings came in a host's usage tick. */
	readonly onUsage: (() => void) | undefined;
}

export function joinCompute(
	hosts: Pick<HostsService, "useCompute">,
	service: ComputeService,
	options: JoinComputeOptions,
): void {
	const { baseImages, attributionKey, onConnection, onUsage } = options;
	const link: EveryCallback = {
		// Asked by hosts for their sandboxes: protected values, env, Git signing keys, bundles and bucket sources. With no
		// secrets key, or mounts off, the service answers that there are none.
		async secrets(...asked) {
			const table = await service.protectedTable(...asked);
			if (table?.upstream === undefined) return table;
			const { attribution, ...upstream } = table.upstream;
			const signed = attribution && attributionKey !== undefined;
			return { ...table, upstream: { ...upstream, ...(signed ? { attributionKey } : {}) } };
		},
		env: (...asked) => service.sandboxEnv(...asked),
		signing: (...asked) => service.signingKey(...asked),
		bundle: (...asked) => service.bundleForHost(...asked),
		bucketSource: (...asked) => service.bucketSourceForHost(...asked),
		// Reported by hosts: what their egress proxies and Git signing did, and how their sandboxes are.
		recordEgress: (...report) => service.recordEgress(...report),
		recordSigning: (...report) => service.recordSigning(...report),
		reportMounts: (...report) => service.reportMounts(...report),
		reportHealth: (...report) => service.reportHealth(...report),
		reportExit: (...report) => service.reportExit(...report),
		reportGone: (...report) => service.reportGone(...report),
		reportBack: (...report) => service.reportBack(...report),
		sandboxLost: (...report) => service.reportSandboxLost(...report),
		recordUsage(hostId, usage, how) {
			if (usage.sandboxes.length > 0) onUsage?.();
			return service.recordUsage(hostId, usage, how);
		},
		hostConnection(hostId, connected) {
			onConnection(hostId, connected);
			return service.reportHostConnection(hostId, connected);
		},
		// Relayed streams (SSH, the desktop and browser, hosted ports) are uses of their sandbox, for its idle stop.
		activity: (sandboxId) => service.noteActivity(sandboxId),
		// Pools: whose hosts peer in a mesh, and how full each may be.
		poolSync: (poolId) => service.poolSync(poolId),
		poolPlacements: (poolIds) => service.poolPlacements(poolIds),
		// Which hosts hold which disk versions, from their reports, and where a host fetches one from, with a grant.
		recordHoldings: (...report) => service.recordHoldings(...report),
		locateDisk: (...asked) => service.locateDisk(...asked),
		grantFetch: (grant) => service.grantFetch(grant),
		grantKeys: () => service.grantKeys(),
		// Snapshots' sizes always; the images hosts should be on, and the bases they report, only with image patching on.
		recordSnapshotSizes: (...report) => service.recordSnapshotSizes(...report),
		recordBases: baseImages === undefined ? undefined : (...report) => service.recordBases(...report),
		images:
			baseImages === undefined
				? undefined
				: async () => {
						const index = await baseImages.index();
						return index === undefined ? undefined : hostImageChannel(index);
					},
	};
	hosts.useCompute(link);
}
