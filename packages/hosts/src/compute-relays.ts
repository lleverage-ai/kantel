/** What hosts ask of the compute plane, and tell it, passed on as it comes. */
import { mayAttribute } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { HostHubOptions } from "./hub.ts";
import type { HostStore } from "./store.ts";

export function createComputeRelays({
	store,
	compute,
	report,
}: {
	readonly store: HostStore;
	readonly compute: LinkedCompute;
	readonly report: (work: Promise<unknown>) => void;
}): Pick<
	HostHubOptions,
	"secrets" | "env" | "signing" | "onEgress" | "onSigning" | "bucketSource" | "onMounts" | "onUsed"
> {
	return {
		async secrets(hostId, sandboxId, asked) {
			if (compute.link === undefined) throw new Error("The compute plane isn't linked yet");
			const secrets = await compute.link.secrets(hostId, sandboxId, asked);
			if (secrets?.upstream === undefined) return secrets;
			const { attributionKey, ...upstream } = secrets.upstream;
			if (attributionKey === undefined || mayAttribute(await store.getHost(hostId))) return secrets;
			return { ...secrets, upstream };
		},
		async env(hostId, sandboxId) {
			if (compute.link?.env === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.env(hostId, sandboxId);
		},
		async signing(hostId, sandboxId) {
			if (compute.link?.signing === undefined) throw new Error("The compute plane isn't linked yet");
			return compute.link.signing(hostId, sandboxId);
		},
		onEgress(hostId, records) {
			if (compute.link !== undefined) report(compute.link.recordEgress(hostId, records));
		},
		onSigning(hostId, records) {
			if (compute.link?.recordSigning !== undefined) report(compute.link.recordSigning(hostId, records));
		},
		async bucketSource(hostId, sandboxId, bucketSourceId) {
			if (compute.link?.bucketSource === undefined) throw new Error("The compute plane keeps no bucket sources here");
			return compute.link.bucketSource(hostId, sandboxId, bucketSourceId);
		},
		onMounts(hostId, sandboxId, mounts, mountsAt) {
			const link = compute.link;
			if (link?.reportMounts === undefined) return;
			// Only for a sandbox placed on this host, by its placement record, which is written before the host is asked
			// to boot it: a report can come before the compute plane has recorded the boot's host (a first create's, or a
			// restart's on another host), and that plane takes a starting sandbox's report from the host this names.
			report(
				(async () => {
					if ((await store.getPlacement(sandboxId))?.hostId !== hostId) return;
					await link.reportMounts?.(hostId, sandboxId, mounts, mountsAt);
				})(),
			);
		},
		onUsed(sandboxId) {
			compute.link?.activity?.(sandboxId);
		},
	};
}
