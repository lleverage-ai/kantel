/**
 * Changing the deployment's secrets key: where sealed values are kept, sealing again those another key sealed, and which
 * keys the stored values may need. `stored-secrets.ts` goes through the records with this, a page at a time.
 *
 * The keys that may have sealed a stored value are kept by ID in a setting (`sealKeys`), so a gateway knows from one read
 * as it starts whether it lacks one, or has to look: over a copy restored from before a change, too. A gateway adds its
 * own before it looks, and a look at every record that found nothing sealed with another key takes the rest out. A
 * gateway still sealing with an earlier key may seal one behind that look, so while there are other keys the records are
 * looked at again every hour, and it is the word of the gateway started last that counts.
 */
import { fileAad, gitSigningAad, variableAad } from "./environments/environment-forms.ts";
import {
	OTHER_KEYS_SETTING,
	SECRETS_KEY_SETTING,
	type SealedCollection,
	type SealedPlace,
	type SealedValue,
	type Sealer,
	sealedAt,
} from "./secrets.ts";
import type { Collection, ComputeStore, StoredSetting } from "./store.ts";
import { unique } from "./util.ts";

declare const gone: unique symbol;
/** A sealed value `Swap` was given: what it answered. */
type Swapped = SealedValue & { readonly [gone]: true };
type Swap = (sealed: SealedValue, place: SealedPlace) => Swapped;
/** `T` with every sealed value in it given to `Swap`: a record with one left out isn't this, and doesn't compile. */
type AllSwapped<T> = T extends SealedValue
	? Swapped
	: T extends readonly (infer Item)[]
		? readonly AllSwapped<Item>[]
		: T extends object
			? { readonly [K in keyof T]: AllSwapped<T[K]> }
			: T;

type RecordIn<K extends SealedCollection> = ComputeStore[K] extends Collection<infer T> ? T : never;

/** Where each collection's records hold sealed values: the record with each of them swapped. */
const SEALED_IN: {
	readonly [K in SealedCollection]: (record: RecordIn<K>, swap: Swap) => AllSwapped<RecordIn<K>>;
} = {
	webhooks: ({ sealedSecret, ...record }, swap) => ({
		...record,
		...(sealedSecret === undefined
			? {}
			: { sealedSecret: swap(sealedSecret, sealedAt("webhooks", record.id, "secret")) }),
	}),
	telemetry: ({ sealedHeaders, ...record }, swap) => ({
		...record,
		...(sealedHeaders === undefined
			? {}
			: { sealedHeaders: swap(sealedHeaders, sealedAt("telemetry", record.id, "headers")) }),
	}),
	proxies: ({ sealedUpstreamHeaders, ...record }, swap) => ({
		...record,
		...(sealedUpstreamHeaders === undefined
			? {}
			: { sealedUpstreamHeaders: swap(sealedUpstreamHeaders, sealedAt("proxies", record.id, "upstreamHeaders")) }),
	}),
	environments: ({ variables, files, gitSigning, ...record }, swap) => ({
		...record,
		variables: variables.map(({ sealed, ...variable }) => ({
			...variable,
			...(sealed === undefined ? {} : { sealed: swap(sealed, variableAad(record.id, variable.name)) }),
		})),
		files: files.map((file) => ({ ...file, sealed: swap(file.sealed, fileAad(record.id, file.path)) })),
		...(gitSigning === undefined ? {} : { gitSigning: swapSigning(record.id, gitSigning, swap) }),
	}),
	bucketSources: ({ credentials, ...record }, swap) => ({
		...record,
		...(credentials === undefined
			? {}
			: { credentials: swap(credentials, sealedAt("bucketSources", record.id, "credentials")) }),
	}),
	githubRunners: (record, swap) => ({
		...record,
		privateKey: swap(record.privateKey, sealedAt("githubRunners", record.id, "privateKey")),
		webhookSecret: swap(record.webhookSecret, sealedAt("githubRunners", record.id, "webhookSecret")),
	}),
	settings: ({ sealed, next, ...record }, swap) => ({
		...record,
		...(sealed === undefined ? {} : { sealed: swap(sealed, sealedAt("settings", record.id, "privateKey")) }),
		...(next === undefined
			? {}
			: { next: { ...next, sealed: swap(next.sealed, sealedAt("settings", record.id, "privateKey")) } }),
	}),
	// A kept answer is text: the sealed value's JSON.
	idempotency: (record, swap) =>
		record.secret !== "sealed" || record.body === undefined
			? record
			: { ...record, body: JSON.stringify(swap(JSON.parse(record.body), answerAad(record.id))) },
};

function swapSigning(
	environmentId: string,
	{ sealedPassphrase, ...signing }: NonNullable<RecordIn<"environments">["gitSigning"]>,
	swap: Swap,
): AllSwapped<NonNullable<RecordIn<"environments">["gitSigning"]>> {
	return {
		...signing,
		sealedKey: swap(signing.sealedKey, gitSigningAad(environmentId, "privateKey")),
		...(sealedPassphrase === undefined
			? {}
			: { sealedPassphrase: swap(sealedPassphrase, gitSigningAad(environmentId, "passphrase")) }),
	};
}

/** Where a call's kept answer is sealed. */
export const answerAad = (id: string): SealedPlace => sealedAt("idempotency", id, "body");

export const SEALED_COLLECTIONS = Object.keys(SEALED_IN) as readonly SealedCollection[];

/** What a look came to: values sealed again, changed by someone else meanwhile, and left as they couldn't be. */
export interface Resealed {
	resealed: number;
	raced: number;
	failed: number;
}

const SEAL_KEYS = "sealKeys";
/** In the setting: values may be stored from before keys were named, so by any key, until a look has found none. */
const UNNAMED = "?";
const idsIn = (setting: StoredSetting | undefined): readonly string[] => setting?.value.split(" ") ?? [];

export interface Resealing {
	/** Notes the key this gateway seals with, says so if one the values may need is missing; whether to look for them. */
	begin(): Promise<boolean>;
	/** Seals again what another key sealed in one record, only over the values it read, and adds to `counts`. */
	reseal(collection: SealedCollection, record: { readonly id: string }, counts: Resealed): Promise<void>;
	/** After a look at every record since `begin`: says what it came to, and whether to look again, and when. */
	end(counts: Resealed): Promise<"at once" | "later" | "never">;
}

export function createResealing(options: {
	readonly store: Pick<ComputeStore, SealedCollection>;
	readonly sealer: Sealer | undefined;
	readonly now: () => number;
	readonly log: (message: string) => void;
	readonly warn: (message: string) => void;
}): Resealing {
	const { store, sealer, now, log, warn } = options;
	/** The keys the setting held as this look began. */
	let noted: readonly string[] = [];
	let warned = false;

	const setKeys = (change: (ids: readonly string[]) => readonly string[]) =>
		store.settings.update(SEAL_KEYS, (current) => {
			const value = change(idsIn(current)).join(" ");
			return value === current.value ? undefined : { ...current, value, updatedAt: now() };
		});

	async function resealIn<K extends SealedCollection>(kind: K, read: RecordIn<K>, counts: Resealed): Promise<void> {
		const collection = store[kind] as unknown as Collection<RecordIn<K> & { readonly id: string }>;
		const swapIn = (record: RecordIn<K>, swap: (sealed: SealedValue, place: SealedPlace) => SealedValue) =>
			SEALED_IN[kind](record, swap as Swap) as RecordIn<K> & { readonly id: string };
		const found: [SealedValue, SealedPlace][] = [];
		swapIn(read, (sealed, place) => {
			found.push([sealed, place]);
			return sealed;
		});
		// By IV, which is its own for each value.
		const made = new Map<string, SealedValue>();
		for (const [sealed, place] of found) {
			try {
				const again = await sealer?.reseal(sealed, place);
				if (again !== undefined) made.set(sealed.iv, again);
			} catch {
				counts.failed += 1;
			}
		}
		if (made.size === 0) return;
		let swapped = 0;
		await collection.update(read.id, (current) => {
			swapped = 0;
			const next = swapIn(current, (sealed) => {
				const again = made.get(sealed.iv);
				if (again !== undefined) swapped += 1;
				return again ?? sealed;
			});
			return swapped === 0 ? undefined : next;
		});
		counts.resealed += swapped;
		counts.raced += made.size - swapped;
	}

	return {
		async begin() {
			let kept = await store.settings.get(SEAL_KEYS);
			if (sealer === undefined) {
				const ids = idsIn(kept).filter((id) => id !== UNNAMED);
				if (ids.length > 0 && !warned) {
					warned = true;
					warn(
						`${SECRETS_KEY_SETTING} is not set, but stored secrets are sealed (key ${ids.join(", ")}) and can't be read without it: set it again`,
					);
				}
				return false;
			}
			const [own, ...others] = await sealer.keyIds();
			if (kept === undefined) {
				const record = { id: SEAL_KEYS, value: UNNAMED, updatedAt: now(), updatedBy: "gateway" } as const;
				await store.settings.insert(record);
				kept = await store.settings.get(SEAL_KEYS);
			}
			if (!idsIn(kept).includes(own)) kept = (await setKeys((ids) => unique([...ids, own]))) ?? kept;
			noted = idsIn(kept);
			const missing = noted.filter((id) => id !== UNNAMED && id !== own && !others.includes(id));
			if (missing.length > 0 && !warned) {
				warned = true;
				warn(
					`stored secrets were sealed with a key that isn't set now (key ${missing.join(", ")}): those still sealed with it can't be read. Add it to ${OTHER_KEYS_SETTING}, or set them again`,
				);
			}
			return others.length > 0 || noted.some((id) => id !== own);
		},

		reseal: (kind, record, counts) => resealIn(kind, record as RecordIn<typeof kind>, counts),

		async end({ resealed, raced, failed }) {
			const [own, ...others] = (await sealer?.keyIds()) ?? [];
			if (resealed > 0) {
				log(
					`sealed ${resealed} stored secrets again with ${SECRETS_KEY_SETTING}; ${raced + failed} left on another key`,
				);
			}
			if (failed > 0) {
				warn(
					`${failed} stored secrets could not be sealed again with ${SECRETS_KEY_SETTING}: if the key that sealed them isn't set, add it to ${OTHER_KEYS_SETTING}, or set them again`,
				);
				return others.length > 0 ? "later" : "never";
			}
			// Only a look that found none says so: another gateway may have sealed one behind this one's.
			if (resealed + raced > 0) return "at once";
			await setKeys((ids) => ids.filter((id) => id === own || !noted.includes(id)));
			if (others.length === 0) return "never";
			log(`0 stored secrets are left on another key: all are sealed with this gateway's ${SECRETS_KEY_SETTING}`);
			return "later";
		},
	};
}
