/**
 * A call to a host about a sandbox: refused for a host that wouldn't enforce what it carries, without what only the
 * operator's own hosts may have, and failing with Kantel's errors.
 */
import { KantelError, placementError } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";
import type { HostCallOptions, ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost } from "./host-errors.ts";
import { beforeSend, type CallOptions } from "./hub-calls.ts";
import { type HostEgress, type HostGitSigning, HostMethods, needsEgressPolicy } from "./protocol.ts";
import { enforcesPolicy, fetchesUpstream, supportsGitSigning } from "./reported-host.ts";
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

/**
 * Sends a call's `params` as the gateway holding its host's link has them: a host that fetches its egress's upstream
 * credentials (its headers, the attribution key) is told only that there are some. It asks for them over that link, so
 * the gateway that would be asked decides: one from before this, which couldn't answer, passes on the credentials
 * another gave it. A template's build is given them: that is no sandbox to fetch for, and the host keeps none of a
 * build's egress.
 */
export async function sendFetched<T>(
	store: Pick<HostStore, "getHost">,
	hostId: string,
	method: string,
	params: unknown,
	callOptions: CallOptions | undefined,
	send: (params: unknown) => Promise<T>,
): Promise<T> {
	const egress = (params as { egress?: HostEgress | null } | null | undefined)?.egress;
	if (egress?.attributionKey === undefined && egress?.headers === undefined) return send(params);
	if (method === HostMethods.templateBuild) return send(params);
	const host = callOptions?.host ?? (await beforeSend(store.getHost(hostId), callOptions?.signal));
	if (host === undefined || !fetchesUpstream(host)) return send(params);
	const { attributionKey, headers, ...rules } = egress;
	const some = rules.upstream !== undefined && (attributionKey !== undefined || Object.keys(headers ?? {}).length > 0);
	return send({ ...(params as object), egress: { ...rules, ...(some ? { upstreamCredentials: true } : {}) } });
}

/** The record of the host a call is for. */
type ReadHost = () => Promise<HostRecord | undefined>;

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
	 * Refuses an egress with grants or protected variables for a host that doesn't report enforcing them: a host that
	 * predates them would drop the fields and answer as if it had applied them.
	 */
	const requireEnforced = async (hostId: string, params: object, read: ReadHost, boot: boolean): Promise<void> => {
		if (!needsEgressPolicy((params as { egress?: HostEgress | null }).egress)) return;
		const host = await read();
		if (host !== undefined && enforcesPolicy(host)) return;
		const message = `The host ${host?.name ?? hostId} doesn't enforce egress grants or protected variables; upgrade its kantel-host`;
		throw boot
			? placementError("not_supported", "no_host_enforces_egress", message)
			: new KantelError("not_supported", message);
	};

	const requireGitSigning = async (hostId: string, params: object, read: ReadHost, boot: boolean): Promise<void> => {
		const hasSigning =
			(params as { gitSigning?: HostGitSigning }).gitSigning !== undefined ||
			((params as { signing?: HostGitSigning | null }).signing !== undefined &&
				(params as { signing?: HostGitSigning | null }).signing !== null);
		if (!hasSigning) return;
		const host = await read();
		if (host !== undefined && supportsGitSigning(host)) return;
		const message = `The host ${host?.name ?? hostId} doesn't support host-side Git signing; upgrade its kantel-host`;
		throw boot
			? placementError("not_supported", "no_host_for_type", message)
			: new KantelError("not_supported", message);
	};

	const onHost = async <T>(
		hostId: string,
		method: string,
		params: object,
		callOptions?: HostCallOptions,
		known?: HostRecord,
	): Promise<T> => {
		// A boot puts a sandbox on a host: when that host can't take it, the error says why, as a placement's does.
		const boot = BOOTS.has(method);
		// Read once for every check, and only for one that needs it: nothing is waited for between them.
		let reading: Promise<HostRecord | undefined> | undefined;
		const read: ReadHost = async () => {
			if (known !== undefined) return known;
			reading ??= store.getHost(hostId);
			return reading;
		};
		await requireEnforced(hostId, params, read, boot);
		await requireGitSigning(hostId, params, read, boot);
		try {
			const sent = await withoutKey(params, read);
			// Its send goes by the same read. Not by `known`, which its caller read before placing by it, and perhaps before
			// waiting for the host.
			const host = await reading;
			return await hub.call<T>(hostId, method, sent, host === undefined ? callOptions : { ...callOptions, host });
		} catch (error) {
			const converted = kantelErrorFromHost(error);
			// Only a boot that never reached its host is a placement refused (`host_unavailable`): one sent whose host went
			// while it waited may have been done there, which isn't known, so it isn't said to have failed (`unplace`).
			if (
				boot &&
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
