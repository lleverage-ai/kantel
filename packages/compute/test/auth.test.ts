// A key's use is recorded at most once a minute, off the call's path, and never over a newer use, a revoke or a
// rotation (STATE-CONTRACT.md §2).
import type { SqlDriver, SqlRow, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { describe, expect, it } from "vitest";
import {
	API_KEY_PREFIX,
	actingAccount,
	authenticate,
	ensurePerson,
	liveKeyIn,
	liveKeyPrincipal,
	liveTokenIn,
	personalAccountIdOf,
	roleIn,
	roleNow,
} from "../src/auth.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredAccount, type StoredApiKey } from "../src/store.ts";
import { sha256Hex } from "../src/util.ts";

const MINUTE = 60_000;
const T = 1_800_000_000_000;
const secret = `${API_KEY_PREFIX}secret`;

async function withKey(lastUsedAt?: number) {
	const store = createMemoryStore();
	const key: StoredApiKey = {
		id: "key_1",
		accountId: "acc_1",
		name: "agent",
		prefix: secret.slice(0, 8),
		scopes: ["sandboxes:write"],
		createdBy: { kind: "user", id: "usr_1" },
		createdAt: T - 10 * MINUTE,
		ownerUserId: "usr_1",
		secretHash: await sha256Hex(secret),
		...(lastUsedAt === undefined ? {} : { lastUsedAt }),
	};
	await store.apiKeys.put(key);
	// Its person and their account: a key works only while they exist.
	await store.users.put({ id: "usr_1", name: "Ada", superAdmin: false, personalAccountId: "acc_1", createdAt: T });
	await store.accounts.put({
		id: "acc_1",
		kind: "personal",
		name: "Ada",
		defaultVisibility: "private",
		createdAt: T,
	});
	return { store, key };
}

const call = () => new Request("https://kantel.test/v1/sandboxes", { headers: { authorization: `Bearer ${secret}` } });
/** Lets the detached write land. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("recording a key's use", () => {
	it("records the first use, and then once a minute", async () => {
		const { store } = await withKey();
		await authenticate(call(), { store, now: T });
		await settled();
		expect((await store.apiKeys.get("key_1"))?.lastUsedAt).toBe(T);
		await authenticate(call(), { store, now: T + MINUTE - 1 });
		await settled();
		expect((await store.apiKeys.get("key_1"))?.lastUsedAt).toBe(T);
		await authenticate(call(), { store, now: T + MINUTE });
		await settled();
		expect((await store.apiKeys.get("key_1"))?.lastUsedAt).toBe(T + MINUTE);
	});

	it("writes once of many calls that saw the use stale, and never over a newer one", async () => {
		const { store } = await withKey(T - MINUTE);
		// Ten calls read the key stale at once (none answers its read until all have read), each a millisecond later than
		// the last.
		const load = store.loadApiKey.bind(store);
		let reading = 10;
		let allRead!: () => void;
		const barrier = new Promise<void>((resolve) => {
			allRead = resolve;
		});
		store.loadApiKey = async (by) => {
			const found = await load(by);
			if (--reading === 0) allRead();
			await barrier;
			return found;
		};
		const writes: number[] = [];
		const update = store.apiKeys.update.bind(store.apiKeys);
		store.apiKeys.update = async (id, change, expected) => {
			const written = await update(id, change, expected);
			if (written?.lastUsedAt !== undefined) writes.push(written.lastUsedAt);
			return written;
		};
		await Promise.all(Array.from({ length: 10 }, (_, index) => authenticate(call(), { store, now: T + index })));
		await settled();
		const lastUsedAt = (await store.apiKeys.get("key_1"))?.lastUsedAt;
		expect(lastUsedAt).toBeGreaterThanOrEqual(T);
		expect(new Set(writes).size).toBe(1);
		// An older use, landing after a newer one was recorded, writes nothing.
		await authenticate(call(), { store, now: T - 1 });
		await settled();
		expect((await store.apiKeys.get("key_1"))?.lastUsedAt).toBe(lastUsedAt);
	});

	it("never undoes a revoke that lands before the write", async () => {
		const { store, key } = await withKey(T - MINUTE);
		const get = store.apiKeys.list.bind(store.apiKeys);
		// The call reads the key live; the revoke lands before its write.
		store.apiKeys.list = async (where) => {
			const found = await get(where);
			await store.apiKeys.put({ ...key, revokedAt: T });
			return found;
		};
		await authenticate(call(), { store, now: T });
		await settled();
		const stored = await store.apiKeys.get("key_1");
		expect(stored?.revokedAt).toBe(T);
		expect(stored?.lastUsedAt).toBe(T - MINUTE);
	});
});

describe("what signing in with a key read", () => {
	it("answers the call's first check, and no later one, however its principal is kept", async () => {
		const { store } = await withKey();
		await store.members.put({
			id: "acc_1:usr_1",
			accountId: "acc_1",
			userId: "usr_1",
			role: "admin",
			joinedAt: T - MINUTE,
		});
		await store.accounts.update("acc_1", (account) => ({ ...account, kind: "organisation" }));
		await store.apiKeys.update("key_1", (key) => ({ ...key, createdAt: T }));
		const signedIn = () => authenticate(call(), { store, now: T });
		const [first, second, third] = [await signedIn(), await signedIn(), await signedIn()];
		const [broker, unused] = [await liveKeyPrincipal(store, "key_1", T), await signedIn()];
		expect((await liveKeyIn(store, "key_1", "acc_1", T))?.role).toBe("admin");
		// Their person leaves, while each call goes on.
		await store.members.delete("acc_1:usr_1");
		expect((await actingAccount(store, first, undefined)).role).toBe("admin");
		await expect(actingAccount(store, first, undefined)).rejects.toMatchObject({ code: "forbidden" });
		expect(await roleIn(store, second, "acc_1")).toBe("admin");
		expect(await roleIn(store, second, "acc_1")).toBeUndefined();
		// Another account's check doesn't take it, nor give it away.
		expect(await roleIn(store, third, "acc_2")).toBeUndefined();
		// The runner broker's, kept over a job, and the check that follows a write, are never answered from it.
		expect(await roleIn(store, broker!, "acc_1")).toBeUndefined();
		expect(await roleNow(store, unused, "acc_1")).toBeUndefined();
		expect(await liveKeyIn(store, "key_1", "acc_1", T)).toBeUndefined();
	});
});

describe("what signing in a person read", () => {
	/** Ada, an admin of an organisation, signed in and with a personal token. */
	async function ada() {
		const store = createMemoryStore();
		const person = { userId: "usr_1", name: "Ada" };
		await ensurePerson(store, person, T);
		await store.accounts.put({
			id: "acc_org",
			kind: "organisation",
			name: "Acme",
			defaultVisibility: "private",
			createdAt: T,
		});
		const member = { id: "acc_org:usr_1", accountId: "acc_org", userId: "usr_1", joinedAt: T };
		await store.members.put({ ...member, role: "admin" });
		await store.personalTokens.put({
			id: "pat_1",
			userId: "usr_1",
			name: "cli",
			prefix: "kpt_abcd",
			secretHash: await sha256Hex("kpt_secret"),
			createdAt: T,
			expiresAt: T + 60 * MINUTE,
		});
		const signedIn = (bearer: string, query = "", init: RequestInit = {}, path = "/sandboxes") =>
			authenticate(
				new Request(`https://kantel.test/v1${path}${query}`, {
					...init,
					headers: { authorization: `Bearer ${bearer}` },
				}),
				{ store, now: T, authenticatePerson: async () => person },
			);
		return { store, signedIn, leave: () => store.members.delete(member.id) };
	}

	it.each(["ses_1", "kpt_secret"])("answers the call's first check of that account alone (%s)", async (bearer) => {
		const { store, signedIn, leave } = await ada();
		const named = () => signedIn(bearer, "?account=acc_org");
		const [first, second, elsewhere, afterWrite] = [await named(), await named(), await named(), await named()];
		const unnamed = await signedIn(bearer);
		const withBody = await signedIn(bearer, "?account=acc_org", { method: "POST", body: "{}" });
		const inPath = await signedIn(bearer, "", {}, "/accounts/acc_org/members");
		const inPathWithBody = await signedIn(bearer, "", { method: "PATCH", body: "{}" }, "/accounts/acc_org");
		await leave();
		// What the call signed in with, once; then as it is.
		expect((await actingAccount(store, first, "acc_org")).role).toBe("admin");
		await expect(actingAccount(store, first, "acc_org")).rejects.toMatchObject({ code: "forbidden" });
		expect(await roleIn(store, second, "acc_org")).toBe("admin");
		expect(await roleIn(store, second, "acc_org")).toBeUndefined();
		expect(await roleIn(store, inPath, "acc_org")).toBe("admin");
		// A check of another account is answered of that one, and is the first all the same.
		expect(await roleIn(store, elsewhere, personalAccountIdOf("usr_1"))).toBe("owner");
		expect(await roleIn(store, elsewhere, "acc_org")).toBeUndefined();
		// Never from it: one that follows a write, one of an account the call didn't name, and one that waits for a body.
		expect(await roleNow(store, afterWrite, "acc_org")).toBeUndefined();
		expect(await roleIn(store, unnamed, "acc_org")).toBeUndefined();
		expect(await roleIn(store, withBody, "acc_org")).toBeUndefined();
		expect(await roleIn(store, inPathWithBody, "acc_org")).toBeUndefined();
		// Nor is any call that signs in from then on.
		expect(await roleIn(store, await named(), "acc_org")).toBeUndefined();
	});

	it("holds a personal token to its limits, and refuses it once it is revoked", async () => {
		const { store, signedIn } = await ada();
		const acting = async () => actingAccount(store, await signedIn("kpt_secret", "?account=acc_org"), "acc_org");
		expect((await acting()).role).toBe("admin");
		await store.accounts.update("acc_org", (account) => ({ ...account, personalTokens: "blocked" }));
		await expect(acting()).rejects.toThrow(/doesn't allow personal access tokens/);
		await store.accounts.update("acc_org", ({ personalTokens: _, ...account }) => account);
		await store.personalTokens.update("pat_1", (token) => ({ ...token, accounts: [personalAccountIdOf("usr_1")] }));
		await expect(acting()).rejects.toThrow(/can't act in that account/);
		expect(await liveTokenIn(store, "pat_1", "acc_org", T)).toBeUndefined();
		expect((await liveTokenIn(store, "pat_1", personalAccountIdOf("usr_1"), T))?.role).toBe("owner");
		await store.personalTokens.update("pat_1", (token) => ({ ...token, revokedAt: T }));
		await expect(acting()).rejects.toThrow(/not valid/);
		expect(await liveTokenIn(store, "pat_1", personalAccountIdOf("usr_1"), T)).toBeUndefined();
	});
});

describe("a key's role as it is loaded", () => {
	it("is what a fresh check says, whatever its account and membership", async () => {
		const { store } = await withKey();
		const roles = async () => {
			const live = await liveKeyPrincipal(store, "key_1", T);
			const signedIn = await authenticate(call(), { store, now: T }).catch(() => undefined);
			return [
				(await liveKeyIn(store, "key_1", "acc_1", T))?.role,
				signedIn && (await roleIn(store, signedIn, "acc_1")),
				live && (await roleIn(store, live, "acc_1")),
			];
		};
		const all = (role: string | undefined) => [role, role, role];
		const member = { id: "acc_1:usr_1", accountId: "acc_1", userId: "usr_1", joinedAt: T - 20 * MINUTE };
		// A personal account with no membership stored, then with its person's.
		expect(await roles()).toEqual(all("member"));
		await store.members.put({ ...member, role: "owner" });
		expect(await roles()).toEqual(all("owner"));
		// An organisation's: a member's, one who left and came back (the key was made before), and one who left.
		await store.accounts.update("acc_1", (account) => ({ ...account, kind: "organisation" }));
		expect(await roles()).toEqual(all("owner"));
		await store.members.put({ ...member, role: "admin", joinedAt: T });
		expect(await roles()).toEqual(all(undefined));
		await store.members.delete(member.id);
		expect(await roles()).toEqual(all(undefined));
		// Revoked, whoever is still there.
		await store.members.put({ ...member, role: "admin" });
		await store.apiKeys.update("key_1", (key) => ({ ...key, revokedAt: T }));
		expect(await roles()).toEqual(all(undefined));
	});
});

describe("a person's record", () => {
	it("takes their email when a later sign-in carries one, and keeps it when one doesn't", async () => {
		// Gateways passed no email before the fix for #657, so people first seen before then have none stored.
		const store = createMemoryStore();
		const first = await ensurePerson(store, { userId: "usr_1", name: "usr_1" }, T);
		expect(first.email).toBeUndefined();
		const later = await ensurePerson(store, { userId: "usr_1", name: "usr_1", email: "ann@example.com" }, T + MINUTE);
		expect(later).toMatchObject({ email: "ann@example.com", personalAccountId: first.personalAccountId });
		expect((await store.users.get("usr_1"))?.email).toBe("ann@example.com");
		expect((await ensurePerson(store, { userId: "usr_1", name: "usr_1" }, T + 2 * MINUTE)).email).toBe(
			"ann@example.com",
		);
	});

	it("is named by their name, else their email, and their personal account with them", async () => {
		const store = createMemoryStore();
		const named = await ensurePerson(store, { userId: "usr_1", name: "Ann", email: "ann@example.com" }, T);
		expect(named.name).toBe("Ann");
		expect((await store.accounts.get(named.personalAccountId))?.name).toBe("Ann");
		const unnamed = await ensurePerson(store, { userId: "usr_2", name: "usr_2", email: "bob@example.com" }, T);
		expect(unnamed.name).toBe("bob@example.com");
		expect((await store.accounts.get(unnamed.personalAccountId))?.name).toBe("bob@example.com");
		expect((await ensurePerson(store, { userId: "usr_3", name: "" }, T)).name).toBe("usr_3");
	});

	it("never has a real name overwritten by a sign-in that carries only their user ID or nothing", async () => {
		const store = createMemoryStore();
		await ensurePerson(store, { userId: "usr_1", name: "Ann", email: "ann@example.com" }, T);
		for (const name of ["usr_1", "", "  "]) {
			const again = await ensurePerson(store, { userId: "usr_1", name, email: "ann@example.com" }, T + MINUTE);
			expect(again.name).toBe("Ann");
		}
		expect((await store.users.get("usr_1"))?.name).toBe("Ann");
		// A name sign-in does give replaces it.
		expect((await ensurePerson(store, { userId: "usr_1", name: "Ann Lee" }, T + 2 * MINUTE)).name).toBe("Ann Lee");
	});

	it("mends a record that was named by its user ID, and its personal account, on the next sign-in", async () => {
		// Before the fix every gateway passed the user ID as the name, and each sign-in wrote it back.
		const store = createMemoryStore();
		const legacy = await ensurePerson(store, { userId: "usr_1", name: "usr_1" }, T);
		expect(legacy.name).toBe("usr_1");
		const mended = await ensurePerson(store, { userId: "usr_1", name: "usr_1", email: "ann@example.com" }, T + MINUTE);
		expect(mended.name).toBe("ann@example.com");
		expect((await store.accounts.get(legacy.personalAccountId))?.name).toBe("ann@example.com");
		// A real name later replaces the email that stood in for it, on the account too.
		await ensurePerson(store, { userId: "usr_1", name: "Ann", email: "ann@example.com" }, T + 2 * MINUTE);
		expect((await store.users.get("usr_1"))?.name).toBe("Ann");
		expect((await store.accounts.get(legacy.personalAccountId))?.name).toBe("Ann");
	});

	it("leaves a personal account its person renamed alone", async () => {
		const store = createMemoryStore();
		const user = await ensurePerson(store, { userId: "usr_1", name: "Ann" }, T);
		const account = await store.accounts.get(user.personalAccountId);
		if (account === undefined) throw new Error("no personal account");
		await store.accounts.put({ ...account, name: "Ann's sandboxes" });
		await ensurePerson(store, { userId: "usr_1", name: "Ann Lee" }, T + MINUTE);
		expect((await store.accounts.get(user.personalAccountId))?.name).toBe("Ann's sandboxes");
	});

	it.each([
		["memory", async () => ({ store: createMemoryStore(), close: async () => undefined })],
		[
			"SQL",
			async () => {
				const database = await pgliteDatabase.open();
				await migrateComputeStore(database.driver);
				return { store: createSqlComputeStore(database.driver), close: () => database.close() };
			},
		],
	] as const)(
		"keeps a name its person saves while a sign-in renames their personal account (%s)",
		async (_kind, open) => {
			const { store: inner, close } = await open();
			try {
				const legacy = await ensurePerson(inner, { userId: "usr_1", name: "usr_1" }, T);
				// Between the sign-in deciding to rename the account and its write, the person saves a name of their own.
				let raced = false;
				const race = async () => {
					if (raced) return;
					raced = true;
					await inner.accounts.update(legacy.personalAccountId, (current) => ({ ...current, name: "Ann's sandboxes" }));
				};
				const accounts = {
					...inner.accounts,
					put: async (record: StoredAccount) => {
						await race();
						return inner.accounts.put(record);
					},
					update: async (
						id: string,
						change: (current: StoredAccount) => StoredAccount | undefined,
						expected?: StoredAccount,
					) => {
						await race();
						return inner.accounts.update(id, change, expected);
					},
				};
				const store: ComputeStore = { ...inner, accounts };
				await ensurePerson(store, { userId: "usr_1", name: "Ann", email: "ann@example.com" }, T + MINUTE);
				expect(raced).toBe(true);
				expect((await inner.users.get("usr_1"))?.name).toBe("Ann");
				expect((await inner.accounts.get(legacy.personalAccountId))?.name).toBe("Ann's sandboxes");
			} finally {
				await close();
			}
		},
		pgliteDatabase.testTimeoutMs,
	);

	it("is signed in under their name, else their email, never a user ID while either is known", async () => {
		const store = createMemoryStore();
		const request = new Request("http://compute.test/v1/me", { headers: { authorization: "Bearer person" } });
		const principal = await authenticate(request, {
			store,
			now: T,
			authenticatePerson: async () => ({ userId: "usr_1", name: "usr_1", email: "ann@example.com" }),
		});
		expect(principal).toMatchObject({ kind: "person", name: "ann@example.com" });
	});

	it("authenticates a warm signed-in person in 1 SQLite statement while still repairing half-provisioned accounts and refusing deleted users immediately", async () => {
		const database = await nodeSqliteDatabase.open();
		try {
			await migrateComputeStore(database.driver);
			let statements = 0;
			let writes = 0;
			const driver: SqlDriver = {
				dialect: database.driver.dialect,
				async query<Row extends SqlRow = SqlRow>(sql: string, params?: readonly SqlValue[]): Promise<Row[]> {
					statements++;
					if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql)) writes++;
					return database.driver.query<Row>(sql, params);
				},
				async batch(stmts) {
					statements += stmts.length;
					for (const stmt of stmts) if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(stmt.sql)) writes++;
					return database.driver.batch(stmts);
				},
			};
			const store = createSqlComputeStore(driver);
			const req = () => new Request("http://compute.test/v1/whoami", { headers: { authorization: "Bearer ses_1" } });
			const person = { userId: "usr_warm", name: "Tom", email: "tom@example.test", superAdmin: true };

			// First sign-in provisions user + personal account + membership and marks `provisioned: true`.
			const first = await authenticate(req(), { store, now: T, authenticatePerson: async () => person });
			expect(first).toMatchObject({ kind: "person", userId: "usr_warm", superAdmin: true });
			expect((await store.users.get("usr_warm"))?.provisioned).toBe(true);

			// Warm signed-in call: 1 SQL statement (combined deletions + users point read), 0 writes.
			statements = 0;
			writes = 0;
			const warm = await authenticate(req(), { store, now: T + 1000, authenticatePerson: async () => person });
			expect(warm).toMatchObject({ kind: "person", userId: "usr_warm", superAdmin: true });
			expect({ statements, writes }).toEqual({ statements: 1, writes: 0 });

			// Half-provisioned first sign-in (user row without `provisioned: true`, missing personal account) is still repaired.
			await store.users.put({
				id: "usr_half",
				name: "Half",
				superAdmin: false,
				personalAccountId: "acc_p_usr_half",
				createdAt: T,
			});
			await authenticate(req(), {
				store,
				now: T + 2000,
				authenticatePerson: async () => ({ userId: "usr_half", name: "Half", superAdmin: false }),
			});
			expect(await store.accounts.get("acc_p_usr_half")).toBeDefined();
			expect(await store.members.get("acc_p_usr_half:usr_half")).toBeDefined();
			expect((await store.users.get("usr_half"))?.provisioned).toBe(true);

			// Subsequent warm call for repaired user also uses 1 SQL statement.
			statements = 0;
			writes = 0;
			await authenticate(req(), {
				store,
				now: T + 3000,
				authenticatePerson: async () => ({ userId: "usr_half", name: "Half", superAdmin: false }),
			});
			expect({ statements, writes }).toEqual({ statements: 1, writes: 0 });

			// Recording a deletion refuses the very next call immediately (still in 1 statement).
			await store.deletions.put({
				id: "usr_warm",
				stage: "running",
				personalAccountId: "acc_p_usr_warm",
				name: "Tom",
				startedAt: T + 4000,
				dueAt: T + 4000,
				attempts: 0,
				email: "tom@example.test",
			});
			statements = 0;
			await expect(
				authenticate(req(), { store, now: T + 5000, authenticatePerson: async () => person }),
			).rejects.toThrow(/being deleted/);
			expect(statements).toBe(1);
		} finally {
			await database.close();
		}
	});
});
