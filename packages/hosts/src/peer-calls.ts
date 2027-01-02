/**
 * This gateway's hub as other gateways' calls and port streams come to it, for a host whose link is here.
 *
 * The gateway that was asked read the sandbox's placement, and then looked for this one, signed its request and sent it. So
 * what a call is sent for (`CallOptions.sentFor`) is judged again here, right before the host is sent it. What the host
 * then answers of the sandbox is recorded here as well, where the host's events are heard (`stated-calls.ts`).
 *
 * A call that doesn't say what it is for, as from a gateway from before this, goes to the host as it came.
 */
import { isKantelError, KantelError } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";
import type { HostHub } from "./hub.ts";
import { beforeSend, type CallOptions } from "./hub-calls.ts";
import type { PlacementRecords } from "./placement-records.ts";
import { heldTo, requireStanding, type SentFor } from "./send-rules.ts";
import { type StatedCalls, statesSandbox } from "./stated-calls.ts";

export function createHubForPeers({
	hub,
	records,
	stated,
}: {
	readonly hub: HostHub;
	readonly records: Pick<PlacementRecords, "placement" | "readAt" | "sendsBy">;
	readonly stated: StatedCalls;
}): HostHub {
	/**
	 * The placement as it is now, which `sentFor` holds of, and what judges it again should the host say hello before it is
	 * sent anything. It is always read: when the other gateway read it isn't known here.
	 */
	const standing = async (hostId: string, sentFor: SentFor) => {
		const { sandboxId } = sentFor;
		const placement = await records.placement(sandboxId);
		requireStanding(placement, sentFor);
		const since = placement === undefined ? 0 : (records.readAt(placement) ?? 0);
		const { onSend } = heldTo(records, { sandboxId, hostId, since }, sentFor);
		return { placement, check: () => onSend(false) };
	};

	/**
	 * What is waited for before the host is sent anything. However that fails, nothing was sent, which a refusal says: so
	 * the gateway that asked doesn't take it for word on an earlier send of the same call, which may have been done.
	 */
	const unsent = async <A>(work: Promise<A>, signal: AbortSignal | undefined): Promise<A> => {
		try {
			return await beforeSend(work, signal);
		} catch (error) {
			if (isKantelError(error)) throw error;
			if (error instanceof HostCallError) throw new KantelError("unavailable", error.message);
			throw new KantelError("unavailable", "Where the sandbox is placed couldn't be read; try again");
		}
	};

	/** How a call or opening given `timeoutMs` goes on after a wait: with what is left of that, or not at all. */
	const onTime = <Options extends Pick<CallOptions, "timeoutMs">>(options: Options) => {
		const { timeoutMs } = options;
		const cameAt = Date.now();
		return (): Options => {
			if (timeoutMs === undefined) return options;
			const left = timeoutMs - (Date.now() - cameAt);
			if (left <= 0) throw new KantelError("unavailable", "The call ended before it was sent");
			return { ...options, timeoutMs: left };
		};
	};

	return {
		...hub,
		async call<T = unknown>(hostId: string, method: string, params: unknown, options: CallOptions = {}): Promise<T> {
			const { sentFor, onRecorded, ...given } = options;
			// A create or fork asked again by its run only asks what came of it, which its gateway settles by.
			if (sentFor === undefined || (sentFor.rule === "making" && given.run !== undefined)) {
				return hub.call<T>(hostId, method, params, given);
			}
			const how = onTime(given);
			const { placement, check } = await unsent(standing(hostId, sentFor), given.signal);
			// Of a move's start the placement says nothing yet: the sandbox is still its source's there.
			if (placement === undefined || sentFor.rule !== "placed" || !statesSandbox(method)) {
				await unsent(check(), given.signal);
				return hub.call<T>(hostId, method, params, how());
			}
			return stated<T>({ hostId, sandboxId: sentFor.sandboxId, method, placement }, async ({ onSend, onAnswer }) => {
				await unsent(onSend(check), given.signal);
				return hub.call<T>(hostId, method, params, { ...how(), ...(onAnswer === undefined ? {} : { onAnswer }) });
			}).finally(() => onRecorded?.());
		},
		async openPort(hostId, sandboxId, port, sink, opening = {}) {
			const { sentFor, ...given } = opening;
			if (sentFor === undefined) return hub.openPort(hostId, sandboxId, port, sink, given);
			const how = onTime(given);
			const { check } = await unsent(standing(hostId, sentFor), given.signal);
			await unsent(check(), given.signal);
			return hub.openPort(hostId, sandboxId, port, sink, how());
		},
	};
}
