// The console's creates, each with an `Idempotency-Key`: one whose answer was lost on the way back is answered what it
// made when the same form or button is tried again, rather than making a second. Only the last of each kind, and for a
// while, so nothing on screen may promise it. A command's run has a key of its own, kept for as long as the console is
// open (`command-runs.ts` in @kantel/ui), and its notice does promise it.

import { KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { gotNoAnswer, newRequestKey } from "@kantel/ui";

/**
 * What a second go would make two of. Not a move, a recovery or a rename, though their routes take a key: done again
 * later on purpose, they'd be answered the first time's answer and do nothing.
 */
const CREATES = [
	"createSandbox",
	"forkSandbox",
	"saveSnapshot",
	"createApiKey",
	"createPersonalToken",
	"createWebhook",
	"createHostJoinToken",
	"createAccountJoinToken",
	"createOrganisation",
	"createInvite",
	"createEnvironment",
	"createTemplate",
	"createPool",
	"createAccountPool",
	"createStickyDisk",
	"createGithubRunners",
] as const satisfies readonly (keyof KantelClient)[];

/** How long after a lost answer the same create is another go at it, rather than one more. */
const SAME_GO_MS = 10 * 60_000;

/** What Kantel says about a key, for someone who never saw one, by the refusal's `details.idempotencyKey`. */
const KEY_REFUSALS: Readonly<Record<string, string>> = {
	in_progress: "Kantel is still making it. Try again in a moment.",
	held: "Kantel didn't finish, and may have made it. Check the list before you try again.",
	withheld: "Kantel made it, but can't show its secret again. Delete it and make another.",
};

/** The same of a command, which is run and not made. */
export const RUN_REFUSALS: typeof KEY_REFUSALS = {
	in_progress: "Kantel is still starting it.",
	held: "Kantel didn't finish starting it, and it may have run. Check the list before you run it again.",
};

/** What a refusal says of the key it was sent under, if that is what it is about. */
const aboutKey = (error: unknown): string | undefined =>
	error instanceof KantelApiError && error.details?.idempotencyKey !== undefined
		? String(error.details.idempotencyKey)
		: undefined;

/** `error`, in `words` where it is what Kantel says about a key. */
export function inWords(error: unknown, words: typeof KEY_REFUSALS): unknown {
	const said = words[aboutKey(error) ?? ""];
	if (said === undefined || !(error instanceof KantelApiError)) return error;
	return new KantelApiError(error.status, error.code, said, error.details);
}

/**
 * 53 bits of `text`, to know the same again by without keeping it: a call may hold a private key or a password. Not
 * `crypto.subtle`, which plain HTTP doesn't have either.
 */
function digest(text: string): number {
	let [a, b] = [0xdeadbeef, 0x41c6ce57];
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		a = Math.imul(a ^ code, 2_654_435_761);
		b = Math.imul(b ^ code, 1_597_334_677);
	}
	a = Math.imul(a ^ (a >>> 16), 2_246_822_507) ^ Math.imul(b ^ (b >>> 13), 3_266_489_909);
	b = Math.imul(b ^ (b >>> 16), 2_246_822_507) ^ Math.imul(a ^ (a >>> 13), 3_266_489_909);
	return 2 ** 32 * (b & 0x1fffff) + (a >>> 0);
}

/** `api`, whose creates send a key: the last go's while its outcome isn't known and it asked for the same, or a new one. */
export function withCreateKeys(api: KantelClient): KantelClient {
	/** Each one's last go whose outcome isn't known, for `SAME_GO_MS`: its key, and what it asked for by its digest. */
	const lost = new Map<string, { readonly asked: number; readonly key: string }>();
	/** How many times each has been pressed: only the last press's failure is remembered, whatever order they end in. */
	const presses = new Map<string, number>();
	const keyed = (name: (typeof CREATES)[number]) => {
		const call = api[name] as (...args: unknown[]) => Promise<unknown>;
		return async (...args: unknown[]): Promise<unknown> => {
			const asked = digest(JSON.stringify(args));
			const press = (presses.get(name) ?? 0) + 1;
			presses.set(name, press);
			const last = lost.get(name);
			// Taken, so a second press while this one is on its way is one of its own.
			lost.delete(name);
			const key = last?.asked === asked ? last.key : newRequestKey();
			try {
				return await call(...args, { idempotencyKey: key });
			} catch (error) {
				// An answer that can't be read (cut short, or something else's in between) says nothing of what was made.
				const unknown = gotNoAnswer(error) || error instanceof SyntaxError || aboutKey(error) === "in_progress";
				if (unknown && presses.get(name) === press) {
					const go = { asked, key };
					lost.set(name, go);
					setTimeout(() => {
						if (lost.get(name) === go) lost.delete(name);
					}, SAME_GO_MS);
				}
				throw inWords(error, KEY_REFUSALS);
			}
		};
	};
	return { ...api, ...Object.fromEntries(CREATES.map((name) => [name, keyed(name)])) };
}
