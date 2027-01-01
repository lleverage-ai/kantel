import { createKantelClient } from "@kantel/api/sdk";
import type { SqlDriver } from "@kantel/sql";
import { testDatabaseKinds } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendEgress, SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { SEALED_COLLECTIONS } from "../src/resealing.ts";
import { createSealer } from "../src/secrets.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore, type StoredWebhook } from "../src/store.ts";
import { createStoredSecrets, parseSealMode, SEAL_PAGE, type SealMode } from "../src/stored-secrets.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { verifyWebhook } from "../src/webhooks.ts";
import { openAccounts } from "./accounts-fixture.ts";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
const NOW = Date.UTC(2026, 11, 30, 12);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A database as a gateway leaves it, and everything it holds as text, whichever table it is in. */
async function database() {
	// SQLite, which starts at once: what is sealed is the same on every database.
	const kind = testDatabaseKinds().find((each) => each.name === "SQLite (node:sqlite)");
	if (kind === undefined) throw new Error("no test database");
	const opened = await kind.open();
	cleanups.push(() => opened.close());
	const driver: SqlDriver = opened.driver;
	await migrateComputeStore(driver);
	return {
		store: createSqlComputeStore(driver),
		dump: async () => JSON.stringify(await driver.query("SELECT * FROM compute_api_records", [])),
	};
}

interface Sent {
	readonly url: string;
	readonly headers: Headers;
	readonly body: string;
}

/** A gateway over `store` and `stub`, with what it sends and what it gives a sandbox's host. */
function gateway(
	store: ComputeStore,
	mode: SealMode | undefined,
	secretsKey: string | undefined = KEY,
	stub: SandboxBackend = createStubBackend(),
	otherSecretsKeys: readonly string[] = [],
) {
	const sent: Sent[] = [];
	const egress: (BackendEgress | undefined)[] = [];
	const backend: SandboxBackend = {
		...stub,
		create: (input, ...rest) => {
			egress.push(input.egress);
			return stub.create(input, ...rest);
		},
		start: (id, options, ...rest) => {
			egress.push(options?.egress);
			return stub.start(id, options, ...rest);
		},
	};
	const api: ComputeApi = createComputeApi({
		store,
		backend,
		...(secretsKey === undefined || secretsKey === "" ? {} : { secretsKey }),
		otherSecretsKeys,
		...(mode === undefined ? {} : { sealStoredSecrets: mode }),
		authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.com" }),
		fetch: async (input, init) => {
			const request = new Request(input, init);
			sent.push({ url: request.url, headers: request.headers, body: await request.text() });
			return new Response(null, { status: 204 });
		},
	});
	cleanups.push(() => api.close());
	const client = createKantelClient({
		baseUrl: "http://gateway.test/v1",
		token: "tom",
		fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
	});
	/** Does what is due until the migration has been through every kind of record, and again to find nothing left. */
	const migrate = async () => {
		for (let step = 0; step < 18; step++) {
			await api.service.runDuties();
			await api.service.idle();
		}
	};
	return { api, client, sent, egress, migrate };
}

const HOOK = { name: "hook", url: "https://hooks.example/in", events: ["sandbox.created" as const] };
const CANARY = "canary-7f3a9c";
const OTEL = { endpoint: "https://otel.example", headers: { "x-otel": `${CANARY}-otel` } };
const PROXY = {
	enabled: true,
	upstream: { url: "http://proxy.example:3128", headers: { "x-proxy": `${CANARY}-proxy` } },
};

/** Uses all three secrets, and checks that each reaches where it is for. */
async function expectWorking(made: ReturnType<typeof gateway>, webhookId: string, secret: string) {
	made.sent.length = 0;
	expect((await made.client.testWebhook(webhookId)).state).toBe("delivered");
	const hook = made.sent.at(-1);
	expect(await verifyWebhook(secret, hook?.headers ?? new Headers(), hook?.body ?? "")).toBe(true);
	await made.client.createSandbox({ wait: true });
	expect(made.egress.at(-1)?.upstream?.headers).toEqual(PROXY.upstream.headers);
	await made.api.service.idle();
	await made.api.exporter.flush();
	expect(made.sent.findLast((each) => each.url.startsWith(OTEL.endpoint))?.headers.get("x-otel")).toBe(
		OTEL.headers["x-otel"],
	);
	expect((await made.client.getTelemetry()).headerNames).toEqual(["x-otel"]);
	expect((await made.client.getProxySettings()).upstream?.headerNames).toEqual(["x-proxy"]);
}

describe("with sealing on", () => {
	it("keeps no secret readable in a record, an event, an answer kept for retries or the log", async () => {
		const { store, dump } = await database();
		const logged: unknown[] = [];
		const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((...parts) => void logged.push(...parts)),
		);
		try {
			const made = gateway(store, "on");
			const { client } = made;
			await client.putTelemetry(OTEL);
			await client.putProxySettings(PROXY);
			const first = await client.createWebhook(HOOK, { idempotencyKey: "make" });
			await expectWorking(made, first.webhook.id, first.secret);
			const rotated = await client.rotateWebhookSecret(first.webhook.id, { idempotencyKey: "rotate" });
			await expectWorking(made, first.webhook.id, rotated.secret);
			// A retry is still answered, from the sealed answer.
			expect((await client.createWebhook(HOOK, { idempotencyKey: "make" })).secret).toBe(first.secret);
			// Changes that keep the values they don't name.
			await client.updateWebhook(first.webhook.id, { name: "renamed" });
			await client.putTelemetry({ endpoint: OTEL.endpoint });
			await client.putProxySettings({ enabled: true, upstream: { url: PROXY.upstream.url } });
			await expectWorking(made, first.webhook.id, rotated.secret);

			const everywhere = [
				await dump(),
				JSON.stringify(await client.listEvents({ limit: 100 })),
				JSON.stringify(logged),
			];
			for (const text of everywhere) {
				for (const secret of [CANARY, first.secret, rotated.secret].flatMap((each) => [each, each.slice(6)])) {
					expect(text.includes(secret)).toBe(false);
				}
			}
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("seals what an earlier gateway stored, and `undo` leaves it as that gateway reads it", async () => {
		const { store, dump } = await database();
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			const off = gateway(store, undefined);
			await off.client.putTelemetry(OTEL);
			await off.client.putProxySettings(PROXY);
			const { webhook, secret } = await off.client.createWebhook(HOOK);
			await off.migrate();
			// Off by default: written as every version before wrote it.
			const before = {
				webhook: (await store.webhooks.get(webhook.id))?.secret,
				telemetry: (await store.telemetry.get(webhook.accountId))?.headers,
				upstream: (await store.proxies.get(webhook.accountId))?.upstreamHeaders,
			};
			expect(before).toEqual({ webhook: secret, telemetry: OTEL.headers, upstream: PROXY.upstream.headers });

			const on = gateway(store, "on");
			await on.migrate();
			const sealed = await dump();
			expect(sealed).not.toContain(CANARY);
			expect(sealed).not.toContain(secret);
			await expectWorking(on, webhook.id, secret);
			// A gateway that only reads both, as during the restart that turned it on, still sends.
			await expectWorking(gateway(store, "off"), webhook.id, secret);
			expect(log.mock.calls.flat().join("\n")).toMatch(/sealed 3 stored/);

			const undone = gateway(store, "undo");
			await undone.migrate();
			expect({
				webhook: (await store.webhooks.get(webhook.id))?.secret,
				telemetry: (await store.telemetry.get(webhook.accountId))?.headers,
				upstream: (await store.proxies.get(webhook.accountId))?.upstreamHeaders,
			}).toEqual(before);
			expect(await dump()).not.toMatch(/"?sealed(?:Secret|Headers|UpstreamHeaders)/);
			expect(log.mock.calls.flat().join("\n")).toMatch(/none of the stored .* is sealed now/);
		} finally {
			log.mockRestore();
		}
	});
});

describe("answers kept for retries", () => {
	it("are sealed with the rest where an earlier gateway kept a webhook's secret in them readable, and still answered", async () => {
		const { store, dump } = await database();
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			const keyless = gateway(store, undefined, "");
			const made = await keyless.client.createWebhook(HOOK, { idempotencyKey: "make" });
			const rotated = await keyless.client.rotateWebhookSecret(made.webhook.id, { idempotencyKey: "rotate" });
			await keyless.client.createSandbox({}, { idempotencyKey: "other" });
			const other = (await store.idempotency.list()).find((each) => each.id.includes(":createSandbox:"));

			const on = gateway(store, "on");
			for (let step = 0; step < 2; step++) await on.migrate();
			const kept = await dump();
			for (const { secret } of [made, rotated]) expect(kept).not.toContain(secret);
			// The webhook's own secret, and both answers.
			expect(log.mock.calls.flat().join("\n")).toMatch(/sealed 3 stored/);
			expect(await on.client.createWebhook(HOOK, { idempotencyKey: "make" })).toEqual(made);
			const again = await on.client.rotateWebhookSecret(made.webhook.id, { idempotencyKey: "rotate" });
			expect(again.secret).toBe(rotated.secret);
			expect(await store.idempotency.get(other?.id ?? "")).toEqual(other);
		} finally {
			log.mockRestore();
		}
	});
});

describe("as a gateway starts", () => {
	it.each([
		["a key and sealing off", undefined, KEY, 1],
		["a key and sealing on", "on", KEY, 0],
		["a key and sealing being undone", "undo", KEY, 0],
		["no key", undefined, "", 0],
	] as const)("with %s, says in one line whether to turn sealing on", async (_what, mode, key, lines) => {
		const { store } = await database();
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			gateway(store, mode, key);
			expect(log.mock.calls.filter(([line]) => String(line).includes("KANTEL_SEAL_STORED_SECRETS=on"))).toHaveLength(
				lines,
			);
		} finally {
			log.mockRestore();
		}
	});
});

describe("without a secrets key", () => {
	it("works as before on a database, a retry's answer included, and refuses to be asked to seal", async () => {
		const { store } = await database();
		const made = gateway(store, undefined, "");
		await made.client.putTelemetry(OTEL);
		await made.client.putProxySettings(PROXY);
		const { webhook, secret } = await made.client.createWebhook(HOOK, { idempotencyKey: "make" });
		expect((await made.client.createWebhook(HOOK, { idempotencyKey: "make" })).secret).toBe(secret);
		await expectWorking(made, webhook.id, secret);
		for (const mode of ["on", "undo"] as const) {
			expect(() => gateway(store, mode, "")).toThrow(/KANTEL_SECRETS_KEY/);
		}
	});
});

describe("a value that can't be opened", () => {
	it("fails what needs it, saying what to do, and is put right by setting it again", async () => {
		const { store } = await database();
		const { client } = gateway(store, "on");
		await client.putTelemetry(OTEL);
		await client.putProxySettings(PROXY);
		const { webhook } = await client.createWebhook(HOOK);

		const changed = gateway(store, "on", OTHER_KEY);
		expect(await changed.client.testWebhook(webhook.id)).toMatchObject({
			state: "pending",
			lastError: expect.stringContaining("rotate it"),
		});
		expect(changed.sent).toEqual([]);
		await expect(changed.client.putTelemetry({ endpoint: OTEL.endpoint })).rejects.toThrow(/set them again/);

		await changed.client.putTelemetry(OTEL);
		await changed.client.putProxySettings(PROXY);
		const { secret } = await changed.client.rotateWebhookSecret(webhook.id);
		await expectWorking(changed, webhook.id, secret);
	});
});

describe("changing the secrets key", () => {
	it("keeps every secret working and a retry answered, while the key is changed and once the old one has gone", async () => {
		const { store } = await database();
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			const before = gateway(store, "on");
			await before.client.putTelemetry(OTEL);
			await before.client.putProxySettings(PROXY);
			const made = await before.client.createWebhook(HOOK, { idempotencyKey: "make" });
			const working = async (now: ReturnType<typeof gateway>) => {
				await expectWorking(now, made.webhook.id, made.secret);
				expect(await now.client.createWebhook(HOOK, { idempotencyKey: "make" })).toEqual(made);
			};
			const changed = gateway(store, "on", OTHER_KEY, undefined, [KEY]);
			await working(changed);
			await changed.migrate();
			await working(changed);
			expect(log.mock.calls.flat().join("\n")).toMatch(/0 stored secrets are left on another key/);
			const after = gateway(store, "on", OTHER_KEY);
			await after.migrate();
			await working(after);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
			warn.mockRestore();
		}
	});
});

describe("a sandbox whose upstream's header values can't be opened", () => {
	/** An account with a stopped sandbox and its proxy's header values, then a gateway with another key. */
	async function rekeyed() {
		const { store } = await database();
		const stub = createStubBackend();
		const before = gateway(store, "on", KEY, stub);
		const stopped = await before.client.createSandbox({ wait: true });
		await before.client.stopSandbox(stopped.id, { wait: true });
		await before.client.putProxySettings(PROXY);
		return { store, stopped, ...gateway(store, "on", OTHER_KEY, stub) };
	}
	const unopened = { state: "error", reason: expect.stringContaining("set them again") };

	it("ends in `error`, saying so, and never `starting` for good: a create, a fork's whole batch", async () => {
		const { store, client, api, egress, stopped } = await rekeyed();
		const made = await client.createSandbox({ wait: true });
		expect(made).toMatchObject(unopened);
		const { items: forks } = await client.forkSandbox(stopped.id, { count: 2, wait: true });
		expect(forks).toMatchObject([unopened, unopened]);
		// The source is as it was.
		expect((await client.getSandbox(stopped.id)).state).toBe("stopped");
		// Started, one never made and one a backend has are refused, and left as they were.
		for (const id of [made.id, stopped.id]) {
			const was = await client.getSandbox(id);
			await expect(client.startSandbox(id, { wait: true })).rejects.toThrow("set them again");
			await api.service.idle();
			const { state, reason } = await client.getSandbox(id);
			expect([state, reason]).toEqual([was.state, was.reason]);
		}
		// Nothing was sent on without the header the upstream decides by.
		expect(egress).toEqual([]);
		expect((await store.sandboxes.list()).filter((each) => each.state === "starting")).toEqual([]);

		// Set again, each starts.
		await client.putProxySettings(PROXY);
		for (const { id } of [made, ...forks, stopped]) {
			await client.startSandbox(id, { wait: true });
			await api.service.idle();
			expect((await client.getSandbox(id)).state, id).toBe("running");
		}
		expect(egress.map((each) => each?.upstream?.headers)).toEqual(Array(4).fill(PROXY.upstream.headers));
	});

	it("is left running, its ports with it, by a recovery, and paused by a resume", async () => {
		const { store } = await database();
		const stub = createStubBackend();
		const before = gateway(store, "on", KEY, stub);
		const running = await before.client.createSandbox({ type: "microvm", wait: true });
		await before.client.exposePort(running.id, { port: 3000 });
		const paused = await before.client.createSandbox({ type: "microvm", wait: true });
		await before.client.stopSandbox(paused.id, { keepMemory: true, wait: true });
		await before.client.putProxySettings(PROXY);
		const asked = [vi.spyOn(stub, "recover"), vi.spyOn(stub, "resume")];
		const { client, api } = gateway(store, "on", OTHER_KEY, stub);
		const ports = (await client.listPorts(running.id)).items;
		expect(ports).toHaveLength(1);
		await expect(client.recoverSandbox(running.id)).rejects.toThrow("set them again");
		await expect(client.resumeSandbox(paused.id, { wait: true })).rejects.toThrow("set them again");
		await api.service.idle();
		expect((await client.getSandbox(running.id)).state).toBe("running");
		expect((await client.listPorts(running.id)).items).toEqual(ports);
		expect((await client.getSandbox(paused.id)).state).toBe("paused");
		for (const call of asked) expect(call).not.toHaveBeenCalled();
	});

	it("keeps a delete made while its create was failing", async () => {
		const { store, client, api } = await rekeyed();
		const { id } = await client.createSandbox({});
		await client.deleteSandbox(id);
		await api.service.idle();
		expect((await store.sandboxes.get(id))?.state).toBe("deleted");
	});
});

describe("an export's header value that HTTP doesn't allow", () => {
	it("is refused without repeating it, as it is saved and as an export is due", async () => {
		const { store, dump } = await database();
		// Node's own fetch, whose error for such a value quotes it, before it connects.
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			secretsKey: KEY,
			sealStoredSecrets: "on",
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.com" }),
			fetch: globalThis.fetch,
		});
		cleanups.push(() => api.close());
		const client = createKantelClient({
			baseUrl: "http://gateway.test/v1",
			token: "tom",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		const headers = { authorization: `Bearer ${CANARY}\nrest` };
		const saved = await client.putTelemetry({ endpoint: OTEL.endpoint, headers });
		const refused = { ok: false, error: expect.stringContaining("header") };
		expect(saved.test).toMatchObject(refused);
		expect(JSON.stringify(saved)).not.toContain(CANARY);
		expect(await dump()).not.toContain(CANARY);

		const { accountId } = saved.telemetry;
		await store.telemetry.update(accountId, ({ lastExport: _last, ...rest }) => rest);
		await client.createSandbox({ wait: true });
		await api.service.idle();
		await api.exporter.flush();
		expect((await client.getTelemetry()).lastExport).toMatchObject(refused);
		expect(await dump()).not.toContain(CANARY);
	});
});

describe("the migration", () => {
	const hook = (id: string, secret: string): StoredWebhook => ({
		...HOOK,
		id,
		accountId: "acc_1",
		enabled: true,
		createdAt: NOW,
		secret,
		consecutiveFailures: 0,
	});
	const sealer = createSealer(KEY);

	it("reads a page of records at a time", async () => {
		const { store } = await database();
		await openAccounts(store, "acc_1");
		for (let index = 0; index < SEAL_PAGE + 5; index++)
			await store.webhooks.put(hook(`whk_${index}`, `whsec_${index}`));
		const secrets = createStoredSecrets({ store, sealer, mode: "on", now: () => NOW });
		const left = async () => (await store.webhooks.list()).filter((each) => each.secret !== undefined).length;
		await secrets.pass();
		expect(await left()).toBe(5);
		await secrets.pass();
		expect(await left()).toBe(0);
	});

	it("wakes a deployment that sleeps until every page is done, then hourly, a record that failed waiting till then", async () => {
		const { store } = await database();
		await openAccounts(store, "acc_1");
		for (let index = 0; index < SEAL_PAGE + 5; index++)
			await store.webhooks.put(hook(`whk_${index}`, `whsec_${index}`));
		let refuse = true;
		const { update } = store.webhooks;
		store.webhooks.update = (id, change) =>
			refuse && id === "whk_0" ? Promise.reject(new Error("the store is away")) : update(id, change);
		const left = async () => (await store.webhooks.list()).filter((each) => each.secret !== undefined).length;

		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			let at = NOW;
			let alarm: number | undefined;
			const api = createComputeApi({
				store,
				backend: createStubBackend(),
				secretsKey: KEY,
				sealStoredSecrets: "on",
				now: () => at,
				duties: {
					mode: "alarm",
					wakeAt: (wanted) => {
						alarm = Math.min(alarm ?? wanted, wanted);
					},
				},
			});
			cleanups.push(() => api.close());
			await vi.waitFor(() => expect(alarm).toBeDefined());
			/** Sleeps until the alarm, as a Durable Object does, and answers how long that was. */
			const sleep = async () => {
				if (alarm === undefined) throw new Error("nothing would wake it");
				const slept = Math.max(0, alarm - at);
				at += slept;
				alarm = undefined;
				alarm = await api.service.runDuties();
				return slept;
			};
			// Two pages of webhooks, then one of each other kind.
			for (let page = 0; page < 1 + SEALED_COLLECTIONS.length; page++) expect(await sleep()).toBeLessThanOrEqual(1_000);
			expect(await left()).toBe(1);
			refuse = false;
			expect(await sleep()).toBe(60 * 60_000);
			// It is the oldest, so in the second page.
			expect(await sleep()).toBeLessThanOrEqual(1_000);
			expect(await left()).toBe(0);
		} finally {
			log.mockRestore();
		}
	});

	it("says an older version can read them all only after a look that found none sealed", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1");
		const running = createStoredSecrets({ store, sealer, mode: "on" });
		const record = hook("whk_1", "whsec_1");
		await store.webhooks.put((await running.webhook.keep("whk_1", "whsec_1"))(record));
		// A gateway still at `on` rotates the secret once the look has read the old one.
		const { update } = store.webhooks;
		let rotate = true;
		store.webhooks.update = async (id, change) => {
			if (rotate) {
				rotate = false;
				await update(id, await running.webhook.keep(id, "whsec_2"));
			}
			return update(id, change);
		};
		const said: string[] = [];
		const undo = createStoredSecrets({ store, sealer, mode: "undo", now: () => NOW, log: (line) => said.push(line) });
		const look = async () => {
			for (let kind = 0; kind < 3; kind++) await undo.pass();
			return said.splice(0);
		};
		expect(await look()).toEqual([]);
		const kept = (await store.webhooks.get("whk_1")) as StoredWebhook;
		expect(await undo.webhook.open(kept)).toBe("whsec_2");
		expect(kept.secret).toBeUndefined();
		expect(await look()).toEqual(["opened 1 stored webhook secrets and header values"]);
		expect((await store.webhooks.get("whk_1"))?.secret).toBe("whsec_2");
		expect(await look()).toEqual([expect.stringMatching(/^none of the .* is sealed now/)]);
	});

	it("leaves a secret rotated under it, and takes a clear value over the sealed one an older gateway left beside it", async () => {
		const store = await openAccounts(createMemoryStore(), "acc_1");
		await store.webhooks.put(hook("whk_1", "whsec_old"));
		const read = (await store.webhooks.get("whk_1")) as StoredWebhook;
		const secrets = createStoredSecrets({ store, sealer, mode: "on", now: () => NOW });
		await store.webhooks.put({ ...read, secret: "whsec_new" });
		expect(await secrets.webhook.convert(read)).toBe("left");
		expect((await store.webhooks.get("whk_1"))?.secret).toBe("whsec_new");

		await secrets.pass();
		const sealed = (await store.webhooks.get("whk_1")) as StoredWebhook;
		expect(sealed.secret).toBeUndefined();
		// An older gateway's rotation: the record as it read it, with a clear secret put in.
		await store.webhooks.put({ ...sealed, secret: "whsec_older" });
		const both = (await store.webhooks.get("whk_1")) as StoredWebhook;
		expect(await secrets.webhook.open(both)).toBe("whsec_older");
		expect(await secrets.webhook.convert(both)).toBe("converted");
		const again = (await store.webhooks.get("whk_1")) as StoredWebhook;
		expect(again.secret).toBeUndefined();
		expect(await secrets.webhook.open(again)).toBe("whsec_older");
	});

	it("opens a sealed value only in the record it was sealed for", async () => {
		const store = createMemoryStore();
		const secrets = createStoredSecrets({ store, sealer, mode: "on" });
		const { secret: _secret, ...bare } = hook("whk_1", "");
		const mine = (await secrets.webhook.keep("whk_1", "whsec_mine"))(bare);
		expect(await secrets.webhook.open(mine)).toBe("whsec_mine");
		await expect(secrets.webhook.open({ ...mine, id: "whk_2" })).rejects.toMatchObject({ code: "unavailable" });
	});
});

describe("an edit that keeps the header values", () => {
	/** Both edits over a store where `meanwhile` happens just after each has read its record, if it reads it first. */
	async function editing(meanwhile: (store: ComputeStore) => Promise<unknown>) {
		const { store } = await database();
		const old = gateway(store, "on");
		const { accountId } = (await old.client.putTelemetry(OTEL)).telemetry;
		await old.client.putProxySettings(PROXY);
		let left = 0;
		const once = async () => {
			if (left-- > 0) await meanwhile(store);
		};
		const reading = <T extends "telemetry" | "proxies">(kind: T): ComputeStore[T] => ({
			...store[kind],
			get: async (id: string) => {
				const read = await store[kind].get(id);
				await once();
				return read;
			},
		});
		const { client } = gateway({ ...store, telemetry: reading("telemetry"), proxies: reading("proxies") }, "on");
		/** `edit`, with `meanwhile` done by its end whether or not it read first. */
		const through = async (edit: () => Promise<unknown>) => {
			left = 1;
			await edit();
			await once();
		};
		return { store, client, accountId, through };
	}
	const reseal = (store: ComputeStore) => gateway(store, "on", OTHER_KEY, createStubBackend(), [KEY]).migrate();
	const alone = createSealer(OTHER_KEY);

	it("keeps them as another gateway has sealed them again, not as it read them", async () => {
		const { store, client, accountId, through } = await editing(reseal);
		await through(() => client.putTelemetry({ endpoint: `${OTEL.endpoint}/v2`, signals: ["logs"] }));
		const telemetry = await store.telemetry.get(accountId);
		expect(telemetry).toMatchObject({ endpoint: `${OTEL.endpoint}/v2`, signals: ["logs"], headerNames: ["x-otel"] });
		const headers = telemetry?.sealedHeaders;
		expect(headers && JSON.parse(await alone.openText(headers, `telemetry:${accountId}:headers`))).toEqual(
			OTEL.headers,
		);

		await through(() => client.putProxySettings({ enabled: false, upstream: { url: PROXY.upstream.url } }));
		const proxy = await store.proxies.get(accountId);
		expect(proxy).toMatchObject({ enabled: false, upstream: { headerNames: ["x-proxy"] } });
		const upstream = proxy?.sealedUpstreamHeaders;
		expect(upstream && JSON.parse(await alone.openText(upstream, `proxies:${accountId}:upstreamHeaders`))).toEqual(
			PROXY.upstream.headers,
		);
	});

	it("gives way to ones it is given", async () => {
		const { store, client, accountId, through } = await editing(reseal);
		await through(() => client.putTelemetry({ ...OTEL, headers: { "x-new": "one" } }));
		const { telemetry } = createStoredSecrets({ store, sealer: createSealer(OTHER_KEY, [KEY]) });
		const saved = await store.telemetry.get(accountId);
		expect(saved?.headerNames).toEqual(["x-new"]);
		expect(saved && (await telemetry.open(saved))).toEqual({ "x-new": "one" });
	});

	it("never takes values given meanwhile for another address to its own", async () => {
		const elsewhere = { endpoint: "https://elsewhere.example", headers: { "x-theirs": "theirs" } };
		const { store, client, accountId, through } = await editing((store) =>
			gateway(store, "on").client.putTelemetry(elsewhere),
		);
		await through(() =>
			expect(client.putTelemetry({ endpoint: OTEL.endpoint })).rejects.toMatchObject({ code: "invalid" }),
		);
		expect(await store.telemetry.get(accountId)).toMatchObject({
			endpoint: elsewhere.endpoint,
			headerNames: ["x-theirs"],
		});
	});
});

it("reads KANTEL_SEAL_STORED_SECRETS strictly", () => {
	expect([undefined, "", " off ", "ON", "undo"].map(parseSealMode)).toEqual(["off", "off", "off", "on", "undo"]);
	expect(() => parseSealMode("true")).toThrow(/KANTEL_SEAL_STORED_SECRETS/);
});
