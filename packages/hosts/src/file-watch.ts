/** Whether a file's transfer is still moving: on every deployment, one that nobody moves is ended, and so is one its caller left. */
import { KantelError } from "@kantel/contracts";

/** How long a transfer may go with none of it moving: taken by a download's reader, sent by an upload's, or acked by its host. */
export const FILE_IDLE_MS = 60_000;
/**
 * The most handed to a download's reader at once, so that one taking little at a time is seen to be taking it: one of over
 * 1 KiB a second is. Smaller parts cost more, on Workers above all, where each is handed over by itself.
 */
const READER_PART_BYTES = 64 * 1024;

export interface FileWatch {
	/** Aborts, with why, once the transfer is to be ended. */
	readonly signal: AbortSignal;
	moved(): void;
	stop(): void;
}

/**
 * Aborts its signal once `moved` hasn't been called for `idleMs`, or `caller` aborts, until it is stopped. A client that
 * goes while its upload waits on the host isn't seen to go, as nothing is read of its connection then: `idleMs` ends that.
 */
export function watched(idleMs: number, caller?: AbortSignal): FileWatch {
	const ending = new AbortController();
	const stall = () => ending.abort(new KantelError("unavailable", "The file stopped moving"));
	const left = () => ending.abort(new KantelError("aborted", "Whoever asked for the file's transfer has gone"));
	let idle: ReturnType<typeof setTimeout> | undefined = setTimeout(stall, idleMs);
	caller?.addEventListener("abort", left, { once: true });
	if (caller?.aborted) left();
	return {
		signal: ending.signal,
		moved() {
			if (idle === undefined) return;
			clearTimeout(idle);
			idle = setTimeout(stall, idleMs);
		},
		stop() {
			if (idle !== undefined) clearTimeout(idle);
			idle = undefined;
			caller?.removeEventListener("abort", left);
		},
	};
}

/** `source`, telling `watch` as it is taken and failed once that aborts. `over` is told when it ends, however it does. */
export function moving(
	source: ReadableStream<Uint8Array>,
	watch: FileWatch,
	over: () => void,
): ReadableStream<Uint8Array> {
	const reader = source.getReader();
	let rest: Uint8Array | undefined;
	let ended = false;
	const end = () => {
		ended = true;
		rest = undefined;
		over();
	};
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				watch.signal.addEventListener("abort", () => {
					if (ended) return;
					end();
					controller.error(watch.signal.reason);
					reader.cancel(watch.signal.reason).catch(() => undefined);
				});
			},
			async pull(controller) {
				try {
					if (rest === undefined) {
						const { done, value } = await reader.read();
						if (ended) return;
						if (done) {
							end();
							controller.close();
							return;
						}
						rest = value;
					}
					watch.moved();
					const part = rest.subarray(0, READER_PART_BYTES);
					rest = part.byteLength < rest.byteLength ? rest.subarray(part.byteLength) : undefined;
					controller.enqueue(part);
				} catch (error) {
					if (ended) return;
					end();
					controller.error(error);
				}
			},
			cancel(reason) {
				end();
				return reader.cancel(reason);
			},
		},
		// Nothing taken ahead of the reader.
		{ highWaterMark: 0 },
	);
}
