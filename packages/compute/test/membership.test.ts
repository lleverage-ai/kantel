// A key acts for its person, so it works only while they are in its organisation: from the moment their membership
// goes, whatever becomes of the gateway that removed them, and again only with a key made after they are back. Two
// gateways over one store stand in for a gateway that stops partway and the one that carries on.
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { bootstrapSuperAdmin } from "../src/serve.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	{
		name: "in SQL",
		make: async () => {
			const database = await pgliteDatabase.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
];
const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

describe.each(STORES)("a key and its person's membership, stored $name", sqlTimeout, ({ make }) => {
	/** Gateways over one store and one backend, on one clock, with Tom's organisation and Ann in it as an admin. */
	async function setup() {
		const store = await make();
		const backend = createStubBackend();
		const clock = { now: 1_800_000_000_000 };
		const gateway = (over: Partial<ComputeStore> = {}) => {
			const api = createComputeApi({
				store: { ...store, ...over },
				backend,
				now: () => clock.now,
				authenticatePerson: async (request) => PEOPLE[request.headers.get("authorization")?.slice(7) ?? ""],
				fetch: async () => new Response(null, { status: 204 }),
			});
			closers.push(() => api.close());
			const client = (token: string) =>
				createKantelClient({
					baseUrl: "http://compute.test/v1",
					token,
					fetch: (input, init) =>
						api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
				});
			return { api, client, tom: client("tom-token"), ann: client("ann-token") };
		};
		const first = gateway();
		const org = await first.tom.createOrganisation({ name: "Acme" });
		const join = async () => {
			const { code } = await first.tom.createInvite(org.id, { role: "admin" });
			await first.ann.joinOrganisation({ code: code ?? "" });
		};
		await join();
		return { store, clock, gateway, org, join, ...first };
	}
	/** A sweep once what a stopped gateway held is due, and what it started. */
	async function sweepLater(clock: { now: number }, api: ComputeApi) {
		clock.now += 5 * 60_000;
		await api.service.sweep();
		await api.service.idle();
	}
	const grantOf = (keyId: string) => JSON.stringify({ kind: "key", keyId });

	it.each(["removed", "leaving"] as const)(
		"refuses the keys of someone %s, whose gateway stopped before revoking them, and another finishes the rest",
		async (how) => {
			const { store, clock, gateway, org, api, client, tom, ann } = await setup();
			const issued = await ann.createApiKey({ name: "theirs", preset: "agent", account: org.id });
			const kept = await tom.createApiKey({ name: "tom's", preset: "agent", account: org.id });
			const own = await ann.createApiKey({ name: "her own", preset: "agent" });
			const shared = await tom.createSandbox({ account: org.id, wait: true });
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			expect(await api.service.stillAllowed(grantOf(issued.key.id), shared.id)).toBe(true);

			// A gateway whose every key write fails from here, as if it had stopped once the membership was gone.
			const stopped = gateway({
				apiKeys: {
					...store.apiKeys,
					update: () => Promise.reject(new Error("the gateway stopped")),
				},
			});
			await (how === "removed" ? stopped.tom : stopped.ann).removeMember(org.id, "usr_ann");

			expect((await store.apiKeys.get(issued.key.id))?.revokedAt).toBeUndefined();
			expect((await failure(client(issued.secret).listSandboxes())).status).toBe(401);
			expect((await failure(client(issued.secret).getCaller())).status).toBe(401);
			expect(await api.service.stillAllowed(grantOf(issued.key.id), shared.id)).toBe(false);
			// Hers elsewhere, and others' there, are untouched.
			expect((await client(own.secret).getCaller()).apiKey?.id).toBe(own.key.id);
			expect(await api.service.stillAllowed(grantOf(kept.key.id), shared.id)).toBe(true);

			await sweepLater(clock, api);
			expect((await store.apiKeys.get(issued.key.id))?.revokedAt).toBeTypeOf("number");
			expect((await store.apiKeys.get(kept.key.id))?.revokedAt).toBeUndefined();
			expect((await store.apiKeys.get(own.key.id))?.revokedAt).toBeUndefined();
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
			expect(await store.departures.list()).toEqual([]);
		},
	);

	it("leaves a member whose removal stopped before it took them out as they were", async () => {
		const { store, clock, gateway, org, api, client, ann } = await setup();
		const issued = await ann.createApiKey({ name: "theirs", preset: "agent", account: org.id });
		const stopped = gateway({
			members: { ...store.members, delete: () => Promise.reject(new Error("the gateway stopped")) },
		});
		await expect(stopped.tom.removeMember(org.id, "usr_ann")).rejects.toThrow();
		await sweepLater(clock, api);
		expect((await client(issued.secret).getCaller()).apiKey?.id).toBe(issued.key.id);
		expect(await store.departures.list()).toEqual([]);
	});

	it("refuses and revokes a key being made as its person is removed", async () => {
		const { store, gateway, org, tom, client, join } = await setup();
		const racing = gateway({
			apiKeys: {
				...store.apiKeys,
				// The removal, start to finish, between the key's checks and its write.
				put: async (key) => {
					await tom.removeMember(org.id, "usr_ann");
					await store.apiKeys.put(key);
				},
			},
		});
		const refused = await failure(racing.ann.createApiKey({ name: "late", preset: "agent", account: org.id }));
		expect(refused.code).toBe("forbidden");
		const [late] = await store.apiKeys.list({ accountId: org.id, ownerUserId: "usr_ann" });
		expect(late?.revokedAt).toBeTypeOf("number");
		await join();
		expect(await client("ann-token").listApiKeys({ account: org.id })).toMatchObject({
			items: [{ name: "late", revokedAt: expect.any(Number) }],
		});
	});

	it("never gives a key from before back to someone who joins again, and lets the ones they make then work", async () => {
		const { store, clock, org, api, client, tom, ann, join } = await setup();
		const before = await ann.createApiKey({ name: "before", preset: "agent", account: org.id });
		await tom.removeMember(org.id, "usr_ann");
		// As a gateway that stopped before it revoked the key, or a write that landed late, leaves it.
		await store.apiKeys.update(before.key.id, ({ revokedAt: _revoked, ...key }) => key);
		await store.departures.put({
			id: `${org.id}:usr_ann`,
			accountId: org.id,
			userId: "usr_ann",
			startedAt: clock.now,
			dueAt: clock.now + 60_000,
		});
		await join();
		expect((await failure(client(before.secret).getCaller())).status).toBe(401);
		const after = await ann.createApiKey({ name: "after", preset: "agent", account: org.id });
		await sweepLater(clock, api);
		expect((await client(after.secret).getCaller()).apiKey?.id).toBe(after.key.id);
	});

	it("keeps a demoted member's key working with its scopes, and their own rights those of their role", async () => {
		const { org, api, client, tom, ann } = await setup();
		const issued = await ann.createApiKey({ name: "ci", scopes: ["account:read", "access"], account: org.id });
		const shared = await tom.createSandbox({ account: org.id, wait: true });
		await tom.updateMember(org.id, "usr_ann", { role: "member" });
		expect((await client(issued.secret).listMembers(org.id)).items).toHaveLength(2);
		expect(await api.service.stillAllowed(grantOf(issued.key.id), shared.id)).toBe(true);
		expect((await failure(ann.createApiKey({ name: "more", preset: "agent", account: org.id }))).code).toBe(
			"forbidden",
		);
	});

	it("needs no membership record of a key in a personal account, the deployment's bootstrap key among them", async () => {
		const { store, clock, client, ann } = await setup();
		const personal = (await ann.getCaller()).accountId;
		const own = await ann.createApiKey({ name: "her own", preset: "agent" });
		const secret = await bootstrapSuperAdmin(store, undefined, clock.now);
		for (const member of await store.members.list()) {
			if ((await store.accounts.get(member.accountId))?.kind === "personal") await store.members.delete(member.id);
		}
		expect((await client(own.secret).listSandboxes({ account: personal })).items).toEqual([]);
		expect((await client(secret).listHosts()).items).toBeDefined();
	});
});
