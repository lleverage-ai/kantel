/**
 * Access a gateway relays after the call that granted it: tunnels (desktop VNC, CDP, SSH) and exposed ports' requests
 * and WebSockets. Each was given to someone (a key, or a person and their sign-in: the grantee), and lasts only while
 * they still may open the sandbox's access, as the compute API decides (`stillAllowed`).
 *
 * A new tunnel or port request asks first, and is refused when there is no answer. A session already open (a WebSocket,
 * an SSH connection) is held here and asked about again every `intervalMs` (default 2 s): once its grantee's key is
 * revoked, they sign out, they leave the account or lose sight of the sandbox, it is closed. So is a port's, once its
 * sandbox lists the port no more, or the port was hidden or given another exposure since (`stillExposed`). The answers
 * are the compute API's and the relay's records, which every gateway replica shares, so access revoked on one replica
 * ends on all of them within one interval.
 *
 * A question that fails, or isn't answered within `answerMs`, says neither yes nor no: an open session goes on until its
 * last yes is `renewWithinMs` old, and is then closed. No question waits for another, nor does a later look.
 */
import type { ExposureRecord } from "./relay-store.ts";

/** The close code for a session whose grantee lost access, as for a ticket that isn't valid. */
export const RELAY_CLOSE_REVOKED = 4003;
export const RELAY_REVOKED_REASON = "Access to this sandbox was revoked";
/** What a session is told when its right to stay couldn't be renewed in time. */
export const RELAY_UNCHECKED_REASON = "Access to this sandbox couldn't be checked: connect again";

/** How long a question about access may go unanswered: far longer than the database takes when it is well. */
export const RELAY_ANSWER_MS = 5_000;
/**
 * How long a session outlives its last yes while no answer comes: a database's restart or failover, which takes up to
 * about a minute, cuts nobody off. Access can't be revoked in that database meanwhile either, so what this risks is a
 * gateway that alone has lost it, whose sessions outlast a revocation by at most this.
 */
export const RELAY_RENEW_WITHIN_MS = 60_000;

export interface RelayAccessOptions {
	/** Whether `grantee` may still open `sandboxId`'s access (`ComputeService.stillAllowed`). */
	stillAllowed(grantee: string | undefined, sandboxId: string): Promise<boolean>;
	/** Whether a session on a port would be let in now by the exposure it came in by (`PortRouter.stillExposed`). */
	stillExposed(exposure: PortExposure): Promise<boolean>;
	/** How long an answer is reused for new requests; default 1 s. */
	readonly cacheMs?: number;
	readonly intervalMs?: number;
	/** Default `RELAY_ANSWER_MS`. */
	readonly answerMs?: number;
	/** Default `RELAY_RENEW_WITHIN_MS`. */
	readonly renewWithinMs?: number;
	readonly now?: () => number;
	readonly log?: (message: string) => void;
}

/**
 * The exposure a port's session came in by: its name, its token's hash unless it is public, and when it was made, which
 * tells a public one from the next of its name. Absent from a session let in by a gateway from before this was said,
 * which a hosted deploy has beside this one for some minutes (`apps/cloudflare/HOST-OBJECTS.md`).
 */
export type PortExposure = Pick<ExposureRecord, "label" | "tokenHash"> & Partial<Pick<ExposureRecord, "createdAt">>;

/** What tells one exposure from every other: a question about one answers every session with the same key. */
export const exposureKey = ({ label, tokenHash, createdAt }: PortExposure): string =>
	`${label}\n${tokenHash ?? ""}\n${createdAt ?? ""}`;

/** A session held open: `end` closes it. */
export interface RelaySession {
	readonly sandboxId: string;
	readonly grantee?: string;
	/** An exposed port's: held to that exposure too. */
	readonly exposure?: PortExposure;
	/** What it is, for the log: `desktop`, `ssh`, `cdp`, `port 3000`. */
	readonly kind: string;
	end(reason: string): void;
}

export interface RelayAccess {
	/** Whether a new request or session may go ahead; reuses an answer up to `cacheMs` old. */
	allowed(grantee: string | undefined, sandboxId: string): Promise<boolean>;
	/** Holds a session open until the returned function is called (when it closes). */
	track(session: RelaySession): () => void;
	/** Asks about every held session now, and ends those whose grantee lost access or whose last yes is too old. */
	check(): Promise<void>;
	/** The sessions held now. */
	readonly size: number;
	start(): void;
	stop(): void;
}

export function createRelayAccess(options: RelayAccessOptions): RelayAccess {
	const cacheMs = options.cacheMs ?? 1000;
	const intervalMs = options.intervalMs ?? 2000;
	const answerMs = options.answerMs ?? RELAY_ANSWER_MS;
	const renewWithinMs = options.renewWithinMs ?? RELAY_RENEW_WITHIN_MS;
	const now = options.now ?? Date.now;
	const log = options.log ?? ((message: string) => console.error(message));
	/** Each held session, and when it was last known to be allowed. */
	const sessions = new Map<RelaySession, number>();
	const answers = new Map<string, { at: number; allowed: boolean }>();
	/** Questions under way, by what they ask: both `allowed()` and `check()` join one rather than ask it again. */
	const asking = new Map<string, Promise<boolean | undefined>>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const keyOf = (grantee: string | undefined, sandboxId: string) => `${sandboxId}\n${grantee ?? ""}`;

	/** What `question` answers, or undefined when it fails or takes longer than `answerMs`. */
	async function answered(what: string, question: () => Promise<boolean>): Promise<boolean | undefined> {
		let limit: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				question(),
				new Promise<never>((_resolve, reject) => {
					limit = setTimeout(() => reject(new Error(`no answer in ${answerMs} ms`)), answerMs);
				}),
			]);
		} catch (error) {
			log(`[relay] could not check ${what}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		} finally {
			if (limit !== undefined) clearTimeout(limit);
		}
	}

	async function ask(grantee: string | undefined, sandboxId: string): Promise<boolean | undefined> {
		const allowed = await answered(`access to ${sandboxId}`, () => options.stillAllowed(grantee, sandboxId));
		// Refuse a new request rather than let access outlive a revocation the gateway couldn't check.
		answers.set(keyOf(grantee, sandboxId), { at: now(), allowed: allowed === true });
		return allowed;
	}

	/** `question`'s answer, asked once at a time for all the sessions with the same `key`. */
	function once(key: string, question: () => Promise<boolean | undefined>): Promise<boolean | undefined> {
		let answer = asking.get(key);
		if (answer === undefined) {
			answer = question().finally(() => asking.delete(key));
			asking.set(key, answer);
		}
		return answer;
	}

	function end(session: RelaySession, why: string, reason: string): void {
		if (!sessions.delete(session)) return;
		log(`[relay] ended a ${session.kind} session on ${session.sandboxId}: ${why}`);
		try {
			session.end(reason);
		} catch {
			// Already closing.
		}
	}

	/** Asks whether `session` may stay, and ends it on the first no, whatever the other question does. */
	async function look(session: RelaySession): Promise<void> {
		const { grantee, sandboxId, exposure } = session;
		const at = now();
		const endUnless = async (answer: Promise<boolean | undefined>, why: string) => {
			const holds = await answer;
			if (holds === false) end(session, why, RELAY_REVOKED_REASON);
			return holds;
		};
		const holds = await Promise.all([
			endUnless(
				once(`access\n${keyOf(grantee, sandboxId)}`, () => ask(grantee, sandboxId)),
				"its grantee lost access",
			),
			exposure === undefined
				? true
				: endUnless(
						once(`port\n${exposureKey(exposure)}`, () =>
							answered(`a port of ${sandboxId}`, () => options.stillExposed(exposure)),
						),
						"its port is listed no more, or was hidden or exposed again",
					),
		]);
		const renewedAt = sessions.get(session);
		if (renewedAt === undefined) return;
		if (holds.every((each) => each === true)) sessions.set(session, Math.max(renewedAt, at));
		else if (now() - renewedAt >= renewWithinMs) {
			end(session, `its access couldn't be checked for ${renewWithinMs} ms`, RELAY_UNCHECKED_REASON);
		}
	}

	return {
		async allowed(grantee, sandboxId) {
			const key = keyOf(grantee, sandboxId);
			const cached = answers.get(key);
			if (cached !== undefined && now() - cached.at < cacheMs) return cached.allowed;
			return (await once(`access\n${key}`, () => ask(grantee, sandboxId))) === true;
		},
		track(session) {
			// It was let in on a yes just now.
			sessions.set(session, now());
			return () => {
				sessions.delete(session);
			};
		},
		async check() {
			await Promise.all([...sessions.keys()].map(look));
			for (const [key, answer] of answers) if (now() - answer.at > cacheMs * 10) answers.delete(key);
		},
		get size() {
			return sessions.size;
		},
		start() {
			if (timer !== undefined) return;
			timer = setInterval(() => void this.check(), intervalMs);
			(timer as { unref?: () => void }).unref?.();
		},
		stop() {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
		},
	};
}
