/**
 * How many files are streamed through the stack object at once (signed file URLs). That object also holds every account's
 * API and every host's connection, in 128 MB. One stream holds at most its window (`FILE_STREAM_WINDOW_BYTES`, 4 MiB)
 * however slow its reader or its host, as neither side sends past what the other has taken, and one that nobody moves is
 * ended (`FILE_IDLE_MS`); so what is bounded here is how many there are, shared fairly between accounts.
 */
import { KantelError } from "@kantel/contracts";
import type { FileTransferLimits } from "@kantel/hosts/backend";
import { createFairBudget } from "@kantel/hosts/fair-budget";

/** How many files are streamed at once: 24 MiB of windows, as exposed ports' answers may hold. */
export const FILE_STREAMS = 6;

/** A place for each transfer, within `FILE_STREAMS`. `accountOf` says whose part a sandbox's count in. */
export function filePlaces(
	accountOf: (sandboxId: string) => Promise<string>,
): NonNullable<FileTransferLimits["place"]> {
	const places = createFairBudget(FILE_STREAMS);
	return async (sandboxId) => {
		const share = places.share(await accountOf(sandboxId));
		if (!share.take(1))
			throw new KantelError("exhausted", "Too many files are being streamed at once: try again shortly");
		let held = true;
		return () => {
			if (held) share.give(1);
			held = false;
		};
	};
}
