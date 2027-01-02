/**
 * Sealing for what the compute plane must keep but never show: environments' protected variable values and secret
 * files, and what it sends to webhooks, telemetry collectors and proxies' upstreams (`stored-secrets.ts`). AES-256-GCM
 * through WebCrypto (`crypto.subtle`), so it runs on Node, Bun and Cloudflare Workers alike.
 *
 * The key is the deployment's `KANTEL_SECRETS_KEY`: 32 bytes, base64. Each value is sealed with a fresh 96-bit IV and
 * with additional data naming where it is kept, `<collection>:<recordId>:<field>` (`sealedAt`), so a sealed value
 * copied into another record or field fails to open rather than turning up there. A sealed value is kept as
 * `{ v: 1, iv, ct, kid }`: the IV and ciphertext in base64, and the ID of the key it was sealed with.
 *
 * To change the key, a deployment is given the others that values may be sealed with (`KANTEL_SECRETS_OTHER_KEYS`): they
 * only open, and what they sealed is sealed again in the background (`resealing.ts`). A value from before keys were
 * named has no `kid`, and opens with whichever key does. The versions that wrote those read a named value too, as they
 * look only at `v`, `iv` and `ct`.
 *
 * Without a key, a store that lasts only as long as the process (memory) seals with a key made at random for the
 * process (`createEphemeralSealer`); a store that outlasts it (SQL) seals nothing, as what it sealed would be
 * unreadable after a restart: the service refuses protected values and secret files there, and keeps webhook secrets and
 * header values in the clear.
 */
import { KantelError } from "@kantel/contracts";
import { base64ToBytes, bytesToBase64 } from "./util.ts";

/** A value sealed with AES-256-GCM: version 1, the IV and the ciphertext with its tag, both base64. */
export interface SealedValue {
	readonly v: 1;
	readonly iv: string;
	readonly ct: string;
	/** The ID of the key it was sealed with (`Sealer.keyIds`). Absent from one sealed before keys were named. */
	readonly kid?: string;
}

/**
 * The collections whose records hold sealed values. A value is sealed only for a place in one of these (`sealedAt`), and
 * `SEALED_IN` (`resealing.ts`) must say where each holds them, so a new kind can't be left on an earlier key.
 */
export type SealedCollection =
	| "webhooks"
	| "telemetry"
	| "proxies"
	| "environments"
	| "bucketSources"
	| "githubRunners"
	| "settings"
	| "idempotency";

/** Where a sealed value is kept, as its additional data. Made by `sealedAt`. */
export type SealedPlace = `${SealedCollection}:${string}:${string}`;

/** Seals values with one key, and opens those it or the deployment's other keys sealed. */
export interface Sealer {
	/** Seals `plain` (UTF-8 for a string) for the place `aad` names (`sealedAt`). */
	seal(plain: string | Uint8Array, aad: SealedPlace): Promise<SealedValue>;
	/** The bytes `seal` was given; `unavailable` when they were sealed with none of the keys or for another place. */
	open(sealed: SealedValue, aad: SealedPlace): Promise<Uint8Array>;
	/** `open`, as UTF-8 text. */
	openText(sealed: SealedValue, aad: SealedPlace): Promise<string>;
	/** The value sealed again if another key sealed it, or undefined when `seal`'s did; `unavailable` as `open`. */
	reseal(sealed: SealedValue, aad: SealedPlace): Promise<SealedValue | undefined>;
	/** The IDs of its keys: the one it seals with, then the others. */
	keyIds(): Promise<readonly [string, ...string[]]>;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
const encoder = new TextEncoder();
export const SECRETS_KEY_SETTING = "KANTEL_SECRETS_KEY";
export const OTHER_KEYS_SETTING = "KANTEL_SECRETS_OTHER_KEYS";

/** Where a sealed value is kept, as its additional data: `<collection>:<recordId>:<field>`. */
export const sealedAt = (collection: SealedCollection, recordId: string, field: string): SealedPlace =>
	`${collection}:${recordId}:${field}`;

/** Whether two sealed values carry the same version, IV and ciphertext (by content, not object identity). */
export const sameSealedValue = (left: SealedValue, right: SealedValue): boolean =>
	left.v === right.v && left.iv === right.iv && left.ct === right.ct;

/**
 * A key's bytes from its text in `setting`. Throws an `Error` that names the setting, never its value, unless it is 32
 * bytes of base64: a deployment should fail to start with a key it can't use, not later on a write.
 */
export function parseSecretsKey(text: string, setting = SECRETS_KEY_SETTING): Uint8Array<ArrayBuffer> {
	const shape = `${setting} must be 32 bytes in base64, such as \`openssl rand -base64 32\` prints`;
	const trimmed = text.trim();
	let bytes: Uint8Array<ArrayBuffer>;
	try {
		bytes = base64ToBytes(trimmed);
	} catch {
		throw new Error(shape);
	}
	if (bytes.byteLength !== KEY_BYTES) throw new Error(shape);
	return bytes;
}

/**
 * `KANTEL_SECRETS_OTHER_KEYS`: keys separated by commas, each as `KANTEL_SECRETS_KEY` is; none when unset or empty.
 * Throws for one that isn't a key, and for any without a `KANTEL_SECRETS_KEY` to seal with.
 */
export function parseOtherKeys(raw: string | undefined, secretsKey: string | undefined): readonly string[] {
	const keys = (raw ?? "").split(",").flatMap((each) => each.trim() || []);
	for (const key of keys) parseSecretsKey(key, `Each key in ${OTHER_KEYS_SETTING}`);
	if (keys.length > 0 && (secretsKey ?? "").trim() === "") {
		throw new Error(`${OTHER_KEYS_SETTING} needs ${SECRETS_KEY_SETTING}, the key to seal with`);
	}
	return keys;
}

interface Key {
	readonly id: string;
	readonly aes: Awaited<ReturnType<typeof crypto.subtle.importKey>>;
}

/**
 * A key and its ID: the first 9 bytes, in base64url, of an HMAC under it of a fixed text, which says nothing of the key
 * to anyone who hasn't got it.
 */
async function importKey(raw: Uint8Array<ArrayBuffer>): Promise<Key> {
	const hmac = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode("kantel secrets key id")));
	return {
		id: bytesToBase64(mac.subarray(0, 9)).replaceAll("+", "-").replaceAll("/", "_"),
		aes: await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]),
	};
}

/** A sealer that seals with the first key and opens with any. */
function sealerOver(raws: readonly [Uint8Array<ArrayBuffer>, ...Uint8Array<ArrayBuffer>[]]): Sealer {
	const [first, ...rest] = raws;
	const keys = Promise.all([importKey(first), ...rest.map(importKey)]);
	// Awaited by every call; a failure here is that call's.
	keys.catch(() => undefined);
	const seal = async (plain: string | Uint8Array, aad: SealedPlace): Promise<SealedValue> => {
		const [{ id, aes }] = await keys;
		const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
		const bytes = typeof plain === "string" ? encoder.encode(plain) : new Uint8Array(plain);
		const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad) }, aes, bytes);
		return { v: 1, iv: bytesToBase64(iv), ct: bytesToBase64(new Uint8Array(ct)), kid: id };
	};
	/** The value's bytes, and the ID of the key that opened it. */
	const opened = async (sealed: SealedValue, aad: SealedPlace) => {
		if (sealed?.v !== 1 || typeof sealed.iv !== "string" || typeof sealed.ct !== "string") {
			throw new KantelError("unavailable", "A sealed value is not in a form this version reads");
		}
		for (const { id, aes } of await keys) {
			if (sealed.kid !== undefined && sealed.kid !== id) continue;
			try {
				const plain = await crypto.subtle.decrypt(
					{ name: "AES-GCM", iv: base64ToBytes(sealed.iv), additionalData: encoder.encode(aad) },
					aes,
					base64ToBytes(sealed.ct),
				);
				return { id, bytes: new Uint8Array(plain) };
			} catch {
				// Another key's, or not one of ours: said below.
			}
		}
		// Only that it didn't open: never the value, nor WebCrypto's reason.
		throw new KantelError(
			"unavailable",
			"A sealed value could not be opened: the deployment's secrets key may have changed",
		);
	};
	const open = async (sealed: SealedValue, aad: SealedPlace) => (await opened(sealed, aad)).bytes;
	return {
		seal,
		open,
		async openText(sealed, aad) {
			return new TextDecoder().decode(await open(sealed, aad));
		},
		async reseal(sealed, aad) {
			const [{ id: own }] = await keys;
			if (sealed.kid === own) return undefined;
			const { id, bytes } = await opened(sealed, aad);
			return id === own ? undefined : seal(bytes, aad);
		},
		async keyIds() {
			const [own, ...others] = await keys;
			return [own.id, ...others.map(({ id }) => id).filter((id) => id !== own.id)];
		},
	};
}

/** A sealer over `KANTEL_SECRETS_KEY`'s text, and the other keys' it opens with; throws at once when one isn't a key. */
export function createSealer(keyText: string, otherKeys: readonly string[] = []): Sealer {
	return sealerOver([parseSecretsKey(keyText), ...otherKeys.map((key) => parseSecretsKey(key, OTHER_KEYS_SETTING))]);
}

/**
 * The deployment's sealer: over its secrets key, or with none, over one made for the process where the records last no
 * longer than it. Undefined with neither: a store that outlasts the process seals nothing without the deployment's key.
 */
export function sealerFor(
	store: { readonly persistent?: boolean },
	secretsKey: string | undefined,
	otherKeys?: readonly string[],
): Sealer | undefined {
	if (secretsKey !== undefined) return createSealer(secretsKey, otherKeys);
	return store.persistent === true ? undefined : createEphemeralSealer();
}

/** A sealer over a key made at random now: only for a store that lasts as long as the process. */
export function createEphemeralSealer(): Sealer {
	return sealerOver([crypto.getRandomValues(new Uint8Array(KEY_BYTES))]);
}
