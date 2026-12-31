// The console's creates, each with an `Idempotency-Key`: one whose answer was lost on the way back is answered what it
// made when the same form or button is tried again, rather than making a second.

import { KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { gotNoAnswer } from "@kantel/ui";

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

/** Not `crypto.randomUUID`, which a page served over plain HTTP (a self-hosted install's) doesn't have. */
const newKey = (): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** `api`, whose creates send a key: the last go's while its outcome isn't known and it asked for the same, or a new one. */
export function withCreateKeys(api: KantelClient): KantelClient {
	const lost = new Map<string, { readonly asked: string; readonly key: string; readonly at: number }>();
	/** How many times each has been pressed: only the last press's failure is remembered, whatever order they end in. */
	const presses = new Map<string, number>();
	const keyed = (name: (typeof CREATES)[number]) => {
		const call = api[name] as (...args: unknown[]) => Promise<unknown>;
		return async (...args: unknown[]): Promise<unknown> => {
			const asked = JSON.stringify(args);
			const press = (presses.get(name) ?? 0) + 1;
			presses.set(name, press);
			const last = lost.get(name);
			// Taken, so a second press while this one is on its way is one of its own.
			lost.delete(name);
			const key = last?.asked === asked && Date.now() - last.at < SAME_GO_MS ? last.key : newKey();
			try {
				return await call(...args, { idempotencyKey: key });
			} catch (error) {
				const refusal = error instanceof KantelApiError ? String(error.details?.idempotencyKey) : "";
				// An answer that can't be read (cut short, or something else's in between) says nothing of what was made.
				const unknown = gotNoAnswer(error) || error instanceof SyntaxError || refusal === "in_progress";
				if (unknown && presses.get(name) === press) lost.set(name, { asked, key, at: Date.now() });
				const said = KEY_REFUSALS[refusal];
				if (said === undefined || !(error instanceof KantelApiError)) throw error;
				throw new KantelApiError(error.status, error.code, said, error.details);
			}
		};
	};
	return { ...api, ...Object.fromEntries(CREATES.map((name) => [name, keyed(name)])) };
}
