/**
 * How much of files on their way may be held in the stack object at once, in one stream (signed file URLs) or in parts.
 * That object also holds every account's API and every host's connection, in 128 MB. A stream holds at most its window
 * (`FILE_STREAM_WINDOW_BYTES`) however slow its reader or its host, as neither side sends past what the other has taken,
 * and a part's call what it sends its host; whatever nobody moves is ended (`FILE_IDLE_MS`). So what is bounded here is
 * those together, shared fairly between accounts.
 */
import { KantelError } from "@kantel/contracts";
import type { FileHeld, FileTransferLimits } from "@kantel/hosts/backend";
import { createFairBudget } from "@kantel/hosts/fair-budget";
import { FILE_PART_CALL_MAX_BYTES, FILE_STREAM_WINDOW_BYTES } from "@kantel/hosts/protocol";

/** The most held at once: as much as exposed ports' answers may. */
export const FILE_BYTES = 24 * 1024 * 1024;
/** What each holds: a call of a part goes as base64. */
export const FILE_HELD: { readonly [held in FileHeld]: number } = {
	stream: FILE_STREAM_WINDOW_BYTES,
	part: Math.ceil(FILE_PART_CALL_MAX_BYTES / 3) * 4,
};
/**
 * How long each waits for room before it is told to come back. A stream's client has other ways to move the file, and
 * kantel sends an upload's bytes unasked after a second. A part's gives the whole file up, before kantel sent a part
 * again. Less than `FILE_IDLE_MS`, so it is told why.
 */
const WAITS_MS: { readonly [held in FileHeld]: number } = { stream: 500, part: 45_000 };

interface Waiter {
	readonly account: string;
	/** Takes its room, if there is any; whether it did. */
	take(): boolean;
}

/** Room for each transfer, within `FILE_BYTES`, in the order they ask. `accountOf` says whose part a sandbox's count in. */
export function filePlaces(
	accountOf: (sandboxId: string) => Promise<string>,
	waitsMs = WAITS_MS,
): NonNullable<FileTransferLimits["place"]> {
	// Streams may last for hours, so room for one call of a part is never theirs: parts always go on, if one at a time.
	const room = createFairBudget(FILE_BYTES - FILE_HELD.part);
	let spare = true;
	const waiting = new Set<Waiter>();
	const serve = () => {
		// Nobody goes before one of their own account's who asked earlier.
		const behind = new Set<string>();
		for (const waiter of waiting) {
			if (!behind.has(waiter.account) && waiter.take()) waiting.delete(waiter);
			else behind.add(waiter.account);
		}
	};
	return async (sandboxId, held, signal) => {
		const account = await accountOf(sandboxId);
		const share = room.share(account);
		const bytes = FILE_HELD[held];
		return new Promise((resolve, reject) => {
			const given = (giveBack: () => void) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", left);
				let mine = true;
				resolve(() => {
					if (!mine) return;
					mine = false;
					giveBack();
					serve();
				});
				return true;
			};
			const waiter: Waiter = {
				account,
				take() {
					if (share.take(bytes)) return given(() => share.give(bytes));
					if (held !== "part" || !spare) return false;
					spare = false;
					return given(() => {
						spare = true;
					});
				},
			};
			const refuse = (error: unknown) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", left);
				waiting.delete(waiter);
				reject(error);
				serve();
			};
			const left = () => refuse(signal?.reason);
			const timer = setTimeout(
				() =>
					refuse(
						new KantelError("exhausted", "Too many files are being streamed at once: try again shortly", {
							retryAfterSeconds: 1,
						}),
					),
				waitsMs[held],
			);
			signal?.addEventListener("abort", left, { once: true });
			if (signal?.aborted) return left();
			waiting.add(waiter);
			serve();
		});
	};
}
