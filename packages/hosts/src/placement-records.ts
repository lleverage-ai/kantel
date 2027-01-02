/**
 * The registry's records as a call reads them (`not_found` where there is none), and what a host's report changes of a
 * placement, which is decided here and nowhere else.
 */
import { type BackendPlaced, goneFromHost } from "@kantel/compute";
import { type Clock, KantelError } from "@kantel/contracts";
import type { HostSandbox } from "./protocol.ts";
import { hostSizeNamed } from "./scheduler.ts";
import { BOOKING_STATES, type HostRecord, type HostStore, type PlacementRecord, type SaidOn } from "./store.ts";

/** The states in which a sandbox holds vCPUs and memory on its host. A stopped one holds only its disk. */
export const LIVE = new Set(BOOKING_STATES);

/**
 * A placement as its host reports it now, however the report came: a create's or fork's answer, an event, a hello or a
 * call's result. This is the one place where a report changes a placement.
 *
 * The state changes, and so does the size where the host made another than placement chose. A memory snapshot is
 * restored at its own size, which may be another name for the same vCPUs and memory, with another disk. The name is
 * looked up among the host's own sizes and custom ones, so that the placement counts the resources the host gave.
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
 * Whether what a host says of a sandbox is about the one that `placement` had made. A host with
 * `HOST_FEATURES.admissions` says which admission it made the sandbox for. Where that is another than the placement's,
 * an earlier attempt made it under the same ID.
 */
export const madeFor = (placement: PlacementRecord, sandbox: { readonly admission?: unknown }): boolean =>
	typeof sandbox.admission !== "string" ||
	placement.admission === undefined ||
	sandbox.admission === placement.admission;

/**
 * Whether a placement is still the one that was read as `read`: on the same host, made at the same time and under the
 * same admission. A sandbox that has moved or been made again since has another.
 */
export const samePlacement = (latest: PlacementRecord, read: BackendPlaced): boolean =>
	latest.hostId === read.hostId && latest.createdAt === read.createdAt && latest.admission === read.admission;

/**
 * Which placement a call to a sandbox's host is for: `placed`, as the caller read it, or `hostId` alone from a caller
 * that has read no more than that. `waited` says that the caller has waited for something since then, such as the rest
 * of a file or its reader. The sandbox may have moved, been made again or been lost meanwhile.
 */
export interface SandboxAt {
	readonly hostId?: string;
	readonly placed?: BackendPlaced;
	readonly waited?: boolean;
}

/**
 * Refuses to send something to a sandbox's host unless the sandbox is still placed as `at` says. Its placement now
 * (`latest`) must be on that host, under that admission, and neither lost there nor held by a lost host's fence.
 * Otherwise a call could reach a sandbox made since under the same ID, or a copy that is only there to be deleted.
 *
 * `asks` is for a call that only asks whether the host has the sandbox, which may be asked of a lost one too. This is
 * the one rule for everything sent to a placed sandbox.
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

/**
 * Whether, as far as is known, `hostId` has the sandbox of a placement: placed there, and neither lost nor held by a
 * fence.
 */
export const isPlaced = (
	placement: Pick<PlacementRecord, "hostId" | "state" | "fenced">,
	{ hostId }: { readonly hostId: string },
): boolean => placement.hostId === hostId && placement.state !== "lost" && placement.fenced === undefined;

/**
 * Reads which connection a host is on as it is asked something, so that its answer counts only while that is its last
 * (`SaidOn`). `known` is the host's record where the caller has just read it.
 */
export type SpokenOn = (hostId: string, known?: HostRecord) => Promise<SaidOn>;

export interface PlacementRecordsOptions {
	readonly store: HostStore;
	readonly clock: Clock;
}

export interface PlacementRecords {
	hostOf(hostId: string): Promise<HostRecord>;
	placementOf(sandboxId: string): Promise<PlacementRecord>;
	/**
	 * A sandbox's placement. When it was read is remembered (`readAt`), so that `sendsBy` can tell whether its host has
	 * said hello since.
	 */
	placement(sandboxId: string): Promise<PlacementRecord | undefined>;
	/**
	 * How many hellos hosts have been welcomed for here so far. `sendsBy` takes it as `since`, to tell whether a host
	 * has said another one after it.
	 */
	moment(): number;
	/** The `moment` at which `placement` read `read`. Undefined for a record that was read any other way. */
	readAt(read: object): number | undefined;
	/** Counts a hello that a host has been welcomed for here. */
	hostWelcomed(hostId: string): void;
	/**
	 * Makes the `HostCallOptions.onSend` of something sent to a sandbox's host. Right before each send, it has `stands`
	 * refuse the send by the placement as it is then.
	 *
	 * The placement is read for that only where it may have changed since the caller read it. That is so where the call
	 * waited for its host to be back, where the host has been welcomed here after `since`, and where the caller itself
	 * `waited`: a sandbox can move, or be made again, while its host stays connected.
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
	 * Writes what a sandbox's placement becomes, along with what its host answered of it (`sandbox`). `becomes` is
	 * given the placement as it is in that same write, and answers undefined to leave it. Resolves to what was written,
	 * or undefined where nothing was.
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

	/** How many hellos hosts have been welcomed for here, and what that count was at each host's last one. */
	let welcomes = 0;
	const welcomed = new Map<string, number>();
	/** What `welcomes` was when each placement was read. */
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
		// The placement is read again where the host says hello during the read. What is sent then goes to a host that
		// may have said something newer than what was read.
		for (let at = -1; at < 0 || heardSince(at); ) {
			at = welcomes;
			stands(await store.getPlacement(sandboxId));
		}
	};

	/**
	 * Applies a host's report of a sandbox (an event, its hello, a call's answer) to its placement as it is now, never
	 * to the one read before. Answers whether it was taken.
	 *
	 * The placement must still be the same one (`samePlacement`), and of the tier reported: `tier`, which is the one
	 * read where the report doesn't say. A report read before an upgrade's handover can't then write back the isolate,
	 * its host or its upgrade, and one about an earlier attempt's machine never touches a later one's.
	 *
	 * Nothing is taken of a sandbox that a lost host's fence holds, or from a connection (`on`) once its host has said
	 * hello on another, as what it says there is newer. Only the placement's state and size change.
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
