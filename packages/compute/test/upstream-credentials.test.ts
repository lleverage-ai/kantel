// A user and password in an upstream proxy's URL are kept as the header they stand for, and shown to no one.
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import type { SqlDriver } from "@kantel/sql";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { BackendEgress } from "../src/backend.ts";
import { splitUpstream } from "../src/egress/upstream-credentials.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import type { SealMode } from "../src/stored-secrets.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { policyUpdates } from "./whole.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const PASSWORD = "hush-42";
const BASIC = `Basic ${btoa(`team:${PASSWORD}`)}`;
const URL_WITH = `http://team:${PASSWORD}@gateway.example:3128`;
const URL_WITHOUT = "http://gateway.example:3128";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A gateway, with what it gives a sandbox's host at its create and after. */
async function setup(mode: SealMode = "off") {
	const kind = testDatabaseKinds().find((each) => each.name === "SQLite (node:sqlite)");
	if (kind === undefined) throw new Error("no test database");
	const opened = await kind.open();
	cleanups.push(() => opened.close());
	const driver: SqlDriver = opened.driver;
	await migrateComputeStore(driver);
	const store = createSqlComputeStore(driver);
	const stub = createStubBackend();
	const created: (BackendEgress | undefined)[] = [];
	const updated: (BackendEgress | undefined)[] = [];
	const api: ComputeApi = createComputeApi({
		store,
		backend: {
			...stub,
			create: (spec, ...rest) => {
				created.push(spec.egress);
				return stub.create(spec, ...rest);
			},
			policyUpdates: policyUpdates({
				egress: async (_id, egress) => void updated.push(egress),
			}),
		},
		secretsKey: KEY,
		sealStoredSecrets: mode,
		authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.com" }),
	});
	cleanups.push(() => api.close());
	const client = createKantelClient({
		baseUrl: "http://gateway.test/v1",
		token: "tom",
		fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	const put = (upstream: { url: string; headers?: Record<string, string> }) =>
		client.putProxySettings({ enabled: true, upstream });
	/** The header values a new sandbox's host is given, with a URL that has none of them. */
	const sent = async () => {
		await client.createSandbox({ wait: true });
		const upstream = created.at(-1)?.upstream;
		expect(upstream?.url).toBe(URL_WITHOUT);
		return upstream?.headers;
	};
	const dump = async () => JSON.stringify(await driver.query("SELECT * FROM compute_api_records", []));
	return { api, client, store, put, sent, created, updated, dump };
}

const refusal = (work: Promise<unknown>): Promise<KantelApiError> =>
	work.then(
		() => Promise.reject(new Error("it wasn't refused")),
		(error: unknown) => (error instanceof KantelApiError ? error : Promise.reject(error)),
	);

describe("credentials in an upstream's URL", () => {
	it("are kept as the header they stand for, and never answered", async () => {
		const { client, put, sent, dump } = await setup("on");
		const answers = [await put({ url: URL_WITH }), await client.getProxySettings()];
		for (const { upstream } of answers) {
			expect(upstream).toEqual({ url: URL_WITHOUT, headerNames: ["Proxy-Authorization"] });
		}
		expect(await sent()).toEqual({ "Proxy-Authorization": BASIC });
		// As they are read back, the settings can be sent again.
		await put({ url: answers[1]?.upstream?.url ?? "" });
		expect(await sent()).toEqual({ "Proxy-Authorization": BASIC });
		// Sealed, as any header value is.
		for (const secret of [PASSWORD, BASIC]) expect(await dump()).not.toContain(secret);
	});

	it("give way to a Proxy-Authorization given with them, and replace a saved one", async () => {
		const { put, sent } = await setup();
		await put({ url: URL_WITH, headers: { "proxy-authorization": "Bearer mine", "x-team": "blue" } });
		expect(await sent()).toEqual({ "proxy-authorization": "Bearer mine", "x-team": "blue" });
		await put({ url: URL_WITH });
		expect(await sent()).toEqual({ "Proxy-Authorization": BASIC, "x-team": "blue" });
		await put({ url: URL_WITH, headers: { "x-team": "red" } });
		expect(await sent()).toEqual({ "Proxy-Authorization": BASIC, "x-team": "red" });
	});

	it("go only to the address they were given for", async () => {
		const { client, put } = await setup();
		await put({ url: URL_WITH });
		const elsewhere = "http://other.example:3128";
		expect(await refusal(put({ url: elsewhere }))).toMatchObject({
			code: "invalid",
			message: expect.stringContaining("Proxy-Authorization"),
		});
		// Given anew for the other address, there is nothing else to enter again.
		await put({ url: "http://team:other@other.example:3128" });
		expect((await client.getProxySettings()).upstream).toEqual({
			url: elsewhere,
			headerNames: ["Proxy-Authorization"],
		});
		await put({ url: elsewhere, headers: { "x-team": "blue" } });
		expect(await refusal(put({ url: URL_WITH }))).toMatchObject({ message: expect.stringContaining("enter x-team") });
	});

	it.each(["in the clear", "sealed"])("are read the same from settings saved before, headers %s", async (form) => {
		const { api, client, store, put, created, updated } = await setup(form === "sealed" ? "on" : "off");
		await put({ url: URL_WITHOUT, headers: { "x-team": "blue" } });
		const sandbox = await client.createSandbox({ wait: true });
		// As an earlier gateway kept them.
		const kept = await store.proxies.update(sandbox.accountId, (current) => ({
			...current,
			upstream: { url: URL_WITH, headerNames: ["x-team"] },
		}));
		expect(kept?.sealedUpstreamHeaders !== undefined).toBe(form === "sealed");
		const view = { url: URL_WITHOUT, headerNames: ["x-team", "Proxy-Authorization"] };
		expect((await client.getProxySettings()).upstream).toEqual(view);

		// Its host asks: it is told of the URL without them, so a sandbox that runs on the old URL is sent the new one.
		const headers = { "x-team": "blue", "Proxy-Authorization": BASIC };
		expect(await api.service.protectedTable(STUB_HOST_ID, sandbox.id, { upstream: true })).toMatchObject({
			upstream: { url: URL_WITHOUT, headers },
		});
		await api.service.idle();
		expect(updated.at(-1)?.upstream).toEqual({ url: URL_WITHOUT, headers });
		expect((await store.proxies.get(sandbox.accountId))?.upstream).toEqual(view);
		// And once only.
		const sends = updated.length;
		await client.createSandbox({ wait: true });
		await api.service.idle();
		expect(created.at(-1)?.upstream).toEqual({ url: URL_WITHOUT, headers });
		expect(updated).toHaveLength(sends);
	});

	it("are kept by a change that doesn't name them, from settings saved before", async () => {
		const { client, store, put, sent } = await setup("on");
		await put({ url: URL_WITHOUT, headers: { "x-team": "blue" } });
		const { accountId } = await client.getCaller();
		await store.proxies.update(accountId, (current) => ({
			...current,
			upstream: { url: URL_WITH, headerNames: ["x-team"] },
		}));
		const read = await client.getProxySettings();
		await client.putProxySettings({
			enabled: true,
			upstream: { url: URL_WITHOUT },
			deny: ["x.example"],
			expected: read,
		});
		expect(await sent()).toEqual({ "x-team": "blue", "Proxy-Authorization": BASIC });
	});

	it.each(["off", "on"] as const)(
		"aren't lost to one an older gateway writes as others are kept, sealed %s",
		async (mode) => {
			const { client, store, put, sent } = await setup(mode);
			await put({ url: URL_WITH, headers: { "x-team": "blue" } });
			const { get } = store.proxies;
			store.proxies.get = async (id) => {
				const read = await get(id);
				store.proxies.get = get;
				await store.proxies.update(id, (current) => ({
					...current,
					upstream: { url: URL_WITH, headerNames: ["x-team"] },
				}));
				return read;
			};
			expect(await refusal(put({ url: URL_WITHOUT }))).toMatchObject({ code: "conflict" });
			// Asked again, they are read out of the URL first.
			await put({ url: URL_WITHOUT });
			expect(await sent()).toEqual({ "x-team": "blue", "Proxy-Authorization": BASIC });
			expect((await client.getProxySettings()).upstream?.url).toBe(URL_WITHOUT);
		},
	);

	it("are what a proxy client would send", async () => {
		const basic = (userinfo: string) => `Basic ${Buffer.from(userinfo).toString("base64")}`;
		for (const [given, url, sentAs] of [
			["https://team:p%40ss%C3%A9@proxy.example", "https://proxy.example", basic("team:p@ssé")],
			["https://team:é%zz@proxy.example/a?b=c", "https://proxy.example/a?b=c", basic("team:é%zz")],
			["http://token@proxy.example:3128/", "http://proxy.example:3128/", basic("token:")],
			// A port that is its scheme's own is part of the address, which a host dials as it is.
			["http://team:a@b@proxy.example:80", "http://proxy.example:80", basic("team:a@b")],
			["https://team:x@proxy.example:443", "https://proxy.example:443", basic("team:x")],
			// Written as only a URL parser would take it, it still loses them.
			[" http:/team:x@proxy.example:3128", "http://proxy.example:3128/", basic("team:x")],
		] as const) {
			expect(splitUpstream(given)).toEqual({ url, credentials: { "Proxy-Authorization": sentAs } });
		}
		// With none, the URL is as it was given.
		for (const url of ["http://proxy.example:3128", "HTTP://Proxy.example:3128/", "not a url"]) {
			expect(splitUpstream(url)).toEqual({ url });
		}
	});
});
