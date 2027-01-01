import { createKantelClient } from "@kantel/api/sdk";
import { placementError } from "@kantel/contracts";
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecResult, SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import {
	createGithubRunners,
	IDLE_TICK_MS,
	RUNNER_LABEL,
	type RunnerPool,
	type StoredGithubRunners,
} from "../src/runners/github-runners.ts";
import { HOST_REPORT_MS } from "../src/runners/runner-room.ts";
import { createEphemeralSealer } from "../src/secrets.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { openAccounts } from "./accounts-fixture.ts";
import { fakeGithub, fakeSandboxes, POOL, PRINCIPAL, testPem } from "./github-runners-fixture.ts";

const opened: ComputeApi[] = [];
const databases: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
	for (const database of databases.splice(0)) await database.close();
});
const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

describe("GitHub runners through the API", () => {
	async function pem(): Promise<string> {
		const pair = await crypto.subtle.generateKey(
			{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
			true,
			["sign", "verify"],
		);
		const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
		return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
	}

	it("connects an App, answers its signed webhook with a runner made as the integration's key, and disconnects", async () => {
		const github = fakeGithub();
		const stub = createStubBackend();
		// A host offering a 2-vCPU, 768 MB preset: a shape a create takes from it, outside the custom-shape rules.
		const backend = {
			...stub,
			async capabilities() {
				const capabilities = await stub.capabilities();
				return {
					...capabilities,
					hosts: capabilities.hosts.map((host) => ({
						...host,
						sizes: [
							...(host.sizes ?? capabilities.sizes),
							{ name: "small" as const, vcpus: 2, memoryMb: 768, diskGb: 10 },
						],
					})),
				};
			},
		};
		const api = createComputeApi({
			backend,
			templates: true,
			githubRunners: { app: github.app },
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token"
					? { userId: "usr_tom", name: "Tom", email: "tom@example.com" }
					: undefined,
		});
		try {
			const tom = createKantelClient({
				baseUrl: "http://compute.test/v1",
				token: "tom-token",
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
			await tom.createTemplate({ name: "ci", spec: { setup: "true" } });
			await expect(
				tom.createGithubRunners({ name: "ci", appId: 1, privateKey: await pem(), owner: "octo-org", pools: [POOL] }),
			).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("runnerGroupId") });
			const { githubRunners, webhookSecret } = await tom.createGithubRunners({
				name: "ci",
				appId: 1,
				privateKey: await pem(),
				owner: "octo-org",
				runnerGroupId: 7,
				pools: [POOL],
			});
			expect(githubRunners.webhookUrl).toBe(`http://compute.test/v1/github-runners/${githubRunners.id}/webhook`);
			const body = JSON.stringify({
				action: "queued",
				installation: { id: 42 },
				repository: { full_name: "octo-org/app" },
				workflow_job: { id: 1, run_id: 2, name: "checks", labels: ["kantel-8vcpu"] },
			});
			const key = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode(webhookSecret),
				{ name: "HMAC", hash: "SHA-256" },
				false,
				["sign"],
			);
			const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
			const response = await api.fetch(
				new Request(githubRunners.webhookUrl, {
					method: "POST",
					headers: {
						"x-github-event": "workflow_job",
						"x-hub-signature-256": `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
					},
					body,
				}),
			);
			expect(response?.status).toBe(200);
			// The delivery is answered before its pass, which runs in the background.
			await api.service.idle();
			const [runner] = (await tom.listSandboxes()).items;
			expect(runner).toMatchObject({
				type: "microvm",
				labels: { [RUNNER_LABEL]: githubRunners.id },
				createdBy: { kind: "api_key", name: "GitHub runners: ci" },
			});
			expect((await tom.getGithubRunners(githubRunners.id)).status).toEqual([
				expect.objectContaining({ label: "kantel-8vcpu", queued: 1 }),
			]);
			// A sandbox someone labelled as a runner isn't one: the integration's cleanup leaves it.
			const forged = await tom.createSandbox({ labels: { [RUNNER_LABEL]: githubRunners.id } });
			await tom.deleteGithubRunners(githubRunners.id);
			expect(
				(await tom.listSandboxes()).items.filter((sandbox) => sandbox.state !== "deleted").map((s) => s.id),
			).toEqual([forged.id]);
			// A host's preset shape is a pool's to use; a pool no create could make is refused when it's given.
			const preset = await tom.createGithubRunners({
				name: "preset",
				appId: 1,
				privateKey: await pem(),
				owner: "octo-org",
				runnerGroupId: 7,
				pools: [
					{ ...POOL, label: "kantel-tiny", resources: { vcpus: 2, memoryMb: 768 }, repositories: ["octo-org/app"] },
				],
			});
			expect(preset.githubRunners.pools[0]?.resources).toEqual({ vcpus: 2, memoryMb: 768 });
			expect(preset.githubRunners.pools[0]?.repositories).toEqual(["octo-org/app"]);
			await expect(
				tom.updateGithubRunners(preset.githubRunners.id, { pools: [{ ...POOL, repositories: ["not a repository"] }] }),
			).rejects.toMatchObject({ code: "invalid" });
			await expect(
				tom.createGithubRunners({
					name: "bad",
					appId: 1,
					privateKey: await pem(),
					owner: "octo-org",
					runnerGroupId: 7,
					pools: [{ ...POOL, resources: { vcpus: 8, memoryMb: 20_000 } }],
				}),
			).rejects.toMatchObject({ code: "invalid" });
			expect(
				(await tom.listApiKeys()).items.find((item) => item.name === "GitHub runners: ci")?.revokedAt,
			).toBeDefined();
		} finally {
			await api.close();
		}
	});

	it("still deletes the runners of an integration whose maker has left the organisation, and makes no more", async () => {
		const people: { readonly [bearer: string]: { userId: string; name: string } } = {
			"Bearer tom-token": { userId: "usr_tom", name: "Tom" },
			"Bearer ann-token": { userId: "usr_ann", name: "Ann" },
		};
		const api = createComputeApi({
			backend: createStubBackend(),
			templates: true,
			githubRunners: { app: fakeGithub().app },
			authenticatePerson: async (request) => people[request.headers.get("authorization") ?? ""],
		});
		opened.push(api);
		const client = (token: string) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const [tom, ann] = [client("tom-token"), client("ann-token")];
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "admin" })).code ?? "" });
		await tom.createTemplate({ name: "ci", spec: { setup: "true" }, account: org.id });
		const { githubRunners, webhookSecret } = await ann.createGithubRunners({
			account: org.id,
			name: "ci",
			appId: 1,
			privateKey: await pem(),
			owner: "octo-org",
			runnerGroupId: 7,
			pools: [{ ...POOL, resources: { vcpus: 2, memoryMb: 4096 } }],
		});
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(webhookSecret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const queue = async (id: number) => {
			const body = JSON.stringify({
				action: "queued",
				installation: { id: 42 },
				repository: { full_name: "octo-org/app" },
				workflow_job: { id, run_id: 2, name: "checks", labels: ["kantel-8vcpu"] },
			});
			const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
			await api.fetch(
				new Request(githubRunners.webhookUrl, {
					method: "POST",
					headers: {
						"x-github-event": "workflow_job",
						"x-hub-signature-256": `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
					},
					body,
				}),
			);
			await api.service.idle();
		};
		const live = async () =>
			(await tom.listSandboxes({ account: org.id, all: true })).items.filter(
				(sandbox) => sandbox.labels[RUNNER_LABEL] === githubRunners.id,
			);
		await queue(1);
		expect(await live()).toHaveLength(1);
		await tom.removeMember(org.id, "usr_ann");
		await queue(2);
		expect((await live()).length).toBeLessThanOrEqual(1);
		await tom.deleteGithubRunners(githubRunners.id);
		await api.service.idle();
		expect(await live()).toEqual([]);
	});

	it("keeps an idle runner while its command runs, and ends it once that has ended", async () => {
		const stub = createStubBackend();
		let end: (result: ExecResult) => void = () => {};
		const backend: SandboxBackend = {
			...stub,
			exec: (sandboxId, request) =>
				request.detached === true
					? new Promise<ExecResult>((resolve) => {
							end = resolve;
						})
					: stub.exec(sandboxId, request),
		};
		let clock = Date.now();
		const api = createComputeApi({
			backend,
			now: () => clock,
			templates: true,
			githubRunners: { app: fakeGithub().app },
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom" }),
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		await tom.createTemplate({ name: "ci", spec: {} });
		const { githubRunners, webhookSecret } = await tom.createGithubRunners({
			name: "ci",
			appId: 1,
			privateKey: await pem(),
			owner: "octo-org",
			runnerGroupId: 7,
			pools: [POOL],
		});
		const body = JSON.stringify({
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/app" },
			workflow_job: { id: 1, run_id: 2, name: "checks", labels: ["kantel-8vcpu"] },
		});
		const algorithm = { name: "HMAC", hash: "SHA-256" };
		const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(webhookSecret), algorithm, false, [
			"sign",
		]);
		const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
		await api.service.githubWebhook(
			githubRunners.id,
			new Request(githubRunners.webhookUrl, {
				method: "POST",
				headers: {
					"x-github-event": "workflow_job",
					"x-hub-signature-256": `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
				},
				body,
			}),
		);
		const runners = async () => (await tom.listSandboxes()).items.map((sandbox) => sandbox.id);
		const pass = async () => {
			clock += 61_000;
			await api.service.runDuties();
			return runners();
		};
		// Made and registered, its runner's command under way.
		await expect
			.poll(async () => {
				const [runner] = await runners();
				return runner === undefined ? 0 : (await tom.listCommands(runner)).items.length;
			})
			.toBe(1);
		const made = await runners();
		expect(await pass()).toEqual(made);
		end({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
		await expect
			.poll(async () => (await tom.listCommands(made[0] ?? "")).items.map((command) => command.state))
			.toEqual(["exited"]);
		// In the one pass: many more, and its other time limits would end it anyway.
		expect(await pass()).not.toContain(made[0]);
		// Whichever took its place, let go of for the service to close.
		end({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
	});

	it("lets an integration's key commit once a pool commits, granted only by a caller who may grant it", async () => {
		const api = createComputeApi({
			backend: createStubBackend(),
			templates: true,
			stickyDisks: true,
			githubRunners: { app: fakeGithub().app },
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token"
					? { userId: "usr_tom", name: "Tom", email: "tom@example.com" }
					: undefined,
		});
		try {
			const client = (token: string) =>
				createKantelClient({
					baseUrl: "http://compute.test/v1",
					token,
					fetch: (input, init) =>
						api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
				});
			const tom = client("tom-token");
			await tom.createTemplate({ name: "ci", spec: { setup: "true" } });
			await tom.createStickyDisk({ name: "ci-cache", sizeGb: 10 });
			// Made without commits, its key has what an integration made before them had.
			const { githubRunners } = await tom.createGithubRunners({
				name: "ci",
				appId: 1,
				privateKey: await pem(),
				owner: "octo-org",
				runnerGroupId: 7,
				pools: [POOL],
			});
			const scopes = async () =>
				(await tom.listApiKeys()).items.find((item) => item.name === "GitHub runners: ci")?.scopes;
			expect(await scopes()).not.toContain("snapshots:write");
			const pools = [
				{ ...POOL, stickyDisks: [{ disk: "ci-cache", path: "/var/lib/ci", commit: { branches: ["main"] } }] },
			];
			// An admin key that can't grant snapshots:write can't have the broker's key given it.
			const capped = client(
				(await tom.createApiKey({ name: "admin", scopes: ["account:read", "account:admin", "sandboxes:read"] })).secret,
			);
			await expect(capped.updateGithubRunners(githubRunners.id, { pools })).rejects.toMatchObject({
				code: "forbidden",
			});
			expect(await scopes()).not.toContain("snapshots:write");
			expect((await tom.getGithubRunners(githubRunners.id)).pools[0]?.stickyDisks).toBeUndefined();
			await tom.updateGithubRunners(githubRunners.id, { pools });
			expect(await scopes()).toContain("snapshots:write");
			expect((await tom.getGithubRunners(githubRunners.id)).pools[0]?.stickyDisks?.[0]?.commit).toBeDefined();
		} finally {
			await api.close();
		}
	});
});

describe.each([
	{ name: "in memory", make: async () => createMemoryStore() },
	{
		name: "in SQL",
		make: async () => {
			const database = await pgliteDatabase.open();
			databases.push(database);
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
])("GitHub runner kinds in pools, stored $name", sqlTimeout, ({ make }) => {
	/** The account's two hosts: the stub's, which makes sandboxes, and one beside it that can't. */
	async function setUpPools() {
		const made = await make();
		/** Runs once before the next write of an integration's record: another call landing between its read and write. */
		const meanwhile: { hook?: () => Promise<void> } = {};
		const integrations = made.githubRunners;
		const store: ComputeStore = {
			...made,
			githubRunners: {
				...integrations,
				async update(id, change) {
					const hook = meanwhile.hook;
					meanwhile.hook = undefined;
					await hook?.();
					return integrations.update(id, change);
				},
			},
		};
		const github = fakeGithub();
		const stub = createStubBackend();
		const account: { id?: string } = {};
		/** Whether its hosts are full now, how far on the clock is, and the pool a third host has joined. */
		const hosts: { full: boolean; ahead: number; joined?: string } = { full: false, ahead: 0 };
		const backend: SandboxBackend = {
			...stub,
			async create(spec) {
				if (hosts.full) throw placementError("exhausted", "insufficient_capacity", "No host can take it (full)");
				return stub.create(spec);
			},
			async capabilities() {
				const base = await stub.capabilities();
				const [own] = base.hosts;
				if (own === undefined || account.id === undefined) return base;
				return {
					...base,
					hosts: [
						{ ...own, accountId: account.id },
						{ ...own, id: "host_other", name: "other", accountId: account.id, labels: { site: "remote" } },
						// Labelled as the stub's host is, but it runs no microVMs, so no runner ever went there.
						{
							...own,
							id: "host_isolates",
							name: "isolates",
							accountId: account.id,
							tiers: ["isolate"],
							labels: { site: "local" },
						},
						...(hosts.joined === undefined
							? []
							: [{ ...own, id: "host_joined", name: "joined", accountId: account.id, poolId: hosts.joined }]),
					],
				};
			},
		};
		const api = createComputeApi({
			store,
			backend,
			templates: true,
			stickyDisks: true,
			accountHosts: true,
			// A persistent store seals the App's key only with a secrets key.
			secretsKey: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
			now: () => Date.now() + hosts.ahead,
			githubRunners: { app: github.app },
			authenticatePerson: async (request) =>
				request.headers.get("authorization") === "Bearer tom-token"
					? { userId: "usr_tom", name: "Tom", email: "tom@example.com" }
					: request.headers.get("authorization") === "Bearer ann-token"
						? { userId: "usr_ann", name: "Ann", email: "ann@example.com" }
						: request.headers.get("authorization") === "Bearer root-token"
							? { userId: "usr_root", name: "Root", email: "root@example.com", superAdmin: true }
							: undefined,
		});
		opened.push(api);
		const client = (token: string) =>
			createKantelClient({
				baseUrl: "http://compute.test/v1",
				token,
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const tom = client("tom-token");
		const ann = client("ann-token");
		const root = client("root-token");
		account.id = (await tom.getCaller()).accountId;
		// The stub's host into a pool of its own, `ci`; the other stays in the default pool.
		const ci = await tom.createAccountPool({ name: "ci" });
		await tom.listAccountHosts({});
		await tom.updateAccountHost(STUB_HOST_ID, { draining: true });
		await tom.updateAccountHost(STUB_HOST_ID, { pool: "ci" });
		await tom.updateAccountHost(STUB_HOST_ID, { draining: false });
		const defaultPool = (await tom.listAccountPools({})).items.find((pool) => pool.default);
		if (defaultPool === undefined) throw new Error("No default pool");
		await tom.createTemplate({ name: "ci", spec: { setup: "true" } });
		await tom.createStickyDisk({ name: "ci-cache", sizeGb: 10 });
		return { store, made, meanwhile, github, api, tom, ann, root, ci, defaultPool, hosts };
	}

	/** Delivers a signed `workflow_job` to the integration's webhook. */
	async function deliver(api: ComputeApi, url: string, secret: string, payload: object): Promise<number | undefined> {
		const body = JSON.stringify(payload);
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
		const response = await api.fetch(
			new Request(url, {
				method: "POST",
				headers: {
					"x-github-event": "workflow_job",
					"x-hub-signature-256": `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`,
				},
				body,
			}),
		);
		return response?.status;
	}

	const BIG: RunnerPool = {
		label: "kantel-8vcpu",
		template: "ci",
		resources: { vcpus: 8, memoryMb: 16_384 },
		hostLabels: { site: "local" },
		maxRunners: 4,
		repositories: ["octo-org/app"],
		stickyDisks: [{ disk: "ci-cache", path: "/var/lib/ci", commit: { branches: ["main"], beforeCommit: "true" } }],
	};
	const SMALL: RunnerPool = { label: "kantel-2vcpu", template: "ci", resources: { vcpus: 2, memoryMb: 4096 } };

	it("puts each runner pool kept before pools in the pool its host labels select, and the old API answers as before", async () => {
		const { store, api, tom, ci, defaultPool } = await setUpPools();
		// One whose labels select the other host, but whose sticky disk is in `ci`: its runners went there, so it goes there.
		await tom.createStickyDisk({ name: "cached", sizeGb: 10, pool: "ci" });
		const CACHED: RunnerPool = {
			...SMALL,
			label: "kantel-cached",
			hostLabels: { site: "remote" },
			stickyDisks: [{ disk: "cached", path: "/cache" }],
		};
		const { githubRunners } = await tom.createGithubRunners({
			name: "ci",
			appId: 1,
			privateKey: await testPem(),
			owner: "octo-org",
			runnerGroupId: 7,
			pools: [BIG, SMALL, CACHED],
		});
		const before = await tom.getGithubRunners(githubRunners.id);
		const listed = await tom.listGithubRunners({});
		expect(before.pools).toEqual([BIG, SMALL, CACHED]);
		// As a control plane from before kinds were in pools kept it: no pool on either.
		await store.githubRunners.update(githubRunners.id, (current) => ({
			...current,
			pools: current.pools.map(({ poolId: _pool, ...kind }) => kind),
		}));

		// Each in its pool, once read: the labelled one where its labels select (the stub's host), the other the default.
		const pools = (await tom.listAccountPools({})).items;
		expect(pools.find((pool) => pool.id === ci.id)?.runners).toEqual([
			{ integration: githubRunners.id, ...BIG },
			{ integration: githubRunners.id, ...CACHED },
		]);
		expect(pools.find((pool) => pool.id === defaultPool.id)?.runners).toEqual([
			{ integration: githubRunners.id, ...SMALL },
		]);
		expect((await store.githubRunners.get(githubRunners.id))?.pools.map((kind) => [kind.label, kind.poolId])).toEqual([
			["kantel-8vcpu", ci.id],
			["kantel-2vcpu", defaultPool.id],
			["kantel-cached", ci.id],
		]);
		// The integration's pools answer as they did, a get and a list alike, and a write through them keeps each kind's pool.
		expect(await tom.getGithubRunners(githubRunners.id)).toEqual(before);
		expect(await tom.listGithubRunners({})).toEqual(listed);
		await tom.updateGithubRunners(githubRunners.id, { pools: [SMALL, { ...BIG, maxRunners: 6 }, CACHED] });
		expect((await store.githubRunners.get(githubRunners.id))?.pools.map((kind) => [kind.label, kind.poolId])).toEqual([
			["kantel-2vcpu", defaultPool.id],
			["kantel-8vcpu", ci.id],
			["kantel-cached", ci.id],
		]);
		expect((await tom.getGithubRunners(githubRunners.id)).pools).toEqual([SMALL, { ...BIG, maxRunners: 6 }, CACHED]);
		await api.service.idle();
	});

	it.each(["a sandbox there stops", "its host takes sandboxes again"])(
		"makes a runner on full hosts once %s, registered as it runs, with no pass in between",
		async (sign) => {
			const { github, api, tom, hosts } = await setUpPools();
			const { githubRunners, webhookSecret } = await tom.createGithubRunners({
				name: "ci",
				appId: 1,
				privateKey: await testPem(),
				owner: "octo-org",
				runnerGroupId: 7,
			});
			await tom.updateAccountPool("ci", { runners: [{ integration: githubRunners.id, ...BIG }], vcpusPerCpu: 8 });
			const other = await tom.createSandbox({ type: "microvm", pool: "ci" });
			await api.service.idle();
			hosts.full = true;
			await deliver(api, githubRunners.webhookUrl, webhookSecret, {
				action: "queued",
				installation: { id: 42 },
				repository: { full_name: "octo-org/app" },
				workflow_job: { id: 1, run_id: 900, name: "job 1", labels: [BIG.label] },
			});
			await api.service.idle();
			expect((await tom.getGithubRunners(githubRunners.id)).status).toEqual([
				expect.objectContaining({ queued: 1, starting: 0, waitingFor: expect.stringContaining("full") }),
			]);
			expect(github.registered).toEqual([]);
			hosts.full = false;
			hosts.ahead += HOST_REPORT_MS;
			if (sign.startsWith("a sandbox")) await tom.stopSandbox(other.id);
			else {
				await tom.updateAccountHost(STUB_HOST_ID, { draining: true });
				await tom.updateAccountHost(STUB_HOST_ID, { draining: false });
			}
			await api.service.idle();
			expect(github.registered).toHaveLength(1);
		},
	);

	it("tells a kind waiting for room of a host that has only just joined its pool", async () => {
		const { store, github, api, tom, ci, hosts } = await setUpPools();
		const { githubRunners, webhookSecret } = await tom.createGithubRunners({
			name: "ci",
			appId: 1,
			privateKey: await testPem(),
			owner: "octo-org",
			runnerGroupId: 7,
		});
		await tom.updateAccountPool("ci", { runners: [{ integration: githubRunners.id, ...BIG }] });
		hosts.full = true;
		await deliver(api, githubRunners.webhookUrl, webhookSecret, {
			action: "queued",
			installation: { id: 42 },
			repository: { full_name: "octo-org/app" },
			workflow_job: { id: 1, run_id: 900, name: "job 1", labels: [BIG.label] },
		});
		await api.service.idle();
		expect(github.registered).toEqual([]);
		hosts.full = false;
		hosts.joined = ci.id;
		expect(await store.hosts.get("host_joined")).toBeUndefined();
		await api.service.reportHostConnection("host_joined", true);
		await api.service.idle();
		expect((await store.hosts.get("host_joined"))?.poolId).toBe(ci.id);
		expect(github.registered).toHaveLength(1);
	});

	it("makes a kind's runners only on its pool's hosts, and commits its sticky disk in that pool", async () => {
		const { store, github, api, tom, ci, defaultPool } = await setUpPools();
		const { githubRunners, webhookSecret } = await tom.createGithubRunners({
			name: "ci",
			appId: 1,
			privateKey: await testPem(),
			owner: "octo-org",
			runnerGroupId: 7,
		});
		expect(githubRunners.pools).toEqual([]);
		// Through the pools: the big kind in `ci`, the small one in the default pool, whose only host can't make it.
		const { hostLabels: _labels, ...big } = BIG;
		await tom.updateAccountPool("ci", { runners: [{ integration: githubRunners.id, ...big }] });
		await tom.updateAccountPool(defaultPool.id, { runners: [{ integration: githubRunners.id, ...SMALL }] });
		expect((await tom.getGithubRunners(githubRunners.id)).pools).toEqual([big, SMALL]);
		const job = (action: string, id: number, label: string, extra: object = {}) =>
			deliver(api, githubRunners.webhookUrl, webhookSecret, {
				action,
				installation: { id: 42 },
				repository: { full_name: "octo-org/app" },
				workflow_job: { id, run_id: 900, name: `job ${id}`, labels: [label], ...extra },
			});
		expect(await job("queued", 2, "kantel-2vcpu")).toBe(200);
		await api.service.idle();
		expect(await job("queued", 1, "kantel-8vcpu")).toBe(200);
		await api.service.idle();
		const runners = (await tom.listSandboxes()).items.filter((sandbox) => sandbox.labels?.[RUNNER_LABEL] !== undefined);
		const [runner] = runners;
		expect(runners).toHaveLength(1);
		expect(runner?.labels?.["kantel.dev/github-runner-pool"]).toBe("kantel-8vcpu");
		expect(runner?.poolId).toBe(ci.id);
		expect((await store.sandboxes.get(runner?.id ?? ""))?.hostId).toBe(STUB_HOST_ID);
		// The small kind's job waits: its pool's host can't make it, and no other pool's host is tried.
		expect((await tom.getGithubRunners(githubRunners.id)).status).toContainEqual(
			expect.objectContaining({ label: "kantel-2vcpu", queued: 1, starting: 0 }),
		);

		// Its job, a scheduled run of main, succeeds on it: its copy of the disk is committed, in `ci`.
		// Registered once its sandbox runs (the stub's runs at once); its command, which the stub can't run, has ended by
		// the next pass, so GitHub gives it its job before then.
		expect(github.registered.map((each) => each.name)).toEqual([runner?.id]);
		github.runs.set(900, { event: "schedule", headBranch: "main", headRepository: "octo-org/app" });
		const sandboxId = runner?.id ?? "";
		expect(await job("in_progress", 1, "kantel-8vcpu", { runner_name: sandboxId, runner_id: 1 })).toBe(200);
		expect(
			await job("completed", 1, "kantel-8vcpu", { runner_name: sandboxId, runner_id: 1, conclusion: "success" }),
		).toBe(200);
		await api.service.idle();
		const disk = await tom.getStickyDisk("ci-cache");
		expect(disk.poolId).toBe(ci.id);
		expect(disk.head).toBeDefined();
		expect((await store.stickyDiskVersions.get(disk.head ?? ""))?.hostId).toBe(STUB_HOST_ID);
	});

	it("moves a kind between pools, keeps its sticky disk's pool, and keeps a pool with kinds in it", async () => {
		const { store, made, meanwhile, tom, ann, root, ci, defaultPool } = await setUpPools();
		const { githubRunners } = await tom.createGithubRunners({
			name: "ci",
			appId: 1,
			privateKey: await testPem(),
			owner: "octo-org",
			runnerGroupId: 7,
			pools: [BIG, SMALL],
		});
		const kind = (pool: RunnerPool) => ({ integration: githubRunners.id, ...pool });
		// The small kind moves to `ci` when `ci` names it: one kind of each label, in one pool.
		await tom.updateAccountPool("ci", { runners: [kind(BIG), kind(SMALL)] });
		const pools = (await tom.listAccountPools({})).items;
		expect(pools.find((pool) => pool.id === ci.id)?.runners?.map((each) => each.label)).toEqual([
			"kantel-8vcpu",
			"kantel-2vcpu",
		]);
		expect(pools.find((pool) => pool.id === defaultPool.id)?.runners).toEqual([]);
		// Not a label twice, nor an integration of no account's, nor a sticky disk of another pool (`ci-cache` is
		// in `ci` once a runner used it; here the label picks `ci` for it from the start, so it goes there first).
		await expect(tom.updateAccountPool("ci", { runners: [kind(SMALL), kind(SMALL)] })).rejects.toMatchObject({
			code: "invalid",
		});
		await expect(
			tom.updateAccountPool("ci", { runners: [{ ...kind(SMALL), integration: "ghr_nowhere" }] }),
		).rejects.toMatchObject({ code: "not_found" });
		await tom.createStickyDisk({ name: "elsewhere", sizeGb: 10, pool: "ci" });
		await expect(
			tom.updateAccountPool(defaultPool.id, {
				runners: [kind({ ...SMALL, stickyDisks: [{ disk: "elsewhere", path: "/cache" }] })],
			}),
		).rejects.toMatchObject({ code: "invalid", message: expect.stringContaining("is in pool ci") });
		// Nor another account's integration, which is as good as none.
		const theirs = await ann.createGithubRunners({
			name: "theirs",
			appId: 1,
			privateKey: await testPem(),
			owner: "octo-org",
			runnerGroupId: 7,
		});
		await expect(
			tom.updateAccountPool("ci", { runners: [{ ...kind(SMALL), integration: theirs.githubRunners.id }] }),
		).rejects.toMatchObject({ code: "not_found" });
		// A call refused for its name changes no kinds.
		await expect(tom.updateAccountPool("ci", { name: "default", runners: [] })).rejects.toMatchObject({
			code: "conflict",
		});
		expect((await tom.getGithubRunners(githubRunners.id)).pools.map((each) => each.label)).toEqual([
			"kantel-8vcpu",
			"kantel-2vcpu",
		]);
		// The integration's pools never say a pool: one given there is not kept.
		const injected = { ...SMALL, maxRunners: 3, poolId: defaultPool.id } as RunnerPool;
		await tom.updateGithubRunners(githubRunners.id, { pools: [BIG, injected] }).catch(() => undefined);
		expect((await store.githubRunners.get(githubRunners.id))?.pools.map((each) => each.poolId)).toEqual([ci.id, ci.id]);
		// A kind moved to another pool while a write of it was under way isn't moved back by it, whichever call it is.
		await tom.createAccountPool({ name: "moved" });
		const moved = (await tom.listAccountPools({})).items.find((pool) => pool.name === "moved");
		if (moved === undefined) throw new Error("No pool moved");
		const { label, ...small } = SMALL;
		const writes = [
			(maxRunners: number) => tom.updateGithubRunners(githubRunners.id, { pools: [BIG, { ...SMALL, maxRunners }] }),
			(maxRunners: number) => tom.putGithubRunnerKind(githubRunners.id, label, { ...small, maxRunners }),
			(maxRunners: number) => tom.updateGithubRunnerKind(githubRunners.id, label, { maxRunners }),
		];
		for (const [at, write] of writes.entries()) {
			meanwhile.hook = async () => {
				await made.githubRunners.update(githubRunners.id, (current) => ({
					...current,
					pools: current.pools.map((each) => (each.label === label ? { ...each, poolId: moved.id } : each)),
				}));
			};
			await write(at + 2);
			const { pools: after = [] } = (await store.githubRunners.get(githubRunners.id)) ?? {};
			expect(after.map((each) => [each.label, each.poolId, each.maxRunners])).toEqual([
				["kantel-8vcpu", ci.id, 4],
				["kantel-2vcpu", moved.id, at + 2],
			]);
			await tom.updateAccountPool("ci", { runners: [kind(BIG), kind(SMALL)] });
		}
		// One of the deployment's pools that a kind is in (its runners use the shared hosts) isn't deleted either.
		const shared = await root.createPool({ name: "shared-ci" });
		await made.githubRunners.update(githubRunners.id, (current) => ({
			...current,
			pools: current.pools.map((each) => (each.label === SMALL.label ? { ...each, poolId: shared.id } : each)),
		}));
		await expect(root.deletePool("shared-ci")).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining("a GitHub runner kind"),
		});
		await tom.updateAccountPool("ci", { runners: [kind(BIG), kind(SMALL)] });
		await root.deletePool("shared-ci");
		// A pool with kinds in it isn't deleted, hosts or none; emptied, it is.
		await tom.createAccountPool({ name: "spare" });
		await tom.updateAccountPool("spare", { runners: [kind(SMALL)] });
		await expect(tom.deleteAccountPool("spare")).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining("the GitHub runner kind kantel-2vcpu"),
		});
		await tom.updateAccountPool("spare", { runners: [] });
		await tom.deleteAccountPool("spare");
		await tom.updateAccountPool("ci", { runners: [] });
		expect((await tom.getGithubRunners(githubRunners.id)).pools).toEqual([]);
		// The empty list the integration now answers is one its pools take back.
		expect((await tom.updateGithubRunners(githubRunners.id, { pools: [], enabled: false })).pools).toEqual([]);
	});

	it("returns status and shown jobs from listGithubRunners when requested, and caps ended jobs at 20 while keeping all active", async () => {
		const store = createMemoryStore();
		const api = createComputeApi({
			store,
			backend: createStubBackend(),
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", email: "tom@example.com" }),
			fetch: async () => new Response(null, { status: 204 }),
			githubRunners: { log: () => undefined },
			templates: true,
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		await tom.createTemplate({ name: "ci", spec: { setup: "true" } });
		const { githubRunners } = await tom.createGithubRunners({
			name: "ci",
			appId: 1,
			privateKey: await testPem(),
			owner: "octo-org",
			runnerGroupId: 7,
			pools: [POOL],
		});
		const base = 1_700_000_000_000;
		// 25 ended jobs (older first), plus 2 waiting and 1 running job.
		for (let i = 1; i <= 25; i++) {
			await store.githubRunnerJobs.put({
				id: `${githubRunners.id}:${i}`,
				integrationId: githubRunners.id,
				accountId: githubRunners.accountId,
				jobId: i,
				runId: i,
				repository: "octo-org/app",
				name: `ended-${i}`,
				labels: [POOL.label],
				pool: POOL.label,
				state: "completed",
				conclusion: "success",
				queuedAt: base + i * 1_000,
				completedAt: base + i * 1_000 + 500,
				updatedAt: base + i * 1_000 + 500,
			});
		}
		for (const active of [
			{ jobId: 101, name: "waiting-1", state: "queued" as const, at: base - 10_000 },
			{ jobId: 102, name: "waiting-2", state: "queued" as const, at: base - 5_000 },
			{ jobId: 103, name: "running-1", state: "in_progress" as const, at: base - 1_000 },
		]) {
			await store.githubRunnerJobs.put({
				id: `${githubRunners.id}:${active.jobId}`,
				integrationId: githubRunners.id,
				accountId: githubRunners.accountId,
				jobId: active.jobId,
				runId: active.jobId,
				repository: "octo-org/app",
				name: active.name,
				labels: [POOL.label],
				pool: POOL.label,
				state: active.state,
				queuedAt: active.at,
				updatedAt: active.at,
			});
		}

		// Plain list omits status and jobs (backwards-compatible default).
		const plain = await tom.listGithubRunners({});
		expect(plain.items).toHaveLength(1);
		expect(plain.items[0]?.status).toBeUndefined();
		expect(plain.items[0]?.jobs).toBeUndefined();

		// Combined list returns status and the exact shown jobs (all 3 active + newest 20 ended = 23).
		const combined = await tom.listGithubRunners({ status: true, jobs: true });
		expect(combined.items).toHaveLength(1);
		expect(combined.items[0]?.status).toMatchObject([{ label: POOL.label, queued: 2, busy: 0, idle: 0, starting: 0 }]);
		const combinedJobs = combined.items[0]?.jobs ?? [];
		expect(combinedJobs).toHaveLength(23);
		expect(combinedJobs.filter((job) => job.state === "queued" || job.state === "in_progress")).toHaveLength(3);
		expect(combinedJobs.filter((job) => job.state === "completed").map((job) => job.id)).toEqual(
			Array.from({ length: 20 }, (_, idx) => String(25 - idx)),
		);

		// Per-connection jobs route returns the exact same bounded slice.
		const direct = await tom.listGithubRunnerJobs(githubRunners.id);
		expect(direct.items).toEqual(combinedJobs);
	});

	it("skips lease writes on idle ticks while still taking the lease when a job is queued", async () => {
		const baseStore = createMemoryStore();
		let integrationUpdates = 0;
		const store: ComputeStore = {
			...baseStore,
			githubRunners: {
				...baseStore.githubRunners,
				async update(id, change) {
					integrationUpdates += 1;
					return baseStore.githubRunners.update(id, change);
				},
			},
		};
		let clock = 1_700_000_000_000;
		const pem = await testPem();
		const sealer = createEphemeralSealer();
		const sealed = await sealer.seal(pem, "githubRunners:ghr_idle:privateKey");
		const webhook = await sealer.seal("secret", "githubRunners:ghr_idle:webhookSecret");
		const record: StoredGithubRunners = {
			id: "ghr_idle",
			accountId: "acc_org",
			name: "idle-org",
			appId: 123,
			installationId: 456,
			owner: "octo-org",
			scope: "organization",
			enabled: true,
			privateKey: sealed,
			webhookSecret: webhook,
			keyId: PRINCIPAL.keyId,
			pools: [{ ...POOL, poolId: "pool_1" }],
			reconcileAt: clock + 60 * 60_000,
			createdAt: clock,
			updatedAt: clock,
		};
		await openAccounts(store, "acc_org");
		await store.githubRunners.put(record);

		const room = { value: 2 };
		const sb = fakeSandboxes(room);
		const runners = createGithubRunners({
			store,
			sealer: () => sealer,
			sandboxes: sb.api,
			principalOf: async () => PRINCIPAL,
			cleanupPrincipalOf: async () => PRINCIPAL,
			roomAt: async () => undefined,
			github: {
				register: async () => ({ runnerId: 1, encodedJitConfig: "jit" }),
				remove: async () => undefined,
				listQueuedJobs: async () => ({ jobs: [] }),
				listFailedDeliveries: async () => [],
				redeliver: async () => undefined,
				listRepositories: async () => [],
				app: async () => ({ name: "test" }),
			} as unknown as Parameters<typeof createGithubRunners>[0]["github"],
			now: () => clock,
		});

		// Multiple idle ticks do 0 lease updates on the integration record.
		integrationUpdates = 0;
		for (let i = 0; i < 4; i++) {
			clock += IDLE_TICK_MS;
			await runners.tick();
		}
		expect(integrationUpdates).toBe(0);

		// Once a job is queued, tick takes and releases the lease normally.
		await store.githubRunnerJobs.put({
			id: `${record.id}:999`,
			integrationId: record.id,
			accountId: record.accountId,
			jobId: 999,
			runId: 999,
			repository: "octo-org/app",
			name: "build",
			labels: [POOL.label],
			pool: POOL.label,
			state: "queued",
			queuedAt: clock,
			updatedAt: clock,
		});
		await runners.tick();
		expect(integrationUpdates).toBeGreaterThanOrEqual(2);
	});
});
