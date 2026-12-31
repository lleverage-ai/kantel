/**
 * The secrets an account gives (or is given) for what the control plane sends on its behalf: webhooks' signing secrets,
 * and the header values of its telemetry export and of its egress proxy's upstream. They are kept sealed with the
 * deployment's secrets key (`secrets.ts`), each for its own record and field, and opened only to send with. An upstream's
 * include the credentials its URL was given with (`upstream-credentials.ts`).
 *
 * A record holds a value in one of two forms, and both are always read: in the clear, as every version before this one
 * wrote it, or sealed, which those versions can't read. So whether values are written sealed is the deployment's to say,
 * once every gateway runs a version that reads them (`KANTEL_SEAL_STORED_SECRETS`, `SealMode`):
 *
 *   - `off` (the default): new values are written in the clear, and one sealed already stays sealed.
 *   - `on`: new values are written sealed, and `pass()` seals those stored in the clear, a page at a time.
 *   - `undo`: new values are written in the clear and `pass()` opens the sealed ones, saying when a look at every record
 *     found none: what to do before going back to a version that reads only the clear form. A gateway still at `on` may
 *     seal one behind that look, so it is the word of the last gateway restarted with `undo` that counts.
 *
 * A record holding both is one an older gateway changed after it was sealed, so the clear value is the newer and wins.
 *
 * An answer kept for a call's retries (`StoredIdempotency`) may hold a webhook's secret too. With a secrets key such an
 * answer is written sealed whatever the mode, in a form every version reads, so `on` seals only those kept in the clear
 * before there was a key (or by a version from before they were sealed), and `undo` leaves them.
 *
 * `pass()` also seals again what an earlier secrets key sealed, whatever the mode and wherever it is kept
 * (`resealing.ts`).
 */

import { KantelError } from "@kantel/contracts";
import { ANY_TIME, NEVER } from "./due.ts";
import { answerAad, createResealing, SEALED_COLLECTIONS } from "./resealing.ts";
import {
	type SealedCollection,
	type SealedPlace,
	type SealedValue,
	type Sealer,
	sameSealedValue,
	sealedAt,
} from "./secrets.ts";
import type {
	Collection,
	ComputeStore,
	StoredIdempotency,
	StoredProxy,
	StoredTelemetry,
	StoredWebhook,
} from "./store.ts";

export const SEAL_STORED_SETTING = "KANTEL_SEAL_STORED_SECRETS";
export type SealMode = "on" | "off" | "undo";

/** How many records a pass reads at most, on a store that pages (SQL). */
export const SEAL_PAGE = 100;
/** The same for environments, each of which may hold a megabyte of secret files. */
const SEAL_ENVIRONMENTS_PAGE = 10;
/** How long after every record has been looked at they are looked at again, for what an older gateway wrote since. */
const SEAL_AGAIN_MS = 60 * 60_000;
/** How long a pass whose page couldn't be read waits before it reads it again. */
const SEAL_RETRY_MS = 60_000;

/** `KANTEL_SEAL_STORED_SECRETS`: `on`, `off` or `undo`; unset or empty is `off`. Throws for anything else. */
export function parseSealMode(raw: string | undefined): SealMode {
	const value = raw?.trim().toLowerCase() ?? "";
	if (value === "" || value === "off") return "off";
	if (value === "on" || value === "undo") return value;
	throw new Error(`${SEAL_STORED_SETTING} is \`on\`, \`off\` or \`undo\``);
}

/** What a call's kept answer (`text`, its JSON) holds sealed; `openAnswer` reads its `body`. */
export async function sealedAnswer(
	sealer: Sealer,
	id: string,
	text: string,
): Promise<Pick<StoredIdempotency, "body" | "secret">> {
	return { body: JSON.stringify(await sealer.seal(text, answerAad(id))), secret: "sealed" };
}

export const openAnswer = (sealer: Sealer, id: string, body: string): Promise<string> =>
	sealer.openText(JSON.parse(body) as SealedValue, answerAad(id));

/** The calls whose answers hold a webhook's secret, in a kept answer's ID (`<caller>:<operation>:<key>`). */
const HOLDS_WEBHOOK_SECRET = /:(?:createWebhook|rotateWebhookSecret):/;

type HeaderValues = { readonly [name: string]: string };

/** One secret of one kind of record. */
export interface StoredSecret<T, V> {
	/** The record's value, opened if it is sealed; `unavailable`, saying what to do, when it can't be. */
	open(record: T): Promise<V>;
	/**
	 * Puts `value` in the record with this ID, in the form the deployment writes: made ready first, so that what it answers
	 * can be used inside a store's `update`. Whatever the record held before goes.
	 */
	keep(id: string, value: V): Promise<(record: T) => T>;
	/** Brings one stored record to the form the deployment writes, unless it was written meanwhile. */
	convert(record: T): Promise<Conversion>;
}

/**
 * What came of converting a record: `converted`; `none`, as it has nothing in the other form; or `left`, as someone wrote
 * another value in that form while it was converted.
 */
export type Conversion = "converted" | "none" | "left";

export interface StoredSecrets {
	readonly webhook: StoredSecret<StoredWebhook, string>;
	readonly telemetry: StoredSecret<StoredTelemetry, HeaderValues>;
	readonly upstream: StoredSecret<StoredProxy, HeaderValues>;
	/** Reads which keys the stored values may need, and so whether a page is due: once as the gateway starts. */
	start(): Promise<void>;
	/** Converts the next page of stored records, when one is due: a step of the background migration (a `Duty`). */
	pass(): Promise<void>;
	/**
	 * When the next page is due: a past time while pages are left, `NEVER` with `off` and no other key's values to look
	 * for. A restart begins at the first.
	 */
	dueAt(): number;
}

export interface StoredSecretsOptions {
	readonly store: Pick<ComputeStore, SealedCollection> & { readonly persistent?: boolean };
	/** Absent, the deployment has no secrets key: values are kept in the clear, and `on` and `undo` are refused. */
	readonly sealer?: Sealer;
	/** Default `off`. */
	readonly mode?: SealMode;
	readonly now?: () => number;
	/** Told what the migration did, never a value. Default none. */
	readonly log?: (message: string) => void;
	/** Told what needs the operator, never a value. Default none. */
	readonly warn?: (message: string) => void;
}

/** Where a record keeps a value, in each form. */
interface Place<T, V> {
	readonly collection: Collection<T & { readonly id: string }>;
	readonly aad: (id: string) => SealedPlace;
	/** The value in the clear, or undefined when there is none. */
	readonly clear: (record: T) => V | undefined;
	readonly sealed: (record: T) => SealedValue | undefined;
	readonly put: (record: T, clear: V | undefined, sealed: SealedValue | undefined) => T;
	readonly toText: (value: V) => string;
	readonly fromText: (text: string) => V;
	/** The value of a record that holds none; undefined when it should hold one. */
	readonly none?: V;
	readonly unreadable: string;
}

const filled = (headers: HeaderValues | undefined): HeaderValues | undefined =>
	headers === undefined || Object.keys(headers).length === 0 ? undefined : headers;
const headerText = {
	toText: (headers: HeaderValues) => JSON.stringify(headers),
	fromText: (text: string) => JSON.parse(text) as HeaderValues,
	none: {},
};

export function createStoredSecrets(options: StoredSecretsOptions): StoredSecrets {
	const { store, sealer } = options;
	const mode = options.mode ?? "off";
	const now = options.now ?? (() => Date.now());
	if (mode !== "off" && sealer === undefined) {
		throw new Error(`${SEAL_STORED_SETTING}=${mode} needs KANTEL_SECRETS_KEY, the key they are sealed with`);
	}

	function secretAt<T extends { readonly id: string }, V>(place: Place<T, V>): StoredSecret<T, V> {
		const opened = async (record: T, sealed: SealedValue): Promise<V> => {
			if (sealer === undefined) throw new KantelError("unavailable", place.unreadable);
			try {
				return place.fromText(await sealer.openText(sealed, place.aad(record.id)));
			} catch {
				throw new KantelError("unavailable", place.unreadable);
			}
		};
		return {
			async open(record) {
				const value = place.clear(record);
				if (value !== undefined) return value;
				const sealed = place.sealed(record);
				if (sealed !== undefined) return opened(record, sealed);
				if (place.none === undefined) throw new KantelError("unavailable", place.unreadable);
				return place.none;
			},
			async keep(id, value) {
				const text = place.toText(value);
				const empty = place.none !== undefined && text === place.toText(place.none);
				if (mode !== "on" || sealer === undefined || empty) return (record) => place.put(record, value, undefined);
				const sealed = await sealer.seal(text, place.aad(id));
				return (record) => place.put(record, undefined, sealed);
			},
			async convert(record) {
				const value = place.clear(record);
				const sealed = place.sealed(record);
				let changed: T | undefined;
				let left = false;
				if (mode === "on" && sealer !== undefined && value !== undefined) {
					const text = place.toText(value);
					const made = await sealer.seal(text, place.aad(record.id));
					// Only over the value that was sealed: one written meanwhile is newer, and is converted by its own writer or
					// a later pass.
					changed = await place.collection.update(record.id, (current) => {
						const there = place.clear(current);
						const same = there !== undefined && place.toText(there) === text;
						left = there !== undefined && !same;
						return same ? place.put(current, undefined, made) : undefined;
					});
				} else if (mode === "undo" && value === undefined && sealed !== undefined) {
					const plain = await opened(record, sealed);
					changed = await place.collection.update(record.id, (current) => {
						const there = place.clear(current) === undefined ? place.sealed(current) : undefined;
						const same = there !== undefined && sameSealedValue(there, sealed);
						left = there !== undefined && !same;
						return same ? place.put(current, plain, undefined) : undefined;
					});
				}
				return changed !== undefined ? "converted" : left ? "left" : "none";
			},
		};
	}

	const webhook = secretAt<StoredWebhook, string>({
		collection: store.webhooks,
		aad: (id) => sealedAt("webhooks", id, "secret"),
		clear: (record) => record.secret,
		sealed: (record) => record.sealedSecret,
		put: ({ secret: _secret, sealedSecret: _sealed, ...record }, secret, sealedSecret) => ({
			...record,
			...(secret === undefined ? {} : { secret }),
			...(sealedSecret === undefined ? {} : { sealedSecret }),
		}),
		toText: (secret) => secret,
		fromText: (text) => text,
		unreadable: "The webhook's signing secret can't be read on this deployment: rotate it",
	});
	const telemetry = secretAt<StoredTelemetry, HeaderValues>({
		collection: store.telemetry,
		aad: (id) => sealedAt("telemetry", id, "headers"),
		clear: (record) => filled(record.headers),
		sealed: (record) => record.sealedHeaders,
		// `headers` stays, empty, as an older version reads its names from it.
		put: ({ sealedHeaders: _sealed, ...record }, headers, sealedHeaders) => ({
			...record,
			headers: headers ?? {},
			...(sealedHeaders === undefined ? {} : { sealedHeaders }),
		}),
		...headerText,
		unreadable: "The export's header values can't be read on this deployment: set them again",
	});
	const upstream = secretAt<StoredProxy, HeaderValues>({
		collection: store.proxies,
		aad: (id) => sealedAt("proxies", id, "upstreamHeaders"),
		clear: (record) => filled(record.upstreamHeaders),
		sealed: (record) => record.sealedUpstreamHeaders,
		put: ({ sealedUpstreamHeaders: _sealed, ...record }, upstreamHeaders, sealedUpstreamHeaders) => ({
			...record,
			upstreamHeaders: upstreamHeaders ?? {},
			...(sealedUpstreamHeaders === undefined ? {} : { sealedUpstreamHeaders }),
		}),
		...headerText,
		unreadable: "The upstream proxy's header values can't be read on this deployment: set them again",
	});

	const answers = {
		async convert(record: StoredIdempotency): Promise<Conversion> {
			const { id, body } = record;
			if (sealer === undefined || body === undefined || record.secret !== undefined) return "none";
			if (!HOLDS_WEBHOOK_SECRET.test(id)) return "none";
			const sealed = await sealedAnswer(sealer, id, body);
			const changed = await store.idempotency.update(id, (current) =>
				current.body === body && current.secret === undefined ? { ...current, ...sealed } : undefined,
			);
			return changed !== undefined ? "converted" : "none";
		},
	};

	/** What the mode converts. */
	const converted: { readonly [K in SealedCollection]?: { convert(record: never): Promise<Conversion> } } =
		mode === "off"
			? {}
			: { webhooks: webhook, telemetry, proxies: upstream, ...(mode === "on" ? { idempotency: answers } : {}) };
	const resealing = createResealing({
		store,
		sealer,
		now,
		log: options.log ?? (() => undefined),
		warn: options.warn ?? (() => undefined),
	});
	/** Whether this look also seals again what another key sealed. Only a store that outlasts the process holds any. */
	let reseals = false;
	let started: Promise<void> | undefined;
	let kind = 0;
	let before: number | undefined;
	let counts = { converted: 0, none: 0, left: 0, failed: 0 };
	let resealed = { resealed: 0, raced: 0, failed: 0 };
	let dueAt = mode === "off" && store.persistent !== true ? NEVER : ANY_TIME;
	let passing = false;

	/** Begins a look at every record, unless one is under way. */
	const start = () => {
		started ??= (async () => {
			reseals = store.persistent === true && (await resealing.begin());
			if (mode === "off" && !reseals) dueAt = NEVER;
		})().catch((error: unknown) => {
			started = undefined;
			throw error;
		});
		return started;
	};

	/** Converts one page of a collection's records, newest first; answers where the next begins, when there is one. */
	async function page(name: SealedCollection, beforeSeq: number | undefined): Promise<number | undefined> {
		// Read whole, so what its fields are doesn't matter here.
		const collection = store[name] as unknown as Collection<{ readonly id: string }>;
		const { items, nextBeforeSeq } = await collection.listNewest(undefined, {
			limit: name === "environments" ? SEAL_ENVIRONMENTS_PAGE : SEAL_PAGE,
			...(beforeSeq === undefined ? {} : { beforeSeq }),
		});
		for (const record of items) {
			let outcome: Conversion | "failed" | undefined;
			try {
				outcome = await converted[name]?.convert(record as never);
			} catch {
				outcome = "failed";
			}
			if (outcome !== undefined) counts[outcome] += 1;
			// One converted is sealed with this key now, or no longer sealed; one left is looked at again.
			if (!reseals || outcome === "converted") continue;
			if (outcome === "left") resealed.raced += 1;
			else {
				try {
					await resealing.reseal(name, record, resealed);
				} catch {
					resealed.failed += 1;
				}
			}
		}
		return nextBeforeSeq;
	}

	/** Says what a look at every record came to for the mode, and whether to look again at once. */
	function modeEnded(): boolean {
		if (mode === "off") return false;
		const what = "stored webhook secrets and header values";
		const { converted, left, failed } = counts;
		const done = mode === "on" ? "sealed" : "opened";
		if (converted > 0) options.log?.(`${done} ${converted} ${what}`);
		if (failed > 0) options.log?.(`${failed} ${what} could not be ${done}`);
		if (mode === "on" || failed > 0) return false;
		// Only a look at every record that found none says so. After one that opened some, or met one sealed as it was
		// being opened, all are looked at again at once.
		if (converted + left > 0) return true;
		options.log?.(`none of the ${what} is sealed now: an older version can read them all`);
		return false;
	}

	return {
		webhook,
		telemetry,
		upstream,
		start,
		async pass() {
			if (passing || now() < dueAt) return;
			passing = true;
			try {
				await start();
				const kinds = SEALED_COLLECTIONS.filter((name) => reseals || converted[name] !== undefined);
				const name = kinds[kind];
				if (name === undefined) return;
				before = await page(name, before);
				if (before !== undefined) return;
				kind += 1;
				if (kind < kinds.length) return;
				// Records that couldn't be converted wait with the rest: they never bring the next look forward.
				const forMode = modeEnded() ? "at once" : mode === "off" ? "never" : "later";
				const look = resealed;
				kind = 0;
				counts = { converted: 0, none: 0, left: 0, failed: 0 };
				resealed = { resealed: 0, raced: 0, failed: 0 };
				started = undefined;
				const again = [forMode, reseals ? await resealing.end(look) : "never"];
				dueAt = again.includes("at once") ? ANY_TIME : again.includes("later") ? now() + SEAL_AGAIN_MS : NEVER;
			} catch (error) {
				dueAt = now() + SEAL_RETRY_MS;
				throw error;
			} finally {
				passing = false;
			}
		},
		dueAt: () => dueAt,
	};
}

/**
 * Refuses a change of settings that gives no header values where it would take the saved ones to another origin than
 * they were given for, as they are credentials for it: they are to be given again (or `{}`, for none). It goes by the
 * headers' names, however their values are kept, and names them in the error, never a value.
 */
export function requireSameOrigin(
	saved: { readonly url: string; readonly headerNames: readonly string[] } | undefined,
	next: { readonly url: string; readonly headers?: object | undefined },
	what: string,
): void {
	if (saved === undefined || saved.headerNames.length === 0 || next.headers !== undefined) return;
	if (URL.canParse(saved.url) && new URL(saved.url).origin === new URL(next.url).origin) return;
	throw new KantelError(
		"invalid",
		`${what} is at a different address, and its saved header values are for the old one only: enter ${saved.headerNames.join(", ")} again for the new address, or remove the headers`,
	);
}
