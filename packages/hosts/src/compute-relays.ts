/**
 * What hosts ask of the compute plane, and tell it, passed on as it comes: an answer only to a host that isn't revoked
 * (`unlessRevoked`).
 */
import { mayAttribute } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { HostHubOptions } from "./hub.ts";
import type { HostRecord, HostStore } from "./store.ts";

/**
 * `answer`, for the host that asked for it, and its record: undefined once that says it is revoked. Read for each answer
 * and after it is made, as the gateway that revoked the host may not have reached this one, which holds its link.
 */
export async function unlessRevoked<T>(
	store: Pick<HostStore, "getHost">,
	hostId: string,
	answer: Promise<T | undefined>,
): Promise<{ readonly answer: T; readonly host: HostRecord } | undefined> {
	const made = await answer;
	if (made === undefined) return undefined;
	const host = await store.getHost(hostId);
	return host === undefined || host.revoked ? undefined : { answer: made, host };
}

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
			const given = await unlessRevoked(store, hostId, compute.link.secrets(hostId, sandboxId, asked));
			const secrets = given?.answer;
			if (secrets?.upstream === undefined || mayAttribute(given?.host)) return secrets;
			const { attributionKey: _, ...upstream } = secrets.upstream;
			return { ...secrets, upstream };
		},
		async env(hostId, sandboxId) {
			if (compute.link?.env === undefined) throw new Error("The compute plane isn't linked yet");
			return (await unlessRevoked(store, hostId, compute.link.env(hostId, sandboxId)))?.answer;
		},
		async signing(hostId, sandboxId) {
			if (compute.link?.signing === undefined) throw new Error("The compute plane isn't linked yet");
			return (await unlessRevoked(store, hostId, compute.link.signing(hostId, sandboxId)))?.answer;
		},
		onEgress(hostId, records) {
			if (compute.link !== undefined) report(compute.link.recordEgress(hostId, records));
		},
		onSigning(hostId, records) {
			const stored = compute.link?.recordSigning?.(hostId, records);
			if (stored !== undefined) report(stored);
			return stored;
		},
		async bucketSource(hostId, sandboxId, bucketSourceId) {
			if (compute.link?.bucketSource === undefined) throw new Error("The compute plane keeps no bucket sources here");
			return (await unlessRevoked(store, hostId, compute.link.bucketSource(hostId, sandboxId, bucketSourceId)))?.answer;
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
