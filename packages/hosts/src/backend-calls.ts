/**
 * How the compute API's backend (`backend.ts`) asks a sandbox's host: where the sandbox is, what that host can do, and
 * the call itself. It needs the hosts service, and keeps nothing.
 */
import type { BackendPlaced } from "@kantel/compute";
import { base64ToBytes, bytesToBase64, KantelError, placementError } from "@kantel/contracts";
import { beforeSend, type CallOptions } from "./hub-calls.ts";
import { isPlaced, requirePlaced, type SandboxAt } from "./placement-records.ts";
import type { SandboxTier } from "./protocol.ts";
import type { HostsService } from "./service.ts";
import type { PlacementRecord } from "./store.ts";

/** With where the sandbox is, when the caller has read it: skips looking up placement again. */
export interface BackendCallOptions extends Pick<CallOptions, "signal" | "timeoutMs" | "onEvent">, SandboxAt {}

/** Where a sandbox's placement says it is, as a backend routing its calls is told (`RoutedBackendOptions.hostOf`). */
export const hostOfPlacement = (
	placement: (BackendPlaced & Pick<PlacementRecord, "state" | "fenced">) | undefined,
): { readonly hostId: string; readonly gone: boolean; readonly placed: BackendPlaced } | undefined =>
	placement === undefined
		? undefined
		: {
				hostId: placement.hostId,
				gone: !isPlaced(placement, placement),
				placed: placement,
			};

/** A sandbox as its placement was read: what it is, where, and that placement, for what is then sent by it. */
export interface SandboxRead {
	readonly tier: SandboxTier;
	readonly hostId: string;
	readonly placed: PlacementRecord;
}

export interface BackendCalls {
	/** A call relayed to the sandbox's host. */
	call<T>(sandboxId: string, method: string, params?: object, options?: BackendCallOptions): Promise<T>;
	/**
	 * The sandbox's type and host, and the placement read, for the call it is read for; `not_found` for one on no host, or
	 * whose host no longer has it (`goneFromHost`).
	 */
	tierOf(sandboxId: string, signal?: AbortSignal): Promise<SandboxRead>;
	/** What the host reports doing beyond protocol 1 (`HOST_FEATURES`). */
	featuresOf(hostId: string): Promise<readonly string[]>;
	/** Where the sandbox is placed now, if anywhere. */
	placedOn(sandboxId: string): Promise<ReturnType<typeof hostOfPlacement>>;
}

/**
 * A disk is where it is: a sandbox runs again only on its own host, and a fork or upgrade from a snapshot only on the
 * host its ref names, and only when that host is one the service named eligible (online or draining, the account's
 * own or shared, the type and labels). A create from a snapshot goes on any host holding it, or fetching it
 * (`createFromSnapshot`).
 */
export const mayUse = (hostId: string, eligible: readonly string[]) => {
	if (!eligible.includes(hostId)) {
		throw placementError("unavailable", "host_unavailable", `The host its disk is on (${hostId}) can't take it now`);
	}
};

/**
 * How long a create waits before it looks again for what a host is to report, `waited` ms after it began to: a fifth of a
 * second at first, as a small snapshot takes no longer, and a second from 8 seconds on.
 */
export const reportPollMs = (waited: number): number => Math.min(1_000, 200 + Math.max(0, waited) / 10);

/** Waits `ms`, or until `signal` aborts. */
export function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

export { base64ToBytes as fromBase64, bytesToBase64 as toBase64 };

export function createBackendCalls({
	hosts,
}: {
	readonly hosts: Pick<HostsService, "get" | "sandboxes"> & {
		readonly hub?: Pick<HostsService["hub"], "features">;
	};
}): BackendCalls {
	const call = <T>(sandboxId: string, method: string, params: object = {}, options: BackendCallOptions = {}) =>
		hosts.sandboxes.call<T>(sandboxId, method, params, options);

	async function tierOf(sandboxId: string, signal?: AbortSignal): Promise<SandboxRead> {
		if (signal?.aborted) throw new KantelError("aborted", "The call was aborted");
		const placement = await beforeSend(hosts.sandboxes.placement(sandboxId), signal).catch((error: unknown) => {
			if (signal?.aborted) throw new KantelError("aborted", "The call was aborted");
			throw error;
		});
		if (placement === undefined) throw new KantelError("not_found", "No such sandbox on any host");
		requirePlaced(placement, placement);
		return { tier: placement.tier, hostId: placement.hostId, placed: placement };
	}

	/**
	 * What the host reports doing beyond protocol 1 (`HOST_FEATURES`): taken from the connected host's last hello in
	 * memory (`hosts.hub.features`), falling back to its stored record when it isn't connected here (disconnected, or
	 * held by another replica or host object).
	 */
	const featuresOf = async (hostId: string): Promise<readonly string[]> =>
		hosts.hub?.features(hostId) ?? (await hosts.get(hostId, { allocations: false })).features;

	/** The host the sandbox is placed on now, if any. */
	const placedOn = async (sandboxId: string) =>
		hostOfPlacement(await hosts.sandboxes.placement(sandboxId).catch(() => undefined));

	return { call, tierOf, featuresOf, placedOn };
}
