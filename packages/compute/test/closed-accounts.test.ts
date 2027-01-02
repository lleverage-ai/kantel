// What an account keeps beside its sandboxes, as its account closes: the write itself asks whether it is open, on every
// database. With KANTEL_TEST_POSTGRES_URL set, on a real Postgres too, where a write and a close can truly run at once.
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type Collection,
	type ComputeStore,
	createMemoryStore,
	OPERATOR_POOLS,
	type StoredEvent,
	type StoredSandbox,
	type StoredTemplate,
	type StoredTemplateVersion,
	type StoredWebhook,
} from "../src/store.ts";
import { openAccounts } from "./accounts-fixture.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const STORES: readonly { name: string; timeout?: number; open: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", open: async () => createMemoryStore() },
	...testDatabaseKinds().map((kind) => ({
		name: `on ${kind.name}`,
		...(kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs }),
		open: async () => {
			const database = await kind.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	})),
];

type AnyRecord = { readonly id: string };
/** Each kind held, and a record of it with an account's ID. */
const HELD = {
	environments: (accountId, id) => ({ id, accountId, name: id }),
	templates: (accountId, id) => ({ id, accountId, name: id }),
	templateSnapshots: (accountId, id) => ({ id, accountId, state: "queued" }),
	bundles: (accountId, id) => ({ id, accountId }),
	bucketSources: (accountId, id) => ({ id, accountId }),
	webhooks: (accountId, id) => ({ id, accountId }),
	deliveries: (accountId, id) => ({ id, accountId, createdAt: 1 }),
	joinTokens: (accountId, id) => ({ id, accountId }),
	invites: (accountId, id) => ({ id, accountId }),
	fileUrls: (accountId, id) => ({ id, accountId }),
	sandboxSamples: (accountId, id) => ({ id, accountId, samples: [] }),
	githubRunners: (accountId, id) => ({ id, accountId }),
	githubRunnerJobs: (accountId, id) => ({ id, accountId }),
	githubRunnerMachines: (accountId, id) => ({ id, accountId }),
	pools: (accountId, id) => ({ id, owner: accountId, name: id }),
	telemetry: (accountId) => ({ id: accountId }),
	proxies: (accountId) => ({ id: accountId }),
} satisfies { readonly [kind in keyof ComputeStore]?: (accountId: string, id: string) => AnyRecord };
const kinds = Object.keys(HELD) as (keyof typeof HELD)[];
const collectionOf = (store: ComputeStore, kind: keyof typeof HELD) => store[kind] as Collection<AnyRecord>;
const REFUSED = { code: "conflict", message: "This account is being deleted" };

const close = (store: ComputeStore, accountId: string) =>
	store.accounts.update(accountId, (account) => ({ ...account, closedAt: 1 }));

const event = (id: string): StoredEvent => ({
	id,
	type: "sandbox.running",
	accountId: "acc_1",
	createdAt: 1,
	data: {},
});
const hook = {
	id: "whk_1",
	accountId: "acc_1",
	events: ["sandbox.running"],
	enabled: true,
} as unknown as StoredWebhook;

describe.each(STORES)("an account that closes, $name", ({ open, timeout }) => {
	const timed = timeout === undefined ? {} : { timeout };

	it("is given no new record of any kind once it has closed or gone, and keeps what it had", timed, async () => {
		// A name can't pass for the field that closes it.
		const store = await open();
		await openAccounts(store, "acc_1", "acc_2");
		await store.accounts.update("acc_1", (account) => ({ ...account, name: '"closedAt":1' }));
		for (const kind of kinds) expect(await collectionOf(store, kind).insert(HELD[kind]("acc_1", "one"))).toBe(true);
		for (const gone of [false, true]) {
			if (gone) await store.accounts.delete("acc_1");
			else await close(store, "acc_1");
			for (const kind of kinds) {
				const collection = collectionOf(store, kind);
				const before = await collection.list();
				await expect(collection.put(HELD[kind]("acc_1", "late")), kind).rejects.toMatchObject(REFUSED);
				await expect(collection.insert(HELD[kind]("acc_1", "late")), kind).rejects.toMatchObject(REFUSED);
				expect(await collection.list(), kind).toEqual(before);
				// What is there may still change, as its clean-up needs, and its deletion finds it.
				const [record] = before;
				expect(await collection.update(record?.id ?? "", (current) => current), kind).toEqual(record);
			}
		}
		// Another account's, and the deployment's own, go on.
		for (const kind of kinds) expect(await collectionOf(store, kind).insert(HELD[kind]("acc_2", "two"))).toBe(true);
		await store.pools.put({ id: "pool_shared", owner: OPERATOR_POOLS, name: "shared", createdAt: 1 });
		await store.joinTokens.put({ id: "hjt_1", tokenHash: "h", labels: {}, expiresAt: 1, createdAt: 1 });
	});

	it(
		"is given no runner integration, sticky disk or noted policy change then, nor any part of one",
		timed,
		async () => {
			const store = await openAccounts(await open(), "acc_1");
			await close(store, "acc_1");
			const integration = { id: "ghr_1", accountId: "acc_1" } as Parameters<typeof store.connectGithubRunners>[0];
			const key = { id: "key_1", accountId: "acc_1" } as Parameters<typeof store.connectGithubRunners>[1];
			await expect(store.connectGithubRunners(integration, key)).rejects.toMatchObject(REFUSED);
			expect([...(await store.githubRunners.list()), ...(await store.apiKeys.list())]).toEqual([]);

			const disk = { id: "sdk_1", accountId: "acc_1", name: "cache", sizeGb: 1, createdAt: 1, updatedAt: 1 };
			await expect(store.stickyDiskWrites.create(disk)).rejects.toMatchObject(REFUSED);
			expect([...(await store.stickyDisks.list()), ...(await store.stickyDiskNames.list())]).toEqual([]);

			const environment = HELD.environments("acc_1", "env_1") as Parameters<typeof store.environments.insert>[0];
			const note = { id: "pch_1", accountId: "acc_1", createdAt: 1 };
			await expect(store.environments.insert(environment, note)).rejects.toMatchObject(REFUSED);
			expect([...(await store.environments.list()), ...(await store.policyChanges.list())]).toEqual([]);
		},
	);

	it(
		"is given no template then, nor a version of one, but is told which bytes of one are still to go",
		timed,
		async () => {
			const store = await openAccounts(await open(), "acc_1");
			const insert = (id: string) =>
				store.templateWrites.insert(
					{ id, accountId: "acc_1", name: id, version: 1 } as StoredTemplate,
					{ id: `${id}@1`, templateId: id, version: 1 } as StoredTemplateVersion,
				);
			expect(await insert("tpl_1")).toBe(true);
			expect(await insert("tpl_1")).toBe(false);
			await close(store, "acc_1");
			await expect(insert("tpl_late")).rejects.toMatchObject(REFUSED);
			expect((await store.templates.list()).map(({ id }) => id)).toEqual(["tpl_1"]);
			expect((await store.templateVersions.list()).map(({ id }) => id)).toEqual(["tpl_1@1"]);
			// A build that ends after the close, its entry cleared meanwhile, is recorded so that its bytes are deleted.
			const late = { ...HELD.templateSnapshots("acc_1", "tsn_late"), state: "deleting" };
			expect(await collectionOf(store, "templateSnapshots").insert(late)).toBe(true);
		},
	);

	it("keeps no event then, though what the event says is written", timed, async () => {
		const store = await openAccounts(await open(), "acc_1");
		await store.webhooks.put(hook);
		await store.sandboxes.put({ id: "sbx_1", accountId: "acc_1", state: "starting" } as StoredSandbox);
		await store.eventWrites.put([event("evt_1")]);
		await close(store, "acc_1");
		expect(await store.eventWrites.put([event("evt_late")])).toEqual([undefined]);
		const run = (sandbox: StoredSandbox): StoredSandbox => ({ ...sandbox, state: "running" });
		await store.sandboxes.update("sbx_1", run, undefined, {
			events: () => [event("evt_said")],
			stored: async () => undefined,
		});
		expect((await store.sandboxes.get("sbx_1"))?.state).toBe("running");
		expect((await store.events.list()).map(({ id }) => id)).toEqual(["evt_1"]);
		expect((await store.eventOutbox.list()).map(({ id }) => id)).toEqual(["evt_1"]);
	});

	it("keeps no egress entry once closed or gone, and answers whether a batch landed", timed, async () => {
		const store = await openAccounts(await open(), "acc_1", "acc_2");
		const entry = (id: string, accountId: string) => ({
			id,
			sandboxId: "sbx_1",
			accountId,
			at: 1,
			method: "CONNECT",
			host: "example.test",
			port: 443,
			decision: "allowed" as const,
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		});
		expect(await store.egressWrites.append([entry("egr_open", "acc_1")])).toBe(true);
		await close(store, "acc_1");
		expect(await store.egressWrites.append([entry("egr_closed", "acc_1")])).toBe(false);
		await store.accounts.delete("acc_1");
		expect(await store.egressWrites.append([entry("egr_gone", "acc_1")])).toBe(false);
		expect(await store.egressWrites.append([entry("egr_other", "acc_2")])).toBe(true);
		expect((await store.egress.list()).map(({ id }) => id)).toEqual(["egr_open", "egr_other"]);
	});

	it("has each write that races its close, or its writer is told it hasn't", timed, async () => {
		const store = await openAccounts(await open(), "acc_1");
		const ids = Array.from({ length: 30 }, (_, at) => `whk_${at}`);
		const writes = ids.map((id) =>
			store.webhooks.put({ ...hook, id }).then(
				() => [id],
				() => [],
			),
		);
		const [landed] = await Promise.all([Promise.all(writes), close(store, "acc_1")]);
		expect((await store.webhooks.list()).map(({ id }) => id).toSorted()).toEqual(landed.flat().toSorted());
	});
});

it.each(testDatabaseKinds())(
	"a runner integration and its key land together or not at all, whenever the account closes, on $name",
	async (kind) => {
		const database = await kind.open();
		closers.push(() => database.close());
		await migrateComputeStore(database.driver);
		const store = createSqlComputeStore(database.driver);
		// Each statement of the batch sees what is committed as it begins, as on Postgres: the close comes before the `at`th.
		// As soon as they are committed, a broker's pass changes the integration.
		for (const at of [0, 1, 2]) {
			const [accountId, id] = [`acc_${at}`, `ghr_${at}`];
			await openAccounts(store, accountId);
			const between = createSqlComputeStore({
				...database.driver,
				query: (...asked) => database.driver.query(...asked),
				async batchQuery(statements) {
					const answers = [];
					for (const [n, { sql, params }] of statements.entries()) {
						if (n === at) await close(store, accountId);
						answers.push(await database.driver.query(sql, params));
					}
					if (at === statements.length) await close(store, accountId);
					await store.githubRunners.update(id, (latest) => ({ ...latest, reconcileAt: 1 }));
					return answers;
				},
			});
			const integration = { id, accountId } as Parameters<typeof store.connectGithubRunners>[0];
			const key = { id: `key_${at}`, accountId } as Parameters<typeof store.connectGithubRunners>[1];
			const said = await between.connectGithubRunners(integration, key).then(
				() => "stored",
				(error: unknown) => error,
			);
			const stored = [await store.githubRunners.get(id), await store.apiKeys.get(key.id)];
			if (at === 0) expect(said).toMatchObject(REFUSED);
			else expect(said).toBe("stored");
			expect(stored).toEqual(at === 0 ? [undefined, undefined] : [{ ...integration, reconcileAt: 1 }, key]);
		}
	},
	30_000,
);
