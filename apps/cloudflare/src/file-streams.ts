/**
 * Files streamed through the stack object (signed file URLs), within bounds. That object also holds every account's API
 * and every host's connection, in 128 MB. One stream holds at most its window (`FILE_STREAM_WINDOW_BYTES`, 4 MiB)
 * however slow its reader or its host, as neither side sends past what the other has taken; so what is bounded here is
 * how many there are, shared fairly between accounts, and that one nobody moves gives its place up.
 */
import type { SandboxBackend } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { createFairBudget } from "@kantel/hosts/fair-budget";

/** How many files are streamed at once: 24 MiB of windows, as exposed ports' answers may hold. */
export const FILE_STREAMS = 6;
/** How long a stream may go with nothing taken from it. */
const FILE_STREAM_IDLE_MS = 60_000;

/** `backend`, its file streams within `FILE_STREAMS`. `accountOf` says whose part a sandbox's count in. */
export function boundedFileStreams(
	backend: SandboxBackend,
	accountOf: (sandboxId: string) => Promise<string>,
	idleMs = FILE_STREAM_IDLE_MS,
): SandboxBackend {
	const { readFileStream, writeFileStream } = backend;
	if (readFileStream === undefined || writeFileStream === undefined) return backend;
	const places = createFairBudget(FILE_STREAMS);
	/** Takes a place, and answers what gives it back, once. */
	const place = async (sandboxId: string) => {
		const share = places.share(await accountOf(sandboxId));
		if (!share.take(1))
			throw new KantelError("exhausted", "Too many files are being streamed at once: try again shortly");
		let held = true;
		return () => {
			if (held) share.give(1);
			held = false;
		};
	};
	return {
		...backend,
		async readFileStream(sandboxId, path) {
			const leave = await place(sandboxId);
			try {
				const file = await readFileStream(sandboxId, path);
				return { ...file, body: moving(file.body, idleMs, leave) };
			} catch (error) {
				leave();
				throw error;
			}
		},
		async writeFileStream(sandboxId, path, body, mode) {
			const leave = await place(sandboxId);
			try {
				return await writeFileStream(sandboxId, path, moving(body, idleMs), mode);
			} finally {
				leave();
			}
		},
	};
}

/** `source`, failed once nothing has been taken from it for `idleMs`. `over` is told when it ends, however it does. */
function moving(source: ReadableStream<Uint8Array>, idleMs: number, over?: () => void): ReadableStream<Uint8Array> {
	const reader = source.getReader();
	let idle: ReturnType<typeof setTimeout> | undefined;
	let ended = false;
	const end = () => {
		ended = true;
		if (idle !== undefined) clearTimeout(idle);
		over?.();
	};
	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				idle = setTimeout(stalled, idleMs, controller);
			},
			async pull(controller) {
				try {
					const { done, value } = await reader.read();
					if (ended) return;
					if (done) {
						end();
						return controller.close();
					}
					if (idle !== undefined) clearTimeout(idle);
					idle = setTimeout(stalled, idleMs, controller);
					controller.enqueue(value);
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

	function stalled(controller: ReadableStreamDefaultController<Uint8Array>) {
		const error = new KantelError("unavailable", "The file stopped moving");
		end();
		controller.error(error);
		reader.cancel(error).catch(() => undefined);
	}
}
