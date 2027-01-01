// A key acts for its person, so it works only while they are in its organisation: from the moment their membership
// goes, whatever becomes of the gateway that removed them, and again only with a key made after they are back. Two
// gateways over one store stand in for a gateway that stops partway and the one that carries on.
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { bootstrapSuperAdmin } from "../src/serve.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredApiKey } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { whole } from "./whole.ts";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
	"bob-token": { userId: "usr_bob", name: "Bob", email: "bob@example.com" },
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	...[pgliteDatabase, nodeSqliteDatabase].map((kind) => ({
		name: `on ${kind.name}`,
		make: async () => {
			const database = await kind.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	})),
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
		const gateway = (over: Partial<ComputeStore> = {}, hosts: Partial<SandboxBackend> = {}) => {
			const api = createComputeApi({
				store: { ...store, ...over },
				backend: { ...backend, ...hosts },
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
		const join = async (role: "admin" | "member" = "admin") => {
			const { code } = await first.tom.createInvite(org.id, { role });
			await first.ann.joinOrganisation({ code: code ?? "" });
		};
		await join();
		return { store, backend, clock, gateway, org, join, ...first };
	}
	/** What is due once what a stopped gateway held is, and what that started. */
	async function sweepLater(clock: { now: number }, api: ComputeApi) {
		clock.now += 5 * 60_000;
		await api.service.runDuties();
		await api.service.idle();
	}
	/** A gateway's store that stops it right after a membership goes: its clean-up's first write fails. */
	const stopsBeforeCleanUp = (store: ComputeStore): Partial<ComputeStore> => ({
		apiKeys: { ...store.apiKeys, update: () => Promise.reject(new Error("the gateway stopped")) },
	});
	/** Something to wait for, and what ends the wait. */
	function signal() {
		let done = () => {};
		const given = new Promise<void>((resolve) => {
			done = resolve;
		});
		return { done, given };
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

	it.each(["finds them gone", "is refused as they go"] as const)(
		"finishes a removal whose gateway stopped, though someone else's at the same time %s",
		async (loses) => {
			const { store, clock, gateway, org, api, tom, ann, client } = await setup();
			const { code } = await tom.createInvite(org.id, { role: "admin" });
			await client("bob-token").joinOrganisation({ code: code ?? "" });
			// Only an owner removes an owner, so Bob's removal of one is refused.
			if (loses === "is refused as they go") await tom.updateMember(org.id, "usr_ann", { role: "owner" });
			const issued = await ann.createApiKey({ name: "theirs", preset: "agent", account: org.id });
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });

			// Both have read the membership and are about to remove it; Tom's does, its gateway stops, and Bob's is answered.
			const bobAsked = signal();
			const gone = signal();
			const bobs = gateway({
				ownerWrites: {
					...store.ownerWrites,
					remove: async (departure, should) => {
						const early =
							loses === "is refused as they go" ? await store.ownerWrites.remove(departure, should) : undefined;
						bobAsked.done();
						await gone.given;
						return early ?? store.ownerWrites.remove(departure, should);
					},
				},
			}).client("bob-token");
			let bobsRemoval: Promise<KantelApiError> | undefined;
			const stopped = gateway({
				...stopsBeforeCleanUp(store),
				ownerWrites: {
					...store.ownerWrites,
					remove: async (departure, should) => {
						clock.now += 1;
						bobsRemoval = failure(bobs.removeMember(org.id, "usr_ann"));
						await bobAsked.given;
						return store.ownerWrites.remove(departure, should);
					},
				},
			});
			await stopped.tom.removeMember(org.id, "usr_ann");
			gone.done();
			expect(await bobsRemoval).toMatchObject({ code: loses === "finds them gone" ? "not_found" : "forbidden" });
			expect((await store.apiKeys.get(issued.key.id))?.revokedAt).toBeUndefined();
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("running");

			await sweepLater(clock, api);
			expect((await store.apiKeys.get(issued.key.id))?.revokedAt).toBeTypeOf("number");
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
			expect(await store.departures.list()).toEqual([]);
		},
	);

	it("finishes a removal that was held up before it took them out, though a sweep came by meanwhile", async () => {
		const { store, clock, gateway, org, api, ann } = await setup();
		const issued = await ann.createApiKey({ name: "theirs", preset: "agent", account: org.id });
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		const slow = gateway({
			...stopsBeforeCleanUp(store),
			ownerWrites: {
				...store.ownerWrites,
				remove: async (departure, should) => {
					await sweepLater(clock, api);
					// They are still a member: nothing of theirs has been touched.
					expect((await store.apiKeys.get(issued.key.id))?.revokedAt).toBeUndefined();
					expect((await store.sandboxes.get(theirs.id))?.state).toBe("running");
					return store.ownerWrites.remove(departure, should);
				},
			},
		});
		await slow.tom.removeMember(org.id, "usr_ann");
		await sweepLater(clock, api);
		expect((await store.apiKeys.get(issued.key.id))?.revokedAt).toBeTypeOf("number");
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		expect(await store.departures.list()).toEqual([]);
	});

	it("is asked about again once a call has waited for its body, and only then", async () => {
		const { store, org, api, ann, tom } = await setup();
		const issued = await ann.createApiKey({ name: "theirs", preset: "admin", account: org.id });
		const members = vi.spyOn(store.members, "get");
		let waited = 0;
		const real = performance.now.bind(performance);
		vi.spyOn(performance, "now").mockImplementation(() => real() + waited);
		/** A write of the proxy settings with their key, whose body comes once `meanwhile` is done, `ms` after its headers. */
		const write = async (ms: number, meanwhile: () => Promise<unknown>) => {
			let reads = 0;
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						await meanwhile();
						waited += ms;
						reads = members.mock.calls.length;
						controller.enqueue(new TextEncoder().encode(JSON.stringify({ enabled: false })));
						controller.close();
					},
				},
				{ highWaterMark: 0 },
			);
			const response = await api.fetch(
				new Request("http://compute.test/v1/proxy", {
					method: "PUT",
					headers: { authorization: `Bearer ${issued.secret}`, "content-type": "application/json" },
					body,
					duplex: "half",
				} as RequestInit),
			);
			return { status: response?.status, reads: members.mock.calls.length - reads };
		};
		try {
			const prompt = await write(50, async () => undefined);
			const slow = await write(60_000, async () => undefined);
			const removed = await write(60_000, () => tom.removeMember(org.id, "usr_ann"));
			expect([prompt.status, slow.status, removed.status]).toEqual([200, 200, 403]);
			expect(slow.reads - prompt.reads).toBe(1);
		} finally {
			vi.restoreAllMocks();
		}
	});

	it("changes nothing for a last owner who can't leave", async () => {
		const { store, clock, org, api, tom, client } = await setup();
		const issued = await tom.createApiKey({ name: "his", preset: "agent", account: org.id });
		const his = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });
		expect((await failure(tom.removeMember(org.id, "usr_tom"))).code).toBe("conflict");
		expect(await store.departures.list()).toEqual([]);
		await sweepLater(clock, api);
		expect((await client(issued.secret).getCaller()).apiKey?.id).toBe(issued.key.id);
		expect((await store.sandboxes.get(his.id))?.state).toBe("running");
	});

	it.each(["stopped before it took them out", "was written down by a gateway that wrote it first"] as const)(
		"leaves a member whose removal %s as they were",
		async (how) => {
			const { store, clock, gateway, org, api, client, ann } = await setup();
			const issued = await ann.createApiKey({ name: "theirs", preset: "agent", account: org.id });
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			if (how === "stopped before it took them out") {
				const stopped = gateway({
					ownerWrites: { ...store.ownerWrites, remove: () => Promise.reject(new Error("the gateway stopped")) },
				});
				await expect(stopped.tom.removeMember(org.id, "usr_ann")).rejects.toThrow();
				expect(await store.departures.list()).toEqual([]);
			} else {
				await store.departures.put({
					id: `${org.id}:usr_ann`,
					accountId: org.id,
					userId: "usr_ann",
					startedAt: clock.now,
					dueAt: clock.now,
				});
			}
			await sweepLater(clock, api);
			expect((await client(issued.secret).getCaller()).apiKey?.id).toBe(issued.key.id);
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("running");
			expect(await store.departures.list()).toEqual([]);
		},
	);

	it("finishes the clean-up of someone who joins again before it was, and keeps what they make then", async () => {
		const { store, clock, gateway, org, api, ann, client, join } = await setup();
		const before = await ann.createApiKey({ name: "before", preset: "agent", account: org.id });
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		await gateway(stopsBeforeCleanUp(store)).tom.removeMember(org.id, "usr_ann");
		await join();
		await api.service.idle();
		expect((await store.apiKeys.get(before.key.id))?.revokedAt).toBeTypeOf("number");
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		const after = await ann.createApiKey({ name: "after", preset: "agent", account: org.id });
		await sweepLater(clock, api);
		expect((await client(after.secret).getCaller()).apiKey?.id).toBe(after.key.id);
	});

	it.each(["whose host is away", "that is still starting"] as const)(
		"stops in the end a private sandbox %s as its person deletes their account",
		async (which) => {
			const { store, clock, gateway, org, tom, api, ann } = await setup();
			// An owner, whose own deletion is no reason to keep them.
			await tom.updateMember(org.id, "usr_ann", { role: "owner" });
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			const as = (state: "starting" | "running") =>
				store.sandboxes.update(theirs.id, (current) => ({
					...current,
					state,
					booting: state === "starting" ? { heartbeatAt: clock.now } : undefined,
					lifecycle: (current.lifecycle ?? 0) + 1,
				}));
			if (which === "that is still starting") await as("starting");
			const away = gateway({}, { stop: () => Promise.reject(new KantelError("unavailable", "The host is away")) });
			await away.ann.deleteCaller();
			await away.api.service.idle();
			expect(await store.members.get(`${org.id}:usr_ann`)).toBeUndefined();
			if (which === "that is still starting") await as("running");
			for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
			expect(await store.departures.list()).toEqual([]);
		},
	);

	it("takes someone deleting their account out at once, though their own account can't be cleared yet", async () => {
		const { store, gateway, org, ann } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		// One of their own, stored just as they ask, on a host that is away.
		const own = await store.sandboxes.get((await ann.createSandbox({ wait: true })).id);
		if (own === undefined) throw new Error("no sandbox");
		await store.sandboxes.delete(own.id);
		const away = gateway(
			{
				ownerWrites: {
					...store.ownerWrites,
					recordDeletion: async (deletion) => {
						await store.sandboxes.put(own);
						return store.ownerWrites.recordDeletion(deletion);
					},
				},
			},
			{ destroy: () => Promise.reject(new KantelError("unavailable", "The host is away")) },
		);
		await away.ann.deleteCaller();
		await away.api.service.idle();
		expect(await store.deletions.get("usr_ann")).toMatchObject({
			stage: "running",
			lastError: expect.stringContaining("The host is away"),
		});
		expect(await store.members.get(`${org.id}:usr_ann`)).toBeUndefined();
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		expect(await store.departures.list()).toEqual([]);
	});

	it("asks for a wake before a member goes, and again should the clean-up fail once that has passed", async () => {
		const { store, backend, clock, org } = await setup();
		const wakes: number[] = [];
		let wakesBefore = 0;
		const api = createComputeApi({
			store: {
				...store,
				...stopsBeforeCleanUp(store),
				ownerWrites: {
					...store.ownerWrites,
					remove: async (departure, should) => {
						wakesBefore = wakes.length;
						expect(wakes).toContain(departure.dueAt);
						return store.ownerWrites.remove(departure, should);
					},
				},
			},
			backend,
			now: () => clock.now,
			authenticatePerson: async () => PEOPLE["tom-token"],
			fetch: async () => new Response(null, { status: 204 }),
			duties: {
				mode: "alarm",
				wakeAt: (at) => {
					wakes.push(at);
				},
			},
		});
		closers.push(() => api.close());
		// A key, for the clean-up to fail on.
		await store.apiKeys.put({
			id: "key_old",
			accountId: org.id,
			ownerUserId: "usr_ann",
			name: "old",
			scopes: [],
			superAdmin: false,
			secretHash: "none",
			createdAt: clock.now,
		} as unknown as StoredApiKey);
		const response = await api.fetch(
			new Request(`http://compute.test/v1/accounts/${org.id}/members/usr_ann`, {
				method: "DELETE",
				headers: { authorization: "Bearer tom-token" },
			}),
		);
		expect(response?.status).toBe(204);
		const [departure] = await store.departures.list();
		expect(departure).toBeDefined();
		expect(wakes.slice(wakesBefore)).toContain(departure?.dueAt);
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

	it("refuses a key being made as its person is removed and joins again with less, and keeps the ones made after", async () => {
		const { store, gateway, org, tom, client, join } = await setup();
		const racing = gateway({
			apiKeys: {
				...store.apiKeys,
				// Allowed under the membership they had; written once that has ended and another has begun.
				put: async (key) => {
					await tom.removeMember(org.id, "usr_ann");
					await join("member");
					await store.apiKeys.put(key);
				},
			},
		});
		const refused = await failure(racing.ann.createApiKey({ name: "late", preset: "admin", account: org.id }));
		expect(refused.code).toBe("forbidden");
		// Nor does it work should the gateway stop before it revokes the key: its secret is never answered, but the
		// broker acts by a key's ID.
		const [late] = await store.apiKeys.list({ accountId: org.id, ownerUserId: "usr_ann" });
		const { revokedAt: _revoked, ...live } = late as StoredApiKey;
		await store.apiKeys.put(live);
		const shared = await tom.createSandbox({ account: org.id, wait: true });
		const { api } = gateway();
		expect(await api.service.stillAllowed(grantOf(live.id), shared.id)).toBe(false);

		await tom.updateMember(org.id, "usr_ann", { role: "admin" });
		const after = await client("ann-token").createApiKey({ name: "after", preset: "agent", account: org.id });
		expect((await client(after.secret).getCaller()).apiKey?.id).toBe(after.key.id);
	});

	it.each(["kept with its membership", "from before keys kept theirs"] as const)(
		"never gives a key %s back to someone who joins again",
		async (which) => {
			const { store, clock, org, client, tom, ann, join } = await setup();
			const before = await ann.createApiKey({ name: "before", preset: "agent", account: org.id });
			await tom.removeMember(org.id, "usr_ann");
			// As a gateway that stopped before it revoked the key leaves it.
			await store.apiKeys.update(before.key.id, ({ revokedAt: _revoked, membership, ...key }) => ({
				...key,
				...(which === "kept with its membership" ? { membership } : {}),
			}));
			await store.departures.put({
				id: `${org.id}:usr_ann`,
				accountId: org.id,
				userId: "usr_ann",
				startedAt: clock.now,
				dueAt: clock.now + 60_000,
			});
			await join();
			expect((await failure(client(before.secret).getCaller())).status).toBe(401);
			expect((await store.apiKeys.get(before.key.id))?.revokedAt).toBeTypeOf("number");
		},
	);

	it("lets a key from before keys kept their membership work on while its person stays", async () => {
		const { store, client, org, ann } = await setup();
		const old = await ann.createApiKey({ name: "old", preset: "agent", account: org.id });
		await store.apiKeys.update(old.key.id, ({ membership: _none, ...key }) => key);
		// The membership too, as an older gateway wrote it.
		await store.members.update(`${org.id}:usr_ann`, ({ joinId: _joinId, ...member }) => member);
		expect((await client(old.secret).getCaller()).apiKey?.id).toBe(old.key.id);
	});

	it("refuses a key an older gateway stored once its person had left and joined again, and revokes it as they leave", async () => {
		const { store, clock, gateway, org, tom, ann, client, join } = await setup();
		const made = await ann.createApiKey({ name: "late", preset: "agent", account: org.id });
		// As an older gateway writes one: with no membership, begun under the one that then ended.
		const { membership: _none, ...late } = (await store.apiKeys.get(made.key.id)) as StoredApiKey;
		clock.now += 1000;
		await tom.removeMember(org.id, "usr_ann");
		await join();
		await store.apiKeys.put(late);
		const shared = await tom.createSandbox({ account: org.id, wait: true });

		expect((await failure(client(made.secret).getCaller())).status).toBe(401);
		expect(await gateway().api.service.stillAllowed(grantOf(late.id), shared.id)).toBe(false);

		// One it makes under the membership they have now works, and ends with that membership.
		const after = await ann.createApiKey({ name: "after", preset: "agent", account: org.id });
		await store.apiKeys.update(after.key.id, ({ membership: _bound, ...key }) => key);
		expect((await client(after.secret).getCaller()).apiKey?.id).toBe(after.key.id);
		await tom.removeMember(org.id, "usr_ann");
		for (const id of [late.id, after.key.id]) expect((await store.apiKeys.get(id))?.revokedAt).toBeTypeOf("number");
	});

	it("leaves alone what someone back in the organisation has made since, however late the clean-up runs", async () => {
		const { store, clock, gateway, org, tom, ann, client, join } = await setup();
		await tom.removeMember(org.id, "usr_ann");
		await store.departures.put({
			id: `${org.id}:usr_ann`,
			accountId: org.id,
			userId: "usr_ann",
			startedAt: clock.now,
			dueAt: clock.now,
		});
		// A gateway that takes the clean-up on, and stalls before each of its reads until the person is back and busy.
		let back: { secret: string; sandboxId: string } | undefined;
		const returned = async () => {
			if (back !== undefined) return;
			await join();
			const { secret } = await ann.createApiKey({ name: "new", preset: "agent", account: org.id });
			const sandbox = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			back = { secret, sandboxId: sandbox.id };
		};
		const stalled = gateway({
			apiKeys: {
				...store.apiKeys,
				list: async (where, anyOf) => {
					if (where?.ownerUserId === "usr_ann") await returned();
					return store.apiKeys.list(where, anyOf);
				},
			},
		});
		await sweepLater(clock, stalled.api);
		if (back === undefined) throw new Error("the clean-up never ran");
		expect((await client(back.secret).getCaller()).apiKey?.name).toBe("new");
		expect((await store.sandboxes.get(back.sandboxId))?.state).toBe("running");
	});

	it.each(["is away", "never hears, its gateway having stopped"] as const)(
		"stops a leaver's private sandbox in the end when its host %s",
		async (how) => {
			const { store, clock, gateway, org, api, ann } = await setup();
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			const away = () => new KantelError("unavailable", "The host is away");
			let end = () => {};
			const unheard = new Promise<never>((_resolve, reject) => {
				end = () => reject(away());
			});
			unheard.catch(() => undefined);
			const first = gateway({}, { stop: () => (how === "is away" ? Promise.reject(away()) : unheard) });
			// So the first gateway can close once the test is over.
			closers.push(async () => end());
			await first.tom.removeMember(org.id, "usr_ann");
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect((await store.sandboxes.get(theirs.id))?.state).not.toBe("stopped");
			// Another gateway, its host back: past the first's lease, the stop it owed is carried out.
			for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		},
	);

	it("stops a leaver's private sandbox in the end though the first try failed before its host was asked", async () => {
		const { store, clock, gateway, org, api, ann } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		const failing = gateway({
			unendedCommands: () => Promise.reject(new Error("the database is away")),
		});
		await failing.tom.removeMember(org.id, "usr_ann");
		await failing.api.service.idle();
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("running");
		await sweepLater(clock, api);
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
	});

	it("stops a leaver's private sandbox in the end though its host couldn't be found to ask", async () => {
		const { store, clock, gateway, org, api, ann } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		// As the hosts' backend fails when it can't read where the sandbox is.
		const failing = gateway({}, { stop: () => Promise.reject(new Error("the database is away")) });
		await failing.tom.removeMember(org.id, "usr_ann");
		await failing.api.service.idle();
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("running");
		await sweepLater(clock, api);
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
	});

	it.each(["stops", "fails"] as const)(
		"stops one its person was stopping as they left, whose gateway %s first",
		async (how) => {
			const { store, clock, gateway, org, api, tom, ann } = await setup();
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			let end = () => {};
			const unheard = new Promise<never>((_resolve, reject) => {
				end = () => reject(new KantelError("unavailable", "The host is away"));
			});
			unheard.catch(() => undefined);
			const first = gateway({}, { stop: () => unheard });
			closers.push(async () => end());
			await first.ann.stopSandbox(theirs.id);
			await tom.removeMember(org.id, "usr_ann");
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopping");
			if (how === "fails") {
				end();
				await first.api.service.idle();
			}
			for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		},
	);

	describe.each(["the removal", "its person, just before they left"] as const)(
		"a stop begun by %s and held up",
		(by) => {
			/** Begins the stop on a gateway that is then held up, and has the sandbox stopped by another and started again. */
			async function overtaken(at: "listing commands" | "the host", { pausing = false } = {}) {
				const made = await setup();
				const { store, clock, gateway, org, api, ann, tom, join } = made;
				const sandbox = await ann.createSandbox({
					account: org.id,
					visibility: "private",
					wait: true,
					...(pausing ? { type: "microvm" as const } : {}),
				});
				let release = () => {};
				const held = new Promise<void>((resolve) => {
					release = resolve;
				});
				let asked = 0;
				const slow = gateway(
					{
						unendedCommands: async (sandboxId) => {
							if (at === "listing commands") await held;
							return store.unendedCommands(sandboxId);
						},
					},
					{
						stop: async () => {
							asked++;
							await held;
							return { ref: "stale", sizeBytes: 0, ...(pausing ? { memory: false } : {}) };
						},
					},
				);
				if (by === "the removal") await slow.tom.removeMember(org.id, "usr_ann");
				else {
					await slow.ann.stopSandbox(sandbox.id, pausing ? { keepMemory: true } : {});
					await tom.removeMember(org.id, "usr_ann");
				}
				for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
				// Made again as it was asked for: a pause keeps its memory.
				expect((await store.sandboxes.get(sandbox.id))?.state).toBe(
					pausing && by !== "the removal" ? "paused" : "stopped",
				);
				await join();
				await ann.startSandbox(sandbox.id, { wait: true });
				const finish = async () => {
					release();
					await slow.api.service.idle();
				};
				closers.push(finish);
				return { ...made, sandbox, finish, asked: () => asked };
			}

			it("neither stops what runs since they are back, nor ends its commands", async () => {
				const { store, ann, sandbox, finish, asked } = await overtaken("listing commands");
				// One made as the API makes them, running still.
				const command = await ann.runCommand(sandbox.id, { command: "true" });
				await store.commands.update(command.id, ({ endedAt: _ended, exitCode: _code, ...made }) => ({
					...made,
					state: "running",
				}));
				await finish();
				expect(asked()).toBe(0);
				expect((await store.sandboxes.get(sandbox.id))?.state).toBe("running");
				expect((await store.commands.get(command.id))?.state).toBe("running");
			});

			it("ends none of their commands when its host says it stopped the machine rather than pausing it", async () => {
				const { store, ann, sandbox, finish } = await overtaken("the host", { pausing: true });
				const command = await ann.runCommand(sandbox.id, { command: "true" });
				await store.commands.update(command.id, ({ endedAt: _ended, exitCode: _code, ...made }) => ({
					...made,
					state: "running",
				}));
				await finish();
				expect((await store.commands.get(command.id))?.state).toBe("running");
			});

			it("never finishes a later stop with what it took itself", async () => {
				const { store, gateway, sandbox, finish, asked } = await overtaken("the host");
				expect(asked()).toBe(1);
				let end = () => {};
				const unheard = new Promise<never>((_resolve, reject) => {
					end = () => reject(new KantelError("unavailable", "The host is away"));
				});
				unheard.catch(() => undefined);
				const later = gateway({}, { stop: () => unheard });
				closers.push(async () => end());
				await later.ann.stopSandbox(sandbox.id);
				await finish();
				const now = await store.sandboxes.get(sandbox.id);
				expect(now?.state).toBe("stopping");
				const latest =
					now?.latestSnapshotId === undefined ? undefined : await store.snapshots.get(now.latestSnapshotId);
				expect(latest?.ref).not.toBe("stale");
			});
		},
	);

	it.each(["error", "paused"] as const)(
		"stops one its person was stopping from %s as they left, though its host is away then",
		async (from) => {
			const { store, clock, gateway, org, api, tom, ann } = await setup();
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
			await store.sandboxes.update(theirs.id, (current) => ({ ...current, state: from }));
			let end = () => {};
			const away = new Promise<never>((_resolve, reject) => {
				end = () => reject(new KantelError("unavailable", "The host is away"));
			});
			away.catch(() => undefined);
			const first = gateway({}, { stop: () => away });
			closers.push(async () => end());
			await first.ann.stopSandbox(theirs.id);
			await tom.removeMember(org.id, "usr_ann");
			end();
			await first.api.service.idle();
			for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
			expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		},
	);

	describe("one whose machine runs on in error, its pause having failed", () => {
		/** Ann's private microVM, in `error` by a pause its host couldn't make, and what its host does with stops since. */
		async function failedPause() {
			const made = await setup();
			const { store, backend, clock, gateway, org, ann } = made;
			const sandbox = await ann.createSandbox({
				account: org.id,
				visibility: "private",
				type: "microvm",
				autoStopMinutes: null,
				wait: true,
			});
			const host = { stops: 0, connected: true, answer: undefined as KantelError | undefined };
			const gone = gateway(
				{},
				{
					hostConnected: async () => host.connected,
					capabilities: async () => {
						const known = await backend.capabilities();
						return { ...known, hosts: known.hosts.map((each) => ({ ...each, connected: host.connected })) };
					},
					stop: async (...asked) => {
						host.stops++;
						if (host.answer !== undefined) throw host.answer;
						return backend.stop(...asked);
					},
				},
			);
			host.answer = new KantelError("unavailable", "Its memory couldn't be written");
			await gone.ann.stopSandbox(sandbox.id, { keepMemory: true });
			await gone.api.service.idle();
			const stored = async () => (await store.sandboxes.get(sandbox.id)) ?? expect.fail("no sandbox");
			expect((await stored()).state).toBe("error");
			host.stops = 0;
			const later = () => sweepLater(clock, gone.api);
			return { ...made, ...gone, host, id: sandbox.id, stored, later };
		}
		const away = () => new KantelError("unavailable", "The host is away");

		it("is stopped as its person leaves, its disk kept", async () => {
			const { store, org, tom, api, host, stored } = await failedPause();
			host.answer = undefined;
			await tom.removeMember(org.id, "usr_ann");
			await api.service.idle();
			const { state, reason, latestSnapshotId } = await stored();
			expect({ state, reason }).toEqual({ state: "stopped", reason: "Its person left the organisation" });
			expect((await store.snapshots.get(latestSnapshotId ?? ""))?.state).toBe("ready");
			expect(await store.departures.list()).toEqual([]);
		});

		it("is owed the stop while its host is away or refuses it, and says no more of it than it did", async () => {
			const { org, tom, api, host, id, stored, later } = await failedPause();
			const { reason } = await stored();
			Object.assign(host, { connected: false, answer: away() });
			await tom.removeMember(org.id, "usr_ann");
			await api.service.idle();
			expect(await stored()).toMatchObject({ state: "error", reason });
			for (let sweep = 0; sweep < 3; sweep++) await later();
			expect(host.stops).toBe(1);
			Object.assign(host, { connected: true, answer: new KantelError("conflict", "It is starting") });
			await later();
			expect(host.stops).toBe(2);
			// Not at every sweep.
			await api.service.sweep();
			await api.service.idle();
			expect(host.stops).toBe(2);
			expect(await stored()).toMatchObject({ state: "error", reason });
			host.answer = undefined;
			await later();
			expect((await stored()).state).toBe("stopped");
			const said = (await tom.listEvents({ account: org.id, sandboxId: id })).items.map((event) => event.type);
			expect(said.filter((type) => type === "sandbox.error")).toHaveLength(1);
		});

		it.each(["has none of it", "is revoked"] as const)("is owed nothing once its host %s", async (how) => {
			const { store, org, tom, api, host, stored, later } = await failedPause();
			Object.assign(host, { connected: false, answer: away() });
			await tom.removeMember(org.id, "usr_ann");
			await api.service.idle();
			expect((await stored()).stopFor).toBeDefined();
			if (how === "is revoked") {
				await store.hosts.update((await stored()).hostId ?? "", (current) => ({ ...current, state: "revoked" }));
			} else Object.assign(host, { connected: true, answer: new KantelError("not_found", "No such sandbox") });
			await later();
			expect(await stored()).toMatchObject({ state: "error" });
			expect((await stored()).stopFor).toBeUndefined();
		});

		it("is left running once its person is back and has started it", async () => {
			const { org, tom, ann, api, join, host, id, stored, later } = await failedPause();
			Object.assign(host, { connected: false, answer: away() });
			await tom.removeMember(org.id, "usr_ann");
			await api.service.idle();
			Object.assign(host, { connected: true, answer: undefined, stops: 0 });
			await join();
			await ann.startSandbox(id, { wait: true });
			for (let sweep = 0; sweep < 3; sweep++) await later();
			expect((await stored()).state).toBe("running");
			expect(host.stops).toBe(0);
		});
	});

	it("stops one its person was stopping as they left, though the store fails with its host away", async () => {
		const { store, clock, gateway, org, api, tom, ann } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		let failing = false;
		let end = () => {};
		const away = new Promise<never>((_resolve, reject) => {
			end = () => {
				failing = true;
				reject(new KantelError("unavailable", "The host is away"));
			};
		});
		away.catch(() => undefined);
		const first = gateway(
			{
				sandboxes: {
					...store.sandboxes,
					// Its reads fail as the stop does; its writes go through.
					get: (id) => (failing ? Promise.reject(new Error("the database is away")) : store.sandboxes.get(id)),
				},
			},
			{ stop: () => away },
		);
		closers.push(async () => end());
		await first.ann.stopSandbox(theirs.id);
		await tom.removeMember(org.id, "usr_ann");
		end();
		await first.api.service.idle();
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopping");
		for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
	});

	it("stops one that was still starting as its person left, once it runs", async () => {
		const { store, clock, org, api, tom, ann } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		const as = (state: "starting" | "running") =>
			store.sandboxes.update(theirs.id, (current) => ({
				...current,
				state,
				booting: state === "starting" ? { heartbeatAt: clock.now } : undefined,
				lifecycle: (current.lifecycle ?? 0) + 1,
			}));
		await as("starting");
		await tom.removeMember(org.id, "usr_ann");
		expect(await store.departures.list()).toHaveLength(1);
		await as("running");
		await sweepLater(clock, api);
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
		expect(await store.departures.list()).toEqual([]);
	});

	it("leaves running a sandbox its person restarted once back, however late the clean-up gets to it", async () => {
		const { store, clock, gateway, org, api, ann, tom, join } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		// A gateway that finds them gone, and stalls there until they are back and have restarted it.
		let stalled = false;
		const slow = gateway({
			sandboxes: {
				...store.sandboxes,
				update: async (id, change, ...rest) => {
					if (!stalled && id === theirs.id) {
						stalled = true;
						await store.sandboxes.update(id, (current) => ({
							...current,
							stopFor: "Its person left the organisation",
						}));
						await sweepLater(clock, api);
						await join();
						await ann.startSandbox(id, { wait: true });
					}
					return store.sandboxes.update(id, change, ...rest);
				},
			},
		});
		await slow.tom.removeMember(org.id, "usr_ann");
		await slow.api.service.idle();
		expect(stalled).toBe(true);
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("running");
		expect((await store.sandboxes.get(theirs.id))?.stopFor).toBeUndefined();
		expect((await tom.listMembers(org.id)).items).toHaveLength(2);
	});

	it.each(["a create", "a fork", "a create with their key"] as const)(
		"keeps nothing of %s stored just after its person's departure was finished",
		async (what) => {
			const { store, backend, gateway, org, tom, ann } = await setup();
			const shared = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
			const { secret } = await ann.createApiKey({ name: "ci", preset: "agent", account: org.id });
			let gone = false;
			let booted = 0;
			const boots = <T extends unknown[], R>(call: (...args: T) => R) => {
				return (...args: T) => {
					booted++;
					return call(...args);
				};
			};
			const racing = gateway(
				{
					// The removal, start to finish, between the call's checks and its write.
					insertSandboxesWithinLimit: async (...args) => {
						if (!gone) await tom.removeMember(org.id, "usr_ann");
						gone = true;
						return store.insertSandboxesWithinLimit(...args);
					},
				},
				{ create: boots(backend.create), fork: boots(backend.fork) },
			);
			const refused = await failure(
				what === "a fork"
					? racing.ann.forkSandbox(shared.id, { count: 2, visibility: "private", wait: true })
					: (what === "a create" ? racing.ann : racing.client(secret)).createSandbox({
							account: org.id,
							visibility: "private",
							wait: true,
						}),
			);
			await racing.api.service.idle();
			expect(refused.code).toBe("forbidden");
			expect(gone).toBe(true);
			expect(booted).toBe(0);
			expect((await store.sandboxes.list()).map((sandbox) => sandbox.id)).toEqual([shared.id]);
			// Nor of its being made, which was stored with it.
			const made = await store.events.list({ type: "sandbox.created" });
			expect(made.map((event) => event.sandboxId)).toEqual([shared.id]);
		},
	);

	it.each(["start", "resume", "recovery", "upgrade", "move"] as const)(
		"puts back as it was, unbooted, a sandbox whose %s was written just after its person's departure was finished",
		async (how) => {
			const { store, backend, clock, gateway, org, api, tom, ann } = await setup();
			const type = how === "upgrade" ? ("isolate" as const) : ("microvm" as const);
			const theirs = await ann.createSandbox({ account: org.id, visibility: "private", type, wait: true });
			await ann.stopSandbox(theirs.id, { wait: true, ...(how === "resume" ? { keepMemory: true } : {}) });
			if (how === "recovery") await store.sandboxes.update(theirs.id, (current) => ({ ...current, state: "error" }));
			const before = await store.sandboxes.get(theirs.id);
			let gone = false;
			let booted = 0;
			const never = async (): Promise<never> => {
				booted++;
				throw new KantelError("unavailable", "It was booted");
			};
			const { hosts, ...capabilities } = await backend.capabilities();
			const racing = gateway(
				{
					sandboxes: {
						...store.sandboxes,
						update: async (id, change, ...rest) => {
							const current = await store.sandboxes.get(id);
							if (!gone && current !== undefined && change(current)?.state === "starting") {
								gone = true;
								await tom.removeMember(org.id, "usr_ann");
							}
							return store.sandboxes.update(id, change, ...rest);
						},
					},
				},
				{
					start: never,
					resume: never,
					recover: never,
					upgrade: never,
					moves: whole({ move: never }),
					capabilities: async () => ({
						...capabilities,
						hosts: [...hosts, ...hosts.map((host) => ({ ...host, id: "host_other", name: "other" }))],
					}),
				},
			);
			const calls = {
				start: () => racing.ann.startSandbox(theirs.id, { size: "large", wait: true }),
				resume: () => racing.ann.resumeSandbox(theirs.id, { wait: true }),
				recovery: () => racing.ann.recoverSandbox(theirs.id),
				upgrade: () => racing.ann.upgradeSandbox(theirs.id, {}),
				move: () => racing.ann.moveSandbox(theirs.id, {}),
			};
			// One in `error` was tried to be stopped as they left, its machine perhaps running: its recovery finds it changed.
			expect((await failure(calls[how]())).code).toBe(how === "recovery" ? "conflict" : "forbidden");
			await racing.api.service.idle();
			await sweepLater(clock, api);
			expect(gone).toBe(true);
			expect(booted).toBe(0);
			const after = await store.sandboxes.get(theirs.id);
			const { lifecycle: _was, egressRevision: _revision, stopClaimedAt: _claimed, ...kept } = before ?? {};
			expect(after).toMatchObject(kept);
			expect(after?.booting).toBeUndefined();
		},
	);

	it("stops the private sandboxes someone who deletes their account leaves in an organisation, one starting too", async () => {
		const { store, clock, org, api, ann } = await setup();
		const running = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		const starting = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		const as = (state: "starting" | "running") =>
			store.sandboxes.update(starting.id, (current) => ({
				...current,
				state,
				booting: state === "starting" ? { heartbeatAt: clock.now } : undefined,
				lifecycle: (current.lifecycle ?? 0) + 1,
			}));
		await as("starting");
		await ann.deleteCaller();
		expect(await store.members.get(`${org.id}:usr_ann`)).toBeUndefined();
		await as("running");
		for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
		expect((await store.sandboxes.get(running.id))?.state).toBe("stopped");
		expect((await store.sandboxes.get(starting.id))?.state).toBe("stopped");
		expect(await store.departures.list()).toEqual([]);
		expect((await store.deletions.get("usr_ann"))?.stage).toBe("done");
	});

	it("stops them in the end though their host was away as the account was deleted", async () => {
		const { store, clock, gateway, org, api, ann } = await setup();
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		const first = gateway({}, { stop: () => Promise.reject(new KantelError("unavailable", "The host is away")) });
		await first.ann.deleteCaller();
		await first.api.service.idle();
		expect(await store.members.get(`${org.id}:usr_ann`)).toBeUndefined();
		for (let sweep = 0; sweep < 3; sweep++) await sweepLater(clock, api);
		expect((await store.sandboxes.get(theirs.id))?.state).toBe("stopped");
	});

	it("lets nobody into an organisation that closed as they joined", async () => {
		const { store, gateway, org, tom } = await setup();
		const { code } = await tom.createInvite(org.id, { role: "member" });
		const racing = gateway({
			departures: {
				...store.departures,
				// Closed once the join has checked that it is open.
				get: async (id) => {
					await store.accounts.update(org.id, (account) => ({ ...account, closedAt: 1 }));
					return store.departures.get(id);
				},
			},
		});
		expect((await failure(racing.client("bob-token").joinOrganisation({ code: code ?? "" }))).code).toBe("not_found");
		expect(await store.members.get(`${org.id}:usr_bob`)).toBeUndefined();
	});

	it("makes one membership of two joins at once, and keeps the keys made under it", async () => {
		const { store, org, tom, client, gateway } = await setup();
		await tom.removeMember(org.id, "usr_ann");
		const codes = await Promise.all(
			[1, 2].map(async () => (await tom.createInvite(org.id, { role: "admin" })).code ?? ""),
		);
		const second = gateway();
		const joins = await Promise.allSettled([
			client("ann-token").joinOrganisation({ code: codes[0] as string }),
			second.ann.joinOrganisation({ code: codes[1] as string }),
		]);
		expect(joins.filter((join) => join.status === "fulfilled")).toHaveLength(1);
		const issued = await second.ann.createApiKey({ name: "new", preset: "agent", account: org.id });
		expect((await client(issued.secret).getCaller()).apiKey?.id).toBe(issued.key.id);
		expect(await store.members.list({ accountId: org.id })).toHaveLength(2);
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
		// Nor does one made again since, later than the key, end it.
		await store.members.put({
			id: `${personal}:usr_ann`,
			accountId: personal,
			userId: "usr_ann",
			role: "owner",
			joinedAt: clock.now + 1000,
		});
		expect((await client(own.secret).listSandboxes({ account: personal })).items).toEqual([]);
	});
});
