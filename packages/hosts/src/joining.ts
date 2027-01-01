/** A host joining: the tokens that let it, the credential it is given for one, and its connection checked by that. */
import { DEFAULT_HOST_JOIN_COMMAND } from "@kantel/compute";
import { type Clock, KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import { parseHostFacts } from "./facts.ts";
import { hashSecret, secret, shortId } from "./ids.ts";
import type { HostFacts } from "./protocol.ts";
import type { HostRecord, HostStore } from "./store.ts";

export const JOIN_TOKEN_PREFIX = "kth_";
export const HOST_CREDENTIAL_PREFIX = "khc_";

export interface JoinTokenView {
	readonly id: string;
	/** Shown once. */
	readonly token: string;
	readonly command: string;
	readonly expiresAt: number;
}

/** Join tokens kept elsewhere, such as by the compute API, which mints them (`createHostJoinToken`). */
export interface ExternalJoinTokens {
	/**
	 * Whether an account's token, just spent, would still be good. Asked once the host it joined is stored: one whose
	 * account closed meanwhile, or whose maker may no longer add hosts there, is revoked before its credential is handed
	 * back.
	 */
	stillGood?(tokenId: string): Promise<boolean>;
	/**
	 * Spends the token with this SHA-256 hex once: its name and labels, the account an account's join token joins the
	 * host to, and the pool; or undefined if unknown, used or expired.
	 */
	spendJoinToken(
		hash: string,
		hostId: string,
		now: number,
	): Promise<
		| {
				readonly id: string;
				readonly name?: string;
				readonly labels: { readonly [key: string]: string };
				readonly accountId?: string;
				readonly poolId?: string;
		  }
		| undefined
	>;
}

const LABEL_KEY = /^[a-z0-9][a-z0-9._/-]{0,62}$/i;

export function labelsOf(value: unknown): { [key: string]: string } {
	if (value === undefined) return {};
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new KantelError("invalid", "Labels are an object of strings");
	}
	const out: { [key: string]: string } = {};
	for (const [key, label] of Object.entries(value)) {
		if (!LABEL_KEY.test(key) || typeof label !== "string" || label.length > 200) {
			throw new KantelError("invalid", `Label ${key} is not a valid label`);
		}
		out[key] = label;
	}
	return out;
}

export interface JoiningOptions {
	readonly store: HostStore;
	readonly publicUrl: string;
	readonly joinCommand?: string;
	readonly clock: Clock;
	readonly log: (message: string) => void;
}

export interface Joining {
	/** Registration spends join tokens from here from now on, not the registry's own. */
	useJoinTokens(tokens: ExternalJoinTokens): void;
	createJoinToken(input: {
		readonly name?: string;
		readonly labels?: { readonly [key: string]: string };
		readonly expiresInMinutes?: number;
	}): Promise<JoinTokenView>;
	/** Trades a join token for a host ID and its credential (shown once). */
	register(input: {
		readonly token: string;
		readonly name?: string;
		readonly labels?: { readonly [key: string]: string };
		readonly facts?: HostFacts;
	}): Promise<{ readonly hostId: string; readonly credential: string }>;
	/** The host a credential is for, unless it is unknown or revoked. */
	authenticate(credential: string): Promise<HostRecord | undefined>;
}

export function createJoining(options: JoiningOptions): Joining {
	const { store, clock, log } = options;
	let joinTokens: ExternalJoinTokens = store;

	return {
		async createJoinToken(input) {
			const minutes = input.expiresInMinutes ?? 60;
			if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10_080) {
				throw new KantelError("invalid", "expiresInMinutes is between 5 and 10080");
			}
			if (input.name !== undefined && (typeof input.name !== "string" || input.name.length > 100)) {
				throw new KantelError("invalid", "A host's name is at most 100 characters");
			}
			const token = secret(JOIN_TOKEN_PREFIX);
			const now = clock.now();
			const record = {
				id: shortId("hjt"),
				hash: await hashSecret(token),
				...(input.name === undefined ? {} : { name: input.name }),
				labels: labelsOf(input.labels),
				createdAt: now,
				expiresAt: now + minutes * 60_000,
			};
			await store.insertJoinToken(record);
			const url = options.publicUrl.replace(/\/+$/, "");
			const command = (options.joinCommand ?? DEFAULT_HOST_JOIN_COMMAND)
				.replaceAll("{url}", url)
				.replaceAll("{token}", token);
			return { id: record.id, token, command, expiresAt: record.expiresAt };
		},
		useJoinTokens(tokens) {
			joinTokens = tokens;
		},
		async register(input) {
			if (typeof input.token !== "string" || !input.token.startsWith(JOIN_TOKEN_PREFIX)) {
				throw new KantelError("forbidden", "That isn't a host join token");
			}
			const reported = input.facts === undefined ? undefined : parseHostFacts(input.facts);
			if (reported?.ok === false) throw new KantelError("invalid", `facts aren't valid: ${reported.reason}`);
			const facts = reported?.value;
			// All that is said of the host is checked before its token is spent, so the same command works once put right.
			const labels = labelsOf(input.labels);
			const hostId = shortId("host");
			const now = clock.now();
			const token = await joinTokens.spendJoinToken(await hashSecret(input.token), hostId, now);
			if (token === undefined) throw new KantelError("forbidden", "The join token is unknown, used or expired");
			const credential = secret(HOST_CREDENTIAL_PREFIX);
			const name =
				token.name ?? (typeof input.name === "string" && input.name.length > 0 ? input.name.slice(0, 100) : hostId);
			await store.insertHost({
				id: hostId,
				name,
				labels: { ...labels, ...token.labels },
				credentialHash: await hashSecret(credential),
				revoked: false,
				draining: false,
				...(token.accountId === undefined ? {} : { accountId: token.accountId }),
				...(token.poolId === undefined ? {} : { poolId: token.poolId }),
				joinedAt: now,
				...(facts === undefined ? {} : { facts }),
			});
			if (token.accountId !== undefined && joinTokens.stillGood !== undefined) {
				// Asked with the host stored, so that an account closing meanwhile revokes it or is seen here. One that can't be
				// asked is a no: nobody will be given this host's credential.
				const revoke = () => store.updateHost(hostId, (host) => ({ ...host, revoked: true }));
				const good = await joinTokens.stillGood(token.id).catch(async (error: unknown) => {
					await revoke().catch(loggedAs("revoking a host that couldn't join", hostId));
					throw error;
				});
				if (!good) {
					await revoke();
					throw new KantelError("forbidden", "The join token is no longer good");
				}
			}
			const into = token.accountId === undefined ? "" : ` into account ${token.accountId}`;
			log(`[hosts] host ${hostId} (${name}) joined with token ${token.id}${into}`);
			return { hostId, credential };
		},
		async authenticate(credential) {
			if (!credential.startsWith(HOST_CREDENTIAL_PREFIX)) return undefined;
			const host = await store.hostByCredential(await hashSecret(credential));
			return host === undefined || host.revoked ? undefined : host;
		},
	};
}
