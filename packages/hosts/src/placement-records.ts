/**
 * The registry's records as they are read for a call (`not_found` without one), and a placement as its host reports it:
 * what a report changes of one, and nothing else, is decided here.
 */
import { type Clock, KantelError } from "@kantel/contracts";
import type { HostSandbox } from "./protocol.ts";
import { hostSizeNamed } from "./scheduler.ts";
import type { HostRecord, HostStore, PlacementRecord } from "./store.ts";

/** States that hold the sandbox's vCPUs and memory on its host; a stopped one holds only its disk. */
export const LIVE = new Set(["starting", "running", "stopping"]);

/**
 * A placement as its host reports it, however the report comes (a create's or fork's answer, an event, a hello, a
 * call's result): its state, and the size the host made where that isn't the one placement chose (a memory snapshot
 * restores as its own size, another name for the same vCPUs and memory, whose disk may differ), resolved by the
 * host's own sizes or a custom size's name, so its resources are what the host made. The one place a report changes
 * a placement.
 */
export const asReported = (
	placement: PlacementRecord,
	report: { readonly state: string; readonly size?: unknown },
	host: HostRecord | undefined,
	now: number,
): PlacementRecord => {
	const made =
		typeof report.size === "string" && report.size !== "" && report.size !== placement.size
			? hostSizeNamed(host, report.size)
			: undefined;
	if (made === undefined && report.state === placement.state) return placement;
	return {
		...placement,
		...(made === undefined
			? {}
			: { size: made.name, vcpus: made.vcpus, memoryMiB: made.memoryMiB, diskGiB: made.diskGiB }),
		state: report.state,
		updatedAt: now,
	};
};

/**
 * Whether what a host says of a sandbox is of the one `placement` had made: not where it names another
 * (`HOST_FEATURES.admissions`), which an earlier attempt under the same ID made.
 */
export const madeFor = (placement: PlacementRecord, sandbox: { readonly admission?: unknown }): boolean =>
	typeof sandbox.admission !== "string" ||
	placement.admission === undefined ||
	sandbox.admission === placement.admission;

export interface PlacementRecordsOptions {
	readonly store: HostStore;
	readonly clock: Clock;
}

export interface PlacementRecords {
	hostOf(hostId: string): Promise<HostRecord>;
	placementOf(sandboxId: string): Promise<PlacementRecord>;
	/** Applies a host's report of a sandbox to its placement as it is now, while it is still that host's. */
	applyReport(
		sandboxId: string,
		hostId: string,
		tier: unknown,
		reported: { readonly state: string; readonly size?: unknown },
		host: HostRecord | undefined,
	): Promise<PlacementRecord | undefined>;
	/** Writes `placement` with what its host answered of it. */
	settle(placement: PlacementRecord, sandbox: HostSandbox, host?: HostRecord): Promise<PlacementRecord>;
}

export function createPlacementRecords(options: PlacementRecordsOptions): PlacementRecords {
	const { store, clock } = options;

	const hostOf = async (hostId: string): Promise<HostRecord> => {
		const host = await store.getHost(hostId);
		if (host === undefined) throw new KantelError("not_found", "No such host");
		return host;
	};

	const placementOf = async (sandboxId: string): Promise<PlacementRecord> => {
		const placement = await store.getPlacement(sandboxId);
		if (placement === undefined) throw new KantelError("not_found", "No such sandbox");
		return placement;
	};

	/**
	 * A host's report of a sandbox (an event, its hello, a call's answer), applied to its placement as it is now, never to
	 * the one read before: only while that placement is still on `hostId`, and of the tier reported (`tier`, or the one
	 * read for a report that doesn't say), so a report read before an upgrade's handover can't write back the isolate,
	 * its host or its upgrade. Only its state and size change. Answers what was written, or undefined.
	 */
	const applyReport = (
		sandboxId: string,
		hostId: string,
		tier: unknown,
		reported: { readonly state: string; readonly size?: unknown },
		host: HostRecord | undefined,
	): Promise<PlacementRecord | undefined> =>
		store.updatePlacement(sandboxId, (latest) => {
			if (latest.hostId !== hostId || latest.tier !== tier) return undefined;
			const next = asReported(latest, reported, host, clock.now());
			return next === latest ? undefined : next;
		});

	const settle = async (
		placement: PlacementRecord,
		sandbox: HostSandbox,
		host?: HostRecord,
	): Promise<PlacementRecord> => {
		const settled = { ...asReported(placement, sandbox, host, clock.now()), updatedAt: clock.now() };
		await store.putPlacement(settled);
		return settled;
	};

	return { hostOf, placementOf, applyReport, settle };
}
