/**
 * How the compute API's backend (`backend.ts`) asks a sandbox's host: where the sandbox is, what that host can do, and
 * the call itself. It needs the hosts service, and keeps nothing.
 */
import { KantelError, placementError } from "@kantel/contracts";
import type { HostEvent, SandboxTier } from "./protocol.ts";
import type { HostsService } from "./service.ts";

export interface BackendCalls {
	/** A call relayed to the sandbox's host. `hostId`, when the caller just read it, skips looking up placement again. */
	call<T>(
		sandboxId: string,
		method: string,
		params?: object,
		signal?: AbortSignal,
		timeoutMs?: number,
		onEvent?: (event: HostEvent) => void,
		hostId?: string,
	): Promise<T>;
	/** The sandbox's type and host; `not_found` for one on no host. */
	tierOf(sandboxId: string): Promise<{ tier: SandboxTier; hostId: string }>;
	/** What the host reports doing beyond protocol 1 (`HOST_FEATURES`). */
	featuresOf(hostId: string): Promise<readonly string[]>;
	/** The host the sandbox is placed on now, if any. */
	placedOn(sandboxId: string): Promise<string | undefined>;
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

export const fromBase64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

const NodeBuffer = (
	globalThis as {
		readonly Buffer?: {
			from(buffer: ArrayBufferLike, byteOffset: number, length: number): { toString(enc: "base64"): string };
		};
	}
).Buffer;

export function toBase64(bytes: Uint8Array): string {
	// Node and Cloudflare Workers (`nodejs_compat`) encode a view natively, ~90x faster than String.fromCharCode + btoa.
	if (NodeBuffer !== undefined)
		return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

export function createBackendCalls({
	hosts,
}: {
	readonly hosts: Pick<HostsService, "get" | "sandboxes">;
}): BackendCalls {
	const call = <T>(
		sandboxId: string,
		method: string,
		params: object = {},
		signal?: AbortSignal,
		timeoutMs?: number,
		onEvent?: (event: HostEvent) => void,
		hostId?: string,
	) =>
		hosts.sandboxes.call<T>(sandboxId, method, params, {
			...(signal === undefined ? {} : { signal }),
			...(timeoutMs === undefined ? {} : { timeoutMs }),
			...(onEvent === undefined ? {} : { onEvent }),
			...(hostId === undefined ? {} : { hostId }),
		});

	async function tierOf(sandboxId: string): Promise<{ tier: SandboxTier; hostId: string }> {
		const placement = await hosts.sandboxes.placement(sandboxId);
		if (placement === undefined) throw new KantelError("not_found", "No such sandbox on any host");
		return { tier: placement.tier, hostId: placement.hostId };
	}

	/** What the host reports doing beyond protocol 1 (`HOST_FEATURES`). */
	const featuresOf = async (hostId: string): Promise<readonly string[]> =>
		(await hosts.get(hostId, { allocations: false })).features;

	/** The host the sandbox is placed on now, if any. */
	const placedOn = async (sandboxId: string): Promise<string | undefined> =>
		(await hosts.sandboxes.placement(sandboxId).catch(() => undefined))?.hostId;

	return { call, tierOf, featuresOf, placedOn };
}
