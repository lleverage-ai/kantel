/**
 * Whether a host has said more of a sandbox since it answered a call about it. What it answered is older than that, and
 * isn't to be written over it.
 *
 * It goes by the order the host's frames came in (`HostHubOptions.onEvent`, `CallOptions.onAnswer`), never by a clock:
 * an answer and the event after it may come in the same millisecond. Nor by when they are heard of here, as an answer is
 * waited for on its way, and comes by another way than events from whoever holds the host's link (`link-holder.ts`).
 */

/** One call about a sandbox, from before it is sent until what it answered is written. */
export interface AnsweredCall {
	/** The host's answer, the `frame`th of all that came to whoever holds its link. Called again, it is a later one's. */
	answered(frame: number): void;
	/** Whether the answer's place among its host's frames is known: not where another gateway has the host. */
	readonly ordered: boolean;
	/** Whether an event of the sandbox came after the answer. Asked as the answer is written, each time that is tried. */
	readonly overtaken: boolean;
	/** Nothing more is written of it. */
	done(): void;
}

export interface SaidSince {
	/** Follows what `hostId` says of a sandbox, until the call is `done`. */
	follow(hostId: string, sandboxId: string): AnsweredCall;
	/** An event of a sandbox came, as `frame`. */
	heard(hostId: string, sandboxId: unknown, frame: number | undefined): void;
}

export function createSaidSince(): SaidSince {
	/** The calls under way, by host and sandbox: nothing is kept of any other. */
	const calls = new Map<string, Set<(frame: number) => void>>();
	const keyOf = (hostId: string, sandboxId: string) => `${hostId} ${sandboxId}`;
	return {
		follow(hostId, sandboxId) {
			const key = keyOf(hostId, sandboxId);
			let answer: number | undefined;
			let event: number | undefined;
			const hear = (frame: number) => {
				event = frame;
			};
			const following = calls.get(key) ?? new Set();
			calls.set(key, following);
			following.add(hear);
			return {
				answered(frame) {
					answer = frame;
				},
				get ordered() {
					return answer !== undefined;
				},
				get overtaken() {
					return answer !== undefined && event !== undefined && event > answer;
				},
				done() {
					following.delete(hear);
					if (following.size === 0 && calls.get(key) === following) calls.delete(key);
				},
			};
		},
		heard(hostId, sandboxId, frame) {
			if (frame === undefined || typeof sandboxId !== "string") return;
			for (const hear of calls.get(keyOf(hostId, sandboxId)) ?? []) hear(frame);
		},
	};
}
