// Deleting an organisation leaves nothing of it: closed to everyone at once, its hosts' credentials revoked, and
// everything it had cleared, whichever gateway gets to it. Two gateways over one store and one backend stand in for
// replicas, and for one that stops partway and the one that carries on.
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import type { BackendHost, SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type Collection, type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { landLate } from "./accounts-fixture.ts";
import { whole } from "./whole.ts";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "memory", make: async () => createMemoryStore() },
	{
		name: "SQL",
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

/** Every record in the store that names `id` anywhere, as `<kind>:<record>`: no list of kinds to forget one in. */
async function naming(store: ComputeStore, id: string): Promise<string[]> {
	const found: string[] = [];
	for (const [kind, value] of Object.entries(store)) {
		const collection = value as Partial<Collection<{ id: string }>> | undefined;
		if (typeof collection?.list !== "function") continue;
		for (const record of await collection.list()) {
			if (JSON.stringify(record).includes(id)) found.push(`${kind}:${record.id}`);
		}
	}
	return found.sort();
}

describe.each(STORES)("deleting an organisation, stored in $name", sqlTimeout, ({ make }) => {
	async function setup() {
		const store = await make();
		const stub = createStubBackend();
		const clock = { now: 1_800_000_000_000 };
		const revoked: string[] = [];
		/** The hosts that are away, where nothing can be destroyed until they are back or revoked. */
		const away = new Set<string>();
		let own: BackendHost | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const base = await stub.capabilities();
				return { ...base, hosts: own === undefined ? base.hosts : [...base.hosts, own] };
			},
			destroy: async (sandboxId, options) => {
				const hostId = options?.hostId ?? "";
				if (away.has(hostId) && !revoked.includes(hostId)) throw new KantelError("unavailable", "The host is away");
				await stub.destroy(sandboxId, options);
			},
			joinedHosts: whole({
				update: async () => undefined,
				revoke: async (hostId) => {
					revoked.push(hostId);
					own = undefined;
				},
			}),
		};
		const gateway = (over: Partial<ComputeStore> = {}) => {
			const api = createComputeApi({
				store: { ...store, ...over },
				backend,
				accountHosts: true,
				stickyDisks: true,
				templates: true,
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
		const { tom, ann, api } = first;
		const org = await tom.createOrganisation({ name: "Acme" });
		const account = org.id;
		await ann.joinOrganisation({ code: (await tom.createInvite(account, { role: "admin" })).code ?? "" });

		// One of everything an organisation can own, through the API where it can be made there.
		// The webhook first, for the sandbox's events, and the sandbox while the organisation still uses the shared host.
		await tom.createWebhook({ account, name: "hook", url: "https://example.com/hook", events: ["sandbox.created"] });
		const sandbox = await tom.createSandbox({ account, wait: true });
		await tom.runCommand(sandbox.id, { command: "true" });
		await tom.deleteSandbox(sandbox.id);
		const [template] = (await stub.capabilities()).hosts;
		own = { ...(template as BackendHost), id: "host_own", accountId: account };
		expect((await tom.listAccountHosts({ account })).items.map((host) => host.id)).toEqual(["host_own"]);
		await tom.createAccountJoinToken({ account, name: "laptop" });
		await tom.createInvite(account, { role: "member" });
		const key = await ann.createApiKey({ account, name: "ci", preset: "agent" }, { idempotencyKey: "first" });
		await first
			.client(key.secret)
			.createOrganisation({ name: "refused" })
			.catch(() => undefined);
		await tom.createEnvironment({ account, name: "web" });
		await tom.createStickyDisk({ account, name: "cache", sizeGb: 10 });
		await tom.createTemplate({ account, name: "ci", spec: { setup: "true" } });
		await tom.putProxySettings({ account, enabled: true });
		await tom.putTelemetry({ account, endpoint: "https://otlp.example.com" });
		await api.service.idle();
		await api.dispatcher.drain();
		const at = { accountId: account, createdAt: clock.now };
		await store.bucketSources.put({ ...at, id: "src_1", name: "data", provider: "s3", bucket: "acme" });
		await store.fileUrls.put({
			...at,
			id: "url_1",
			sandboxId: sandbox.id,
			path: "/a",
			method: "GET",
			expiresAt: clock.now + 1,
		});
		await store.githubRunnerJobs.put({ ...at, id: "ghr_gone:1" } as unknown as Parameters<
			typeof store.githubRunnerJobs.put
		>[0]);
		const kinds = new Set((await naming(store, account)).map((record) => record.split(":")[0]));
		for (const kind of ["hosts", "joinTokens", "environments", "pools", "stickyDisks", "templates", "events"]) {
			expect(kinds, kind).toContain(kind);
		}
		return { ...first, store, clock, revoked, away, gateway, account, key };
	}
	/** Runs duties, each once whatever the last left is due, until the deletion has ended. */
	async function carryOn(store: ComputeStore, clock: { now: number }, apis: readonly ComputeApi[]) {
		for (let round = 0; round < 8 && (await store.organisationDeletions.list()).length > 0; round++) {
			clock.now += 15 * 60_000;
			await Promise.all(apis.map((api) => api.service.runDuties()));
			await Promise.all(apis.map((api) => api.service.idle()));
		}
		expect(await store.organisationDeletions.list()).toEqual([]);
	}
	/** All that may still name it: what is kept, spent, once a host, a key or a disk has gone. */
	async function expectNothingLeft(store: ComputeStore, account: string) {
		const left = await naming(store, account);
		expect(left.filter((record) => !/^(hosts|apiKeys|stickyDisks):/.test(record))).toEqual([]);
		for (const host of await store.hosts.list({ accountId: account })) expect(host.state).toBe("revoked");
		for (const key of await store.apiKeys.list({ accountId: account })) expect(key.revokedAt).toBeTypeOf("number");
		for (const disk of await store.stickyDisks.list({ accountId: account }))
			expect(disk.deletedAt).toBeTypeOf("number");
	}

	it("clears everything it had, revokes its hosts, and is gone to everyone from the answer on", async () => {
		const { store, clock, revoked, account, key, tom, ann, api, client } = await setup();
		await tom.deleteOrganisation(account);
		expect(revoked).toEqual(["host_own"]);
		expect((await failure(client(key.secret).getCaller())).status).toBe(401);
		expect((await failure(ann.getAccount(account))).code).toBe("not_found");
		expect((await failure(tom.deleteOrganisation(account))).code).toBe("not_found");
		expect((await tom.listAccounts()).items.map((item) => item.id)).not.toContain(account);
		await carryOn(store, clock, [api]);
		await expectNothingLeft(store, account);
		// The people in it, and what is theirs, stay.
		expect((await ann.getCaller()).accounts).toHaveLength(1);
	});

	it("is carried on by another gateway when the first stops halfway, closed all the while", async () => {
		const { store, clock, revoked, gateway, account, key, client, tom, ann } = await setup();
		const stopped = gateway({
			// Its hosts are gone by now; its environments, pools and events aren't.
			webhooks: { ...store.webhooks, list: () => Promise.reject(new Error("the gateway stopped")) },
		});
		await stopped.tom.deleteOrganisation(account);
		expect(await store.environments.list({ accountId: account })).toHaveLength(1);
		expect((await store.accounts.get(account))?.closedAt).toBeTypeOf("number");

		for (const refused of [
			tom.createEnvironment({ account, name: "late" }),
			ann.createApiKey({ account, name: "late", preset: "agent" }),
			tom.createSandbox({ account }),
			tom.listSandboxes({ account }),
		]) {
			expect((await failure(refused)).code).toBe("forbidden");
		}
		expect((await failure(client(key.secret).listSandboxes())).status).toBe(401);

		await carryOn(store, clock, [gateway().api]);
		await expectNothingLeft(store, account);
		expect(revoked).toEqual(["host_own"]);
	});

	it("is made once by replicas that are all asked, and all sweep", async () => {
		const { store, clock, revoked, gateway, account } = await setup();
		const [one, two] = [gateway(), gateway()];
		const asked = await Promise.allSettled([one.tom.deleteOrganisation(account), two.tom.deleteOrganisation(account)]);
		expect(asked.some((answer) => answer.status === "fulfilled")).toBe(true);
		await Promise.all([one.api.service.idle(), two.api.service.idle()]);
		await carryOn(store, clock, [one.api, two.api]);
		expect(revoked).toEqual(["host_own"]);
		await expectNothingLeft(store, account);
	});

	it("stays with the gateway making it for as long as its pass takes", async () => {
		const { store, clock, revoked, gateway, account } = await setup();
		let passes = 0;
		const counted = <T extends { id: string }>(collection: Collection<T>): Collection<T> => ({
			...collection,
			list: async (where, anyOf) => {
				passes++;
				return collection.list(where, anyOf);
			},
		});
		const other = gateway({ invites: counted(store.invites) });
		/** Three minutes go by, and the other gateway looks for work. */
		const slow = async () => {
			clock.now += 3 * 60_000;
			await other.api.service.runDuties();
		};
		const slowly = gateway({
			webhooks: {
				...store.webhooks,
				list: async (where, anyOf) => {
					await slow();
					return store.webhooks.list(where, anyOf);
				},
			},
			environments: {
				...store.environments,
				list: async (where, anyOf) => {
					await slow();
					return store.environments.list(where, anyOf);
				},
			},
		});
		// Six minutes in all, past the five it is first given.
		await slowly.tom.deleteOrganisation(account);
		expect(passes).toBe(0);
		expect((await store.organisationDeletions.get(account))?.clearedAt).toBeTypeOf("number");
		expect(revoked).toEqual(["host_own"]);
	});

	it("clears in its last pass what writes already under way stored after its first, and isn't done until it has", async () => {
		const { store, clock, account, tom, gateway } = await setup();
		await tom.deleteOrganisation(account);
		await landLate(store, account, () =>
			store.invites.put({
				id: "inv_late",
				accountId: account,
				role: "owner",
				codeHash: "late",
				expiresAt: clock.now + 1e9,
				createdAt: clock.now,
			}),
		);
		await store.members.put({
			id: `${account}:usr_ann`,
			accountId: account,
			userId: "usr_ann",
			role: "owner",
			joinedAt: clock.now,
		});
		await landLate(store, account, () =>
			store.bucketSources.put({
				id: "src_late",
				accountId: account,
				name: "late",
				provider: "s3",
				bucket: "late",
				createdAt: clock.now,
			}),
		);
		// A gateway whose deletes of it come to nothing says so rather than calling it done.
		const failing = gateway({ bucketSources: { ...store.bucketSources, delete: async () => true } });
		clock.now += 15 * 60_000;
		await failing.api.service.runDuties();
		expect(await store.organisationDeletions.list()).toMatchObject([
			{ id: account, attempts: 1, lastError: expect.stringContaining("bucket sources") },
		]);
		await carryOn(store, clock, [gateway().api]);
		await expectNothingLeft(store, account);
	});

	it("leaves no sandbox's samples behind, whenever a gateway still keeping a mean stores them", async () => {
		const { store, clock, account, tom, api, gateway } = await setup();
		const late = (id: string) => ({ id, accountId: account, samples: [{ at: clock.now, cpu: 0.1, memoryMb: 1 }] });
		await tom.deleteOrganisation(account);
		// Once the account has closed, nothing lands.
		await expect(api.store.sandboxSamples.insert(late("sbx_late"))).rejects.toThrow("being deleted");
		expect(await store.sandboxSamples.get("sbx_late")).toBeUndefined();
		// Those of a write that began before: cleared by the last pass, which isn't done until they are.
		await landLate(store, account, () => store.sandboxSamples.put(late("sbx_stray")));
		const failing = gateway({ deleteAccountHistory: async () => 0 });
		clock.now += 15 * 60_000;
		await failing.api.service.runDuties();
		expect(await store.organisationDeletions.list()).toMatchObject([
			{ id: account, lastError: expect.stringContaining("sandbox samples") },
		]);
		await carryOn(store, clock, [gateway().api]);
		await expectNothingLeft(store, account);
	});

	it("is closed to its members, their tokens and its keys though its clean-up gets nowhere", async () => {
		const { store, clock, account, tom, ann, client, key, gateway } = await setup();
		const [environment] = (await ann.listEnvironments({ account })).items;
		const [webhook] = (await ann.listWebhooks({ account })).items;
		const token = await ann.createPersonalToken({ name: "laptop", expiresInDays: 1 });
		const callers = [ann, client(token.secret), client(key.secret)];
		for (const caller of callers) expect((await caller.getEnvironment(environment?.id ?? "")).name).toBe("web");

		// Every pass fails before it has taken out a member or revoked a key.
		const failing = gateway({
			invites: { ...store.invites, list: () => Promise.reject(new Error("the database is away")) },
		});
		await failing.tom.deleteOrganisation(account);
		expect(await store.members.list({ accountId: account })).toHaveLength(2);
		expect((await store.apiKeys.get(key.key.id))?.revokedAt).toBeUndefined();
		for (const caller of callers) {
			expect([401, 404]).toContain((await failure(caller.getEnvironment(environment?.id ?? ""))).status);
			expect([401, 404]).toContain((await failure(caller.getWebhook(webhook?.id ?? ""))).status);
		}
		expect((await failure(client(key.secret).getCaller())).status).toBe(401);
		const grant = JSON.stringify({ kind: "key", keyId: key.key.id });
		const [sandbox] = await store.sandboxes.list({ accountId: account });
		await store.sandboxes.update(sandbox?.id ?? "", (current) => ({ ...current, state: "running" }));
		expect(await failing.api.service.stillAllowed(grant, sandbox?.id ?? "")).toBe(false);
		// Their other accounts are as they were.
		expect((await tom.getCaller()).accounts).toHaveLength(1);

		await carryOn(store, clock, [gateway().api]);
		await expectNothingLeft(store, account);
	});

	it("is refused, and open again, when a bundle lands just before it closes", async () => {
		const { store, account, tom, clock, gateway } = await setup();
		const bundle = {
			id: `${account}/sha256:00`,
			accountId: account,
			digest: "sha256:00",
			sizeBytes: 1,
			createdAt: clock.now,
		};
		const racing = gateway({
			accounts: {
				...store.accounts,
				// Published, and found its account open, after the first look and before the close.
				update: async (id, change, expected) => {
					if ((await store.organisationDeletions.get(account)) !== undefined) await store.bundles.insert(bundle);
					return store.accounts.update(id, change, expected);
				},
			},
		});
		expect((await failure(racing.tom.deleteOrganisation(account))).code).toBe("conflict");
		expect(await store.bundles.get(bundle.id)).toBeDefined();
		expect(await store.organisationDeletions.list()).toEqual([]);
		expect((await tom.getAccount(account)).name).toBe("Acme");
		expect((await tom.listMembers(account)).items).toHaveLength(2);
		// Its people let the bundle go, and it is deleted when asked again.
		await store.bundles.delete(bundle.id);
		await tom.deleteOrganisation(account);
		expect((await failure(tom.getAccount(account))).code).toBe("not_found");
	});

	it.each(["refused", "accepted"] as const)(
		"loses nothing written while it is decided, unless it is %s",
		async (decision) => {
			const { store, clock, account, tom, gateway } = await setup();
			const [environment] = (await tom.listEnvironments({ account })).items;
			const refusals: string[] = [];
			let during = false;
			const deciding = gateway({
				bundles: {
					...store.bundles,
					// The look that decides, with other calls going on around it.
					list: async (where, anyOf) => {
						if (!during && (await store.organisationDeletions.get(account)) !== undefined) {
							during = true;
							await tom.updateEnvironment(environment?.id ?? "", { description: "changed" });
							await tom.putProxySettings({ account, enabled: true, allow: ["example.com"] });
							refusals.push((await failure(tom.createSandbox({ account, wait: true }))).code);
							if (decision === "refused") {
								await store.bundles.insert({
									id: `${account}/sha256:00`,
									accountId: account,
									digest: "sha256:00",
									sizeBytes: 1,
									createdAt: clock.now,
								});
							}
						}
						return store.bundles.list(where, anyOf);
					},
				},
			});
			const deleting = deciding.tom.deleteOrganisation(account);
			if (decision === "accepted") await deleting;
			else expect((await failure(deleting)).code).toBe("conflict");
			expect(during).toBe(true);
			// Nothing its people would have to delete was made meanwhile.
			expect(refusals).toEqual(["conflict"]);
			if (decision === "accepted") {
				await carryOn(store, clock, [deciding.api]);
				await expectNothingLeft(store, account);
				return;
			}
			expect((await tom.getEnvironment(environment?.id ?? "")).description).toBe("changed");
			expect((await tom.getProxySettings({ account })).allow).toEqual(["example.com"]);
			expect((await tom.getTelemetry({ account })).endpoint).toBe("https://otlp.example.com");
			expect((await tom.listWebhooks({ account })).items).toHaveLength(1);
			// And it takes new ones again.
			expect(await store.accounts.get(account)).not.toHaveProperty("closingAt");
			expect((await store.accounts.get(account))?.closedAt).toBeUndefined();
			await store.bundles.delete(`${account}/sha256:00`);
			await tom.createEnvironment({ account, name: "after" });
		},
	);

	it.each(["refused", "accepted"] as const)(
		"is decided by another gateway when the first stops as it decides: %s",
		async (decision) => {
			const { store, clock, account, tom, gateway } = await setup();
			const stopped = gateway({
				bundles: {
					...store.bundles,
					list: async (where, anyOf) => {
						if ((await store.organisationDeletions.get(account)) !== undefined) throw new Error("the gateway stopped");
						return store.bundles.list(where, anyOf);
					},
				},
			});
			await expect(stopped.tom.deleteOrganisation(account)).rejects.toThrow();
			// Undecided, it is still its people's.
			expect((await tom.listEnvironments({ account })).items).toHaveLength(1);
			if (decision === "refused") {
				await store.bundles.insert({
					id: `${account}/sha256:00`,
					accountId: account,
					digest: "sha256:00",
					sizeBytes: 1,
					createdAt: clock.now,
				});
			}
			await carryOn(store, clock, [gateway().api]);
			if (decision === "accepted") return expectNothingLeft(store, account);
			expect((await tom.listEnvironments({ account })).items).toHaveLength(1);
			expect(await store.accounts.get(account)).not.toHaveProperty("closingAt");
		},
	);

	it("ends though a sandbox stored as it closed is on a host of its own that never comes back", async () => {
		const { store, clock, revoked, away, account, gateway } = await setup();
		away.add("host_own");
		const [deleted] = await store.sandboxes.list({ accountId: account });
		if (deleted === undefined) throw new Error("no sandbox");
		const late = ["sbx_near", "sbx_far"].map((id) => ({
			...deleted,
			id,
			state: "running" as const,
			hostId: id === "sbx_far" ? "host_own" : deleted.hostId,
		}));
		const { api, tom } = gateway({
			accounts: {
				...store.accounts,
				update: async (...args) => {
					const written = await store.accounts.update(...args);
					if (written?.closedAt !== undefined) for (const each of late.splice(0)) await store.sandboxes.put(each);
					return written;
				},
			},
		});
		await tom.deleteOrganisation(account);
		const left = async () => (await store.sandboxes.list({ accountId: account })).map(({ id }) => id);
		expect(await left()).toEqual(["sbx_far"]);
		expect(revoked).toEqual([]);
		expect(await store.organisationDeletions.list()).toMatchObject([
			{ id: account, lastError: expect.stringContaining("sandboxes") },
		]);
		clock.now += 24 * 60 * 60_000;
		await carryOn(store, clock, [api]);
		expect(revoked).toEqual(["host_own"]);
		await expectNothingLeft(store, account);
	});

	it("never reads its whole history of sandboxes at once", async () => {
		const { store, account, gateway } = await setup();
		const whole: unknown[] = [];
		const watched = gateway({
			sandboxes: {
				...store.sandboxes,
				list: async (where, anyOf) => {
					if (where?.accountId === account && anyOf === undefined) whole.push(where);
					return store.sandboxes.list(where, anyOf);
				},
			},
		});
		await watched.tom.deleteOrganisation(account);
		await watched.api.service.idle();
		expect(whole).toEqual([]);
		expect(await store.sandboxes.list({ accountId: account })).toEqual([]);
	});

	it("doesn't hold up a person's own deletion when a key of theirs is stored late", async () => {
		const { store, clock, gateway, ann } = await setup();
		const personal = (await ann.getCaller()).accountId;
		const own = await ann.createApiKey({ name: "her own", preset: "agent" });
		await ann.deleteCaller();
		await store.apiKeys.update(own.key.id, ({ revokedAt: _revoked, ...live }) => live);
		const { api } = gateway();
		clock.now += 15 * 60_000;
		await api.service.runDuties();
		expect((await store.deletions.get("usr_ann"))?.stage).toBe("done");
		expect((await store.apiKeys.get(own.key.id))?.revokedAt).toBeTypeOf("number");
		expect(await store.accounts.get(personal)).toBeUndefined();
	});

	it("is refused, changing nothing, while it has bundles, as an account is", async () => {
		const { store, clock, account, tom } = await setup();
		await store.bundles.put({
			id: `${account}/sha256:00`,
			accountId: account,
			digest: "sha256:00",
			sizeBytes: 1,
			createdAt: clock.now,
		});
		expect((await failure(tom.deleteOrganisation(account))).code).toBe("conflict");
		expect((await store.accounts.get(account))?.closedAt).toBeUndefined();
		expect(await store.organisationDeletions.list()).toEqual([]);
		expect((await tom.listMembers(account)).items).toHaveLength(2);
	});
});
