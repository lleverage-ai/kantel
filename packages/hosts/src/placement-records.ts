/**
 * The registry's records as they are read for a call (`not_found` without one), and a placement as its host reports it:
 * what a report changes of one, and nothing else, is decided here.
 */
import { type BackendPlaced, goneFromHost } from "@kantel/compute";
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
export const samePlacement = (latest: PlacementRecord, read: BackendPlaced): boolean =>
	latest.hostId === read.hostId && latest.createdAt === read.createdAt && latest.admission === read.admission;

/**
 * What a call to a sandbox's host is made for: its placement as the caller read it, or, from one that has read no more,
 * the host alone. `waited`: the caller has waited for something since (the rest of a file, its reader), so the sandbox may
 * have moved, been made again or been lost meanwhile.
 */
export interface SandboxAt {
	readonly hostId?: string;
	readonly placed?: BackendPlaced;
	readonly waited?: boolean;
}

/**
 * Refuses what is to be sent of a sandbox to the host `at` names, unless its placement as it is now (`latest`) is the one
 * it is sent for: there, by that admission, neither lost there nor held by a lost host's fence. `asks`: one that only asks
 * whether the host has it, which a lost one's is asked too. The one rule for whatever is sent of a placed sandbox.
 */
export function requirePlaced(
	latest: PlacementRecord | undefined,
	at: Pick<BackendPlaced, "hostId"> & Partial<BackendPlaced>,
	asks = false,
): asserts latest is PlacementRecord {
	if (latest === undefined) throw new KantelError("not_found", "No such sandbox");
	if (latest.hostId !== at.hostId) {
		throw new KantelError("unavailable", "The sandbox moved to another host meanwhile; try again");
	}
	if (at.createdAt !== undefined && !samePlacement(latest, { ...at, createdAt: at.createdAt })) {
		throw new KantelError("unavailable", "The sandbox was made again meanwhile; try again");
	}
	if (!asks && !isPlaced(latest, latest)) throw goneFromHost();
}

/** Whether a placement is on a host that has the sandbox, as far as is known: neither lost there nor held by a fence. */
export const isPlaced = (
	placement: Pick<PlacementRecord, "hostId" | "state" | "fenced">,
	{ hostId }: { readonly hostId: string },
): boolean => placement.hostId === hostId && placement.state !== "lost" && placement.fenced === undefined;

/** The connection a host is on as it is asked, for its answer to be said on. `known` is its record, just read. */
export type SpokenOn = (hostId: string, known?: HostRecord) => Promise<SaidOn>;

export interface PlacementRecordsOptions {
	readonly store: HostStore;
	readonly clock: Clock;
}

export interface PlacementRecords {
	hostOf(hostId: string): Promise<HostRecord>;
	placementOf(sandboxId: string): Promise<PlacementRecord>;
	/** A sandbox's placement, as `sendsBy` takes it: what its host says in a hello from then on is known to be newer. */
	placement(sandboxId: string): Promise<PlacementRecord | undefined>;
	/** A moment among the hellos hosts are welcomed for here, for `sendsBy`. */
	moment(): number;
	/** When `read` was read (`placement`): never, of a record read any other way. */
	readAt(read: object): number | undefined;
	hostWelcomed(hostId: string): void;
	/**
	 * `HostCallOptions.onSend` for what is sent of a sandbox to a host: has `stands` refuse it by the placement as it is
	 * then, read right before the send. That is read only where it may have changed since its caller read it, or decided
	 * on it: where the call waited for its host to be back, or that was welcomed here `since`; and wherever the caller
	 * itself `waited`, as a move, or a sandbox made again, changes it while its host stays connected.
	 */
	sendsBy(
		sent: { readonly sandboxId: string; readonly hostId: string; readonly since: number; readonly waited?: boolean },
		stands: (latest: PlacementRecord | undefined) => void,
	): (waited: boolean) => Promise<void>;
	/**
	 * Applies a host's report of a sandbox, said `on` that connection, to `read`, its placement as read for it, as that is
	 * now: false where it may change nothing any more. With `heeded` false, its caller doesn't go by that, and the
	 * connection isn't read for a report the placement says already. `only` is what else must hold of the placement. `at`:
	 * when the host said it, where that is known to be earlier than now: the placement is as of then, so that what the host
	 * said next is known to be newer however late this is written.
	 */
	applyReport(
		read: PlacementRecord,
		tier: unknown,
		reported: { readonly state: string; readonly size?: unknown; readonly admission?: unknown },
		host: HostRecord | undefined,
		on: SaidOn,
		how?: {
			readonly heeded?: boolean;
			readonly only?: (latest: PlacementRecord) => boolean;
			readonly at?: number;
		},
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

	/** How many times a host here was welcomed, and which of those was each host's last. */
	let welcomes = 0;
	const welcomed = new Map<string, number>();
	const reads = new WeakMap<object, number>();

	const placement = async (sandboxId: string): Promise<PlacementRecord | undefined> => {
		const at = welcomes;
		const read = await store.getPlacement(sandboxId);
		if (read !== undefined) reads.set(read, at);
		return read;
	};

	const placementOf = async (sandboxId: string): Promise<PlacementRecord> => {
		const read = await placement(sandboxId);
		if (read === undefined) throw new KantelError("not_found", "No such sandbox");
		return read;
	};

	const sendsBy: PlacementRecords["sendsBy"] = (sent, stands) => async (waited) => {
		const { sandboxId, hostId, since } = sent;
		const heardSince = (at: number) => (welcomed.get(hostId) ?? 0) > at;
		if (!waited && sent.waited !== true && !heardSince(since)) return;
		// Again where the host says hello as it is read: what is sent then goes to a host that has said otherwise since.
		for (let at = -1; at < 0 || heardSince(at); ) {
			at = welcomes;
			stands(await store.getPlacement(sandboxId));
		}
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
		{
			heeded = true,
			only = () => true,
			at,
		}: { heeded?: boolean; only?: (latest: PlacementRecord) => boolean; at?: number } = {},
	): Promise<boolean> => {
		// One that says it already is answered as it is, by the same check of the connection.
		const taken = await store.updatePlacement(
			read.sandboxId,
			(latest) => {
				if (!samePlacement(latest, read) || !madeFor(latest, reported)) return undefined;
				if (latest.tier !== tier || latest.fenced !== undefined || !only(latest)) return undefined;
				const next = asReported(latest, reported, host, at ?? clock.now());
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

	return {
		hostOf,
		placement,
		placementOf,
		moment: () => welcomes,
		readAt: (read) => reads.get(read),
		hostWelcomed(hostId) {
			welcomes += 1;
			welcomed.set(hostId, welcomes);
		},
		sendsBy,
		applyReport,
		settle,
	};
}
