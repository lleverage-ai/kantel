/**
 * The secrets an account gives (or is given) for what the control plane sends on its behalf: webhooks' signing secrets,
 * and the header values of its telemetry export and of its egress proxy's upstream. They are kept sealed with the
 * deployment's secrets key (`secrets.ts`), each for its own record and field, and opened only to send with.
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
 */
import { KantelError } from "@kantel/contracts";
import { type SealedValue, type Sealer, sameSealedValue, sealedAt } from "./secrets.ts";
import type { Collection, ComputeStore, StoredProxy, StoredTelemetry, StoredWebhook } from "./store.ts";

export const SEAL_STORED_SETTING = "KANTEL_SEAL_STORED_SECRETS";
export type SealMode = "on" | "off" | "undo";

/** How many records a pass reads at most, on a store that pages (SQL). */
export const SEAL_PAGE = 100;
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
	/** Converts the next page of stored records, when one is due: a step of the background migration. */
	pass(): Promise<void>;
	/** When the next page is due: a past time while pages are left, undefined with `off`. A restart begins at the first. */
	dueAt(): number | undefined;
}

export interface StoredSecretsOptions {
	readonly store: Pick<ComputeStore, "webhooks" | "telemetry" | "proxies">;
	/** Absent, the deployment has no secrets key: values are kept in the clear, and `on` and `undo` are refused. */
	readonly sealer?: Sealer;
	/** Default `off`. */
	readonly mode?: SealMode;
	readonly now?: () => number;
	/** Told what the migration did, never a value. Default none. */
	readonly log?: (message: string) => void;
}

/** Where a record keeps a value, in each form. */
interface Place<T, V> {
	readonly collection: Collection<T & { readonly id: string }>;
	readonly aad: (id: string) => string;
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

	/** Converts one page of a kind's records, newest first; answers where the next begins, when there is one. */
	async function page<T extends { readonly id: string }, V>(
		collection: Collection<T>,
		secret: StoredSecret<T, V>,
		beforeSeq: number | undefined,
	): Promise<number | undefined> {
		const { items, nextBeforeSeq } =
			collection.listNewest === undefined
				? { items: await collection.list(), nextBeforeSeq: undefined }
				: await collection.listNewest(undefined, {
						limit: SEAL_PAGE,
						...(beforeSeq === undefined ? {} : { beforeSeq }),
					});
		for (const record of items) {
			try {
				counts[await secret.convert(record)] += 1;
			} catch {
				counts.failed += 1;
			}
		}
		return nextBeforeSeq;
	}
	const kinds = [
		(beforeSeq?: number) => page(store.webhooks, webhook, beforeSeq),
		(beforeSeq?: number) => page(store.telemetry, telemetry, beforeSeq),
		(beforeSeq?: number) => page(store.proxies, upstream, beforeSeq),
	];
	let kind = 0;
	let before: number | undefined;
	const counts = { converted: 0, none: 0, left: 0, failed: 0 };
	let dueAt = mode === "off" ? undefined : Number.NEGATIVE_INFINITY;
	let passing = false;

	return {
		webhook,
		telemetry,
		upstream,
		async pass() {
			if (dueAt === undefined || passing || now() < dueAt) return;
			passing = true;
			try {
				before = await kinds[kind]?.(before);
				if (before !== undefined) return;
				kind += 1;
				if (kind < kinds.length) return;
				const what = "stored webhook secrets and header values";
				const { converted, left, failed } = counts;
				const done = mode === "on" ? "sealed" : "opened";
				if (converted > 0) options.log?.(`${done} ${converted} ${what}`);
				if (failed > 0) options.log?.(`${failed} ${what} could not be ${done}`);
				// Only a look at every record that found none says so. After one that opened some, or met one sealed as it was
				// being opened, all are looked at again at once.
				const again = mode === "undo" && failed === 0 && converted + left > 0;
				if (mode === "undo" && failed === 0 && !again) {
					options.log?.(`none of the ${what} is sealed now: an older version can read them all`);
				}
				kind = 0;
				Object.assign(counts, { converted: 0, none: 0, left: 0, failed: 0 });
				dueAt = again ? Number.NEGATIVE_INFINITY : now() + SEAL_AGAIN_MS;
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
