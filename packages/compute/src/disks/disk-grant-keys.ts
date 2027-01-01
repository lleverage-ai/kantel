/**
 * The key fetch grants (`grants.ts`) are signed with: made, kept sealed, opened to sign, and rotated. It keeps only the
 * private key it last opened.
 *
 * The grant key is one Ed25519 key per control plane, made by the first gateway that needs it and kept sealed with the
 * deployment's secrets key (`StoredSetting` `grantKey`), so every gateway over one database signs with it. Without a
 * secrets key over a persistent store, nothing can be sealed, so there is no grant key: hosts' welcomes carry none and
 * `disk.locate` is refused, as protected values are.
 *
 * The grant key is rotated by an operator (`rotate`) in one conditional write: the new key is published to hosts at
 * once and signs from `GRANT_KEY_PUBLISH_MS` on, so every host has it before a grant it signed reaches one, and the old
 * key is accepted for `GRANT_KEY_OVERLAP_MS` after that, so grants it signed stay good for their lifetime. A gateway
 * that can't open the key that signs (sealed with a secrets key the deployment no longer has) replaces it as it signs,
 * the new key signing at once, as nothing else can sign. Hosts are given every key they accept (`keys`). Nothing is
 * cached across calls but the opened private key: every gateway reads the setting for each grant and welcome, so all
 * sign with the same key. Only signing replaces a key that can't be opened, never a welcome.
 */
import { KantelError } from "@kantel/contracts";
import { type SealedValue, type Sealer, sealedAt } from "../secrets.ts";
import type { ComputeStore, StoredSetting } from "../store.ts";
import { createGrantKey, type DiskGrant, GRANT_TTL_MS, type GrantKey, grantKeyFrom, grantKeyId } from "./grants.ts";

/**
 * A grant key a host accepts grants from: its ID and public key; for one rotated out, until when; for one a rotation
 * published, from when it signs.
 */
export interface GrantKeyView {
	readonly id: string;
	readonly publicKey: string;
	/** When a retired key stops being accepted, in milliseconds since the epoch. */
	readonly until?: number;
	/** When a key a rotation published begins signing, in milliseconds since the epoch. */
	readonly from?: number;
}

/**
 * The control plane's grant keys: the one it signs with and since when, the one a rotation published that signs from
 * `from`, and the retired ones still accepted.
 */
export interface GrantKeyring {
	readonly current: GrantKeyView;
	/** When the current key began signing. */
	readonly since: number;
	readonly next?: GrantKeyView & { readonly from: number };
	readonly retired: readonly (GrantKeyView & { readonly until: number })[];
}

/** The setting the grant key is kept in, and where its private key is sealed. */
const GRANT_KEY = "grantKey";
const GRANT_KEY_AAD = sealedAt("settings", GRANT_KEY, "privateKey");

/**
 * How long a retired grant key is still accepted after it is rotated out: a grant's lifetime, and a minute for a grant
 * a gateway signed with it as another rotated it, and for clocks that differ.
 */
export const GRANT_KEY_OVERLAP_MS = GRANT_TTL_MS + 60_000;

/**
 * How long after a rotation the new key begins signing: until then it is only published, so every connected host has it
 * (told at once, or on a heartbeat's check within a minute) before a grant it signed reaches one.
 */
export const GRANT_KEY_PUBLISH_MS = 3 * 60_000;

/**
 * How long a key must have been signing before a gateway that can't open it replaces it: one made by a gateway with
 * another secrets key only just now is left, so gateways whose secrets keys differ while one is changed don't replace
 * each other's keys on every grant.
 */
export const GRANT_KEY_REPLACE_AFTER_MS = 5 * 60_000;

/** The key that signs at a time, with its sealed private key and since when. */
interface Signing {
	readonly publicKey: string;
	readonly sealed?: SealedValue;
	readonly since: number;
}

/** The kept grant keys at `at`: the one that signs, the one published that doesn't yet, and the retired ones still accepted. */
function keyringAt(
	kept: StoredSetting,
	at: number,
): {
	readonly signing: Signing;
	readonly next?: { readonly publicKey: string; readonly from: number };
	readonly retired: readonly { readonly publicKey: string; readonly until: number }[];
} {
	const live = (kept.retired ?? []).filter((key) => key.until > at);
	const since = kept.since ?? kept.updatedAt;
	if (kept.next !== undefined && kept.next.from <= at) {
		const { publicKey, sealed, from } = kept.next;
		// The published key signs now; the one it replaced is retired from then.
		const retired = [...live, { publicKey: kept.value, until: from + GRANT_KEY_OVERLAP_MS }].filter(
			(key) => key.publicKey !== publicKey && key.until > at,
		);
		return { signing: { publicKey, sealed, since: from }, retired };
	}
	const signing = { publicKey: kept.value, ...(kept.sealed === undefined ? {} : { sealed: kept.sealed }), since };
	const retired = live.filter((key) => key.publicKey !== kept.value);
	return kept.next === undefined
		? { signing, retired }
		: { signing, next: { publicKey: kept.next.publicKey, from: kept.next.from }, retired };
}

/** The kept grant key as it is at `at`: a published key whose time has come signing, and retired keys past theirs gone. */
function settle(kept: StoredSetting, at: number): StoredSetting {
	const { signing, next, retired } = keyringAt(kept, at);
	return {
		id: kept.id,
		value: signing.publicKey,
		...(signing.sealed === undefined ? {} : { sealed: signing.sealed }),
		since: signing.since,
		...(next === undefined || kept.next === undefined ? {} : { next: kept.next }),
		retired,
		updatedAt: kept.updatedAt,
		updatedBy: kept.updatedBy,
	};
}

/**
 * A published key a write replaces, as retired: it may have begun signing on another gateway just before the write
 * landed, so it is accepted for a grant's lifetime after its time came.
 */
const publishedRetired = (settled: StoredSetting): { readonly publicKey: string; readonly until: number }[] =>
	settled.next === undefined
		? []
		: [{ publicKey: settled.next.publicKey, until: settled.next.from + GRANT_KEY_OVERLAP_MS }];

/** What a gateway that couldn't open the kept key saw of it, to replace it only if it is still that. */
const keyOf = (kept: StoredSetting) => JSON.stringify([kept.value, kept.sealed, kept.next]);

/** What `disk.locate` is told while there is no grant key. */
export const GRANT_KEY_UNAVAILABLE =
	"Kantel can't sign fetch grants here: the deployment has no secrets key (KANTEL_SECRETS_KEY) to keep its grant key";

export interface GrantKeysOptions {
	readonly store: Pick<ComputeStore, "settings">;
	readonly now: () => number;
	/** Seals the grant key; absent when nothing can be sealed (a persistent store without a secrets key). */
	readonly sealer: Sealer | undefined;
	/** The grant keys changed here (a rotation, or a key that couldn't be opened replaced): hosts are told them. */
	readonly keysChanged?: () => void;
}

/** `grant`, `keys` and `rotate` are `DiskHolders`' methods of their names. */
export interface GrantKeys {
	/**
	 * Signs a grant whose holders the caller knows (a move's export, kind `sandbox`, which the host registry tracks), for
	 * `GRANT_TTL_MS`. `not_supported` while there can be no grant key.
	 */
	grant(grant: Omit<DiskGrant, "exp" | "kid">): Promise<string>;
	/**
	 * The grant keys, made on first use; undefined while there can be none (no secrets key over a persistent store). A
	 * key that can't be opened here is answered as it is, and replaced by the next grant signed.
	 */
	keys(): Promise<GrantKeyring | undefined>;
	/**
	 * Rotates the grant key: a new one is published to hosts now and signs from `GRANT_KEY_PUBLISH_MS` on, and the one it
	 * replaces is accepted for `GRANT_KEY_OVERLAP_MS` after that. `by` is who asked. `not_supported` while there can be
	 * none.
	 */
	rotate(by: string): Promise<GrantKeyring>;
	/** The key that signs now, opened with `seal`: made when there is none, and replaced when it can't be opened here. */
	signer(seal: Sealer): Promise<GrantKey>;
}

export function createGrantKeys(options: GrantKeysOptions): GrantKeys {
	const { store, now, sealer } = options;

	/** The private key last opened, by its public key and sealed value: opened again only when they change. */
	let opened: { readonly publicKey: string; readonly ct: string; readonly key: Promise<GrantKey> } | undefined;
	function open(seal: Sealer, signing: Signing): Promise<GrantKey> {
		const { publicKey, sealed } = signing;
		if (opened !== undefined && opened.publicKey === publicKey && opened.ct === sealed?.ct) return opened.key;
		const key =
			sealed === undefined
				? Promise.reject(new KantelError("unavailable", "The grant key isn't kept in a form this reads"))
				: seal.open(sealed, GRANT_KEY_AAD).then((privateKey) => grantKeyFrom(publicKey, privateKey));
		opened = { publicKey, ct: sealed?.ct ?? "", key };
		key.catch(() => {
			if (opened?.key === key) opened = undefined;
		});
		return key;
	}

	/** A new key, its private key sealed. */
	async function made(seal: Sealer): Promise<{ readonly key: GrantKey; readonly sealed: SealedValue }> {
		const { key, privateKey } = await createGrantKey();
		return { key, sealed: await seal.seal(privateKey, GRANT_KEY_AAD) };
	}

	/**
	 * Writes `change` over the kept grant key, as it is then, in one conditional write (`update`), and tells hosts when it
	 * wrote: the setting written, or undefined when `change` wrote nothing.
	 */
	async function write(change: (current: StoredSetting) => StoredSetting | undefined) {
		const written = await store.settings.update(GRANT_KEY, change);
		if (written !== undefined) options.keysChanged?.();
		return written;
	}

	/**
	 * The grant key as kept now, made and claimed when there is none (of two gateways making one, the first claim wins),
	 * and the key that signs at `at` opened: replaced when it can't be opened here, sealed with a secrets key the
	 * deployment no longer has (of two gateways replacing it, the first write wins and the other opens that).
	 */
	async function signer(seal: Sealer): Promise<GrantKey> {
		for (let attempt = 0; attempt < 3; attempt++) {
			const kept = await store.settings.get(GRANT_KEY);
			if (kept === undefined) {
				const { key, sealed } = await made(seal);
				const at = now();
				const record: StoredSetting = {
					id: GRANT_KEY,
					value: key.publicKey,
					sealed,
					since: at,
					updatedAt: at,
					updatedBy: "gateway",
				};
				if (await store.settings.insert(record)) {
					opened = { publicKey: key.publicKey, ct: sealed.ct, key: Promise.resolve(key) };
					return key;
				}
				continue;
			}
			const at = now();
			const signing = keyringAt(kept, at).signing;
			try {
				return await open(seal, signing);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "unavailable")) throw error;
				// One a gateway made only just now isn't replaced: gateways whose secrets keys differ (one being changed)
				// would replace each other's in turn. Those with the other key can't sign until they have this one.
				if (signing.since > at - GRANT_KEY_REPLACE_AFTER_MS) throw error;
			}
			const replacement = await made(seal);
			const written = await write((current) => {
				if (keyOf(current) !== keyOf(kept)) return undefined;
				const at = now();
				const settled = settle(current, at);
				// The key that signed until now, and one published that may begin signing before this write lands, are each
				// accepted for a grant's lifetime after they could last have signed.
				const lastSigned = Math.max(at, settled.next?.from ?? at);
				return {
					id: GRANT_KEY,
					value: replacement.key.publicKey,
					sealed: replacement.sealed,
					since: at,
					updatedAt: at,
					updatedBy: "gateway",
					retired: [
						...(settled.retired ?? []).filter((key) => key.publicKey !== settled.value),
						{ publicKey: settled.value, until: lastSigned + GRANT_KEY_OVERLAP_MS },
						...publishedRetired(settled),
					],
				};
			});
			if (written?.value === replacement.key.publicKey) {
				opened = { publicKey: written.value, ct: replacement.sealed.ct, key: Promise.resolve(replacement.key) };
				return replacement.key;
			}
		}
		throw new KantelError("unavailable", "The grant key kept changing as it was read; try again");
	}

	/** The grant keys as kept now, made when there are none; public keys only, so nothing is opened. */
	async function kept(seal: Sealer): Promise<StoredSetting> {
		const found = await store.settings.get(GRANT_KEY);
		if (found !== undefined) return found;
		await signer(seal);
		const made = await store.settings.get(GRANT_KEY);
		if (made === undefined) throw new KantelError("unavailable", "The grant key couldn't be read; try again");
		return made;
	}

	/** The keyring a kept setting holds at `at`, as hosts and the API are given it. */
	async function viewOf(record: StoredSetting, at: number): Promise<GrantKeyring> {
		const { signing, next, retired } = keyringAt(record, at);
		return {
			// While a key is published, the one that signs is accepted until a grant's lifetime after it stops, so a host
			// told of the rotation stops accepting it then even if it hears nothing more.
			current: {
				id: await grantKeyId(signing.publicKey),
				publicKey: signing.publicKey,
				...(next === undefined ? {} : { until: next.from + GRANT_KEY_OVERLAP_MS }),
			},
			since: signing.since,
			...(next === undefined
				? {}
				: { next: { id: await grantKeyId(next.publicKey), publicKey: next.publicKey, from: next.from } }),
			retired: await Promise.all(
				retired.map(async (key) => ({
					id: await grantKeyId(key.publicKey),
					publicKey: key.publicKey,
					until: key.until,
				})),
			),
		};
	}

	return {
		signer,

		async grant(grant) {
			// A move's grant needs a grant key only, whichever of the catalogue's kinds are on.
			if (sealer === undefined) {
				throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			}
			const signing = await signer(sealer);
			return signing.sign({ ...grant, exp: now() + GRANT_TTL_MS });
		},

		async keys() {
			// Wherever a grant can be signed (a move's, at least), so hosts can check it.
			if (sealer === undefined) return undefined;
			// Public keys only, so nothing is opened: a key that can't be opened here is replaced when a grant is signed, not
			// on a welcome, so gateways whose secrets keys differ don't replace it for each other's welcomes.
			return viewOf(await kept(sealer), now());
		},

		async rotate(by) {
			if (sealer === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			// Made first if there is none, so there is one to rotate; a rotation then always writes.
			await kept(sealer);
			const next = await made(sealer);
			// The new key is published now and signs once hosts have had time to be told it. One published and not yet
			// signing is replaced, but still accepted as retired: it may begin signing on another gateway before this lands.
			const written = await write((current) => {
				const at = now();
				const settled = settle(current, at);
				return {
					...settled,
					next: { publicKey: next.key.publicKey, sealed: next.sealed, from: at + GRANT_KEY_PUBLISH_MS },
					retired: [...(settled.retired ?? []), ...publishedRetired(settled)],
					updatedAt: at,
					updatedBy: by,
				};
			});
			if (written === undefined) throw new KantelError("unavailable", "The grant key couldn't be rotated; try again");
			return viewOf(written, now());
		},
	};
}
