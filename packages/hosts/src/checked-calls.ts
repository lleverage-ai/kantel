/**
 * A call to a host about a sandbox: refused for a host that wouldn't enforce what it carries, without what only the
 * operator's own hosts may have, and failing with Kantel's errors.
 */
import { KantelError, placementError } from "@kantel/contracts";
import { type CallNeed, needsOf, refusalOf } from "./call-needs.ts";
import { HostCallError } from "./host-call-error.ts";
import type { HostCallOptions, ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost } from "./host-errors.ts";
import { type HostEgress, HostMethods } from "./protocol.ts";
import { offers } from "./reported-host.ts";
import type { HostRecord, HostStore } from "./store.ts";

/**
 * How long a template build may take: its base image pulled, a boot, and its setup (which the host bounds at 30
 * minutes). A create from a template is given as long: booting fresh, it pulls the image and runs the setup too.
 */
export const TEMPLATE_BUILD_TIMEOUT_MS = 50 * 60_000;
/** How long a custom image's template build may take: its build microVM (which the host bounds at 45 minutes) too. */
export const TEMPLATE_IMAGE_BUILD_TIMEOUT_MS = 100 * 60_000;
/**
 * How long a fork, or a create from a sandbox's snapshot, may take: the host writes the machine's memory and copies its
 * disk, gigabytes each, which on a busy disk took 150-300 s for a 4 vCPU / 16 GB microVM with 16 GB on its disk. Past
 * the default call timeout the sandbox was put in `error` while its host went on and started it.
 */
export const DISK_COPY_TIMEOUT_MS = 30 * 60_000;

/** The calls that boot a sandbox on its host: its create, fork, start and resume. */
const BOOTS: ReadonlySet<string> = new Set([
	HostMethods.create,
	HostMethods.fork,
	HostMethods.start,
	HostMethods.resume,
]);

export interface CheckedCallsOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "call">;
}

/** Calls `method` on a host. `known` is the host's record, where the caller has read it. */
export type OnHost = <T>(
	hostId: string,
	method: string,
	params: object,
	callOptions?: HostCallOptions,
	known?: HostRecord,
) => Promise<T>;

/**
 * Whether a host may have the deployment's attribution key: it signs headers any account's upstream trusts, so only the
 * operator's own (shared) hosts do. An account's own host is that account's machine: its headers go unsigned.
 */
export const mayAttribute = (host: HostRecord | undefined): boolean =>
	host !== undefined && host.accountId === undefined;

/** The record of the host a call is for. */
type ReadHost = () => Promise<HostRecord | undefined>;

/** A call's refusal for what its host doesn't do: a boot's says why it isn't placed there, as a placement's does. */
export const refusedFor = (method: string, { reason }: CallNeed, message: string): KantelError =>
	BOOTS.has(method) && reason !== undefined
		? placementError("not_supported", reason, message)
		: new KantelError("not_supported", message);

export function createCheckedCalls(options: CheckedCallsOptions): OnHost {
	const { store, hub } = options;

	/** `params` without the deployment's attribution key, for a host that may not have it. */
	const withoutKey = async (params: object, read: ReadHost): Promise<object> => {
		const egress = (params as { egress?: HostEgress | null }).egress;
		if (egress?.attributionKey === undefined || mayAttribute(await read())) return params;
		const { attributionKey: _, ...rest } = egress;
		return { ...params, egress: rest };
	};

	/**
	 * Refuses a call a host couldn't do before anything waits for it, of what its caller didn't choose it by. What it is
	 * sent is decided as it goes (`fitted`), but by the gateway holding its link, which may be from before that.
	 */
	const requireDone = async (hostId: string, method: string, params: object, read: ReadHost): Promise<void> => {
		for (const need of needsOf(method, params)) {
			if (need.reason === undefined) continue;
			const host = await read();
			if (host !== undefined && offers(host, need.feature)) continue;
			throw refusedFor(method, need, refusalOf(host?.name ?? hostId, need));
		}
	};

	const onHost = async <T>(
		hostId: string,
		method: string,
		params: object,
		callOptions?: HostCallOptions,
		known?: HostRecord,
	): Promise<T> => {
		// Read once for every check, and only for one that needs it: nothing is waited for between them.
		let reading: Promise<HostRecord | undefined> | undefined;
		const read: ReadHost = async () => {
			if (known !== undefined) return known;
			reading ??= store.getHost(hostId);
			return reading;
		};
		await requireDone(hostId, method, params, read);
		try {
			return await hub.call<T>(hostId, method, await withoutKey(params, read), callOptions);
		} catch (error) {
			const unmet = needsOf(method, params).find(
				(need) => error instanceof HostCallError && error.message === refusalOf(hostId, need),
			);
			if (unmet !== undefined && error instanceof HostCallError && !error.unanswered) {
				throw refusedFor(method, unmet, error.message);
			}
			const converted = kantelErrorFromHost(error);
			// Only a boot that never reached its host is a placement refused (`host_unavailable`): one sent whose host went
			// while it waited may have been done there, which isn't known, so it isn't said to have failed (`unplace`).
			if (
				BOOTS.has(method) &&
				error instanceof HostCallError &&
				error.disconnected &&
				!error.unanswered &&
				converted instanceof KantelError
			) {
				throw placementError(converted.code, "host_unavailable", converted.message);
			}
			throw converted;
		}
	};

	return onHost;
}
