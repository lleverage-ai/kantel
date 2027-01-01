// An organisation always keeps an owner: two gateways over one store, each taking a different owner away at the same
// moment, in every way there is to. One of them wins and the other is refused, whichever gets there first. Postgres is
// where two such writes can truly run at once: with KANTEL_TEST_POSTGRES_URL set, these run on it too.
import { createKantelClient, KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	type StoredDeletion,
	type StoredDeparture,
	type StoredMember,
} from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { landLate } from "./accounts-fixture.ts";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/** Two stores over the same records, as two gateways have. */
const STORES: readonly {
	readonly name: string;
	readonly timeout?: number;
	readonly open: () => Promise<readonly [ComputeStore, ComputeStore]>;
}[] = [
	{
		name: "in memory",
		open: async () => {
			const store = createMemoryStore();
			return [store, store];
		},
	},
	...testDatabaseKinds().map((kind) => ({
		name: `on ${kind.name}`,
		...(kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs }),
		open: async () => {
			const database = await kind.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return [createSqlComputeStore(database.driver), createSqlComputeStore(database.driver)] as const;
		},
	})),
];

/** What a removal of the membership `id` writes as it goes. */
const departureOf = (id: string, startedAt = 1): StoredDeparture => {
	const [accountId = "", userId = ""] = id.split(":");
	return { id, accountId, userId, startedAt, dueAt: startedAt + 1 };
};

const codeOf = (error: unknown) => (error instanceof KantelApiError ? error.code : String(error));

describe.each(STORES)("an organisation's owners, $name", ({ open, timeout }) => {
	const timed = timeout === undefined ? {} : { timeout };

	async function gateways() {
		const stores = await open();
		const backend = createStubBackend();
		const apis: ComputeApi[] = [];
		const client = (at: 0 | 1, name: string): KantelClient =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: name,
				fetch: async (input, init) =>
					(await (apis[at] as ComputeApi).fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
			});
		for (const store of stores) {
			const api = createComputeApi({
				store,
				backend,
				authenticatePerson: async (request) => {
					const name = request.headers.get("authorization")?.slice(7) ?? "";
					return { userId: `usr_${name}`, name };
				},
			});
			apis.push(api);
			closers.push(() => api.close());
		}
		/** An organisation Ann and Bob both own, with Cat a member. New people each time, as some delete their accounts. */
		const organisation = async (round: number) => {
			const [ann, bob, cat] = [`ann${round}`, `bob${round}`, `cat${round}`];
			const first = client(0, ann);
			const org = await first.createOrganisation({ name: `Acme ${round}` });
			for (const [name, role] of [
				[bob, "owner"],
				[cat, "member"],
			] as const) {
				const { code } = await first.createInvite(org.id, { role });
				await client(1, name).joinOrganisation({ code: code ?? "" });
			}
			return { id: org.id, ann: { id: `usr_${ann}`, as: first }, bob: { id: `usr_${bob}`, as: client(1, bob) } };
		};
		/** The owners who are staying. */
		const owners = async (accountId: string) => {
			const store = stores[0];
			const left: string[] = [];
			for (const member of await store.members.list({ accountId, role: "owner" })) {
				if ((await store.deletions.get(member.userId)) === undefined) left.push(member.userId);
			}
			return left;
		};
		return { organisation, owners, stores, client };
	}

	type Organisation = Awaited<ReturnType<Awaited<ReturnType<typeof gateways>>["organisation"]>>;
	type Path = (org: Organisation, who: "ann" | "bob") => Promise<unknown>;
	const other = { ann: "bob", bob: "ann" } as const;
	const leave: Path = (org, who) => org[who].as.removeMember(org.id, org[who].id);
	const removeOther: Path = (org, who) => org[who].as.removeMember(org.id, org[other[who]].id);
	const stepDown: Path = (org, who) => org[who].as.updateMember(org.id, org[who].id, { role: "member" });
	const demoteOther: Path = (org, who) => org[who].as.updateMember(org.id, org[other[who]].id, { role: "admin" });
	const deleteAccount: Path = (org, who) => org[who].as.deleteCaller();

	it.each([
		["both leave", leave, leave],
		["each removes the other", removeOther, removeOther],
		["both step down", stepDown, stepDown],
		["each demotes the other", demoteOther, demoteOther],
		["both delete their accounts", deleteAccount, deleteAccount],
		["one leaves as the other steps down", leave, stepDown],
		["one deletes their account as the other leaves", deleteAccount, leave],
	] as const)("stay at least one when %s at once", timed, async (_what, first, second) => {
		const { organisation, owners } = await gateways();
		for (let round = 0; round < 4; round++) {
			const org = await organisation(round);
			const results = await Promise.allSettled([first(org, "ann"), second(org, "bob")]);
			expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
			// Refused as the last owner, or, for one who was already taken out, as no longer able to.
			for (const result of results) {
				if (result.status === "rejected")
					expect(["conflict", "forbidden", "not_found"]).toContain(codeOf(result.reason));
			}
			expect(await owners(org.id)).toHaveLength(1);
		}
	});

	it(
		"refuse the last to go, one after another too, and count nobody whose account is being deleted",
		timed,
		async () => {
			const { organisation, owners, stores } = await gateways();
			const org = await organisation(0);
			// Bob's deletion recorded, its first pass not yet made: his membership is still there.
			const deletion: StoredDeletion = {
				id: org.bob.id,
				stage: "running",
				personalAccountId: `acc_p_${org.bob.id}`,
				name: "Bob",
				startedAt: 1,
				dueAt: Number.MAX_SAFE_INTEGER,
				attempts: 0,
			};
			expect(await stores[1].ownerWrites.recordDeletion(deletion)).toBeUndefined();
			expect(await stores[1].members.list({ accountId: org.id, role: "owner" })).toHaveLength(2);
			for (const path of [leave, stepDown, deleteAccount]) {
				await expect(path(org, "ann")).rejects.toMatchObject({ code: "conflict" });
			}
			expect(await owners(org.id)).toEqual([org.ann.id]);
			await org.ann.as.updateMember(org.id, "usr_cat0", { role: "owner" });
			await leave(org, "ann");
			expect(await owners(org.id)).toEqual(["usr_cat0"]);
		},
	);

	it("let one person in on an invite, however many use it at once", timed, async () => {
		const { organisation, stores, client } = await gateways();
		for (let round = 0; round < 4; round++) {
			const org = await organisation(round);
			const { code, id } = await org.ann.as.createInvite(org.id, { role: "member" });
			const before = (await stores[0].members.list({ accountId: org.id })).length;
			// Each has read the invite unused before any of them writes.
			let reading = 4;
			let read = () => {};
			const all = new Promise<void>((resolve) => {
				read = resolve;
			});
			for (const store of new Set(stores)) {
				const list = store.invites.list;
				vi.spyOn(store.invites, "list").mockImplementation(async (where, anyOf) => {
					const found = await list(where, anyOf);
					if (where?.codeHash !== undefined && --reading === 0) read();
					if (where?.codeHash !== undefined) await all;
					return found;
				});
			}
			const joins = await Promise.allSettled(
				[0, 1, 2, 3].map((at) => client((at % 2) as 0 | 1, `dan${round}${at}`).joinOrganisation({ code: code ?? "" })),
			);
			vi.restoreAllMocks();
			const refused = joins.flatMap((join) => (join.status === "rejected" ? [codeOf(join.reason)] : []));
			expect(refused).toEqual(["expired", "expired", "expired"]);
			const members = await stores[0].members.list({ accountId: org.id });
			expect(members).toHaveLength(before + 1);
			const invite = await stores[0].invites.get(id);
			expect(members.map((member) => member.userId)).toContain(invite?.usedBy);
			// Revoked after: still used, by whom it was.
			await org.ann.as.revokeInvite(org.id, id);
			expect(await stores[0].invites.get(id)).toMatchObject({ usedBy: invite?.usedBy });
		}
	});

	it("write a membership and its invite's use together, or neither", timed, async () => {
		const [store] = await open();
		const invite = {
			id: "inv_1",
			accountId: "acc_1",
			role: "member" as const,
			codeHash: "h",
			expiresAt: 9,
			createdAt: 1,
		};
		const user = (id: string) => ({ id, name: id, superAdmin: false, personalAccountId: `acc_p_${id}`, createdAt: 1 });
		const member = (userId: string): StoredMember => ({
			id: `acc_1:${userId}`,
			accountId: "acc_1",
			userId,
			role: "member",
			joinedAt: 2,
			joinId: `mbr_${userId}`,
		});
		const account = {
			id: "acc_1",
			kind: "organisation" as const,
			name: 'Said "closedAt": 1',
			defaultVisibility: "private" as const,
			createdAt: 1,
		};
		await landLate(store, "acc_1", () => store.invites.insert(invite));
		// A name Postgres can't cast to `jsonb` as it is.
		await store.users.insert({ ...user("a"), name: "A\u0000" });
		await store.users.insert(user("b"));
		await store.users.insert({ ...user("gone"), retiredAt: 1 });
		const join = (userId: string, from = invite) => store.personWrites.join(from, member(userId), 2);
		const nothing = async () => {
			expect(await store.members.list({ accountId: "acc_1" })).toEqual([]);
			expect(await store.invites.get("inv_1")).toEqual(invite);
		};
		// No organisation, a closed one, someone retired, and an invite no longer as it was read.
		expect(await join("a")).toBe(false);
		await store.accounts.put({ ...account, closedAt: 1 });
		expect(await join("a")).toBe(false);
		await store.accounts.put(account);
		expect(await join("gone")).toBe(false);
		expect(await join("a", { ...invite, expiresAt: 8 })).toBe(false);
		await nothing();
		// Already a member: the invite isn't used up.
		await store.members.insert({ ...member("a"), joinId: "earlier" });
		expect(await join("a")).toBe(false);
		expect(await store.invites.get("inv_1")).toEqual(invite);
		await store.members.delete("acc_1:a");
		expect(await join("a")).toBe(true);
		expect(await store.members.get("acc_1:a")).toEqual(member("a"));
		expect(await store.invites.get("inv_1")).toEqual({ ...invite, usedAt: 2, usedBy: "a" });
		expect(await join("b")).toBe(false);
		expect(await store.members.get("acc_1:b")).toBeUndefined();
	});

	it("are changed and removed as they are when written, never as they were read", timed, async () => {
		const [store] = await open();
		const member = (userId: string, role: StoredMember["role"]): StoredMember => ({
			id: `acc_1:${userId}`,
			accountId: "acc_1",
			userId,
			role,
			joinedAt: 1,
		});
		await store.members.put(member("a", "owner"));
		await store.members.put(member("b", "member"));
		expect(await store.ownerWrites.remove(departureOf("acc_1:nobody"))).toEqual({ kept: "missing" });
		expect(await store.ownerWrites.remove(departureOf("acc_1:b"), () => false)).toEqual({ kept: "refused" });
		expect(await store.ownerWrites.update("acc_1:a", (current) => ({ ...current, role: "admin" }))).toEqual({
			kept: "last_owner",
		});
		// Writing an owner as an owner takes nobody away.
		expect(await store.ownerWrites.update("acc_1:a", (current) => current)).toEqual({ member: member("a", "owner") });
		expect(await store.ownerWrites.update("acc_1:b", (current) => ({ ...current, role: "owner" }))).toEqual({
			member: member("b", "owner"),
		});
		expect(await store.ownerWrites.remove(departureOf("acc_1:a"))).toEqual({ member: member("a", "owner") });
		expect(await store.ownerWrites.remove(departureOf("acc_1:b"))).toEqual({ kept: "last_owner" });
		expect(await store.members.list({ accountId: "acc_1" })).toEqual([member("b", "owner")]);
	});

	it("leave a departure exactly when they are taken out, which no removal that isn't made touches", timed, async () => {
		const [store, other] = await open();
		const member = (userId: string, role: StoredMember["role"], joinedAt = 1): StoredMember => ({
			id: `acc_1:${userId}`,
			accountId: "acc_1",
			userId,
			role,
			joinedAt,
		});
		await store.members.put(member("a", "owner"));
		await store.members.put(member("b", "member"));
		await store.ownerWrites.remove(departureOf("acc_1:a"));
		await store.ownerWrites.remove(departureOf("acc_1:b"), () => false);
		await store.ownerWrites.remove(departureOf("acc_1:nobody"));
		expect(await store.departures.list()).toEqual([]);

		// Several at once: one takes them out, and the departure is its own.
		const tried = [1, 2, 3, 4].map((startedAt) => departureOf("acc_1:b", startedAt));
		const results = await Promise.all(
			tried.map((departure, index) => (index % 2 === 0 ? store : other).ownerWrites.remove(departure)),
		);
		expect(results.filter((result) => "member" in result)).toEqual([{ member: member("b", "member") }]);
		const made = tried.filter((_departure, index) => "member" in (results[index] ?? {}));
		expect(await store.departures.list()).toEqual(made);
		expect(await store.members.get("acc_1:b")).toBeUndefined();

		// Back and removed again, the earlier one not finished: the later one takes its place.
		await store.members.put(member("b", "member", 2));
		expect(await store.ownerWrites.remove(departureOf("acc_1:b", 9))).toEqual({ member: member("b", "member", 2) });
		expect(await store.departures.list()).toEqual([departureOf("acc_1:b", 9)]);
		expect(await store.members.list({ accountId: "acc_1" })).toEqual([member("a", "owner")]);
	});
});

describe.each(testDatabaseKinds())("a change of role in SQL, on $name", ({ open, testTimeoutMs }) => {
	it(
		"is made once, though another follows before it is answered",
		testTimeoutMs === undefined ? {} : { timeout: testTimeoutMs },
		async () => {
			const database = await open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			const plain = createSqlComputeStore(database.driver);
			let followed = false;
			/** Right after the first write to a membership lands, however it is sent, an owner's next change is made. */
			const follow = async (text: string) => {
				if (followed || !text.includes("UPDATE compute_api_records SET data")) return;
				followed = true;
				expect((await plain.members.get("acc_1:b"))?.role).toBe("admin");
				await plain.ownerWrites.update("acc_1:b", (current) => ({ ...current, role: "member" }));
			};
			const slow = createSqlComputeStore({
				dialect: database.driver.dialect,
				query: async (text, params) => {
					const rows = await database.driver.query(text, params);
					await follow(text);
					return rows as never;
				},
				batch: async (statements) => {
					await database.driver.batch(statements);
					await follow(statements.map((statement) => statement.sql).join(";"));
				},
			});
			for (const [userId, role] of [
				["a", "owner"],
				["b", "member"],
			] as const) {
				await plain.members.put({ id: `acc_1:${userId}`, accountId: "acc_1", userId, role, joinedAt: 1 });
			}
			const changed = await slow.ownerWrites.update("acc_1:b", (current) => ({ ...current, role: "admin" }));
			expect(changed).toMatchObject({ member: { role: "admin" } });
			expect(followed).toBe(true);
			expect((await plain.members.get("acc_1:b"))?.role).toBe("member");
		},
	);

	it(
		"that keeps an owner one, or takes one another stays beside, isn't refused for a write elsewhere just before it",
		testTimeoutMs === undefined ? {} : { timeout: testTimeoutMs },
		async () => {
			const database = await open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			const plain = createSqlComputeStore(database.driver);
			for (const [accountId, userId] of [
				["acc_1", "a"],
				["acc_2", "a"],
				["acc_2", "b"],
				["acc_3", "a"],
				["acc_3", "b"],
			] as const) {
				await plain.members.put({ id: `${accountId}:${userId}`, accountId, userId, role: "owner", joinedAt: 1 });
			}
			let before: (() => Promise<unknown>) | undefined;
			const slow = createSqlComputeStore({
				...database.driver,
				batch: (statements) => database.driver.batch(statements),
				query: async (text, params) => {
					if (
						before !== undefined &&
						/(UPDATE( OR REPLACE)?|DELETE FROM) compute_api_records[\s\S]*kind = 'members' AND id/.test(text)
					) {
						const elsewhere = before;
						before = undefined;
						await elsewhere();
					}
					return database.driver.query(text, params) as never;
				},
			});
			before = () => plain.ownerWrites.update("acc_2:b", (current) => ({ ...current, role: "member" }));
			const kept = await slow.ownerWrites.update("acc_1:a", (current) => ({ ...current, role: "owner" }));
			expect(kept).toMatchObject({ member: { role: "owner" } });
			before = () => plain.ownerWrites.update("acc_2:b", (current) => ({ ...current, role: "admin" }));
			expect(await slow.ownerWrites.remove(departureOf("acc_3:a"))).toMatchObject({ member: { id: "acc_3:a" } });
			expect(before).toBeUndefined();
		},
	);
});
