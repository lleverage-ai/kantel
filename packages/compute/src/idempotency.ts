/**
 * Calls made with an `Idempotency-Key`: each does its work once, on whichever gateway, and a retry is answered the
 * first call's answer (STATE-CONTRACT.md, "Idempotency").
 */
import { KantelError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import { refusedBeforeTheMachine } from "./backend.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeStore, StoredIdempotency } from "./store.ts";
import { openAnswer, sealedAnswer } from "./stored-secrets.ts";
import { HOUR_MS, randomId, sha256Hex } from "./util.ts";
import type { GatewayWork } from "./work.ts";

/**
 * How long an idempotency key's claim lasts without a renewal: a gateway that dies mid-call frees its key within this,
 * and a retry then does the work. The holder renews it every `IDEMPOTENCY_RENEW_MS` while the work runs.
 */
export const IDEMPOTENCY_CLAIM_MS = 60_000;
export const IDEMPOTENCY_RENEW_MS = 20_000;
/**
 * How long a completed (or lapsed) idempotency record is kept before expiring: 24 hours outlasts every client, SDK,
 * CLI and webhook retry window while keeping the `idempotency` kind bounded.
 */
export const IDEMPOTENCY_TTL_MS = 24 * 3_600_000;
const IDEMPOTENCY_PRUNE_BATCH = 100;
const IDEMPOTENCY_PRUNE_BATCHES_PER_SWEEP = 5;
const IDEMPOTENCY_PRUNE_PAUSE_MS = 25;
/** A retry of a call whose answer held a secret the deployment had no key to seal, so didn't keep. */
export const ANSWER_WITHHELD =
	"The call with this Idempotency-Key was done, and its answer held a secret this deployment keeps no copy of without " +
	"KANTEL_SECRETS_KEY: look the record up instead, or rotate its secret";
/** A retry of a call that stopped answering or failed part way: it may have taken effect (or yet will), so it is never done again. */
export const CLAIM_LAPSED =
	"A call with this Idempotency-Key didn't finish (it stopped answering, or failed part way), so whether it took effect is " +
	"unknown: check, then use a new key";
/**
 * The errors a call refuses with before it does anything (a check, a state, a limit), which free its Idempotency-Key.
 * `unavailable`, `aborted` and an error that isn't Kantel's may come after an effect, so they keep it.
 */
const REFUSALS: ReadonlySet<string> = new Set([
	"invalid",
	"forbidden",
	"not_found",
	"conflict",
	"refused",
	"exhausted",
	"not_supported",
	"expired",
]);
const refusedBeforeEffects = (error: unknown): boolean =>
	error instanceof KantelError && (REFUSALS.has(error.code) || refusedBeforeTheMachine(error));
/** Whether a stored key is for this request: a key kept before fingerprints were is taken to be. */
const sameRequest = (record: StoredIdempotency, fingerprint: string) =>
	record.fingerprint === undefined || record.fingerprint === fingerprint;
const keyReused = () =>
	new KantelError("refused", "This Idempotency-Key was used for a different request; use a new key for each new call");

/** `value` as JSON with each object's keys in order, so the same request always reads the same. */
export function canonicalJson(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value))
		return `[${value.map((each) => (each === undefined ? "null" : canonicalJson(each))).join(",")}]`;
	const entries = Object.entries(value as { [key: string]: unknown })
		.filter(([, each]) => each !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonicalJson(each)}`).join(",")}}`;
}

export interface IdempotencyOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: GatewayWork;
	/** Seals an answer that holds a secret; without one it isn't kept. */
	readonly sealer?: Sealer;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
}

export interface Idempotency {
	once<T>(
		principal: Principal,
		operation: string,
		input: {
			readonly params?: unknown;
			readonly query?: unknown;
			readonly body?: unknown;
			readonly idempotencyKey?: string;
		},
		work: () => Promise<T>,
		options?: { readonly secret?: true; readonly withhold?: true },
	): Promise<T>;
	sweepIdempotency(): void;
}

export function createIdempotency(options: IdempotencyOptions): Idempotency {
	const { store, now, sealer, requireSealer } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;

	/** Idempotent calls working on this gateway, by their key's ID, with their request's fingerprint. */
	const inflight = new Map<string, { readonly fingerprint: string; readonly promise: Promise<unknown> }>();
	/** Last completed background prune of expired idempotency records (`sweepIdempotency`). */
	let idempotencySweptAt = Number.NEGATIVE_INFINITY;
	let pruningIdempotency = false;

	/** Whether an idempotency record is past its TTL and not a live, unlapsed in-flight claim. */
	const idempotencyExpired = (record: StoredIdempotency, at: number): boolean =>
		record.createdAt + IDEMPOTENCY_TTL_MS <= at && (record.body !== undefined || (record.claimExpiresAt ?? 0) <= at);

	/**
	 * Takes the key's claim for `claim` by inserting it. Answers the first call's stored record when it has answered, and
	 * `true` when the claim is now `claim`'s. A key kept for a different request (another `fingerprint`) is `refused`,
	 * whatever its state. A key another call holds is `conflict`: while it works, retry later; once its claim lapsed (its
	 * gateway stalled or died), for good (`CLAIM_LAPSED`). A lapsed claim is never taken over, because its holder may yet
	 * go on and do the work too: whether it took effect is the caller's to check, under a new key.
	 */
	async function claimKey(id: string, claim: string, fingerprint: string): Promise<StoredIdempotency | true> {
		const at = now();
		const claimed = { id, createdAt: at, fingerprint, claim, claimExpiresAt: at + IDEMPOTENCY_CLAIM_MS };
		// Thrice at most: a claim may be released or an expired record pruned between the insert and the read.
		for (let attempt = 0; attempt < 3; attempt++) {
			if (await store.idempotency.insert(claimed)) return true;
			const found = await store.idempotency.get(id);
			if (found === undefined) continue;
			if (idempotencyExpired(found, now())) {
				await store.idempotency.deleteIf(
					id,
					(current) =>
						current.createdAt === found.createdAt &&
						current.claim === found.claim &&
						current.body === found.body &&
						idempotencyExpired(current, now()),
				);
				continue;
			}
			if (!sameRequest(found, fingerprint)) throw keyReused();
			if (found.body !== undefined) return found;
			if ((found.claimExpiresAt ?? 0) <= now())
				throw new KantelError("conflict", CLAIM_LAPSED, { idempotencyKey: "held" });
			break;
		}
		throw new KantelError(
			"conflict",
			"A call with this Idempotency-Key is still in progress; retry it with the same key once that call has answered",
			{ idempotencyKey: "in_progress" },
		);
	}

	/** The first call's answer again, from its stored record. */
	async function storedAnswer<T>(record: StoredIdempotency): Promise<T> {
		const body = record.body as string;
		if (record.secret === "withheld")
			throw new KantelError("conflict", ANSWER_WITHHELD, { idempotencyKey: "withheld" });
		if (record.secret === "sealed") return JSON.parse(await openAnswer(requireSealer(), record.id, body)) as T;
		return JSON.parse(body) as T;
	}

	/**
	 * Answers an idempotent call's first answer again for the same caller, operation and key, on every gateway. The key is
	 * claimed before the work starts, so only one call does it: a call with the same key while it works waits for it on
	 * this gateway, and is `conflict` on another. The claim is renewed while the work runs and lapses
	 * `IDEMPOTENCY_CLAIM_MS` after the last renewal: a retry of a call whose gateway stalled or died is then `conflict` for
	 * good, never done again under the key, since the stalled call may still finish (`claimKey`). A call refused
	 * before it did anything (`REFUSALS`) releases the key, so a retry does the work; any other failure keeps it, lapsed.
	 *
	 * The key is kept with a fingerprint of the request (its path parameters, query and body), so the same key with a
	 * different request is `refused` rather than answered with another call's answer. An answer that holds a secret
	 * (`secret`), such as a new API key's, is kept sealed with the deployment's secrets key; where there is none it isn't
	 * kept at all, and a retry is `conflict`, saying so, rather than doing the work again.
	 */
	async function once<T>(
		principal: Principal,
		operation: string,
		input: {
			readonly params?: unknown;
			readonly query?: unknown;
			readonly body?: unknown;
			readonly idempotencyKey?: string;
		},
		work: () => Promise<T>,
		options: {
			readonly secret?: true;
			/** Keep no copy of the secret answer, as with no secrets key: for one no retry could sign in to fetch. */
			readonly withhold?: true;
		} = {},
	): Promise<T> {
		const key = input.idempotencyKey;
		if (key === undefined) return work();
		// Each credential its own: a personal token never gets an answer its person, or another of their tokens, was given,
		// which may hold a credential it couldn't make itself (and its default account may differ).
		const caller =
			principal.kind === "key"
				? `key:${principal.keyId}`
				: principal.token !== undefined
					? `pat:${principal.token.id}`
					: `user:${principal.userId}`;
		const id = `${caller}:${operation}:${key}`;
		const fingerprint = await sha256Hex(canonicalJson({ params: input.params, query: input.query, body: input.body }));
		const running = inflight.get(id);
		if (running !== undefined) {
			if (running.fingerprint !== fingerprint) throw keyReused();
			return running.promise as Promise<T>;
		}
		const promise = (async () => {
			const claim = randomId("claim");
			const held = await claimKey(id, claim, fingerprint);
			if (held !== true) return storedAnswer<T>(held);
			const renew = setInterval(() => {
				void store.idempotency
					.update(id, (current) =>
						current.claim === claim && current.body === undefined
							? { ...current, claimExpiresAt: now() + IDEMPOTENCY_CLAIM_MS }
							: undefined,
					)
					.catch(() => undefined);
			}, IDEMPOTENCY_RENEW_MS);
			(renew as { unref?: () => void }).unref?.();
			// Only while the claim is still this call's: one that lapsed (this gateway stalled) and was taken over is the
			// other call's to answer or release, so this one neither deletes nor overwrites what that one keeps.
			const holding = (current: StoredIdempotency) => current.claim === claim && current.body === undefined;
			let answer: T;
			try {
				answer = await work();
			} catch (error) {
				clearInterval(renew);
				// A refusal frees the key, for a retry to do the work. Any other failure may have come after an effect (a write
				// done, a host call sent and never answered): its key stays held, lapsed, so a retry is `CLAIM_LAPSED`.
				if (refusedBeforeEffects(error)) await store.idempotency.deleteIf(id, holding).catch(() => undefined);
				else {
					await store.idempotency
						.update(id, (current) => (holding(current) ? { ...current, claimExpiresAt: 0 } : undefined))
						.catch(() => undefined);
				}
				throw error;
			}
			clearInterval(renew);
			const text = JSON.stringify(answer);
			const kept: Pick<StoredIdempotency, "body" | "secret"> =
				options.secret !== true
					? { body: text }
					: sealer === undefined || options.withhold === true
						? { body: "null", secret: "withheld" }
						: await sealedAnswer(sealer, id, text);
			await store.idempotency.update(id, (current) =>
				holding(current) ? { id, ...kept, fingerprint, createdAt: now() } : undefined,
			);
			return answer;
		})();
		inflight.set(id, { fingerprint, promise });
		try {
			return await promise;
		} finally {
			inflight.delete(id);
		}
	}

	/**
	 * Prunes expired idempotency records (`createdAt < now - IDEMPOTENCY_TTL_MS`) in small indexed batches in the
	 * background, at most once an hour when caught up.
	 */
	function sweepIdempotency(): void {
		if (pruningIdempotency) return;
		if (now() - idempotencySweptAt < HOUR_MS) return;
		pruningIdempotency = true;
		keepGoing(
			(async () => {
				try {
					const before = now() - IDEMPOTENCY_TTL_MS;
					for (let step = 0; step < IDEMPOTENCY_PRUNE_BATCHES_PER_SWEEP && !closed.aborted; step += 1) {
						const removed = await store.pruneIdempotency(before, IDEMPOTENCY_PRUNE_BATCH);
						if (removed < IDEMPOTENCY_PRUNE_BATCH) {
							idempotencySweptAt = now();
							return;
						}
						if (step + 1 < IDEMPOTENCY_PRUNE_BATCHES_PER_SWEEP) {
							await pauseUnlessClosed(IDEMPOTENCY_PRUNE_PAUSE_MS);
						}
					}
				} catch {
					// Retried on the next sweep.
				} finally {
					pruningIdempotency = false;
				}
			})(),
		);
	}

	return { once, sweepIdempotency };
}
