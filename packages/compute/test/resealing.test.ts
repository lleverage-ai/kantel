import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANY_TIME, NEVER } from "../src/due.ts";
import { SEALED_COLLECTIONS } from "../src/resealing.ts";
import type { StoredGithubRunners } from "../src/runners/runner-records.ts";
import { createSealer, parseOtherKeys, type SealedPlace, type SealedValue, type Sealer } from "../src/secrets.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type {
	Collection,
	ComputeStore,
	StoredBucketSource,
	StoredEnvironment,
	StoredProxy,
	StoredSetting,
	StoredTelemetry,
	StoredWebhook,
} from "../src/store.ts";
import { createStoredSecrets } from "../src/stored-secrets.ts";
import { openAccounts } from "./accounts-fixture.ts";

const key = (fill: number) => Buffer.alloc(32, fill).toString("base64");
const OLD = key(7);
const NEW = key(9);
const WRONG = key(5);
const HOUR = 60 * 60_000;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function database(): Promise<ComputeStore> {
	const kind = testDatabaseKinds().find((each) => each.name === "SQLite (node:sqlite)");
	if (kind === undefined) throw new Error("no test database");
	const opened = await kind.open();
	cleanups.push(() => opened.close());
	await migrateComputeStore(opened.driver);
	return createSqlComputeStore(opened.driver);
}

/** A gateway's sealing over `store`, `run` until it has nothing to do at once. */
function gateway(store: ComputeStore, secretsKey: string | undefined, otherKeys: readonly string[] = []) {
	const said: string[] = [];
	const warned: string[] = [];
	const clock = { now: 1_000 };
	const sealer = secretsKey === undefined ? undefined : createSealer(secretsKey, otherKeys);
	const secrets = createStoredSecrets({
		store,
		...(sealer === undefined ? {} : { sealer }),
		now: () => clock.now,
		log: (line) => said.push(line),
		warn: (line) => warned.push(line),
	});
	const run = async () => {
		await secrets.start();
		while (secrets.dueAt() <= clock.now) await secrets.pass();
		return said.splice(0);
	};
	return { secrets, sealer: sealer as Sealer, clock, warned, run };
}

/** Every place a value is kept sealed, as the versions before keys were named wrote them, and how to read each. */
const PLACES: { readonly [place: SealedPlace]: (store: ComputeStore) => Promise<SealedValue | undefined> } = {
	"webhooks:whk_1:secret": async (store) => (await store.webhooks.get("whk_1"))?.sealedSecret,
	"telemetry:acc_1:headers": async (store) => (await store.telemetry.get("acc_1"))?.sealedHeaders,
	"proxies:acc_1:upstreamHeaders": async (store) => (await store.proxies.get("acc_1"))?.sealedUpstreamHeaders,
	"environments:env_1:variables.TOKEN": async (store) => (await store.environments.get("env_1"))?.variables[1]?.sealed,
	"environments:env_1:files./etc/key": async (store) => (await store.environments.get("env_1"))?.files[0]?.sealed,
	"environments:env_1:gitSigning.privateKey": async (store) =>
		(await store.environments.get("env_1"))?.gitSigning?.sealedKey,
	"environments:env_1:gitSigning.passphrase": async (store) =>
		(await store.environments.get("env_1"))?.gitSigning?.sealedPassphrase,
	"bucketSources:bks_1:credentials": async (store) => (await store.bucketSources.get("bks_1"))?.credentials,
	"githubRunners:ghr_1:privateKey": async (store) => (await store.githubRunners.get("ghr_1"))?.privateKey,
	"githubRunners:ghr_1:webhookSecret": async (store) => (await store.githubRunners.get("ghr_1"))?.webhookSecret,
	"settings:grantKey:privateKey": async (store) => (await store.settings.get("grantKey"))?.sealed,
	"idempotency:usr_1:createApiKey:one:body": async (store) =>
		JSON.parse((await store.idempotency.get("usr_1:createApiKey:one"))?.body ?? "null"),
};
const COUNT = Object.keys(PLACES).length + 1; // The grant key a rotation published is at the same place as the first.

/** Puts a record in every collection, with a value of its own sealed in each place it can be. */
async function fill(store: ComputeStore, sealer: Sealer): Promise<void> {
	const at = (place: SealedPlace) => sealer.seal(`secret of ${place}`, place);
	await openAccounts(store, "acc_1");
	await store.webhooks.put({ id: "whk_1", sealedSecret: await at("webhooks:whk_1:secret") } as StoredWebhook);
	await store.telemetry.put({
		id: "acc_1",
		headers: {},
		sealedHeaders: await at("telemetry:acc_1:headers"),
	} as unknown as StoredTelemetry);
	await store.proxies.put({
		id: "acc_1",
		sealedUpstreamHeaders: await at("proxies:acc_1:upstreamHeaders"),
	} as StoredProxy);
	await store.environments.put({
		id: "env_1",
		accountId: "acc_1",
		name: "ci",
		variables: [
			{ name: "PLAIN", protected: false, value: "plain" },
			{ name: "TOKEN", protected: true, sealed: await at("environments:env_1:variables.TOKEN") },
		],
		files: [{ path: "/etc/key", mode: 0o600, sealed: await at("environments:env_1:files./etc/key") }],
		gitSigning: {
			keyId: "K",
			sealedKey: await at("environments:env_1:gitSigning.privateKey"),
			sealedPassphrase: await at("environments:env_1:gitSigning.passphrase"),
		},
		secretsVersion: 4,
	} as unknown as StoredEnvironment);
	await store.bucketSources.put({
		id: "bks_1",
		credentials: await at("bucketSources:bks_1:credentials"),
	} as StoredBucketSource);
	await store.githubRunners.put({
		id: "ghr_1",
		privateKey: await at("githubRunners:ghr_1:privateKey"),
		webhookSecret: await at("githubRunners:ghr_1:webhookSecret"),
	} as StoredGithubRunners);
	await store.settings.put({
		id: "grantKey",
		value: "public",
		sealed: await at("settings:grantKey:privateKey"),
		next: { publicKey: "next", sealed: await at("settings:grantKey:privateKey"), from: 5 },
	} as StoredSetting);
	await store.idempotency.put({
		id: "usr_1:createApiKey:one",
		body: JSON.stringify(await at("idempotency:usr_1:createApiKey:one:body")),
		secret: "sealed",
		createdAt: 1,
	});
}

/** What reads each place: the sealed value, and how. */
async function readAll(store: ComputeStore, open: (sealed: SealedValue, place: SealedPlace) => Promise<string>) {
	for (const [place, read] of Object.entries(PLACES) as [SealedPlace, (typeof PLACES)[SealedPlace]][]) {
		expect(await open((await read(store)) as SealedValue, place), place).toBe(`secret of ${place}`);
	}
	const next = (await store.settings.get("grantKey"))?.next?.sealed as SealedValue;
	expect(await open(next, "settings:grantKey:privateKey")).toBe("secret of settings:grantKey:privateKey");
}

/** How the version before keys were named opens a value, with its one key: kept here as it was. */
const versionBefore = (secretsKey: string) => async (sealed: SealedValue, place: string) => {
	if (sealed?.v !== 1 || typeof sealed.iv !== "string" || typeof sealed.ct !== "string") throw new Error("form");
	const aes = await crypto.subtle.importKey("raw", Buffer.from(secretsKey, "base64"), "AES-GCM", false, ["decrypt"]);
	const additionalData = new TextEncoder().encode(place);
	const iv = Buffer.from(sealed.iv, "base64");
	const plain = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv, additionalData },
		aes,
		Buffer.from(sealed.ct, "base64"),
	);
	return new TextDecoder().decode(plain);
};
/** A sealer as that version's: its values name no key. */
function sealerBefore(secretsKey: string): Sealer {
	const sealer = createSealer(secretsKey);
	return {
		...sealer,
		seal: async (plain, place) => {
			const { kid: _kid, ...sealed } = await sealer.seal(plain, place);
			return sealed;
		},
	};
}

/** Everything in the collections that hold sealed values, as a backup has it, put in a database of its own. */
async function restore(from: ComputeStore): Promise<ComputeStore> {
	const to = await openAccounts(await database(), "acc_1");
	for (const name of SEALED_COLLECTIONS) {
		const [source, target] = [from[name], to[name]] as unknown as Collection<{ id: string }>[];
		for (const record of (await source?.list()) ?? []) await target?.put(record);
	}
	return to;
}

const DONE = `0 stored secrets are left on another key: all are sealed with this gateway's KANTEL_SECRETS_KEY`;
const SEALED = (count: number) => `sealed ${count} stored secrets again with KANTEL_SECRETS_KEY; 0 left on another key`;

describe.each([
	["a version from before keys were named", sealerBefore],
	["this version", createSealer],
])("what %s sealed", (_what, sealerOf) => {
	it("is sealed again with the new key wherever it is kept, nothing else changed, and the old key can go", async () => {
		const store = await database();
		await fill(store, sealerOf(OLD));
		const before = await store.environments.get("env_1");

		const changed = gateway(store, NEW, [OLD]);
		// Read at once, before any is sealed again.
		await readAll(store, changed.sealer.openText);
		expect(await changed.run()).toEqual([SEALED(COUNT), DONE]);
		await readAll(store, createSealer(NEW).openText);
		await expect(readAll(store, createSealer(OLD).openText)).rejects.toMatchObject({ code: "unavailable" });
		const after = await store.environments.get("env_1");
		expect({ ...after, variables: 0, files: 0, gitSigning: 0 }).toEqual({
			...before,
			variables: 0,
			files: 0,
			gitSigning: 0,
		});
		expect(after?.variables[0]).toEqual(before?.variables[0]);
		// Looked at again within the hour, while an earlier key is set.
		expect(changed.secrets.dueAt()).toBe(changed.clock.now + HOUR);

		// Without the old key: nothing to say, and one read rather than a look.
		const alone = gateway(store, NEW);
		await alone.secrets.start();
		expect(alone.secrets.dueAt()).toBe(NEVER);
		expect(alone.warned).toEqual([]);
	});
});

describe("a deployment with one key", () => {
	it("looks once at what it holds, writing none of it, then no more", async () => {
		const store = await database();
		await fill(store, sealerBefore(OLD));
		const before = await store.environments.get("env_1");
		const only = gateway(store, OLD);
		expect(await only.run()).toEqual([]);
		expect(only.warned).toEqual([]);
		expect(await store.environments.get("env_1")).toEqual(before);
		expect(only.secrets.dueAt()).toBe(NEVER);
		// A start after that reads the one setting, and writes nothing.
		const settings = { ...store.settings, get: vi.fn(store.settings.get), update: vi.fn(store.settings.update) };
		const again = gateway({ ...store, settings }, OLD);
		await again.secrets.start();
		expect(again.secrets.dueAt()).toBe(NEVER);
		expect(settings.get).toHaveBeenCalledTimes(1);
		expect(settings.update).not.toHaveBeenCalled();
	});
});

describe("a rollback to the version before", () => {
	it("reads what this one wrote, before the key is changed and after", async () => {
		const store = await database();
		const { sealer } = gateway(store, OLD);
		await fill(store, sealer);
		await readAll(store, versionBefore(OLD));
		await gateway(store, NEW, [OLD]).run();
		await readAll(store, versionBefore(NEW));
	});

	it("can be made ready half way through, by changing the keys back", async () => {
		const store = await database();
		await fill(store, createSealer(OLD));
		const half = gateway(store, NEW, [OLD]);
		for (let pass = 0; pass < 4; pass++) await half.secrets.pass();
		await expect(readAll(store, versionBefore(OLD))).rejects.toThrow();
		await expect(readAll(store, versionBefore(NEW))).rejects.toThrow();
		expect((await gateway(store, OLD, [NEW]).run()).at(-1)).toBe(DONE);
		await readAll(store, versionBefore(OLD));
	});
});

describe("two gateways at once", () => {
	it("each read what the other seals, one is stopped half way, and the last one started ends it", async () => {
		const store = await database();
		await fill(store, createSealer(OLD));
		// Every gateway opens with the new key before any seals with it.
		const [first, second] = [gateway(store, OLD, [NEW]), gateway(store, OLD, [NEW])];
		await Promise.all([first.run(), second.run()]);

		// The first is restarted with the new key, and stopped half way through its look.
		const changed = gateway(store, NEW, [OLD]);
		for (let pass = 0; pass < 4; pass++) await changed.secrets.pass();
		for (const { sealer } of [changed, second]) await readAll(store, sealer.openText);

		// Started again, it ends. The second, still on the old key, then seals one behind it.
		const restarted = gateway(store, NEW, [OLD]);
		expect((await restarted.run()).at(-1)).toBe(DONE);
		const place = "webhooks:whk_2:secret";
		const late = { id: "whk_2", sealedSecret: await second.sealer.seal("late", place) } as StoredWebhook;
		await store.webhooks.put(late);
		expect(await restarted.sealer.openText(late.sealedSecret as SealedValue, place)).toBe("late");

		// Its own restart, the last, finds that one.
		expect(await gateway(store, NEW, [OLD]).run()).toEqual([SEALED(1), DONE]);
		const kept = (await store.webhooks.get("whk_2"))?.sealedSecret as SealedValue;
		expect(await createSealer(NEW).openText(kept, place)).toBe("late");
	});

	it("both sealing the same records again leave every one readable with the new key alone", async () => {
		const store = await database();
		await fill(store, createSealer(OLD));
		await Promise.all([gateway(store, NEW, [OLD]).run(), gateway(store, NEW, [OLD]).run()]);
		await readAll(store, createSealer(NEW).openText);
	});

	it("leave a value set again while it was being sealed as it was set", async () => {
		const store = await database();
		await fill(store, createSealer(OLD));
		const place = "environments:env_1:variables.TOKEN";
		const { update } = store.environments;
		let raced = false;
		store.environments.update = async (id, change) => {
			if (!raced) {
				raced = true;
				const sealed = await createSealer(OLD).seal("set again", place);
				await update(id, (current) => ({
					...current,
					variables: current.variables.map((each) => (each.name === "TOKEN" ? { ...each, sealed } : each)),
				}));
			}
			return update(id, change);
		};
		const changed = gateway(store, NEW, [OLD]);
		expect(await changed.run()).toEqual([
			`sealed ${COUNT - 1} stored secrets again with KANTEL_SECRETS_KEY; 1 left on another key`,
			SEALED(1),
			DONE,
		]);
		const kept = (await store.environments.get("env_1"))?.variables[1]?.sealed as SealedValue;
		expect(await createSealer(NEW).openText(kept, place)).toBe("set again");
	});
});

describe("without the key that stored values need", () => {
	it("says so as it starts, names no secret, and loses nothing: with the key back, all are sealed again", async () => {
		const store = await database();
		await fill(store, createSealer(OLD));
		await gateway(store, OLD).run();
		for (const [secretsKey, others] of [
			[undefined, []],
			[NEW, []],
			[NEW, [WRONG]],
		] as const) {
			const lacking = gateway(store, secretsKey, others);
			await lacking.secrets.start();
			expect(lacking.warned).toEqual([expect.stringMatching(/KANTEL_SECRETS_(OTHER_KEYS|KEY is not set)/)]);
			await lacking.run();
			if (secretsKey !== undefined) {
				expect(lacking.warned.at(-1)).toContain(`${COUNT} stored secrets could not be sealed again`);
			}
			const everything = lacking.warned.join("\n");
			for (const text of [OLD, NEW, WRONG, "secret of"]) expect(everything).not.toContain(text);
			// Tried again within the hour with another key set, and otherwise only by the next start, as nothing would change.
			expect(lacking.secrets.dueAt()).toBe(others.length > 0 ? lacking.clock.now + HOUR : NEVER);
		}
		expect(await gateway(store, NEW, [WRONG, OLD]).run()).toEqual([SEALED(COUNT), DONE]);
		await readAll(store, createSealer(NEW).openText);
	});

	it("says so over a copy restored from before the change, and seals it again once given the earlier key", async () => {
		const store = await database();
		await fill(store, createSealer(OLD));
		await gateway(store, OLD).run();
		const copy = await restore(store);
		await gateway(store, NEW, [OLD]).run();

		const lacking = gateway(copy, NEW);
		await lacking.secrets.start();
		expect(lacking.warned).toEqual([expect.stringContaining("sealed with a key that isn't set now")]);
		expect(lacking.secrets.dueAt()).toBe(ANY_TIME);
		expect(await gateway(copy, NEW, [OLD]).run()).toEqual([SEALED(COUNT), DONE]);
		await readAll(copy, createSealer(NEW).openText);
	});
});

it("tries a look again when the store fails as it ends, from the first record", async () => {
	const store = await database();
	await fill(store, createSealer(OLD));
	const changed = gateway(store, NEW, [OLD]);
	const { update } = store.settings;
	let writes = 0;
	store.settings.update = (id, change) => {
		// The first look notes its key as it begins; the second takes the old one out as it ends.
		if (id === "sealKeys" && ++writes === 2) return Promise.reject(new Error("the store is away"));
		return update(id, change);
	};
	await expect(changed.run()).rejects.toThrow("the store is away");
	changed.clock.now += 60_000;
	expect((await changed.run()).at(-1)).toBe(DONE);
});

describe("KANTEL_SECRETS_OTHER_KEYS", () => {
	it("is any number of keys separated by commas, checked as KANTEL_SECRETS_KEY is, with a key to seal with", () => {
		expect(parseOtherKeys(undefined, undefined)).toEqual([]);
		expect(parseOtherKeys(" ", OLD)).toEqual([]);
		expect(parseOtherKeys(` ${OLD}, ${WRONG},`, NEW)).toEqual([OLD, WRONG]);
		expect(() => parseOtherKeys(OLD, "")).toThrow(/KANTEL_SECRETS_OTHER_KEYS needs KANTEL_SECRETS_KEY/);
		expect(() => parseOtherKeys(`${OLD},hunter2`, NEW)).toThrow(/^Each key in KANTEL_SECRETS_OTHER_KEYS must be 32/);
		expect(() => parseOtherKeys("hunter2", NEW)).not.toThrow(/hunter2/);
	});

	it("may name the key that seals too, which then counts as no other", async () => {
		const [own, ...others] = await createSealer(OLD, [OLD]).keyIds();
		expect(others).toEqual([]);
		expect((await createSealer(OLD).seal("x", "webhooks:whk_1:secret")).kid).toBe(own);
		expect(await createSealer(NEW, [OLD]).keyIds()).toContain(own);
	});
});
