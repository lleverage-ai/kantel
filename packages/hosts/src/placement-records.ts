/**
 * The registry's records as they are read for a call (`not_found` without one), and a placement as its host reports it:
 * what a report changes of one, and nothing else, is decided here.
 */
import { type Clock, KantelError } from "@kantel/contracts";
import type { HostSandbox } from "./protocol.ts";
import { hostSizeNamed } from "./scheduler.ts";
import { BOOKING_STATES, type HostRecord, type HostStore, type PlacementRecord, type SaidOn } from "./store.ts";

/** States that hold the sandbox's vCPUs and memory on its host; a stopped one holds only its disk. */
export const LIVE = new Set(BOOKING_STATES);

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
	const { returned, ...rest } = placement;
	const back = report.state === "lost" ? undefined : placement.state === "lost" ? now : returned;
	return {
		...rest,
		...(back === undefined ? {} : { returned: back }),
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

/** Whether a placement is still the one read as `read`: on that host, by the name it was admitted with, and then. */
export const samePlacement = (latest: PlacementRecord, read: PlacementRecord): boolean =>
	latest.hostId === read.hostId && latest.createdAt === read.createdAt && latest.admission === read.admission;

/** The connection a host is on as it is asked, for its answer to be said on. `known` is its record, just read. */
export type SpokenOn = (hostId: string, known?: HostRecord) => Promise<SaidOn>;

export interface PlacementRecordsOptions {
	readonly store: HostStore;
	readonly clock: Clock;
}

export interface PlacementRecords {
	hostOf(hostId: string): Promise<HostRecord>;
	placementOf(sandboxId: string): Promise<PlacementRecord>;
	/**
	 * Applies a host's report of a sandbox, said `on` that connection, to `read`, its placement as read for it, as that is
	 * now: false where it may change nothing any more. With `heeded` false, its caller doesn't go by that, and the
	 * connection isn't read for a report the placement says already. `only` is what else must hold of the placement.
	 */
	applyReport(
		read: PlacementRecord,
		tier: unknown,
		reported: { readonly state: string; readonly size?: unknown; readonly admission?: unknown },
		host: HostRecord | undefined,
		on: SaidOn,
		how?: { readonly heeded?: boolean; readonly only?: (latest: PlacementRecord) => boolean },
	): Promise<boolean>;
	/**
	 * Writes what a sandbox's placement `becomes`, with what its host answered of it, judged on the placement as it is in
	 * that write: undefined where it becomes nothing, or there is none.
	 */
	settle(
		sandboxId: string,
		becomes: (latest: PlacementRecord) => PlacementRecord | undefined,
		sandbox: HostSandbox,
		host?: HostRecord,
	): Promise<PlacementRecord | undefined>;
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
	 * the one read before: only while it is still that placement (`samePlacement`), and of the tier reported (`tier`, or
	 * the one read for a report that doesn't say), so a report read before an upgrade's handover can't write back the
	 * isolate, its host or its upgrade, and one of an earlier attempt's machine never touches a later one's. Nor is it
	 * taken of one a lost host's fence holds, or from a connection (`on`) its host has said hello since on another: what
	 * it said there is newer. Only its state and size change. Answers whether it was taken.
	 */
	const applyReport = async (
		read: PlacementRecord,
		tier: unknown,
		reported: { readonly state: string; readonly size?: unknown; readonly admission?: unknown },
		host: HostRecord | undefined,
		on: SaidOn,
		{ heeded = true, only = () => true }: { heeded?: boolean; only?: (latest: PlacementRecord) => boolean } = {},
	): Promise<boolean> => {
		// One that says it already is answered as it is, by the same check of the connection.
		const taken = await store.updatePlacement(
			read.sandboxId,
			(latest) => {
				if (!samePlacement(latest, read) || !madeFor(latest, reported)) return undefined;
				if (latest.tier !== tier || latest.fenced !== undefined || !only(latest)) return undefined;
				const next = asReported(latest, reported, host, clock.now());
				return next === latest && !heeded ? undefined : next;
			},
			on,
		);
		return taken !== undefined;
	};

	const settle: PlacementRecords["settle"] = (sandboxId, becomes, sandbox, host) =>
		store.updatePlacement(sandboxId, (latest) => {
			const placement = becomes(latest);
			if (placement === undefined) return undefined;
			return { ...asReported(placement, sandbox, host, clock.now()), updatedAt: clock.now() };
		});

	return { hostOf, placementOf, applyReport, settle };
}
