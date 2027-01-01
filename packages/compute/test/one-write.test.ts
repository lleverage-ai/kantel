// What must land together: a sandbox's change and the event that says so, a fork's sandboxes, an organisation and its
// owner, and a join token's use under a membership that still stands. In each store, with the write failing part-way;
// and through the API, with the gateway stopping straight after each change of a sandbox's state. With
// KANTEL_TEST_POSTGRES_URL set, on Postgres too, where two writes can truly run at once.
import { createKantelClient, type KantelClient } from "@kantel/api/sdk";
import type { SqlDriver } from "@kantel/sql";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STOP_LEASE_MS } from "../src/due.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { joinTokenSpender } from "../src/join-tokens.ts";
import type { StoredGithubRunners } from "../src/runners/github-runners.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	OUTBOX_GRACE_MS,
	type Says,
	type StoredAccount,
	type StoredApiKey,
	type StoredDeletion,
	type StoredEvent,
	type StoredMember,
	type StoredPolicyChange,
	type StoredProxy,
	type StoredSandbox,
	type StoredWebhook,
} from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { openAccounts } from "./accounts-fixture.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** A record no store can write: the databases refuse its name (`refuse`), and memory can't copy what it holds. */
const UNWRITABLE = "unwritable";

/** Has the database refuse any record whose JSON has `UNWRITABLE` in it, as it is inserted or changed. */
async function refuse(driver: SqlDriver): Promise<void> {
	if (driver.dialect === "postgres") {
		await driver.query(
			`CREATE FUNCTION refuse_it() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`,
		);
		await driver.query(
			`CREATE TRIGGER refuse BEFORE INSERT OR UPDATE ON compute_api_records FOR EACH ROW
				WHEN (NEW.data LIKE '%${UNWRITABLE}%') EXECUTE FUNCTION refuse_it()`,
		);
		return;
	}
	for (const how of ["INSERT", "UPDATE"]) {
		await driver.query(
			`CREATE TRIGGER refuse_${how} BEFORE ${how} ON compute_api_records WHEN NEW.data LIKE '%${UNWRITABLE}%'
				BEGIN SELECT RAISE(ABORT, 'refused'); END`,
		);
	}
}

const STORES: readonly {
	readonly name: string;
	readonly timeout?: number;
	readonly open: () => Promise<ComputeStore>;
}[] = [
	{ name: "in memory", open: async () => createMemoryStore() },
	...testDatabaseKinds().map((kind) => ({
		name: `on ${kind.name}`,
		...(kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs }),
		open: async () => {
			const database = await kind.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			await refuse(database.driver);
			return createSqlComputeStore(database.driver);
		},
	})),
];

const sandbox = (id: string, over: Partial<StoredSandbox> = {}): StoredSandbox =>
	({
		id,
		accountId: "acc_1",
		name: id,
		state: "starting",
		type: "microvm",
		labels: {},
		runs: [],
		capabilities: {},
		createdAt: 1,
		...over,
	}) as unknown as StoredSandbox;
/** One no store can write. */
const unwritable = (id: string) =>
	sandbox(id, { name: UNWRITABLE, labels: { copied: (() => undefined) as unknown as string } });

const hook = (id: string, events: StoredWebhook["events"]): StoredWebhook => ({
	id,
	accountId: "acc_1",
	name: id,
	url: `https://hooks.example/${id}`,
	events,
	enabled: true,
	createdAt: 1,
	secret: "whsec_AAAA",
	consecutiveFailures: 0,
});

describe.each(STORES)("one write, $name", ({ open, timeout }) => {
	const timed = timeout === undefined ? {} : { timeout };

	/** Says an event of each of `types`, and what was told once they had landed. */
	function saying(types: readonly StoredEvent["type"][], data: StoredEvent["data"] = {}) {
		let made = 0;
		const told: { id: string; sandboxId: string; wanted: string[] | undefined }[] = [];
		const says: Says = {
			events: (written, was) =>
				types.map((type) => ({
					id: `evt_${++made}`,
					type,
					accountId: written.accountId,
					sandboxId: written.id,
					createdAt: 5,
					data: { ...data, state: written.state, previousState: was.state },
				})),
			stored: async (event, of, wanted) => {
				told.push({ id: event.id, sandboxId: of.id, wanted: wanted?.map((webhook) => webhook.id) });
			},
		};
		return { says, told };
	}

	it(
		"stores a sandbox's change with the events it says, and the outbox record of one a webhook wants",
		timed,
		async () => {
			const store = await openAccounts(await open(), "acc_1");
			await store.webhooks.put(hook("whk_1", ["sandbox.running"]));
			await store.sandboxes.put(sandbox("sbx_1"));
			const first = saying(["sandbox.running", "sandbox.degraded"]);
			const running = await store.sandboxes.update(
				"sbx_1",
				(current) => ({ ...current, state: "running" }),
				undefined,
				first.says,
			);
			expect(running).toEqual(await store.sandboxes.get("sbx_1"));
			const events = await store.events.list();
			expect(events.map((event) => [event.type, event.data.previousState, event.data.state])).toEqual([
				["sandbox.running", "starting", "running"],
				["sandbox.degraded", "starting", "running"],
			]);
			expect((await store.eventOutbox.list()).map((record) => record.id)).toEqual([events[0]?.id]);
			// Told of each once, with the webhooks that want it, where the write read them.
			expect(first.told.map(({ id }) => id)).toEqual(events.map(({ id }) => id));
			expect(first.told[1]?.wanted).toEqual([]);
			expect(first.told[0]?.wanted ?? ["whk_1"]).toEqual(["whk_1"]);

			// From the caller's own copy, as it is and as it no longer is: one event of each change, either way.
			for (const expected of [running, running]) {
				await store.sandboxes.update(
					"sbx_1",
					(current) => ({ ...current, reason: `${current.reason ?? ""}.` }),
					expected,
					saying(["sandbox.recovered"], { reason: "again" }).says,
				);
			}
			expect((await store.sandboxes.get("sbx_1"))?.reason).toBe("..");
		},
	);

	it(
		"stores neither a sandbox's change nor its event where either can't be, and no event of a change not made",
		timed,
		async () => {
			const store = await openAccounts(await open(), "acc_1");
			await store.webhooks.put(hook("whk_1", ["sandbox.deleted"]));
			const before = sandbox("sbx_1", { state: "deleting" });
			await store.sandboxes.put(before);
			const deleted = (current: StoredSandbox): StoredSandbox => ({ ...current, state: "deleted" });
			const bad = saying(["sandbox.deleted"], { reason: UNWRITABLE, name: (() => undefined) as unknown as string });
			await expect(store.sandboxes.update("sbx_1", deleted, undefined, bad.says)).rejects.toThrow();
			await expect(store.sandboxes.update("sbx_1", deleted, before, bad.says)).rejects.toThrow();
			expect(await store.sandboxes.get("sbx_1")).toEqual(before);
			expect(bad.told).toEqual([]);

			const refused = saying(["sandbox.deleted"]);
			expect(await store.sandboxes.update("sbx_1", () => undefined, undefined, refused.says)).toBeUndefined();
			expect(await store.sandboxes.update("sbx_none", deleted, undefined, refused.says)).toBeUndefined();
			expect(await store.events.list()).toEqual([]);
			expect(await store.eventOutbox.list()).toEqual([]);
		},
	);

	it("says one event of several changes at once, of which one is made", timed, async () => {
		const store = await openAccounts(await open(), "acc_1");
		await store.sandboxes.put(sandbox("sbx_1", { state: "deleting" }));
		const says = saying(["sandbox.deleted"]).says;
		await Promise.all(
			Array.from({ length: 8 }, () =>
				store.sandboxes.update(
					"sbx_1",
					(current) => (current.state === "deleting" ? { ...current, state: "deleted" } : undefined),
					undefined,
					says,
				),
			),
		);
		expect(await store.events.list()).toHaveLength(1);
	});

	it.each([undefined, 10])("stores new sandboxes all or not at all, with a limit of %s", timed, async (limit) => {
		const store = await open();
		const booting = { heartbeatAt: 1 };
		const three = ["sbx_1", "sbx_2", "sbx_3"].map((id) => sandbox(id, { booting }));
		for (const failing of [0, 1, 2]) {
			const batch = three.map((one, at) => (at === failing ? unwritable(one.id) : one));
			await expect(store.insertSandboxesWithinLimit(batch, "acc_1", limit)).rejects.toThrow();
		}
		expect(await store.sandboxes.list()).toEqual([]);
		expect(await store.insertSandboxesWithinLimit(three, "acc_1", limit)).toBe(true);
		const ids = async () => (await store.sandboxes.list()).map(({ id }) => id);
		expect(await ids()).toEqual(["sbx_1", "sbx_2", "sbx_3"]);
		// Past the limit, none of them.
		const more = ["sbx_4", "sbx_5"].map((id) => sandbox(id, { booting, createdOwed: true }));
		expect(await store.insertSandboxesWithinLimit(more, "acc_1", 4)).toBe(false);
		expect(await ids()).toHaveLength(3);
		// Withdrawn together, but for one whose event has been said.
		expect(await store.insertSandboxesWithinLimit(more, "acc_1", undefined)).toBe(true);
		const withdrawn = await store.withdrawSandboxes(["sbx_1", "sbx_4", "sbx_5", "sbx_none"]);
		expect(withdrawn.map(({ id }) => id).toSorted()).toEqual(["sbx_4", "sbx_5"]);
		expect(await ids()).toEqual(["sbx_1", "sbx_2", "sbx_3"]);
	});

	it(
		"lets creates, forks and starts at once take the places there are and no more, telling each truly",
		timed,
		async () => {
			const store = await open();
			const booting = { heartbeatAt: 1 };
			const starting = (current: StoredSandbox): StoredSandbox => ({ ...current, state: "starting", booting });
			const ids = Array.from({ length: 6 }, (_, at) => at);
			for (const at of ids) await store.sandboxes.put(sandbox(`sbx_stopped_${at}`, { state: "stopped" }));
			const limit = 7;
			const told = await Promise.all(
				ids.flatMap((at) => [
					store
						.insertSandboxesWithinLimit([sandbox(`sbx_made_${at}`, { booting })], "acc_1", limit)
						.then((made) => (made ? [`sbx_made_${at}`] : [])),
					store
						.insertSandboxesWithinLimit(
							[sandbox(`sbx_fork_${at}_a`, { booting }), sandbox(`sbx_fork_${at}_b`, { booting })],
							"acc_1",
							limit,
						)
						.then((made) => (made ? [`sbx_fork_${at}_a`, `sbx_fork_${at}_b`] : [])),
					store
						.updateSandboxWithinLimit(`sbx_stopped_${at}`, starting, limit)
						.then((moved) => (moved === "full" || moved === undefined ? [] : [moved.id])),
				]),
			);
			const holding = (await store.sandboxes.list({ state: "starting" })).map(({ id }) => id);
			expect(told.flat().toSorted()).toEqual(holding.toSorted());
			expect(holding.length).toBeLessThanOrEqual(limit);
			// A pair can be refused the last place, which one takes.
			expect(holding.length).toBeGreaterThanOrEqual(limit - 1);
			expect(await store.countActiveSandboxes("acc_1")).toBe(holding.length);
		},
	);

	it("starts a sandbox once of several starts at once, and redoes one another change came before", timed, async () => {
		const store = await open();
		await store.sandboxes.put(sandbox("sbx_1", { state: "stopped" }));
		const start = (at: number) =>
			store.updateSandboxWithinLimit(
				"sbx_1",
				(current) =>
					current.state === "stopped" ? { ...current, state: "starting", booting: { heartbeatAt: at } } : undefined,
				1,
			);
		const [renamed, ...started] = await Promise.all([
			store.sandboxes.update("sbx_1", (current) => ({ ...current, name: "renamed" })),
			...Array.from({ length: 6 }, (_, at) => start(at)),
		]);
		expect(renamed?.name).toBe("renamed");
		const [won, ...others] = started.filter((answer) => answer !== undefined);
		expect(others).toEqual([]);
		expect(await store.sandboxes.get("sbx_1")).toMatchObject({
			name: "renamed",
			state: "starting",
			booting: won === "full" ? undefined : won?.booting,
		});
	});

	const organisation = (id: string, over: Partial<StoredAccount> = {}): StoredAccount => ({
		id,
		kind: "organisation",
		name: id,
		defaultVisibility: "organisation",
		createdAt: 1,
		...over,
	});
	const member = (accountId: string, over: Partial<StoredMember> = {}): StoredMember => ({
		id: `${accountId}:usr_ann`,
		accountId,
		userId: "usr_ann",
		role: "owner",
		joinedAt: 1,
		joinId: "mbr_1",
		...over,
	});
	const ann = { id: "usr_ann", name: "Ann", superAdmin: false, personalAccountId: "acc_p_usr_ann", createdAt: 1 };
	const deletion: StoredDeletion = {
		id: "usr_ann",
		stage: "running",
		personalAccountId: "acc_p_usr_ann",
		name: "Ann",
		startedAt: 1,
		dueAt: 1,
		attempts: 0,
	};

	it(
		"makes an organisation with its owner, or neither, and none for a person who isn't there or is going",
		timed,
		async () => {
			const store = await open();
			expect(await store.ownerWrites.found(organisation("acc_a"), member("acc_a"))).toBe(false);
			await store.users.put(ann);
			expect(await store.ownerWrites.found(organisation("acc_b"), member("acc_b"))).toBe(true);
			expect(await store.accounts.get("acc_b")).toEqual(organisation("acc_b"));
			expect(await store.members.get("acc_b:usr_ann")).toEqual(member("acc_b"));
			// Its owner's record can't be written.
			const bad = member("acc_c", { joinId: UNWRITABLE, joinedAt: (() => 1) as unknown as number });
			await expect(store.ownerWrites.found(organisation("acc_c"), bad)).rejects.toThrow();

			await store.deletions.put(deletion);
			expect(await store.ownerWrites.found(organisation("acc_d"), member("acc_d"))).toBe(false);
			await store.deletions.delete(deletion.id);
			await store.users.put({ ...ann, retiredAt: 2 });
			expect(await store.ownerWrites.found(organisation("acc_e"), member("acc_e"))).toBe(false);
			expect((await store.accounts.list()).map(({ id }) => id)).toEqual(["acc_b"]);
			expect((await store.members.list()).map(({ id }) => id)).toEqual(["acc_b:usr_ann"]);
		},
	);

	it("stores a GitHub runner integration with its key, or neither", timed, async () => {
		const store = await openAccounts(await open(), "acc_1");
		const integration = {
			id: "ghr_1",
			accountId: "acc_1",
			keyId: "key_1",
			pools: [],
		} as unknown as StoredGithubRunners;
		const key = { id: "key_1", accountId: "acc_1", name: "GitHub runners" } as unknown as StoredApiKey;
		const copied = (() => undefined) as unknown as string;
		await expect(
			store.connectGithubRunners({ ...integration, name: UNWRITABLE, owner: copied }, key),
		).rejects.toThrow();
		await expect(
			store.connectGithubRunners(integration, { ...key, name: UNWRITABLE, prefix: copied }),
		).rejects.toThrow();
		expect([await store.githubRunners.list(), await store.apiKeys.list()]).toEqual([[], []]);
		await store.connectGithubRunners(integration, key);
		expect([await store.githubRunners.list(), await store.apiKeys.list()]).toEqual([[integration], [key]]);
	});

	it("takes a GitHub runner integration back with its key revoked, or neither", timed, async () => {
		const store = await openAccounts(await open(), "acc_1");
		const integration = { id: "ghr_1", accountId: "acc_1", keyId: "key_1" } as unknown as StoredGithubRunners;
		const key = { id: "key_1", accountId: "acc_1", name: "GitHub runners" } as unknown as StoredApiKey;
		const revoked = { ...key, revokedAt: 5 };
		await store.connectGithubRunners(integration, key);
		const copied = (() => undefined) as unknown as string;
		await expect(
			store.disconnectGithubRunners("ghr_1", { ...revoked, name: UNWRITABLE, prefix: copied }),
		).rejects.toThrow();
		expect([await store.githubRunners.list(), await store.apiKeys.list()]).toEqual([[integration], [key]]);
		await store.disconnectGithubRunners("ghr_1", revoked);
		expect([await store.githubRunners.list(), await store.apiKeys.list()]).toEqual([[], [revoked]]);
		// A key that has gone meanwhile stays gone.
		await store.apiKeys.delete("key_1");
		await store.disconnectGithubRunners("ghr_1", revoked);
		expect(await store.apiKeys.list()).toEqual([]);
	});

	it("stores a policy's change with the note of what its sandboxes are owed, or neither", timed, async () => {
		const store = await openAccounts(await open(), "acc_1");
		const proxy = (over: Partial<StoredProxy> = {}): StoredProxy => ({
			id: "acc_1",
			accountId: "acc_1",
			enabled: true,
			defaultAction: "allow",
			allow: [],
			deny: [],
			attribution: false,
			updatedAt: 1,
			...over,
		});
		const note = (id: string): StoredPolicyChange => ({ id, accountId: "acc_1", createdAt: 1 });
		const bad = { ...note(UNWRITABLE), createdAt: (() => 1) as unknown as number };
		const noted = async () => (await store.policyChanges.list()).map(({ id }) => id);

		await store.proxies.insert(proxy(), note("pch_1"));
		expect(await store.proxies.insert(proxy({ enabled: false }), note("pch_2"))).toBe(false);
		const off = (current: StoredProxy): StoredProxy => ({ ...current, enabled: false });
		expect(await store.proxies.update("acc_none", off, undefined, () => note("pch_3"))).toBeUndefined();
		expect(
			await store.proxies.update(
				"acc_1",
				() => undefined,
				undefined,
				() => note("pch_4"),
			),
		).toBeUndefined();
		expect(await store.proxies.delete("acc_none", () => note("pch_5"))).toBe(false);
		expect(await store.proxies.get("acc_1")).toEqual(proxy());
		expect(await noted()).toEqual(["pch_1"]);

		const written = proxy({ enabled: false });
		expect(await store.proxies.update("acc_1", off, undefined, (now) => note(`pch_${now.enabled}`))).toEqual(written);
		expect(await store.proxies.get("acc_1")).toEqual(written);
		expect(await noted()).toEqual(["pch_1", "pch_false"]);
		// Of several at once, each is made over the last, with its own note.
		await Promise.all(
			[1, 2, 3].map((at) =>
				store.proxies.update(
					"acc_1",
					(current) => ({ ...current, deny: [...current.deny, `${at}.example`] }),
					undefined,
					({ deny }) => note(`pch_many_${deny.length}`),
				),
			),
		);
		expect((await store.proxies.get("acc_1"))?.deny).toHaveLength(3);
		expect((await noted()).slice(2)).toEqual(["pch_many_1", "pch_many_2", "pch_many_3"]);

		if (store.persistent) {
			const before = await store.proxies.get("acc_1");
			await expect(
				store.proxies.update(
					"acc_1",
					(now) => ({ ...now, enabled: true }),
					undefined,
					() => bad,
				),
			).rejects.toThrow();
			await expect(store.proxies.delete("acc_1", () => bad)).rejects.toThrow();
			await expect(store.proxies.insert(proxy({ id: "acc_2" }), bad)).rejects.toThrow();
			expect(await store.proxies.list()).toEqual([before]);
		}
		expect(await store.proxies.delete("acc_1", (now) => note(`pch_${now.deny.length}_gone`))).toBe(true);
		expect(await store.proxies.list()).toEqual([]);
		expect((await noted()).at(-1)).toBe("pch_3_gone");
		// A delete's is made of the record as it goes, though another write lands after it was read.
		await store.proxies.insert(proxy());
		let asked = 0;
		const meanwhile: Promise<unknown>[] = [];
		const gone = await store.proxies.delete("acc_1", (now) => {
			if (asked++ === 0 && store.persistent) meanwhile.push(store.proxies.update("acc_1", off));
			return note(`pch_gone_${now.enabled}`);
		});
		await Promise.all(meanwhile);
		expect(gone).toBe(true);
		expect(await store.proxies.list()).toEqual([]);
		expect((await noted()).filter((id) => id.startsWith("pch_gone_"))).toHaveLength(1);
	});

	it("never leaves an organisation without an owner made as its person's deletion is recorded", timed, async () => {
		const store = await open();
		for (let round = 0; round < 6; round++) {
			await store.users.put(ann);
			const id = `acc_${round}`;
			const [founded, refused] = await Promise.all([
				store.ownerWrites.found(organisation(id), member(id)),
				store.ownerWrites.recordDeletion(deletion),
			]);
			// One of them: it was made first, and its last owner's deletion is refused, or it wasn't made.
			expect(founded).toBe(refused !== undefined);
			await store.accounts.delete(id);
			await store.members.delete(`${id}:usr_ann`);
			await store.deletions.delete(deletion.id);
		}
	});

	it("spends a join token only while its maker's place is as it was read", timed, async () => {
		const store = await open();
		await store.accounts.put(organisation("acc_1"));
		await store.members.put(member("acc_1", { role: "admin" }));
		const later = 1_000;
		const token = {
			id: "enr_1",
			tokenHash: "h1",
			labels: {},
			expiresAt: later,
			createdAt: 1,
			accountId: "acc_1",
			createdBy: "usr_ann",
			membership: "mbr_1",
		};
		await store.joinTokens.put(token);
		// Lost between the read of their place and the write, each way there is: the change is asked again, and refuses.
		const ways: readonly [string, () => Promise<unknown>, () => Promise<unknown>][] = [
			[
				"removed",
				() => store.members.delete("acc_1:usr_ann"),
				() => store.members.put(member("acc_1", { role: "admin" })),
			],
			[
				"demoted",
				() => store.members.put(member("acc_1", { role: "member" })),
				() => store.members.put(member("acc_1", { role: "admin" })),
			],
			["their account going", () => store.deletions.put(deletion), () => store.deletions.delete("usr_ann")],
			[
				"its account closing",
				() => store.accounts.put(organisation("acc_1", { closingAt: 2 })),
				() => store.accounts.put(organisation("acc_1")),
			],
		];
		const spender = joinTokenSpender(store);
		for (const [what, lose, giveBack] of ways) {
			await lose();
			expect(await spender.spendJoinToken("h1", "host_1", 5), what).toBeUndefined();
			expect(await spender.stillGood("enr_1"), what).toBe(false);
			await giveBack();
			let losing: Promise<unknown> | undefined;
			let asked = 0;
			const spent = store.updateJoinToken("enr_1", (current, { account, member: maker, deletion: going }) => {
				asked++;
				losing ??= lose();
				return account?.closingAt === undefined && maker?.role === "admin" && going === undefined
					? { ...current, usedAt: 5 }
					: undefined;
			});
			await Promise.all([spent, losing]);
			// Spent before they lost it, or not at all: never after, by what was read before.
			if ((await spent) === undefined) expect((await store.joinTokens.get("enr_1"))?.usedAt, what).toBeUndefined();
			else expect(asked, what).toBe(1);
			await store.joinTokens.put(token);
			await giveBack();
		}
		expect(await spender.stillGood("enr_1")).toBe(true);
		const spent = await Promise.all(["host_1", "host_2"].map((host) => spender.spendJoinToken("h1", host, 5)));
		expect(spent.filter((one) => one !== undefined)).toHaveLength(1);
		expect(await spender.stillGood("enr_1")).toBe(true);
	});
});

/** A gateway's store, which writes nothing more once a sandbox's change `at` has landed: the gateway stopped there. */
function stopping(store: ComputeStore, at: (record: StoredSandbox) => boolean) {
	const gone = { yes: false };
	const writes = new Set(["put", "insert", "update", "delete", "deleteIf"]);
	const wrapped = Object.fromEntries(
		Object.entries(store).map(([name, value]) => {
			if (typeof value !== "object" || value === null) return [name, value];
			const collection = value as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
			return [
				name,
				Object.fromEntries(
					Object.entries(collection).map(([method, call]) => [
						method,
						async (...args: unknown[]) => {
							if (gone.yes && writes.has(method)) throw new Error("the gateway stopped");
							return call(...args);
						},
					]),
				),
			];
		}),
	) as unknown as ComputeStore;
	/** Stopped as soon as the write that says it lands: before anything hears of it. */
	const heard = (says: Says | undefined, stops: (record: StoredSandbox) => boolean): Says | undefined =>
		says && {
			...says,
			stored: async (event, record, wanted) => {
				if (stops(record)) gone.yes = true;
				await says.stored(event, record, wanted);
			},
		};
	return {
		gone,
		store: {
			...wrapped,
			sandboxes: {
				...wrapped.sandboxes,
				async update(id, change, expected, says) {
					const written = await wrapped.sandboxes.update(id, change, expected, heard(says, at));
					if (written !== undefined && at(written)) gone.yes = true;
					return written;
				},
			},
			async insertSandboxesWithinLimit(records, accountId, limit) {
				const inserted = await store.insertSandboxesWithinLimit(records, accountId, limit);
				if (records.some(at)) gone.yes = true;
				return inserted;
			},
			async withdrawSandboxes(ids) {
				if (gone.yes) throw new Error("the gateway stopped");
				return store.withdrawSandboxes(ids);
			},
		} satisfies ComputeStore,
	};
}

describe("a gateway that stops straight after a sandbox's change", () => {
	function gateways() {
		const clock = { at: Date.UTC(2026, 0, 1) };
		const store = createMemoryStore();
		const backend = createStubBackend({ now: () => clock.at });
		const sent: { id: string; type: string }[] = [];
		const gateway = (over: ComputeStore = store): { api: ComputeApi; tom: KantelClient } => {
			const api = createComputeApi({
				store: over,
				backend,
				now: () => clock.at,
				authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
				fetch: async (input, init) => {
					const { id, type } = (await new Request(input, init).json()) as { id: string; type: string };
					sent.push({ id, type });
					return new Response(null, { status: 204 });
				},
			});
			closers.push(async () => {
				await api.service.idle();
				await api.close();
			});
			return {
				api,
				tom: createKantelClient({
					baseUrl: "http://compute.test/v1",
					token: "tom",
					fetch: async (input, init) =>
						(await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
				}),
			};
		};
		return { clock, store, sent, gateway };
	}

	type Doomed = { readonly api: ComputeApi; readonly tom: KantelClient };
	const cases: readonly {
		readonly type: StoredEvent["type"];
		readonly at: StoredSandbox["state"];
		readonly from?: "stopped";
		readonly act: (gateway: Doomed, id: string) => Promise<unknown>;
	}[] = [
		{ type: "sandbox.created", at: "starting", act: ({ tom }) => tom.createSandbox({ wait: true }) },
		{
			type: "sandbox.running",
			at: "running",
			from: "stopped",
			act: ({ tom }, id) => tom.startSandbox(id, { wait: true }),
		},
		{ type: "sandbox.stopped", at: "stopped", act: ({ tom }, id) => tom.stopSandbox(id, { wait: true }) },
		{
			type: "sandbox.paused",
			at: "paused",
			act: ({ tom }, id) => tom.stopSandbox(id, { keepMemory: true, wait: true }),
		},
		{ type: "sandbox.error", at: "error", act: ({ api }, id) => api.service.reportExit(STUB_HOST_ID, id, "gone") },
		{ type: "sandbox.deleted", at: "deleted", act: ({ tom }, id) => tom.deleteSandbox(id) },
	];

	it.each(cases)("leaves its $type, once, and another sends it to the webhook", async ({ type, at, from, act }) => {
		const { clock, store, sent, gateway } = gateways();
		const { api, tom } = gateway();
		const { id } = await tom.createSandbox({ type: "microvm", wait: true, autoStopMinutes: null });
		if (from === "stopped") await tom.stopSandbox(id, { wait: true });
		await tom.createWebhook({ name: "hook", url: "https://hooks.example/in", events: [type] });
		const before = (await store.events.list({ type })).map((event) => event.id);

		const { store: doomed, gone } = stopping(
			store,
			(record) => record.state === at && record.createdOwed === undefined,
		);
		await act(gateway(doomed), id).catch(() => undefined);
		expect(gone.yes).toBe(true);
		const said = (await store.events.list({ type })).filter((event) => !before.includes(event.id));
		expect(said).toHaveLength(1);
		expect(said[0]?.data.state).toBe(at);
		expect(sent).toEqual([]);

		clock.at += OUTBOX_GRACE_MS;
		await api.service.sweep();
		await api.dispatcher.drain();
		await api.service.idle();
		expect(sent).toEqual([{ id: said[0]?.id, type }]);
		expect((await store.events.list({ type })).filter((event) => !before.includes(event.id))).toHaveLength(1);
	});

	it("says a create whose gateway stopped before it did, with the sandbox's next change", async () => {
		const { clock, store, sent, gateway } = gateways();
		const { api, tom } = gateway();
		await tom.createWebhook({
			name: "hook",
			url: "https://hooks.example/in",
			events: ["sandbox.created", "sandbox.deleted"],
		});
		const { store: doomed, gone } = stopping(store, (record) => record.createdOwed === true);
		await gateway(doomed)
			.tom.createSandbox({ type: "microvm" })
			.catch(() => undefined);
		expect(gone.yes).toBe(true);
		const [made] = await store.sandboxes.list();
		expect(await store.events.list()).toEqual([]);
		await tom.deleteSandbox(made?.id ?? "");
		await api.service.idle();
		clock.at += OUTBOX_GRACE_MS;
		await api.dispatcher.drain();
		const said = await store.events.list();
		expect(said.map(({ type, data }) => [type, data.state, data.actor])).toEqual([
			["sandbox.created", "starting", made?.createdBy],
			["sandbox.deleted", "deleted", made?.createdBy],
		]);
		expect(sent.map(({ type }) => type).toSorted()).toEqual(["sandbox.created", "sandbox.deleted"]);
	});

	it.each([
		["is refused", async () => undefined],
		[
			"can't be checked",
			async () => {
				throw new Error("the database is away");
			},
		],
	])("says nothing of a create or fork that %s once it is stored, and leaves none of it", async (_, account) => {
		const { store, sent, gateway } = gateways();
		const { tom } = gateway();
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(id, { wait: true });
		await tom.createWebhook({ name: "hook", url: "https://hooks.example/in", events: ["sandbox.created"] });
		const before = await store.events.list();
		let stored = false;
		const refusing = gateway({
			...store,
			// Its account as it is looked at again.
			accounts: { ...store.accounts, get: (one) => (stored ? account() : store.accounts.get(one)) },
			async insertSandboxesWithinLimit(...asked) {
				const inserted = await store.insertSandboxesWithinLimit(...asked);
				stored = true;
				return inserted;
			},
		});
		for (const make of [() => refusing.tom.createSandbox({}), () => refusing.tom.forkSandbox(id, { count: 3 })]) {
			stored = false;
			await expect(make()).rejects.toThrow();
			expect(stored).toBe(true);
			expect(await store.sandboxes.list()).toHaveLength(1);
		}
		expect(await store.events.list()).toEqual(before);
		expect(sent).toEqual([]);
	});

	it("keeps a create or fork whose event couldn't be written once nothing could refuse it, and says it as it boots", async () => {
		const { store, gateway } = gateways();
		const { tom } = gateway();
		const { id } = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(id, { wait: true });
		const before = new Set((await store.sandboxes.list()).map((one) => one.id));
		const failed: string[] = [];
		const failing = gateway({
			...store,
			sandboxes: {
				...store.sandboxes,
				// The first write of the second one made, and every one after, that says only that it was created.
				async update(one, change, expected, says) {
					const made = (await store.sandboxes.list()).filter((each) => !before.has(each.id));
					const current = await store.sandboxes.get(one);
					const next = current === undefined ? undefined : change(structuredClone(current));
					const only = current?.createdOwed === true && next?.state === "starting" && next.createdOwed === undefined;
					if (only && made.length !== 3) failed.push(one);
					else if (only && made[0]?.id !== one) failed.push(one);
					else return store.sandboxes.update(one, change, expected, says);
					throw new Error("the event couldn't be written");
				},
			},
		});
		const forks = (await failing.tom.forkSandbox(id, { count: 3, wait: true })).items;
		expect(failed).toHaveLength(2);
		for (const fork of forks) before.add(fork.id);
		const made = await failing.tom.createSandbox({ type: "microvm", wait: true });
		expect(failed).toHaveLength(3);
		for (const one of [...forks, made]) {
			expect(one.state).toBe("running");
			const said = (await store.events.list()).filter((event) => event.sandboxId === one.id);
			expect(said.map(({ type }) => type)).toEqual(["sandbox.created", "sandbox.running"]);
		}
	});

	it("says a sandbox deleted before its create was settled was created, then deleted, though it is then refused", async () => {
		const { store, gateway } = gateways();
		const { tom } = gateway();
		let answer: (() => void) | undefined;
		const slow = gateway({
			...store,
			accounts: {
				...store.accounts,
				get: async (id) => {
					if ((await store.sandboxes.list()).length === 0) return store.accounts.get(id);
					await new Promise<void>((resolve) => {
						answer = resolve;
					});
					return undefined;
				},
			},
		});
		const made = slow.tom.createSandbox({ type: "microvm" }).then(
			() => "made",
			() => "refused",
		);
		await vi.waitFor(() => expect(answer).toBeDefined());
		// Anyone who may see it sees it by now, and may delete it. Its events are what they saw.
		const [seen] = await tom.listSandboxes({}).then(({ items }) => items);
		await tom.deleteSandbox(seen?.id ?? "");
		answer?.();
		expect(await made).toBe("refused");
		expect((await store.sandboxes.get(seen?.id ?? ""))?.state).toBe("deleted");
		expect((await store.events.list()).map(({ type }) => type)).toEqual(["sandbox.created", "sandbox.deleted"]);
	});

	it("says a delete once, however often its last write fails, and says it was deleted only once it is", async () => {
		const { clock, store, gateway } = gateways();
		const { tom } = gateway();
		const { id } = await tom.createSandbox({ type: "microvm", wait: true, autoStopMinutes: null });
		let failing = 1;
		const flaky = gateway({
			...store,
			sandboxes: {
				...store.sandboxes,
				update: async (sandboxId, change, ...rest) =>
					store.sandboxes.update(
						sandboxId,
						(current) => {
							const next = change(current);
							if (next?.state === "deleted" && failing-- > 0) throw new Error("the store is away");
							return next;
						},
						...rest,
					),
			},
		});
		await expect(flaky.tom.deleteSandbox(id)).rejects.toThrow();
		expect((await store.sandboxes.get(id))?.state).not.toBe("deleted");
		expect(await store.events.list({ type: "sandbox.deleted" })).toEqual([]);
		clock.at += STOP_LEASE_MS;
		expect((await flaky.tom.deleteSandbox(id)).state).toBe("deleted");
		await flaky.tom.deleteSandbox(id).catch(() => undefined);
		expect(await store.events.list({ type: "sandbox.deleted" })).toHaveLength(1);
	});
});
