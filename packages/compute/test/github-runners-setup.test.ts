import { createKantelClient, type KantelClient } from "@kantel/api/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { liveKeyPrincipal } from "../src/auth.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { MANIFEST_TTL_MS } from "../src/runners/github-manifest.ts";
import type { Collection } from "../src/store/collection.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

// Setting runners up: the App made from a manifest, what GitHub says of it, and its kinds one at a time. GitHub is a
// stand-in for `fetch`, so the App's client is the real one.

const opened: ComputeApi[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const api of opened.splice(0)) await api.close();
});

async function testPem(): Promise<string> {
	const pair = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	);
	const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
	return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
}

const WEBHOOK_SECRET = "github-made-this-secret";
const KIND = { template: "ci", resources: { vcpus: 2, memoryMb: 4096 } };

/** GitHub's ping, signed with `secret`. */
async function signedPing(secret: string): Promise<RequestInit> {
	const body = "{}";
	const bytes = new TextEncoder();
	const algorithm = { name: "HMAC", hash: "SHA-256" };
	const key = await crypto.subtle.importKey("raw", bytes.encode(secret), algorithm, false, ["sign"]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(body)));
	const signature = `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
	return { method: "POST", headers: { "x-github-event": "ping", "x-hub-signature-256": signature }, body };
}

async function setUp(over: (store: ComputeStore) => Partial<ComputeStore> = () => ({})) {
	const made = createMemoryStore();
	const store: ComputeStore = { ...made, ...over(made) };
	const pem = await testPem();
	const app = { id: 77, pem, webhook_secret: WEBHOOK_SECRET, owner: { login: "octo-org" } };
	/** What GitHub answers a path (its query left out); `undefined` is a 404, a number that status. */
	const github: { [path: string]: unknown } = {
		"POST /app-manifests/code-1/conversions": app,
		"POST /app-manifests/code-2/conversions": { ...app, id: 78 },
	};
	const asked: string[] = [];
	const logged: string[] = [];
	const api = createComputeApi({
		store,
		// A store of the test's own seals the App's key only with a secrets key.
		secretsKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
		backend: createStubBackend(),
		templates: true,
		accountHosts: true,
		githubRunners: {
			log: (message) => logged.push(message),
			fetch: (async (input: string | URL | Request, init?: RequestInit) => {
				const path = `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`;
				asked.push(path);
				const answer = github[path];
				if (typeof answer === "number") return Response.json({ message: "Refused" }, { status: answer });
				// A code works once.
				if (path.startsWith("POST /app-manifests/")) delete github[path];
				return answer === undefined ? new Response("{}", { status: 404 }) : Response.json(answer);
			}) as typeof fetch,
		},
		authenticatePerson: async (request) => {
			const name = request.headers.get("authorization")?.slice("Bearer ".length);
			return name === undefined ? undefined : { userId: `usr_${name}`, name };
		},
	});
	opened.push(api);
	/** Every body the API answered. */
	const answers: string[] = [];
	const client = (token: string): KantelClient =>
		createKantelClient({
			baseUrl: "https://kantel.test/v1",
			token,
			fetch: async (input, init) => {
				const response = (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 });
				answers.push(await response.clone().text());
				return response;
			},
		});
	const tom = client("tom");
	await tom.createTemplate({ name: "ci", spec: { setup: "true" } });
	return { api, store, tom, client, github, asked, logged, answers, pem };
}

/** The `state` GitHub would send back from a form. */
const stateOf = (form: { url: string }) => new URL(form.url).searchParams.get("state") ?? "";

/** Set up with an App made from a manifest. */
async function connected() {
	const all = await setUp();
	const integration = await all.tom.finishGithubApp({
		code: "code-1",
		state: stateOf(await all.tom.startGithubApp({ owner: "octo-org" })),
	});
	return { ...all, integration };
}

describe("making a GitHub App from a manifest", () => {
	it("asks GitHub for an App with the webhook, events and permissions runners need, and no more", async () => {
		const { tom } = await setUp();
		const form = await tom.startGithubApp({ owner: "octo-org" });
		expect(form.url).toMatch(/^https:\/\/github\.com\/organizations\/octo-org\/settings\/apps\/new\?state=[\w-]+$/);
		expect(JSON.parse(form.manifest)).toMatchObject({
			public: false,
			hook_attributes: { url: expect.stringMatching(/^https:\/\/kantel\.test\/v1\/github-runners\/ghr_\w+\/webhook$/) },
			redirect_url: "https://kantel.test/runners",
			default_events: ["workflow_job"],
			default_permissions: { organization_self_hosted_runners: "write", actions: "read" },
		});
		const own = await tom.startGithubApp({});
		expect(own.url).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?/);
		expect(JSON.parse(own.manifest).default_permissions).toEqual({ administration: "write", actions: "read" });
	});

	it("connects it at the webhook URL GitHub was given, with GitHub's secret, and answers neither secret nor key", async () => {
		const { tom, api, answers, logged, pem } = await setUp();
		const form = await tom.startGithubApp({ owner: "octo-org" });
		const integration = await tom.finishGithubApp({ code: "code-1", state: stateOf(form) });
		expect(integration).toMatchObject({ appId: 77, owner: "octo-org", scope: "organization", runnerGroupId: 1 });
		expect(integration.webhookUrl).toBe(JSON.parse(form.manifest).hook_attributes.url);

		const ping = await api.fetch(new Request(integration.webhookUrl, await signedPing(WEBHOOK_SECRET)));
		expect(ping?.status).toBe(200);
		expect((await tom.getGithubRunners(integration.id)).lastWebhookAt).toBeDefined();

		const secrets = [WEBHOOK_SECRET, pem.split("\n")[1] ?? "", "code-1"];
		for (const secret of secrets) expect([...answers, ...logged].some((text) => text.includes(secret))).toBe(false);
	});

	it("finishes only what this person began, within the hour, and once", async () => {
		const { tom, client, asked } = await setUp();
		const state = stateOf(await tom.startGithubApp({ owner: "octo-org" }));
		await expect(client("eve").finishGithubApp({ code: "code-1", state })).rejects.toMatchObject({ code: "forbidden" });
		await expect(tom.finishGithubApp({ code: "code-1", state: `${state}x` })).rejects.toMatchObject({
			code: "invalid",
		});
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + MANIFEST_TTL_MS });
		await expect(tom.finishGithubApp({ code: "code-1", state })).rejects.toMatchObject({ code: "invalid" });
		vi.useRealTimers();
		// None of those spent GitHub's code, which works once.
		expect(asked).toEqual([]);
		const made = await tom.finishGithubApp({ code: "code-1", state });
		// Asked again, as when its answer was lost: what it made, and GitHub isn't asked. Another App's code isn't that.
		expect(await tom.finishGithubApp({ code: "code-1", state })).toEqual(made);
		await expect(tom.finishGithubApp({ code: "code-2", state })).rejects.toMatchObject({ code: "conflict" });
		await expect(client("eve").finishGithubApp({ code: "code-1", state })).rejects.toMatchObject({ code: "forbidden" });
		expect(asked).toEqual(["POST /app-manifests/code-1/conversions"]);
		expect((await tom.listGithubRunners()).items).toHaveLength(1);
	});

	/** The integrations and unrevoked keys kept. */
	const kept = async (store: ComputeStore) => [
		(await store.githubRunners.list()).length,
		(await store.apiKeys.list()).filter((key) => key.revokedAt === undefined).length,
	];

	it("keeps nothing of an exchange GitHub failed, and takes it again", async () => {
		const { tom, store, github } = await setUp();
		const answer = github["POST /app-manifests/code-1/conversions"];
		const state = stateOf(await tom.startGithubApp({ owner: "octo-org" }));
		github["POST /app-manifests/code-1/conversions"] = 503;
		await expect(tom.finishGithubApp({ code: "code-1", state })).rejects.toMatchObject({ code: "unavailable" });
		expect(await kept(store)).toEqual([0, 0]);
		github["POST /app-manifests/code-1/conversions"] = answer;
		await tom.finishGithubApp({ code: "code-1", state });
		expect(await kept(store)).toEqual([1, 1]);
	});

	it("keeps nothing of one the store failed, whose code is spent, and says what to do with the App", async () => {
		const down = { store: true };
		const { tom, store, pem } = await setUp((made) => ({
			async connectGithubRunners(record, key) {
				if (down.store) throw new Error("The database is away");
				await made.connectGithubRunners(record, key);
			},
		}));
		const state = stateOf(await tom.startGithubApp({ owner: "octo-org" }));
		const finish = () => tom.finishGithubApp({ code: "code-1", state });
		await expect(finish()).rejects.toMatchObject({ status: 500 });
		expect(await kept(store)).toEqual([0, 0]);
		down.store = false;
		// GitHub gives the App's key once, so trying again can't connect it: either of the two ways it says does.
		await expect(finish()).rejects.toMatchObject({
			code: "invalid",
			message: expect.stringMatching(/Delete the App on GitHub and connect again, or .* by hand/),
		});
		expect(await kept(store)).toEqual([0, 0]);
		await tom.createGithubRunners({
			name: "octo-org",
			owner: "octo-org",
			appId: 77,
			privateKey: pem,
			runnerGroupId: 1,
		});
		const again = stateOf(await tom.startGithubApp({ owner: "octo-org" }));
		expect(await tom.finishGithubApp({ code: "code-2", state: again })).toMatchObject({ appId: 78 });
		expect(await kept(store)).toEqual([2, 2]);
	});

	it("answers a retry with what it made when all was stored and the answer lost", async () => {
		const lost = { yet: false };
		const { tom, store, asked } = await setUp((made) => ({
			async connectGithubRunners(record, key) {
				await made.connectGithubRunners(record, key);
				if (!lost.yet) throw new Error("The connection dropped");
			},
		}));
		const state = stateOf(await tom.startGithubApp({ owner: "octo-org" }));
		await expect(tom.finishGithubApp({ code: "code-1", state })).rejects.toThrow();
		expect(await tom.finishGithubApp({ code: "code-1", state })).toMatchObject({ appId: 77, owner: "octo-org" });
		expect(asked).toHaveLength(1);
		expect(await kept(store)).toEqual([1, 1]);
	});

	/** Ann, an admin of Tom's organisation, back from GitHub with an App; `meanwhile` happens once it is stored. */
	async function annConnects(meanwhile: (store: ComputeStore, accountId: string) => Promise<unknown>) {
		const unread = { yes: false, stored: false };
		/** Its reads fail once the integration is stored, where the test says `unread`. */
		const failing = <T extends { readonly id: string }>(records: Collection<T>): Collection<T> => ({
			...records,
			async get(id) {
				if (unread.stored && unread.yes) throw new Error("The database is away");
				return records.get(id);
			},
		});
		const all = await setUp((made) => ({
			async connectGithubRunners(record, key) {
				await made.connectGithubRunners(record, key);
				await meanwhile(made, record.accountId);
				unread.stored = true;
			},
			deletions: failing(made.deletions),
			accounts: failing(made.accounts),
		}));
		const ann = all.client("ann");
		const org = await all.tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await all.tom.createInvite(org.id, { role: "admin" })).code ?? "" });
		const state = stateOf(await ann.startGithubApp({ account: org.id, owner: "octo-org" }));
		return { ...all, unread, finish: () => ann.finishGithubApp({ code: "code-1", state }) };
	}
	const annLeaves = (store: ComputeStore, accountId: string) => store.members.delete(`${accountId}:usr_ann`);

	it.each([
		["left the organisation", annLeaves],
		[
			"was in one that closed",
			(store: ComputeStore, id: string) => store.accounts.update(id, (now) => ({ ...now, closedAt: 1 })),
		],
	])("leaves no integration, and no key that works, of someone who %s meanwhile", async (_what, meanwhile) => {
		const { store, finish } = await annConnects(meanwhile);
		await expect(finish()).rejects.toMatchObject({ code: "forbidden" });
		expect(await kept(store)).toEqual([0, 0]);
	});

	it("keeps the integration when whether they left can't be read, its key good only if they didn't", async () => {
		for (const left of [false, true]) {
			const { store, finish, unread } = await annConnects(left ? annLeaves : async () => undefined);
			unread.yes = true;
			expect(await finish()).toMatchObject({ appId: 77 });
			expect(await kept(store)).toEqual([1, 1]);
			unread.yes = false;
			const [key] = await store.apiKeys.list();
			const works = await liveKeyPrincipal(store, key?.id ?? "", Date.now());
			expect(works === undefined).toBe(left);
		}
	});

	it("is an account admin's to begin", async () => {
		const { tom, client } = await setUp();
		const { secret } = await tom.createApiKey({ name: "reader", scopes: ["account:read", "sandboxes:read"] });
		await expect(client(secret).startGithubApp({ owner: "octo-org" })).rejects.toMatchObject({ code: "forbidden" });
	});
});

describe("checking an integration with GitHub", () => {
	/** GitHub as it is when all is well. */
	async function healthy() {
		const all = await connected();
		Object.assign(all.github, {
			"GET /app": {
				html_url: "https://github.com/apps/kantel-runners",
				events: ["workflow_job"],
				permissions: { organization_self_hosted_runners: "write", actions: "read" },
			},
			"GET /app/hook/config": { url: all.integration.webhookUrl, content_type: "json" },
			"GET /app/installations": [{ id: 42, account: { login: "Octo-Org" } }],
			"GET /app/hook/deliveries": [],
			"POST /app/installations/42/access_tokens": { token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" },
			"GET /orgs/octo-org/actions/runner-groups": {
				runner_groups: [{ id: 1, name: "Default", allows_public_repositories: false }],
			},
		});
		const check = () => all.tom.checkGithubRunners(all.integration.id);
		return { ...all, check };
	}

	it("finds nothing wrong with one that is", async () => {
		const { check } = await healthy();
		expect(await check()).toEqual({
			problems: [],
			runnerGroups: [{ id: 1, name: "Default", publicRepositories: false }],
		});
	});

	it("says where to install an App that isn't", async () => {
		const { check, github } = await healthy();
		github["GET /app/installations"] = [];
		expect(await check()).toEqual({
			problems: [],
			installUrl: "https://github.com/apps/kantel-runners/installations/new",
		});
	});

	it.each<[string, { [path: string]: unknown }, string]>([
		["a refused key", { "GET /app": 401 }, "refuses the App's ID and private key"],
		["no webhook", { "GET /app/hook/config": undefined }, "has no webhook"],
		[
			"a webhook to elsewhere",
			{ "GET /app/hook/config": { url: "https://old.test/hook" } },
			"to https://old.test/hook",
		],
		[
			"no events or permissions",
			{ "GET /app": { html_url: "https://github.com/apps/x", events: [], permissions: { actions: "read" } } },
			"isn't subscribed to the Workflow job event",
		],
		[
			"another webhook secret",
			{
				"GET /app/hook/deliveries": [
					{ delivered_at: "2099-01-01T00:00:00Z", status_code: 401, status: "Unauthorized" },
				],
			},
			"secret isn't the one Kantel has",
		],
		[
			"a group public repositories may use",
			{
				"GET /orgs/octo-org/actions/runner-groups": {
					runner_groups: [{ id: 1, name: "Default", allows_public_repositories: true }],
				},
			},
			"Public repositories may use the runner group Default",
		],
		["no such group", { "GET /orgs/octo-org/actions/runner-groups": { runner_groups: [] } }, "has no runner group 1"],
	])("says so of %s", async (_what, answers, problem) => {
		const { check, github } = await healthy();
		Object.assign(github, answers);
		expect((await check()).problems).toEqual(expect.arrayContaining([expect.stringContaining(problem)]));
	});

	it("takes a new webhook secret in place of a wrong one, and forgets what the old one was refused for", async () => {
		const { api, tom, client, check, github, integration } = await healthy();
		const refused = (at: number) => {
			github["GET /app/hook/deliveries"] = [
				{ delivered_at: new Date(at).toISOString(), status_code: 401, status: "Unauthorized" },
			];
		};
		const ping = async (secret: string) =>
			(await api.fetch(new Request(integration.webhookUrl, await signedPing(secret))))?.status;
		refused(Date.now());
		const wrong = await check();
		expect(wrong.problems).toEqual([wrong.secretProblem]);
		expect(wrong.secretProblem).toContain("secret isn't the one Kantel has");

		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
		const reader = client((await tom.createApiKey({ name: "reader", scopes: ["account:read"] })).secret);
		await expect(reader.rotateGithubRunnersSecret(integration.id)).rejects.toMatchObject({ code: "forbidden" });
		expect(await ping(WEBHOOK_SECRET)).toBe(200);

		const { githubRunners, webhookSecret } = await tom.rotateGithubRunnersSecret(integration.id);
		expect(githubRunners).toMatchObject({ id: integration.id, webhookUrl: integration.webhookUrl, enabled: true });
		expect([await ping(WEBHOOK_SECRET), await ping(webhookSecret)]).toEqual([401, 200]);
		expect((await check()).problems).toEqual([]);
		// One refused since is about the new secret.
		refused(Date.now() + 1_000);
		expect((await check()).secretProblem).toContain("secret isn't the one Kantel has");
	});

	it("leaves out a delivery from before the App was connected, and fails when GitHub is away", async () => {
		const { check, github } = await healthy();
		// The ping GitHub sends as it makes the App, before Kantel has its secret.
		github["GET /app/hook/deliveries"] = [
			{ delivered_at: "2020-01-01T00:00:00Z", status_code: 404, status: "Not Found" },
		];
		expect((await check()).problems).toEqual([]);
		github["GET /app"] = 503;
		await expect(check()).rejects.toMatchObject({ code: "unavailable" });
	});
});

describe("an integration's kinds, one at a time", () => {
	it("adds, changes and removes one, and leaves the others and their pools as they are", async () => {
		const { tom, integration } = await connected();
		const { accountId } = integration;
		const pool = await tom.createAccountPool({ account: accountId, name: "ci" });
		await Promise.all([
			tom.putGithubRunnerKind(integration.id, "small", { ...KIND, runnerCommand: "./run.sh" }),
			tom.putGithubRunnerKind(integration.id, "large", { ...KIND, pool: "ci", maxRunners: 3 }),
		]);
		const kinds = async () =>
			Object.fromEntries((await tom.getGithubRunners(integration.id)).pools.map((kind) => [kind.label, kind]));
		const before = await kinds();
		expect(Object.keys(before).sort()).toEqual(["large", "small"]);

		const { status } = await tom.putGithubRunnerKind(integration.id, "large", { ...KIND, maxRunners: 5 });
		expect(status?.find((kind) => kind.label === "large")?.poolId).toBe(pool.id);
		expect(await kinds()).toEqual({ small: before.small, large: { ...before.large, maxRunners: 5 } });

		await tom.deleteGithubRunnerKind(integration.id, "large");
		expect(await kinds()).toEqual({ small: before.small });
		await expect(tom.deleteGithubRunnerKind(integration.id, "large")).rejects.toMatchObject({ code: "not_found" });
	});

	it("changes only the settings a change names, and removes those it says are null", async () => {
		const { tom, integration } = await connected();
		const change = (body: Parameters<KantelClient["updateGithubRunnerKind"]>[2], label = "small") =>
			tom.updateGithubRunnerKind(integration.id, label, body);
		const hidden = { runnerCommand: "./run.sh", repositories: ["octo-org/app"] };
		await tom.putGithubRunnerKind(integration.id, "small", { ...KIND, ...hidden, timeoutMinutes: 30 });
		await tom.putGithubRunnerKind(integration.id, "large", KIND);
		// Several people's at once, each of another setting: all are kept.
		await Promise.all([
			change({ maxRunners: 3 }),
			change({ resources: { vcpus: 4, memoryMb: 8192 } }),
			change({ repositories: ["octo-org/other"] }),
			change({ timeoutMinutes: null }),
		]);
		expect((await tom.getGithubRunners(integration.id)).pools).toEqual([
			{
				label: "small",
				template: "ci",
				resources: { vcpus: 4, memoryMb: 8192 },
				runnerCommand: "./run.sh",
				repositories: ["octo-org/other"],
				maxRunners: 3,
			},
			{ label: "large", ...KIND },
		]);
		await expect(change({ maxRunners: 1 }, "gone")).rejects.toMatchObject({ code: "not_found" });
		await expect(change({ template: "gone" })).rejects.toMatchObject({ code: "not_found" });
		await expect(change({ resources: { vcpus: 4, memoryMb: 1000 } })).rejects.toMatchObject({ code: "invalid" });
	});

	it("refuses one whose template is gone, or a twenty-first", async () => {
		const { tom, integration } = await connected();
		await expect(tom.putGithubRunnerKind(integration.id, "small", { ...KIND, template: "gone" })).rejects.toMatchObject(
			{ code: "not_found" },
		);
		for (let at = 0; at < 20; at++) await tom.putGithubRunnerKind(integration.id, `kind-${at}`, KIND);
		await expect(tom.putGithubRunnerKind(integration.id, "small", KIND)).rejects.toMatchObject({ code: "invalid" });
		await tom.putGithubRunnerKind(integration.id, "kind-3", { ...KIND, maxRunners: 2 });
	});
});
