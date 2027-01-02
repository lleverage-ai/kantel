/**
 * Calls that a host answers with the sandbox as it is then: what it answered is recorded on the sandbox's placement,
 * unless the host has said something newer of the sandbox since.
 *
 * | Who has the host's link | Who records the answer | How an event since is known |
 * | --- | --- | --- |
 * | The gateway asked, or an object for it (`link-holder.ts`) | The gateway asked | By the order the host's frames came in |
 * | Another gateway | That one, which hears the events too, and says it has | By the same order |
 * | Another gateway, from before this | The gateway asked | By when the placement was last written |
 *
 * The last can be wrong: an event the other gateway has heard, and not written yet, leaves no newer time to go by. The
 * answer then stands over it until the host's next hello. It goes once no such gateway is left.
 */
import type { Clock } from "@kantel/contracts";
import { HostCallError } from "./host-call-error.ts";
import { leftOnHost } from "./host-errors.ts";
import type { CallOptions } from "./hub-calls.ts";
import type { PlacementRecords, SpokenOn } from "./placement-records.ts";
import { HostMethods } from "./protocol.ts";
import type { SaidSince } from "./said-since.ts";
import type { HostStore, PlacementRecord, SaidOn } from "./store.ts";

const STATED: ReadonlySet<string> = new Set([HostMethods.get, HostMethods.start, HostMethods.resume, HostMethods.stop]);

/** Whether a host answers `method` with the sandbox as it is then, or (a stop) that it is stopped. */
export const statesSandbox = (method: string): boolean => STATED.has(method);

/** What tells a stated call how its sending goes, for whoever sends it to call. */
export interface Following extends Pick<CallOptions, "onAnswer" | "onRecorded"> {
	/** Before each send. `check` is what may refuse that, and nothing is waited for between it and the send. */
	readonly onSend: (check: () => Promise<void>) => Promise<void>;
}

/** A call whose answer is to be recorded on `placement`, as that was read before the call was sent. */
export interface StatedCall {
	readonly hostId: string;
	readonly sandboxId: string;
	readonly method: string;
	readonly placement: PlacementRecord;
}

/** Makes the call with `send`, and has what it answers recorded before it resolves (or rejects) as `send` does. */
export type StatedCalls = <T>(call: StatedCall, send: (following: Following) => Promise<T>) => Promise<T>;

export function createStatedCalls({
	store,
	connected,
	records: { applyReport },
	spokenOn,
	clock,
	saidSince,
}: {
	readonly store: Pick<HostStore, "getHost">;
	readonly connected: (hostId: string) => boolean;
	readonly records: Pick<PlacementRecords, "applyReport">;
	readonly spokenOn: SpokenOn;
	readonly clock: Clock;
	readonly saidSince: Pick<SaidSince, "follow">;
}): StatedCalls {
	return async <T>(
		{ hostId, sandboxId, method, placement }: StatedCall,
		send: (following: Following) => Promise<T>,
	): Promise<T> => {
		/** What its host was on as it was last sent the call, which its answer comes on. */
		let on: SaidOn | undefined;
		let sentAt = 0;
		/** Another gateway has the host's link, and has recorded the answer. */
		let recorded = false;
		const answer = saidSince.follow(hostId, sandboxId);
		const record = async (state: string, { size, tier }: { readonly size?: unknown; readonly tier?: unknown } = {}) => {
			if (on === undefined || recorded) return;
			const at = clock.now();
			// Its host is read, as it is after the call, only for a size other than the one placed: the host's own sizes name it.
			const host = size === undefined || size === placement.size ? undefined : await store.getHost(placement.hostId);
			// Asked as the answer is written, each time that is tried: an event may come until then. One that comes after this is
			// asked, while the write is on its way, waits for it and is written over it (`SaidSince.written`). By time, a host
			// says what it did before it answers, so an event of this call's own is written already.
			const only = (latest: PlacementRecord) => (answer.ordered ? !answer.overtaken : latest.updatedAt <= sentAt);
			await applyReport(placement, tier ?? placement.tier, { state, size }, host, on, { heeded: false, at, only });
		};
		// What a host says is the answer whether or not its placement could be written too: the host's event writes it as
		// well, or its next hello.
		const unwritten = () => undefined;
		try {
			let result: T;
			try {
				result = await send({
					async onSend(check) {
						recorded = false;
						// Where that can't be read, the call goes all the same, and its host's event says what came of it. One not
						// connected answers nothing.
						if (connected(hostId)) on = await spokenOn(hostId).catch(() => undefined);
						await check();
						sentAt = clock.now();
					},
					onAnswer: answer.answered,
					onRecorded() {
						recorded = true;
					},
				});
			} catch (error) {
				// A stop that failed with its machine down holds no more on its host than one that didn't.
				const left = error instanceof HostCallError ? error.left : leftOnHost(error);
				if (left !== undefined) await record("stopped").catch(unwritten);
				throw error;
			}
			const said = (result ?? {}) as { [field in "id" | "state" | "size" | "tier"]?: unknown };
			if (method === HostMethods.stop) await record("stopped", said).catch(unwritten);
			else if (typeof said.state === "string" && said.id === sandboxId) {
				await record(said.state, said).catch(unwritten);
			}
			return result;
		} finally {
			answer.done();
		}
	};
}
