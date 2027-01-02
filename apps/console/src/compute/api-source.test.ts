// The compute console's API source against the real compute API, in process: `@kantel/compute`'s `createComputeApi`
// over its stub backend, with `fetch` handing each call straight to the API. Each test opens its own API and closes it
// after. Lifecycle calls answer as soon as the work is under way, so a test waits for `api.service.idle()` before it
// looks at a settled state.

import { createKantelClient } from "@kantel/api/sdk";
import {
	type AuthenticatePerson,
	type BackendHost,
	type ComputeApi,
	createComputeApi,
	type PersonIdentity,
	type SandboxBackend,
} from "@kantel/compute";
import { createStubBackend, STUB_HOST_ID } from "@kantel/compute/stub";
import { KantelError } from "@kantel/contracts";
import { type ComputeSource, FilesRefusedError, FileThereError, FileTooLargeError, sandboxActions } from "@kantel/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiCompute } from "./api-source.ts";
import { sandboxMeans } from "./live-usage.ts";
import { shapesOf } from "./source/sandbox-records.ts";
import { SCREENS_NOT_SERVED } from "./source/sandboxes.ts";

const ORIGIN = "https://kantel.test";

/** People the authenticator knows, by their whole `authorization` header. */
const PEOPLE: Readonly<Record<string, PersonIdentity>> = {
	"Bearer person-ada": { userId: "u_ada", name: "Ada", superAdmin: true },
	"Bearer person-bob": { userId: "u_bob", name: "Bob" },
};

const authenticatePerson: AuthenticatePerson = async (request) => PEOPLE[request.headers.get("authorization") ?? ""];

const opened: ComputeApi[] = [];

afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

/** A 404 as a gateway answers one, for a path no route serves. */
const notFound = (): Response =>
	new Response(JSON.stringify({ error: { code: "not_found", message: "No such route" } }), {
		status: 404,
		headers: { "content-type": "application/json" },
	});

/** A fresh API, and a `fetch` that hands each call to it. */
function setup(
	options: {
		accountHosts?: boolean;
		authenticatePerson?: AuthenticatePerson;
		backend?: SandboxBackend;
		baseImages?: Parameters<typeof createComputeApi>[0]["baseImages"];
		sandboxDomain?: string;
		stickyDisks?: boolean;
		templates?: boolean;
		githubRunners?: Parameters<typeof createComputeApi>[0]["githubRunners"];
		mounts?: Parameters<typeof createComputeApi>[0]["mounts"];
		publicUrl?: string;
	} = {},
) {
	const { backend = createStubBackend(), ...rest } = options;
	const api = createComputeApi({
		backend,
		authenticatePerson,
		...rest,
		// Webhook deliveries and telemetry exports: every endpoint takes them.
		fetch: async () => new Response(null, { status: 204 }),
	});
	opened.push(api);
	const fetchApi: typeof fetch = async (input, init) => {
		const request =
			typeof input === "string" || input instanceof URL
				? new Request(new URL(input, ORIGIN), init)
				: new Request(input, init);
		return (await api.fetch(request)) ?? notFound();
	};
	return { api, fetchApi };
}

/** The console's source as `token` signs in. */
function open(fetchApi: typeof fetch, token = "person-ada", onUnauthenticated?: () => void): Promise<ComputeSource> {
	return apiCompute({
		headers: () => ({ authorization: `Bearer ${token}` }),
		fetch: fetchApi,
		...(onUnauthenticated === undefined ? {} : { onUnauthenticated }),
	});
}

/** The viewer's personal account's ID. */
async function personalAccount(source: ComputeSource): Promise<string> {
	const [personal] = await source.accounts.list();
	if (personal === undefined) throw new Error("No personal account");
	return personal.id;
}

describe("apiCompute", () => {
	it("rejects when the API answers 404 to everything", async () => {
		await expect(apiCompute({ fetch: async () => notFound() })).rejects.toMatchObject({ status: 404 });
	});

	it("is self-hosted with no billing by default", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		expect(source.hosting).toBe("self-hosted");
		expect(source.billing).toBeUndefined();
		expect(source.domain).toBe("localhost");
	});

	it("calls onUnauthenticated on a 401", async () => {
		const { fetchApi } = setup();
		const onUnauthenticated = vi.fn();
		let token = "person-ada";
		const source = await apiCompute({
			headers: () => ({ authorization: `Bearer ${token}` }),
			fetch: fetchApi,
			onUnauthenticated,
		});
		expect(onUnauthenticated).not.toHaveBeenCalled();
		token = "person-gone";
		await expect(source.accounts.list()).rejects.toMatchObject({ status: 401 });
		expect(onUnauthenticated).toHaveBeenCalledTimes(1);
	});

	it("opens with a single /v1/whoami call and no feature probes when the gateway reports features", async () => {
		const { fetchApi } = setup({
			accountHosts: true,
			stickyDisks: true,
			templates: true,
		});
		const paths: string[] = [];
		const tracedFetch: typeof fetch = (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			paths.push(new URL(url, ORIGIN).pathname);
			return fetchApi(input, init);
		};

		const adminSource = await open(tracedFetch, "person-ada");
		expect(paths).toEqual(["/v1/whoami"]);
		expect(adminSource.hosts).toBeDefined();
		expect(adminSource.stickyDisks).toBeDefined();
		expect(adminSource.templates).toBeDefined();
		expect(adminSource.mounts).toBeUndefined();
		expect(adminSource.images).toBeUndefined();
		// Viewer and accounts are available immediately from `/v1/whoami` without extra round trips.
		expect(adminSource.accounts.initialViewer).toEqual({
			id: "u_ada",
			name: "Ada",
			email: "",
			superAdmin: true,
			sharedHosts: true,
		});
		expect(adminSource.accounts.initialAccounts?.map((a) => a.kind)).toEqual(["personal"]);

		paths.length = 0;
		const memberSource = await open(tracedFetch, "person-bob");
		expect(paths).toEqual(["/v1/whoami"]);
		expect(memberSource.hosts).toBeUndefined();
		expect(memberSource.ownHosts).toBeDefined();
		expect(memberSource.stickyDisks).toBeDefined();
		expect(memberSource.templates).toBeDefined();
	});

	it("offers GitHub runners only where the gateway says it has them", async () => {
		expect((await open(setup().fetchApi)).runners).toBeUndefined();
		expect((await open(setup({ githubRunners: {}, templates: true }).fetchApi)).runners).toBeDefined();
	});

	it("changes a kind of runner without losing what the page doesn't show, or touching the others", async () => {
		const { fetchApi } = setup({ githubRunners: {}, templates: true, accountHosts: true });
		const ada = createKantelClient({
			baseUrl: `${ORIGIN}/v1`,
			fetch: fetchApi,
			headers: () => ({ authorization: "Bearer person-ada" }),
		});
		const { runners, accounts } = await open(fetchApi);
		const [account] = await accounts.list();
		if (runners === undefined || account === undefined) throw new Error("No runners with them on");
		await ada.createTemplate({ name: "ci", spec: { setup: "true" } });
		const pair = await crypto.subtle.generateKey(
			{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
			true,
			["sign", "verify"],
		);
		const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
		const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
		const { connection, webhookSecret } = await runners.connect({
			accountId: account.id,
			owner: "octo-org",
			appId: 7,
			privateKey: new Blob([pem]),
			runnerGroupId: 1,
		});
		expect(webhookSecret).not.toBe("");
		const hidden = { runnerCommand: "./run.sh", repositories: ["octo-org/app"] };
		const resources = { vcpus: 2, memoryMb: 4096 };
		await ada.putGithubRunnerKind(connection.id, "small", { template: "ci", resources, ...hidden });
		await runners.addKind(connection.id, "large", { template: "ci", vcpus: 4, memoryMb: 8192, maxRunners: 2 });
		await runners.changeKind(connection.id, "small", { maxRunners: 5 });

		const [read] = await runners.list(account.id);
		expect(read?.kinds.map((kind) => [kind.label, kind.vcpus, kind.maxRunners])).toEqual([
			["small", 2, 5],
			["large", 4, 2],
		]);
		expect((await ada.getGithubRunners(connection.id)).pools[0]).toMatchObject(hidden);
		await runners.removeKind(connection.id, "small");
		expect((await runners.list(account.id))[0]?.kinds.map((kind) => kind.label)).toEqual(["large"]);
	});

	it("polls runners with status and jobs in one request, and falls back on older gateways that omit them", async () => {
		const { fetchApi } = setup({ githubRunners: {}, templates: true, accountHosts: true });
		const requests: string[] = [];
		const tracedFetch: typeof fetch = (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const parsed = new URL(url, ORIGIN);
			requests.push(`${parsed.pathname}${parsed.search}`);
			return fetchApi(input, init);
		};
		const { runners, accounts } = await open(tracedFetch);
		const [account] = await accounts.list();
		if (runners === undefined || account === undefined) throw new Error("No runners with them on");
		const pair = await crypto.subtle.generateKey(
			{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
			true,
			["sign", "verify"],
		);
		const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
		const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
		await runners.connect({
			accountId: account.id,
			owner: "octo-org",
			appId: 7,
			privateKey: new Blob([pem]),
			runnerGroupId: 1,
		});

		// New gateway: 1 request returns every connection with its status and jobs.
		requests.length = 0;
		const listed = await runners.list(account.id);
		expect(requests).toEqual([`/v1/github-runners?account=${account.id}&status=true&jobs=true`]);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.jobs).toEqual([]);

		// Older gateway that ignores status=true&jobs=true: falls back to GET /v1/github-runners/{id}.
		const olderRequests: string[] = [];
		const olderFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const parsed = new URL(url, ORIGIN);
			olderRequests.push(`${parsed.pathname}${parsed.search}`);
			const response = await fetchApi(input, init);
			if (parsed.pathname === "/v1/github-runners" && (init?.method ?? "GET") === "GET" && response.ok) {
				const body = (await response.json()) as { items: Record<string, unknown>[] };
				const stripped = body.items.map(({ status: _s, jobs: _j, ...rest }) => rest);
				return Response.json({ items: stripped }, { status: response.status });
			}
			return response;
		};
		const olderSource = await open(olderFetch);
		olderRequests.length = 0;
		const olderListed = await olderSource.runners?.list(account.id);
		expect(olderListed).toHaveLength(1);
		expect(olderListed?.[0]?.jobs).toBeUndefined();
		expect(olderRequests).toHaveLength(2);
		expect(olderRequests[0]).toBe(`/v1/github-runners?account=${account.id}&status=true&jobs=true`);
		expect(olderRequests[1]).toMatch(/^\/v1\/github-runners\/ghr_/);
	});

	it("falls back to parallel feature probes when an older gateway omits caller.features", async () => {
		const { fetchApi } = setup({
			stickyDisks: true,
			templates: true,
		});
		const paths: string[] = [];
		const olderGatewayFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const pathname = new URL(url, ORIGIN).pathname;
			paths.push(pathname);
			const response = await fetchApi(input, init);
			if (pathname === "/v1/whoami" && response.ok) {
				const body = (await response.json()) as Record<string, unknown>;
				const { features: _omitted, ...withoutFeatures } = body;
				return Response.json(withoutFeatures, { status: response.status });
			}
			return response;
		};

		const source = await open(olderGatewayFetch, "person-ada");
		expect(paths[0]).toBe("/v1/whoami");
		// Probes ran for the older gateway and discovered the enabled features accurately.
		expect(paths.length).toBeGreaterThan(1);
		expect(source.stickyDisks).toBeDefined();
		expect(source.templates).toBeDefined();
		expect(source.mounts).toBeUndefined();
		expect(source.images).toBeUndefined();
	});

	it("aborts initial boot when signal is aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			apiCompute({
				signal: controller.signal,
				fetch: async (_input, init) => {
					if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
					return notFound();
				},
			}),
		).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("an outage of sign-in", () => {
	/** The API with a sign-in that is away for its next `calls` calls. */
	function away(calls: number) {
		const { fetchApi } = setup({
			authenticatePerson: async (request) => {
				if (calls-- > 0) throw new KantelError("unavailable", "Sign-in is unavailable");
				return authenticatePerson(request);
			},
		});
		const onUnauthenticated = vi.fn();
		const opening = () =>
			apiCompute({
				headers: () => ({ authorization: "Bearer person-ada" }),
				fetch: fetchApi,
				onUnauthenticated,
			});
		return {
			opening,
			onUnauthenticated,
			outage: (more: number) => {
				calls = more;
			},
		};
	}

	it("fails a page's read without ending the session", async () => {
		const { opening, onUnauthenticated, outage } = away(0);
		const source = await opening();
		outage(1);
		await expect(source.accounts.list()).rejects.toMatchObject({ status: 503 });
		await expect(source.accounts.list()).resolves.toHaveLength(1);
		expect(onUnauthenticated).not.toHaveBeenCalled();
	});
});

describe("accounts", () => {
	it("lists the personal account, creates an organisation and reads the viewer", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);

		const [personal, ...others] = await source.accounts.list();
		expect(others).toEqual([]);
		expect(personal).toMatchObject({ kind: "personal", role: "owner", members: 1 });

		const organisation = await source.accounts.createOrganisation({ name: "Analytical Engines", slug: "engines" });
		expect(organisation).toMatchObject({ kind: "organisation", name: "Analytical Engines", role: "owner" });
		// Its people are counted in the list alone: nothing else says how many there are.
		expect(organisation.members).toBeUndefined();
		expect((await source.accounts.list()).find(({ id }) => id === organisation.id)?.members).toBe(1);
		const accounts = await source.accounts.list();
		expect(accounts.map((account) => account.kind)).toEqual(["personal", "organisation"]);
		expect(accounts[1]?.id).toBe(organisation.id);

		expect(await source.accounts.viewer()).toEqual({
			id: "u_ada",
			name: "Ada",
			email: "",
			superAdmin: true,
			sharedHosts: true,
		});
	});
});

describe("sandboxes", () => {
	it("says why a running microVM's guest agent isn't answering, and offers Recover rather than connecting", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, name: "frozen", kind: "microvm" });
		await api.service.idle();
		const reason = "Its guest agent hasn't answered for 60 seconds: it is out of memory (7.9 GB of 8.0 GB in use)";
		await api.service.reportHealth(STUB_HOST_ID, made.id, "unresponsive", reason, 1_000);
		const [listed] = await source.sandboxes.list(accountId);
		expect(listed?.state).toBe("running");
		expect(listed?.unresponsive).toContain("out of memory");
		expect(listed?.nextStep).toBe("recover");
		expect(sandboxActions("running", listed?.unresponsive !== undefined)).toMatchObject({
			connect: false,
			fork: false,
			stop: true,
			recover: true,
		});
		await api.service.reportHealth(STUB_HOST_ID, made.id, undefined, undefined, 2_000);
		const [answering] = await source.sandboxes.list(accountId);
		expect(answering?.unresponsive).toBeUndefined();
		expect(sandboxActions("running", false)).toMatchObject({ connect: true, recover: false });
	});

	it("shows a sandbox lost with its host as lost, with why, and nothing of the machine that's gone", async () => {
		const { fetchApi } = setup();
		const source = await open(async (input, init) => {
			const response = await fetchApi(input, init);
			if (!/\/sandboxes(\?|$)/.test(new Request(new URL(String(input), ORIGIN)).url)) return response;
			const body = (await response.json()) as { items?: object[] };
			const lost = { state: "lost", reason: "its host was counted as lost", hostReachable: false };
			const items = body.items?.map((item) => ({ ...item, ...lost }));
			return Response.json(items === undefined ? body : { ...body, items }, { status: response.status });
		});
		const accountId = await personalAccount(source);
		await source.sandboxes.create({ accountId, name: "gone", kind: "microvm" });
		const [gone] = await source.sandboxes.list(accountId);
		expect(gone).toMatchObject({ state: "lost", error: "Its host was counted as lost." });
		// Host unreachable would offer a Stop, and an outdated base a restart: the API refuses both.
		expect(gone).not.toHaveProperty("hostUnreachable");
		expect(gone).not.toHaveProperty("base");
	});

	it("says a sandbox's host isn't connected, and offers only Stop", async () => {
		let connected = true;
		const backend = Object.assign(createStubBackend(), { hostConnected: async () => connected });
		const { api, fetchApi } = setup({ backend });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		await source.sandboxes.create({ accountId, name: "away", kind: "microvm" });
		await api.service.idle();
		const [reached] = await source.sandboxes.list(accountId);
		expect(reached?.hostUnreachable).toBeUndefined();

		connected = false;
		const [away] = await source.sandboxes.list(accountId);
		expect(away).toMatchObject({ state: "running", hostUnreachable: true });
		expect(sandboxActions("running", false, away?.hostUnreachable === true)).toEqual({
			connect: false,
			stop: true,
			pause: false,
			resume: false,
			fork: false,
			recover: false,
		});
	});

	it("creates, lists, stops, resumes, forks and deletes", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		const made = await source.sandboxes.create({ accountId, name: "lab", kind: "isolate" });
		expect(made).toMatchObject({ name: "lab", accountId, kind: "isolate", state: "starting", createdBy: "Ada" });
		expect(made.stopsAt).toBeUndefined();
		await api.service.idle();
		const [listed] = await source.sandboxes.list(accountId);
		expect(listed).toMatchObject({ id: made.id, state: "running", shared: false });
		expect(listed?.hostname).toMatch(/^lab-[a-z0-9]+\.localhost$/);

		expect((await source.sandboxes.stop(made.id)).state).toBe("stopping");
		await api.service.idle();
		const [stopped] = await source.sandboxes.list(accountId);
		expect(stopped?.state).toBe("stopped");
		expect(stopped?.snapshot?.id).toMatch(/^snap_/);
		// When it was taken is the snapshot's own time.
		const snapshot = await api.store.snapshots.get(stopped?.snapshot?.id ?? "");
		expect(stopped?.snapshot?.takenAt).toBe(snapshot?.createdAt);

		expect((await source.sandboxes.resume(made.id)).state).toBe("starting");
		await api.service.idle();

		const fork = await source.sandboxes.fork(made.id);
		expect(fork.id).not.toBe(made.id);
		expect(fork.forkedFrom).toBe(made.id);
		await api.service.idle();
		expect((await source.sandboxes.list(accountId)).map((sandbox) => sandbox.state)).toEqual(["running", "running"]);

		await source.sandboxes.remove(fork.id);
		await api.service.idle();
		expect((await source.sandboxes.list(accountId)).map((sandbox) => sandbox.id)).toEqual([made.id]);
		// Its page reads it as deleted, as it would after the live feed reconnected having missed the deletion.
		expect(await source.sandboxes.get(fork.id)).toMatchObject({ id: fork.id, deleted: true });
		expect(await source.sandboxes.get(made.id)).not.toHaveProperty("deleted");
	});

	it("pauses a microVM keeping its memory, where the API says it can be, and lists what happened to it", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const { id: accountId } = await source.accounts.createOrganisation({ name: "Lab", slug: "lab" });
		const isolate = await source.sandboxes.create({ accountId, kind: "isolate" });
		const made = await source.sandboxes.create({ accountId, kind: "microvm" });
		await api.service.idle();
		expect((await source.sandboxes.get(isolate.id)).pausable).toBeUndefined();
		expect((await source.sandboxes.get(made.id)).pausable).toBe(true);
		expect((await source.sandboxes.pause(made.id)).state).toBe("stopping");
		await api.service.idle();
		expect((await source.sandboxes.get(made.id)).state).toBe("paused");
		// Its account's, not the person's own, which a list defaults to.
		const { items } = await source.sandboxes.events(made.id, accountId);
		expect(items.map(({ type }) => type)).toEqual(["sandbox.paused", "sandbox.running", "sandbox.created"]);
	});

	it("forks a sandbox in each state its menu offers Fork in, and from a snapshot in its history", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const { id: accountId } = await source.accounts.createOrganisation({ name: "Lab", slug: "lab" });
		const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
		/** What a fork of it holds once it runs, or why there's none. */
		const forked = async (id: string, snapshotId?: string) => {
			expect(sandboxActions((await source.sandboxes.get(id)).state).fork).toBe(true);
			try {
				const fork = await source.sandboxes.fork(id, snapshotId);
				await api.service.idle();
				return (await sdk.readFile(fork.id, { path: "at.txt" })).content;
			} catch (error) {
				return error instanceof Error ? error.message : error;
			}
		};
		for (const kind of ["isolate", "microvm"] as const) {
			const { id } = await source.sandboxes.create({ accountId, kind });
			await api.service.idle();
			const at = (content: string) => sdk.writeFile(id, { path: "at.txt", content });
			// Running, it is copied as it is now, with no snapshot of it or a newer one.
			await at("made");
			expect((await source.sandboxes.get(id)).snapshot).toBeUndefined();
			expect(await forked(id)).toBe("made");
			const { id: early } = await sdk.takeSnapshot(id, {});
			await at("later");
			expect(await forked(id)).toBe("later");
			expect(await forked(id, early)).toBe("made");
			// Stopped, paused or failed, from its newest snapshot, or the one asked for.
			await (kind === "microvm" ? source.sandboxes.pause(id) : source.sandboxes.stop(id));
			await api.service.idle();
			for (const state of [kind === "microvm" ? "paused" : "stopped", "stopped", "error"] as const) {
				await api.store.sandboxes.update(id, (box) => ({ ...box, state }));
				expect(await forked(id)).toBe("later");
				expect(await forked(id, early)).toBe("made");
			}
			await api.store.sandboxes.update(id, (box) => ({ ...box, latestSnapshotId: undefined }));
			expect(await forked(id)).toBe("The sandbox has no snapshot to fork from");
		}
	});

	it("opens only the screen asked for, and says why not where the gateway refuses it", async () => {
		const { api, fetchApi } = setup();
		const asked: string[] = [];
		const source = await open((input, init) => {
			asked.push(new URL(input instanceof Request ? input.url : String(input), ORIGIN).pathname);
			return fetchApi(input, init);
		});
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, kind: "microvm" });
		await api.service.idle();
		asked.length = 0;
		expect((await source.sandboxes.screen(made.id, "desktop")).url).toMatch(/embed=1$/);
		expect(asked).toEqual([`/v1/sandboxes/${made.id}/desktop`]);
		asked.length = 0;
		expect((await source.sandboxes.screen(made.id, "browser")).url).toContain("browser");
		expect(asked).toEqual([`/v1/sandboxes/${made.id}/browser`]);

		const stub = createStubBackend();
		const refuse = (code: "not_supported" | "unavailable") => async (): Promise<never> => {
			throw new KantelError(code, "Not now");
		};
		const screens = async (backend: SandboxBackend) => {
			const { api, fetchApi } = setup({ backend });
			const { sandboxes, ...rest } = await open(fetchApi);
			const box = await sandboxes.create({
				accountId: await personalAccount({ sandboxes, ...rest }),
				kind: "microvm",
			});
			await api.service.idle();
			return Promise.all([sandboxes.screen(box.id, "desktop"), sandboxes.screen(box.id, "browser")]);
		};
		// A deployment that doesn't serve this sandbox's screens refuses them, which each says.
		const refused = { unavailable: SCREENS_NOT_SERVED };
		const no = refuse("not_supported");
		expect(await screens({ ...stub, openDesktop: no, openBrowser: no })).toEqual([refused, refused]);
		// While Chromium starts, the desktop it runs on stands in for it.
		const [, starting] = await screens({ ...createStubBackend(), openBrowser: refuse("unavailable") });
		expect(starting.url).toContain("desktop");
	});

	it("lets a key in for plain ssh only when asked, with the private key Kantel made", async () => {
		const { api, fetchApi } = setup();
		const asked: string[] = [];
		const source = await open(async (input, init) => {
			asked.push(new URL(input instanceof Request ? input.url : String(input), ORIGIN).pathname);
			return fetchApi(input, init);
		});
		const made = await source.sandboxes.create({
			accountId: await personalAccount(source),
			kind: "microvm",
		});
		await api.service.idle();

		// Served by a gateway, the page says to sign the CLI in to it: the gateway is this page's origin.
		expect(source.sandboxes.cliLogin).toBeUndefined();
		vi.stubGlobal("location", { origin: "https://app.kantel.dev" });
		try {
			expect((await open(fetchApi)).sandboxes.cliLogin).toBe("kantel login");
		} finally {
			vi.unstubAllGlobals();
		}

		// Without a public key, Kantel makes a pair: its private half is the download, and the command uses its file.
		const generated = await source.sandboxes.sshKey?.(made.id);
		expect(generated?.privateKey).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n[\s\S]*\n$/);
		expect(generated?.keyFile).toEqual({ name: `kantel-${made.id}`, path: `~/Downloads/kantel-${made.id}` });
		expect(generated?.command).toBe(
			`chmod 600 ~/Downloads/kantel-${made.id} && ssh -i ~/Downloads/kantel-${made.id} -o IdentitiesOnly=yes -p 2222 ${made.id}@ssh.stub.kantel.invalid`,
		);
		expect(generated?.hostKeyFingerprint).toBe("SHA256:stub");

		// With one, it's let in as it is and nothing private comes back.
		const given = await source.sandboxes.sshKey?.(made.id, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample ada@laptop");
		expect(given?.privateKey).toBeUndefined();
		expect(given?.keyFile).toBeUndefined();
		expect(given?.command).toBe(`ssh -p 2222 ${made.id}@ssh.stub.kantel.invalid`);
		expect(asked.filter((path) => path.endsWith("/ssh"))).toHaveLength(2);
	});

	it("lists a microVM's busiest processes through the API, and none where its host or guest agent can't", async () => {
		const stub = createStubBackend();
		const asked: { id: string; limit: number }[] = [];
		const listing: SandboxBackend = {
			...stub,
			processes: async (id, limit) => {
				asked.push({ id, limit });
				return {
					processes: [
						{ pid: 812, command: "yes", cpuPercent: 99.5, memoryBytes: 1_048_576 },
						{ pid: 1, command: "/sbin/kantel-init", cpuPercent: 0, memoryBytes: 4_194_304 },
					],
					total: 14,
				};
			},
		};
		const { api, fetchApi } = setup({ backend: listing });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, kind: "microvm" });
		await api.service.idle();
		const processes = source.sandboxes.processes;
		if (processes === undefined) throw new Error("No processes");
		expect(await processes(made.id)).toEqual([
			{ pid: 812, command: "yes", cpuPercent: 99.5, memoryBytes: 1_048_576 },
			{ pid: 1, command: "/sbin/kantel-init", cpuPercent: 0, memoryBytes: 4_194_304 },
		]);
		expect(asked).toEqual([{ id: made.id, limit: 10 }]);

		// A backend that can't list them (an older host or guest agent answers the same `not_supported`): none, not an
		// error, so the dialog says its host can't list them yet.
		const older = setup();
		const olderSource = await open(older.fetchApi);
		const olderBox = await olderSource.sandboxes.create({
			accountId: await personalAccount(olderSource),
			kind: "microvm",
		});
		await older.api.service.idle();
		await expect(olderSource.sandboxes.processes?.(olderBox.id)).resolves.toBeUndefined();

		// A gateway from before the route answers 404: none too.
		const before = await open(async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), ORIGIN);
			return url.pathname.endsWith("/processes") ? notFound() : fetchApi(input, init);
		});
		await expect(before.sandboxes.processes?.(made.id)).resolves.toBeUndefined();

		// Anything else fails, for the dialog to offer to try again.
		const failing = await open(async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), ORIGIN);
			return url.pathname.endsWith("/processes")
				? Response.json({ error: { code: "unavailable", message: "The host isn't connected" } }, { status: 503 })
				: fetchApi(input, init);
		});
		await expect(failing.sandboxes.processes?.(made.id)).rejects.toThrow("The host isn't connected");
	});

	it("shows what the host gave a microVM", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, kind: "microvm" });
		await api.service.idle();
		const [listed] = await source.sandboxes.list(accountId);
		expect(listed).toMatchObject({ id: made.id, resources: { vcpus: 4, memoryGb: 2, diskGb: 20 } });
	});

	it("shows a custom-shape microVM and a fork as their shape while they start, never a sample size", async () => {
		const stub = createStubBackend();
		// Creates and forks are held as a host restoring or copying a big machine holds them, so they're read while they start.
		let holding = false;
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const backend: SandboxBackend = {
			...stub,
			create: async (spec) => {
				if (holding) await held;
				return stub.create(spec);
			},
			fork: async (source, targets) => {
				await held;
				return stub.fork(source, targets);
			},
		};
		const { api, fetchApi } = setup({ backend });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const big = { vcpus: 4, memoryMb: 16_384 };
		const running = await source.sandboxes.create({ accountId, kind: "microvm", shape: big });
		await api.service.idle();
		holding = true;
		try {
			const made = await source.sandboxes.create({ accountId, kind: "microvm", shape: big });
			const fork = await source.sandboxes.fork(running.id);
			const listed = await source.sandboxes.list(accountId);
			const starting = listed.find((box) => box.id === made.id);
			// No size names 4 vCPU and 16 GB, and its host hasn't said: its shape, not a sample size.
			expect(starting).toMatchObject({ state: "starting", shape: { vcpus: 4, memoryGb: 16 } });
			expect(starting).not.toHaveProperty("resources");
			// A fork has its source's machine, disk and all, from the moment it's made.
			const forked = listed.find((box) => box.id === fork.id);
			expect(forked).toMatchObject({ state: "starting", resources: { vcpus: 4, memoryGb: 16 } });
			expect(forked).not.toHaveProperty("size");
		} finally {
			release();
		}
		await api.service.idle();
		for (const box of await source.sandboxes.list(accountId)) {
			expect(box).toMatchObject({ state: "running", resources: { vcpus: 4, memoryGb: 16 } });
		}
	});

	it("keeps whether hosts make shapes off the presets, as the API says", () => {
		const microvm = {
			vcpus: { min: 1, max: 8, step: 1, default: 2 },
			memoryMb: { min: 512, max: 16_384, step: 512, default: 4096 },
			memoryMbPerVcpu: { min: 512, max: 8192 },
			presets: [{ name: "default" as const, vcpus: 2, memoryMb: 4096, diskGb: 20 }],
		};
		const isolate = { memoryMb: { min: 128, max: 512, step: 64, default: 256 }, enforced: false };
		// Older hosts only: the presets alone.
		const older = shapesOf({ isolate, microvm: { ...microvm, custom: false } });
		expect(older.microvm.custom).toBe(false);
		const current = shapesOf({ isolate, microvm: { ...microvm, custom: true } });
		expect(current.microvm.custom).toBe(true);
		expect(current.microvm.available).toBeUndefined();
		// No host for microVMs: the sample's ranges stand in, but no microVM may be made from them.
		const none = shapesOf({ isolate });
		expect(none.microvm.available).toBe(false);
		expect(none.isolate.memoryMb).toEqual(isolate.memoryMb);
	});

	it("keeps the disk a microVM may ask for, and none where no host takes a disk off its presets", () => {
		const microvm = {
			vcpus: { min: 1, max: 8, step: 1, default: 2 },
			memoryMb: { min: 512, max: 16_384, step: 512, default: 4096 },
			memoryMbPerVcpu: { min: 512, max: 8192 },
			presets: [{ name: "default" as const, vcpus: 2, memoryMb: 4096, diskGb: 20 }],
			custom: true,
		};
		const isolate = { memoryMb: { min: 128, max: 512, step: 64, default: 256 }, enforced: false };
		const disk = { min: 10, max: 300, step: 1, default: 20 };
		expect(shapesOf({ isolate, microvm: { ...microvm, diskGb: disk } }).microvm.diskGb).toEqual(disk);
		expect(shapesOf({ isolate, microvm }).microvm).not.toHaveProperty("diskGb");
	});

	it("asks for the shape the sliders chose, and reads what may be chosen from the API", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const shapes = await source.sandboxes.shapes?.(accountId);
		expect(shapes?.isolate.memoryMb).toEqual({ min: 128, max: 512, step: 64, default: 256 });
		expect(shapes?.microvm.presets.map((preset) => preset.name)).toEqual(["small", "default", "large", "xlarge"]);
		// Self-hosted: no price.
		expect(shapes?.rates).toBeUndefined();
		const custom = await source.sandboxes.create({ accountId, kind: "microvm", shape: { vcpus: 3, memoryMb: 6144 } });
		const isolate = await source.sandboxes.create({ accountId, kind: "isolate", shape: { vcpus: 0, memoryMb: 384 } });
		await api.service.idle();
		expect(await source.sandboxes.get(custom.id)).toMatchObject({ resources: { vcpus: 3, memoryGb: 6 } });
		expect(await source.sandboxes.get(isolate.id)).toMatchObject({ resources: { vcpus: 0, memoryGb: 0.375 } });
	});

	it("sends no resources for a template's microVM whose sliders weren't moved, so the template's own apply", async () => {
		const { fetchApi } = setup();
		const sent: Record<string, unknown>[] = [];
		const recording: typeof fetch = async (input, init) => {
			const request = new Request(new URL(String(input instanceof Request ? input.url : input), ORIGIN), init);
			if (request.method === "POST" && new URL(request.url).pathname.endsWith("/sandboxes")) {
				sent.push((await request.clone().json()) as Record<string, unknown>);
			}
			return fetchApi(request);
		};
		const source = await open(recording);
		const accountId = await personalAccount(source);
		// The stub deployment has no such template: only what was sent matters here.
		await source.sandboxes.create({ accountId, kind: "microvm", templateId: "tpl_any" }).catch(() => undefined);
		await source.sandboxes
			.create({ accountId, kind: "microvm", shape: { vcpus: 4, memoryMb: 8192 }, templateId: "tpl_any" })
			.catch(() => undefined);
		expect(sent).toHaveLength(2);
		expect(sent[0]).toMatchObject({ type: "microvm", template: "tpl_any" });
		expect(sent[0]).not.toHaveProperty("resources");
		expect(sent[1]).toMatchObject({ type: "microvm", template: "tpl_any", resources: { vcpus: 4, memoryMb: 8192 } });
	});

	it("asks for a microVM's disk where one was chosen, and none where the shape has none", async () => {
		const { fetchApi } = setup();
		const sent: Record<string, unknown>[] = [];
		const recording: typeof fetch = async (input, init) => {
			const request = new Request(new URL(String(input instanceof Request ? input.url : input), ORIGIN), init);
			if (request.method === "POST" && new URL(request.url).pathname.endsWith("/sandboxes")) {
				sent.push((await request.clone().json()) as Record<string, unknown>);
			}
			return fetchApi(request);
		};
		const source = await open(recording);
		const accountId = await personalAccount(source);
		// Only what was sent matters here, whatever the stub backend makes of it.
		await source.sandboxes
			.create({ accountId, kind: "microvm", shape: { vcpus: 4, memoryMb: 8192, diskGb: 80 } })
			.catch(() => undefined);
		await source.sandboxes
			.create({ accountId, kind: "microvm", shape: { vcpus: 4, memoryMb: 8192 } })
			.catch(() => undefined);
		await source.sandboxes
			.create({ accountId, kind: "isolate", shape: { vcpus: 0, memoryMb: 256 } })
			.catch(() => undefined);
		expect(sent).toHaveLength(3);
		expect(sent[0]).toMatchObject({ type: "microvm", resources: { vcpus: 4, memoryMb: 8192, diskGb: 80 } });
		expect(sent[1]).toMatchObject({ type: "microvm", resources: { vcpus: 4, memoryMb: 8192 } });
		expect(sent[1]?.resources).not.toHaveProperty("diskGb");
		expect(sent[2]).toMatchObject({ type: "isolate", resources: { memoryMb: 256 } });
		expect(sent[2]?.resources).not.toHaveProperty("diskGb");
	});

	it("reads one for its page, sets its auto-stop, and reads its live files and a failed command's output", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, name: "page", kind: "isolate" });
		await api.service.idle();

		expect(await source.sandboxes.get(made.id)).toMatchObject({ id: made.id, name: "page", state: "running" });
		const set = source.sandboxes.setAutoStop;
		if (set === undefined) throw new Error("No setAutoStop");
		expect((await set(made.id, 60)).stopsAt).toBeGreaterThan(Date.now());
		expect((await set(made.id, undefined)).stopsAt).toBeUndefined();

		const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
		await sdk.writeFile(made.id, { path: "work/readme.txt", content: "Hello" });
		const files = source.sandboxes.files;
		if (files === undefined) throw new Error("No files");
		const folder = await files.list(made.id, "workspace/work");
		expect(folder.items.map((entry) => [entry.kind, entry.path])).toEqual([["file", "workspace/work/readme.txt"]]);
		expect(folder.more).toBeUndefined();
		// A long folder is read a page at a time, the API's longest, each when it's asked for: the next one's refusal is one
		// too (the folder went meanwhile).
		const asked: string[] = [];
		const long = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input), ORIGIN);
			if (!url.pathname.endsWith("/files/list")) return fetchApi(input, init);
			asked.push(`${url.searchParams.get("limit")} ${url.searchParams.get("cursor")}`);
			if (asked.length === 3) {
				return Response.json({ error: { code: "not_found", message: "no such directory" } }, { status: 404 });
			}
			const entry = { name: `f${asked.length}`, path: `/home/user/f${asked.length}`, kind: "file", size: 1 };
			return Response.json({ items: [entry], nextCursor: `c${asked.length}` });
		});
		const first = await long.sandboxes.files?.list(made.id, "home/user");
		expect(first?.items.map(({ path }) => path)).toEqual(["home/user/f1"]);
		expect(asked).toEqual(["500 null"]);
		const second = await first?.more?.();
		expect(second?.items.map(({ path }) => path)).toEqual(["home/user/f2"]);
		await expect(second?.more?.()).rejects.toBeInstanceOf(FilesRefusedError);
		expect(asked).toEqual(["500 null", "500 c1", "500 c2"]);
		// A part at a time, as the preview reads it: the bytes asked for, and the whole file's size.
		const text = (part: { bytes: Uint8Array }) => new TextDecoder().decode(part.bytes);
		const whole = await files.read(made.id, "workspace/work/readme.txt", { offset: 0, length: 256 * 1024 });
		expect([text(whole), whole.size]).toEqual(["Hello", 5]);
		const part = await files.read(made.id, "workspace/work/readme.txt", { offset: 1, length: 3 });
		expect([text(part), part.size]).toEqual(["ell", 5]);

		await sdk.runCommand(made.id, { command: "echo fine" });
		await sdk.runCommand(made.id, { command: "echo broken >&2; exit 2" });
		const { items: commands } = await source.sandboxes.history(made.id);
		const failed = commands.find((command) => command.exitCode !== undefined && command.exitCode !== 0);
		const fine = commands.find((command) => command.exitCode === 0);
		// Each with what it printed, whichever way it ended, and who ran it.
		expect(fine).toMatchObject({ state: "exited", stdout: "fine\n", outputCut: false, by: "Ada" });
		expect(failed).toMatchObject({ state: "exited", exitCode: 2, by: "Ada" });
		expect(failed?.stderr).toContain("broken");
		// Brought up to date: those since a time, and those named; an empty `also` is omitted from the query string.
		const newest = commands[0]!;
		const older = commands.at(-1)!;
		const newer = await source.sandboxes.history(made.id, { since: newest.startedAt + 1, also: [older.id] });
		expect(newer.items.map((command) => command.id)).toEqual([older.id]);
		const historyUrls: URL[] = [];
		const traced = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input), "https://kantel.test");
			if (url.pathname.endsWith("/commands")) historyUrls.push(url);
			return fetchApi(input, init);
		});
		// One it has the end of is left out.
		const except = await traced.sandboxes.history(made.id, { since: newest.startedAt, also: [], except: [newest.id] });
		expect(except.items.map((command) => command.id)).not.toContain(newest.id);
		expect(historyUrls.pop()?.searchParams.get("except")).toBe(newest.id);
		const quiet = await traced.sandboxes.history(made.id, { since: newest.startedAt + 1, also: [] });
		expect(quiet.items).toEqual([]);
		expect(historyUrls).toHaveLength(1);
		expect(historyUrls[0]?.searchParams.has("also")).toBe(false);
		expect(historyUrls[0]?.searchParams.get("since")).toBe(String(newest.startedAt + 1));
		// Read and followed by the bytes of the stream.
		const { signal } = new AbortController();
		const end = await source.sandboxes.commandOutput.read(
			made.id,
			fine!.id,
			"stdout",
			{ offset: Number.MAX_SAFE_INTEGER, length: 1 },
			signal,
		);
		expect(end).toMatchObject({ offset: 5, size: 5, truncated: false });
		// Run from the console: answered as it starts, a row of the history from then on, and left to run.
		const run = await source.sandboxes.runCommand?.(made.id, { command: "echo from here" }, "key-1");
		expect(run).toMatchObject({ command: "echo from here", state: "running", by: "Ada" });
		expect((await sdk.getCommand(made.id, run!.id)).id).toBe(run!.id);
		expect((await source.sandboxes.history(made.id)).items.map(({ id }) => id)).toContain(run!.id);
		// Stopped: how it ended, and whether it may still run, by what the API says of it now and not by what it printed.
		const held = await sdk.runCommand(made.id, { command: "sleep 60", detached: true });
		const killed = expect.objectContaining({ state: "killed", exitCode: 137 });
		const stopped = await source.sandboxes.stopCommand?.(made.id, held.id);
		expect(stopped).toEqual(killed);
		expect(stopped).not.toHaveProperty("mayBeRunning");
		const note = "Kantel marked this command killed but couldn't stop it, so it may still be running: no host\n";
		const answering = (more: object) =>
			open(async (input, init) => {
				const answer = await fetchApi(input, init);
				if (init?.method !== "DELETE") return answer;
				return Response.json({ ...(await answer.json()), stderr: note, ...more });
			});
		const untold = await answering({ mayBeRunning: true });
		expect(await untold.sandboxes.stopCommand?.(made.id, held.id)).toMatchObject({ mayBeRunning: true });
		const told = await answering({});
		expect(await told.sandboxes.stopCommand?.(made.id, held.id)).not.toHaveProperty("mayBeRunning");
		const rest = await source.sandboxes.commandOutput.follow(made.id, fine!.id, { stdout: 2, stderr: 0 }, signal);
		expect(rest.end).toMatchObject({ state: "exited", exitCode: 0 });
		expect(new TextDecoder().decode(rest.stdout?.bytes)).toBe("ne\n");
	});

	it("reads a path the sandbox refuses (outside an isolate's /workspace) as a refusal, and a failure as a failure", async () => {
		const { api, fetchApi } = setup();
		const plain = await open(fetchApi);
		const accountId = await personalAccount(plain);
		const made = await plain.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		// The host's answers for an isolate, as the gateway passes them on: `invalid` for a path outside /workspace,
		// `not_found` for one that isn't there, and `unavailable` when it can't reach the host.
		const answers: Record<string, { status: number; code: string; message: string }> = {
			"/": { status: 400, code: "invalid", message: "/ is outside /workspace, an isolate's only files" },
			"/workspace/gone": { status: 404, code: "not_found", message: "no directory /workspace/gone" },
			"/workspace": { status: 503, code: "unavailable", message: "The host isn't connected" },
		};
		const source = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : String(input), ORIGIN);
			const answer = answers[url.searchParams.get("path") ?? ""];
			if (!url.pathname.endsWith("/files/list") || answer === undefined) return fetchApi(input, init);
			return Response.json({ error: { code: answer.code, message: answer.message } }, { status: answer.status });
		});
		const files = source.sandboxes.files;
		if (files === undefined) throw new Error("No files");
		const outside = await files.list(made.id, "").catch((error: unknown) => error);
		expect(outside).toBeInstanceOf(FilesRefusedError);
		expect((outside as Error).message).toBe("/ is outside /workspace, an isolate's only files");
		await expect(files.list(made.id, "workspace/gone")).rejects.toBeInstanceOf(FilesRefusedError);
		// A host that's away is worth trying again: not a refusal.
		const away = await files.list(made.id, "workspace").catch((error: unknown) => error);
		expect(away).toBeInstanceOf(Error);
		expect(away).not.toBeInstanceOf(FilesRefusedError);
	});
});

describe("templates", () => {
	it("changes a description alone without a new version, and makes the next one only for a changed spec", async () => {
		const { api, fetchApi } = setup({ templates: true });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const templates = source.templates;
		if (templates === undefined) throw new Error("Templates aren't offered.");
		const spec = {
			image: { kind: "kantel-base" },
			base: { image: "kantel/sandbox", channel: "stable" },
			vcpus: 2,
			memoryMb: 4096,
			env: { APP_MODE: "one" },
			grants: [],
		} as const;
		const made = await templates.create({ accountId, name: "web", spec });
		await api.service.idle();

		const described = await templates.update(made.id, { description: "The web app" });
		expect(described).toMatchObject({ version: 1, name: "web", description: "The web app" });
		expect(await templates.versions(made.id)).toHaveLength(1);
		const cleared = await templates.update(made.id, { description: "" });
		expect(cleared.description).toBeUndefined();

		const changed = await templates.update(made.id, { spec: { ...spec, env: { APP_MODE: "two" } } });
		expect(changed).toMatchObject({ version: 2, name: "web", spec: { env: { APP_MODE: "two" } } });
		expect((await templates.versions(made.id)).map((entry) => entry.version)).toEqual([2, 1]);
		await api.service.idle();
	});

	it("lists the base channels the deployment publishes, with the digests each has published", async () => {
		const { api, fetchApi } = setup({ templates: true });
		const source = await open(fetchApi);
		const templates = source.templates;
		if (templates === undefined) throw new Error("Templates aren't offered.");
		expect(await templates.bases()).toEqual([]);
		const first = `sha256:${"1".repeat(64)}`;
		const second = `sha256:${"2".repeat(64)}`;
		await api.service.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: first });
		await api.service.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: second });
		const [stable, ...others] = await templates.bases();
		expect(others).toEqual([]);
		expect(stable).toMatchObject({ image: "kantel/sandbox", channel: "stable", digest: second });
		expect(stable?.history.map((release) => release.digest)).toEqual([second, first]);
		await api.service.idle();
	});
});

describe("a file put in a running sandbox", () => {
	/** The page's `XMLHttpRequest`, whose every request goes to `to`; `sent` is how many of them there were. */
	function uploading(to: (input: string, init: RequestInit) => Promise<Response>) {
		const requests: string[] = [];
		vi.stubGlobal(
			"XMLHttpRequest",
			class {
				readonly upload: { onprogress?: (event: { loaded: number }) => void } = {};
				onload?: () => void;
				onerror?: () => void;
				onabort?: () => void;
				status = 0;
				responseText = "";
				link = "";
				open(method: string, link: string) {
					requests.push(`${method} ${link.replace(/kfu_.*/, "kfu")}`);
					this.link = link;
				}
				setRequestHeader() {}
				abort() {
					this.onabort?.();
				}
				send(body: Blob) {
					this.upload.onprogress?.({ loaded: body.size });
					to(this.link, { method: "PUT", body }).then(
						async (response) => {
							this.status = response.status;
							this.responseText = await response.text();
							this.onload?.();
						},
						() => this.onerror?.(),
					);
				}
			},
		);
		return requests;
	}
	const streaming = (): SandboxBackend => {
		const stub = createStubBackend();
		return {
			...stub,
			fileStreams: {
				available: async () => true,
				read: async () => Promise.reject(new Error("nothing is downloaded here")),
				size: async () => 0,
				write: async (sandboxId, path, body, mode, _signal, ifAbsent = false) => {
					const bytes = new Uint8Array(await new Response(body).arrayBuffer());
					return { size: (await stub.writeFile(sandboxId, path, bytes, mode, { ifAbsent })).size };
				},
				extractArchive: async () => Promise.reject(new Error("nothing is extracted here")),
			},
		};
	};
	/** `backend` as one whose hosts are from before a write that leaves what is there. */
	const older = (backend: SandboxBackend): SandboxBackend => {
		const { fileStreams } = backend;
		return {
			...backend,
			writeFile: async (id, path, content, mode, options) => {
				if (options?.ifAbsent === true) throw new KantelError("not_supported", "upgrade kantel-host");
				return backend.writeFile(id, path, content, mode, options);
			},
			...(fileStreams === undefined
				? {}
				: {
						fileStreams: {
							...fileStreams,
							available: async (id, ifAbsent) => ifAbsent !== true && (await fileStreams.available(id)),
						},
					}),
		};
	};
	/** `told`: an answer as the console is given it. */
	async function running(
		backend: SandboxBackend,
		told = async (answer: Response) => answer,
		sends: (input: RequestInfo | URL, init: RequestInit | undefined, to: typeof fetch) => Promise<Response> = (
			input,
			init,
			to,
		) => to(input, init),
	) {
		const { api, fetchApi } = setup({ backend, publicUrl: "https://elsewhere.test" });
		const asked: string[] = [];
		const source = await open(async (input, init) => {
			asked.push(String(input instanceof Request ? input.url : input));
			return told(await sends(input, init, fetchApi));
		});
		const { id } = await source.sandboxes.create({ accountId: await personalAccount(source), kind: "microvm" });
		await api.service.idle();
		const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
		const sent: number[] = [];
		const letGo = new AbortController();
		const put = (path: string, file: Blob, replace = false) =>
			source.sandboxes.files?.upload?.(id, path, file, {
				replace,
				onSent: (bytes) => sent.push(bytes),
				signal: letGo.signal,
			}) as Promise<void>;
		const read = async (path: string) => {
			const part = await source.sandboxes.files?.read(id, path, { offset: 0, length: 16 });
			return { size: part?.size, start: new TextDecoder().decode(part?.bytes) };
		};
		return { fetchApi, put, read, sent, letGo, sdk, id, asked };
	}
	afterEach(() => void vi.unstubAllGlobals());

	it.each([
		["a host that leaves what is there", () => streaming()],
		["a host from before it could", () => older(streaming())],
	])("goes whole, by a signed URL here where it is large, and replaces nothing untold, on %s", async (_, backend) => {
		const { fetchApi, put, read, sent, sdk, id } = await running(backend());
		const requests = uploading(fetchApi);
		const bytes = new Uint8Array([0, 255, 128, 10]);
		await put("home/user/new folder/small.bin", new Blob([bytes]));
		expect((await read("home/user/new folder/small.bin")).size).toBe(4);
		expect(requests).toEqual([]);

		const large = new Blob(["large", new Uint8Array(1024 * 1024)]);
		await put("home/user/large.bin", large);
		expect(requests).toEqual(["PUT /v1/file-urls/kfu"]);
		expect(sent).toEqual([large.size]);
		expect(await read("home/user/large.bin")).toMatchObject({ size: large.size });

		for (const again of [new Blob(["small"]), new Blob(["other", new Uint8Array(1024 * 1024)])]) {
			const was = await read("home/user/large.bin");
			await expect(put("home/user/large.bin", again)).rejects.toBeInstanceOf(FileThereError);
			expect(await read("home/user/large.bin")).toEqual(was);
			await put("home/user/large.bin", again, true);
			expect((await read("home/user/large.bin")).size).toBe(again.size);
		}
		// A folder of that name is no file to replace.
		await expect(put("home/user/new folder", new Blob(["x"]))).rejects.toThrow(
			/There's a folder called new folder|new folder is a directory/,
		);
		// Nor is a link free to take that leads nowhere, which a read of it says isn't there.
		await sdk.runCommand(id, { command: "ln -s /nowhere /home/user/link" });
		const link = async () =>
			(await sdk.listFiles(id, { path: "/home/user" })).items.find(({ name }) => name === "link")?.kind;
		expect(await link()).toBe("symlink");
		await expect(put("home/user/link", new Blob(["x"]))).rejects.toBeInstanceOf(FileThereError);
		expect(await link()).toBe("symlink");
	});

	it("lists no folder to see whether its name is taken, however many files are there", async () => {
		const { put, read, sdk, id, asked } = await running(streaming());
		await sdk.runCommand(id, { command: "mkdir many; for i in $(seq 1000 2200); do echo x > many/f$i; done" });
		asked.length = 0;
		await expect(put("home/user/many/f2200", new Blob(["y"]))).rejects.toBeInstanceOf(FileThereError);
		await put("home/user/many/z", new Blob(["y"]));
		expect(asked.map((url) => new URL(url, "http://here").pathname)).toEqual(
			Array(2).fill(`/v1/sandboxes/${id}/files`),
		);
		expect((await read("home/user/many/f2200")).start).toBe("x\n");
	});

	it("looks first on a Kantel from before a file could be created, which answers that 405 and writes nothing", async () => {
		const { put, read, asked } = await running(streaming(), undefined, async (input, init, fetchApi) => {
			const path = new URL(String(input instanceof Request ? input.url : input), "http://here").pathname;
			if (init?.method !== "POST" || !path.endsWith("/files")) return fetchApi(input, init);
			return Response.json({ error: { code: "invalid", message: "POST is not allowed here" } }, { status: 405 });
		});
		await put("home/user/a", new Blob(["theirs"]));
		await expect(put("home/user/a", new Blob(["ours"]))).rejects.toBeInstanceOf(FileThereError);
		expect((await read("home/user/a")).start).toBe("theirs");
		expect(asked.some((url) => url.includes("/files/list"))).toBe(true);
		await put("home/user/a", new Blob(["ours"]), true);
		expect((await read("home/user/a")).start).toBe("ours");
	});

	it("looks first, then sends a large file again, where its sandbox turns out not to say what is there", async () => {
		// Its host could when the URL was made; the agent in the sandbox is from before, which shows as the file is sent.
		const backend = streaming();
		const { fileStreams } = backend;
		if (fileStreams === undefined) throw new Error("It streams files");
		const { fetchApi, put, read } = await running({
			...backend,
			fileStreams: {
				...fileStreams,
				write: async (id, path, body, mode, signal, ifAbsent) => {
					if (ifAbsent === true) throw new KantelError("not_supported", "its image predates it");
					return fileStreams.write(id, path, body, mode, signal);
				},
			},
		});
		const requests = uploading(fetchApi);
		const large = new Blob(["ours", new Uint8Array(1024 * 1024)]);
		await put("home/user/large.bin", large);
		expect(requests).toHaveLength(2);
		expect((await read("home/user/large.bin")).size).toBe(large.size);
		await expect(put("home/user/large.bin", large)).rejects.toBeInstanceOf(FileThereError);
		expect(requests).toHaveLength(3);
	});

	it("looks first where a Kantel would answer a URL for any upload, as one from before would", async () => {
		const { fetchApi, put, read, asked } = await running(streaming(), async (answer) => {
			if (answer.headers.get("content-type")?.includes("json") !== true) return answer;
			const body = await answer.json();
			if (body !== null && typeof body === "object") delete body.ifAbsent;
			return new Response(JSON.stringify(body), answer);
		});
		const requests = uploading(fetchApi);
		const large = new Blob([new Uint8Array(1024 * 1024 + 1)]);
		await put("home/user/a", new Blob(["theirs"]));
		await expect(put("home/user/a", large)).rejects.toBeInstanceOf(FileThereError);
		expect(requests).toEqual([]);
		expect(asked.some((url) => url.includes("/files/list"))).toBe(true);
		expect((await read("home/user/a")).start).toBe("theirs");
	});

	it("on a host from before it could say, finds one of its name however far down a long folder, reading no further", async () => {
		const { put, sdk, id, asked } = await running(older(createStubBackend()));
		await sdk.runCommand(id, { command: "mkdir many; for i in $(seq 1000 2200); do echo x > many/f$i; done" });
		const lists = () => asked.splice(0).filter((url) => url.includes("/files/list")).length;
		lists();
		await expect(put("home/user/many/f2200", new Blob(["y"]))).rejects.toBeInstanceOf(FileThereError);
		expect(lists()).toBe(3);
		await put("home/user/many/a", new Blob(["y"]));
		expect(lists()).toBe(1);
		await put("home/user/many/z", new Blob(["y"]));
		expect(lists()).toBe(3);
	});

	it("finds one of its name past another whose name isn't text, and is told with something else in its place", async () => {
		// A file called by the byte 0x80 is listed after every ASCII name and before é, and told as U+FFFD, which is after it.
		const { put, read, sdk, id } = await running(older(createStubBackend()), async (answer) =>
			answer.headers.get("content-type")?.includes("json") === true
				? new Response((await answer.text()).replaceAll("\u0080", "\uFFFD"), answer)
				: answer,
		);
		await sdk.runCommand(id, { command: "mkdir many; for i in $(seq 1001 1499); do echo x > many/f$i; done" });
		await sdk.writeFile(id, { path: "/home/user/many/\u0080", content: "x" });
		await sdk.writeFile(id, { path: "/home/user/many/é.txt", content: "kept" });
		await expect(put("home/user/many/é.txt", new Blob(["y"]))).rejects.toBeInstanceOf(FileThereError);
		expect((await read("home/user/many/é.txt")).start).toBe("kept");
		await put("home/user/many/ü.txt", new Blob(["new"]));
		expect((await read("home/user/many/ü.txt")).start).toBe("new");
	});

	it("is left to the CLI where it is large and its host, or a proxy on the way, takes no such file", async () => {
		const large = new Blob([new Uint8Array(1024 * 1024 + 1)]);
		await expect((await running(createStubBackend())).put("home/user/a", large)).rejects.toBeInstanceOf(
			FileTooLargeError,
		);
		const { put, letGo } = await running(streaming());
		let answer = async () => new Response("<html>Too large</html>", { status: 413 });
		uploading(() => answer());
		await expect(put("home/user/a", large)).rejects.toBeInstanceOf(FileTooLargeError);
		answer = async () => Response.json({ error: { code: "exhausted", message: "The disk is full" } }, { status: 429 });
		await expect(put("home/user/a", large)).rejects.toMatchObject({ status: 429, message: "The disk is full" });
		// A host connected to another of the deployment's gateways: the URL is given, and refused once it is used.
		answer = async () => Response.json({ error: { code: "not_supported", message: "Not here" } }, { status: 501 });
		await expect(put("home/user/a", large)).rejects.toBeInstanceOf(FileTooLargeError);
		answer = () => Promise.reject(new TypeError("Failed to fetch"));
		await expect(put("home/user/a", large)).rejects.toBeInstanceOf(TypeError);
		answer = () => new Promise<Response>(() => {});
		const sending = put("home/user/a", large);
		setTimeout(() => letGo.abort(), 20);
		await expect(sending).rejects.toMatchObject({ name: "AbortError" });
	});
});

describe("a running sandbox's downloads", () => {
	it("have the gateway's own link where the sandbox's host streams files, with mounts off, and none where it doesn't", async () => {
		// The stub's host doesn't stream files; this one's does.
		const stub = createStubBackend();
		const streams: SandboxBackend = {
			...stub,
			fileStreams: {
				available: async () => true,
				read: async (sandboxId, path) => {
					const { bytes, size } = await stub.readFile(sandboxId, path);
					return { size, body: new Blob([bytes.slice()]).stream() };
				},
				size: async (sandboxId, path) => (await stub.readFile(sandboxId, path)).size,
				write: async () => Promise.reject(new Error("nothing is uploaded here")),
				extractArchive: async () => Promise.reject(new Error("nothing is extracted here")),
			},
		};
		for (const [backend, body] of [
			[streams, "Hello"],
			[createStubBackend(), undefined],
		] as const) {
			// The public address isn't the one the page is on.
			const { api, fetchApi } = setup({ backend, publicUrl: "https://elsewhere.test" });
			vi.stubGlobal("fetch", fetchApi);
			const source = await open(fetchApi);
			const sandbox = await source.sandboxes.create({ accountId: await personalAccount(source), kind: "microvm" });
			await api.service.idle();
			const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
			await sdk.writeFile(sandbox.id, { path: "my notes.txt", content: "Hello" });
			const link = await source.sandboxes.files?.downloadLink?.(sandbox.id, "home/user/my notes.txt");
			expect(link === undefined ? undefined : await (await fetchApi(link)).text()).toBe(body);
		}
		vi.unstubAllGlobals();
	});

	it("have a link on this page's own gateway, and none where the host or the gateway has no file URLs", async () => {
		const { api, fetchApi } = setup();
		let answer = () => Response.json({}, { status: 500 });
		const source = await open(async (input, init) =>
			String(input instanceof Request ? input.url : input).endsWith("/files/download-url")
				? answer()
				: fetchApi(input, init),
		);
		const sandbox = await source.sandboxes.create({ accountId: await personalAccount(source), kind: "microvm" });
		await api.service.idle();
		const link = async () => source.sandboxes.files?.downloadLink?.(sandbox.id, "home/user/my notes.txt");
		// The public address isn't the one the page is on.
		const url = "https://elsewhere.test/v1/file-urls/kfu_1";
		answer = () => Response.json({ url, method: "GET", path: "/home/user/my notes.txt", expiresAt: 1 });
		const opened = vi.fn(async (_link: string, _init: RequestInit) => new Response(null, { status: opens }));
		vi.stubGlobal("fetch", opened);
		let opens = 200;
		expect(await link()).toBe("/v1/file-urls/kfu_1");
		expect(opened).toHaveBeenCalledWith("/v1/file-urls/kfu_1", { method: "HEAD" });
		// One that wouldn't open is found out here: the browser would only show a download that failed.
		opens = 429;
		await expect(link()).rejects.toThrow("Too many files");
		opens = 503;
		expect(await link()).toBeUndefined();
		vi.unstubAllGlobals();
		const refusal = (status: number, code: string) => () =>
			Response.json({ error: { code, message: "No" } }, { status });
		answer = refusal(501, "not_supported");
		expect(await link()).toBeUndefined();
		answer = notFound;
		expect(await link()).toBeUndefined();
		answer = refusal(409, "conflict");
		await expect(link()).rejects.toMatchObject({ code: "conflict" });
	});
});

describe("snapshots", () => {
	it("lists a stop's snapshot and its files, and saves one under a name", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const sandbox = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		// The UI source runs no commands, so the SDK writes the files.
		const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
		await sdk.writeFile(sandbox.id, { path: "work/readme.txt", content: "Hello" });
		await sdk.writeFile(sandbox.id, { path: "work/notes/todo.md", content: "# To do" });

		await source.sandboxes.stop(sandbox.id);
		await api.service.idle();
		const {
			items: [taken, ...older],
		} = await source.snapshots.history(sandbox.id);
		expect(older).toEqual([]);
		// By the account its page knows it is in, without asking for the sandbox first.
		const asked: string[] = [];
		const told = await open(async (input, init) => {
			asked.push(String(input).split("?")[0] ?? "");
			return fetchApi(input, init);
		});
		asked.length = 0;
		expect((await told.snapshots.history(sandbox.id, accountId)).items).toEqual([taken]);
		expect(asked).toEqual(["/v1/snapshots"]);
		expect(taken).toMatchObject({ sandboxId: sandbox.id, reason: "stop" });
		if (taken === undefined) throw new Error("No snapshot");

		const { items: entries } = await source.snapshots.list(taken.id, "workspace/work");
		expect(entries.map((entry) => [entry.kind, entry.path])).toEqual([
			["folder", "workspace/work/notes"],
			["file", "workspace/work/readme.txt"],
		]);
		expect(entries[1]?.sizeBytes).toBe(5);
		const read = await source.snapshots.read(taken.id, "workspace/work/readme.txt", { offset: 0, length: 1024 });
		expect([new TextDecoder().decode(read.bytes), read.size]).toEqual(["Hello", 5]);

		const saved = await source.snapshots.save(sandbox.id, "golden");
		expect(saved).toMatchObject({ name: "golden", accountId, sandboxId: sandbox.id, sandboxName: sandbox.name });
		expect((await source.snapshots.saved(accountId)).map((entry) => entry.id)).toEqual([saved.id]);
		expect(saved.uses).toBe(0);
		// A sandbox made from it is a use.
		await source.sandboxes.create({ accountId, kind: "isolate", fromSnapshot: "golden" });
		await api.service.idle();
		expect((await source.snapshots.saved(accountId)).map((entry) => entry.uses)).toEqual([1]);

		await source.snapshots.removeSaved(saved.id);
		expect(await source.snapshots.saved(accountId)).toEqual([]);
	});

	it("says a snapshot's file is too large only where it is", async () => {
		const stub = createStubBackend();
		const refusal = { message: "" };
		const { api, fetchApi } = setup({
			backend: {
				...stub,
				readSnapshotFile: async (ref, path, maxBytes) => {
					if (refusal.message !== "") throw new KantelError("invalid", refusal.message);
					return stub.readSnapshotFile(ref, path, maxBytes);
				},
			},
		});
		const source = await open(fetchApi);
		const sandbox = await source.sandboxes.create({ accountId: await personalAccount(source), kind: "isolate" });
		await api.service.idle();
		// Past what one write takes, so straight to its disk.
		await stub.writeFile(sandbox.id, "/workspace/big.bin", new Uint8Array(1024 * 1024 + 1));
		await source.sandboxes.stop(sandbox.id);
		await api.service.idle();
		const [taken] = (await source.snapshots.history(sandbox.id)).items;
		if (taken === undefined) throw new Error("No snapshot");
		const read = () => source.snapshots.read(taken.id, "workspace/big.bin", { offset: 0, length: 1024 });
		await expect(read()).rejects.toBeInstanceOf(FileTooLargeError);
		refusal.message = "/workspace/link is not a file";
		await expect(read()).rejects.toEqual(new FilesRefusedError("/workspace/link is not a file"));
	});

	it("tells a snapshot someone asked for from a stop's, and still reads one taken while it ran", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const sandbox = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
		const asked = await sdk.takeSnapshot(sandbox.id, {});
		await source.sandboxes.stop(sandbox.id);
		await api.service.idle();
		const reasons = async () =>
			(await source.snapshots.history(sandbox.id, accountId)).items.map(({ reason }) => reason).sort();
		expect(await reasons()).toEqual(["manual", "stop"]);
		await api.store.snapshots.update(asked.id, (kept) => ({ ...kept, trigger: "periodic" }));
		expect(await reasons()).toEqual(["periodic", "stop"]);
	});

	it("finds the newest snapshot saved from a lost sandbox that another host holds", async () => {
		const { fetchApi } = setup();
		const made = await open(fetchApi);
		const accountId = await personalAccount(made);
		const sandbox = await made.sandboxes.create({ accountId, kind: "isolate" });
		const snapshots = [
			["snap_new", ["host_lost"]],
			["snap_old", ["host_lost", "host_b"]],
			["snap_older", ["host_b"]],
			["snap_oldest", ["host_c"]],
		] as const;
		const record = (id: string, hosts: readonly string[], at: number) => ({
			id,
			accountId,
			kind: "saved",
			name: id,
			sandboxId: sandbox.id,
			sandboxType: "microvm",
			state: "ready",
			memory: false,
			createdAt: 1_000 - at,
			hosts: hosts.map((hostId) => ({ hostId, state: "held", memory: false })),
		});
		const saved = snapshots.map(([id, hosts], at) => record(id, hosts, at));
		let listed = saved;
		let older = false;
		const asked: string[] = [];
		const source = await open(async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), "http://kantel.test");
			if (!url.pathname.startsWith("/v1/snapshots")) return fetchApi(input, init);
			asked.push(`${url.pathname}${url.search}`);
			const one = listed.find(({ id }) => url.pathname === `/v1/snapshots/${id}`);
			if (one !== undefined) return Response.json(one);
			return Response.json({ items: older ? listed.map(({ hosts: _, ...rest }) => rest) : listed });
		});
		const survivor = () => source.snapshots.survivor({ id: sandbox.id, accountId, hostId: "host_lost" });
		expect(await survivor()).toMatchObject({ id: "snap_old", name: "snap_old" });
		// In one call, however many there are.
		expect(asked).toHaveLength(1);
		expect(Object.fromEntries(new URLSearchParams(asked[0]?.split("?")[1]))).toEqual({
			account: accountId,
			sandboxId: sandbox.id,
			kind: "saved",
			hosts: "true",
			limit: "100",
		});
		const lost = Array.from({ length: 100 }, (_, at) => record(`snap_lost_${at}`, ["host_lost"], at));
		listed = lost;
		expect(await survivor()).toBeUndefined();
		expect(asked).toHaveLength(2);

		// A gateway from before a list had their hosts is asked for the newest few's details, side by side.
		older = true;
		listed = saved;
		asked.length = 0;
		expect(await survivor()).toMatchObject({ id: "snap_old" });
		expect(asked).toHaveLength(1 + saved.length);
		// It isn't known that an older one isn't left.
		listed = lost;
		asked.length = 0;
		await expect(survivor()).rejects.toThrow("newest");
		expect(asked).toHaveLength(7);
		listed = lost.slice(0, 2);
		expect(await survivor()).toBeUndefined();
	});

	it("checks every page of saved snapshots before saying none survived, and fails on an incomplete check", async () => {
		const { fetchApi } = setup();
		const accountId = await personalAccount(await open(fetchApi));
		const record = (id: string, hosts: readonly string[] | undefined, at: number) => ({
			id,
			accountId,
			kind: "saved",
			name: id,
			sandboxId: "sbx_lost",
			sandboxType: "microvm",
			state: "ready",
			memory: false,
			createdAt: 10_000 - at,
			...(hosts === undefined ? {} : { hosts: hosts.map((hostId) => ({ hostId, state: "held", memory: false })) }),
		});
		type MockPage = { items: ReturnType<typeof record>[]; nextCursor?: string };
		let pages: Record<string, MockPage> = {};
		let details: Record<string, ReturnType<typeof record>> = {};
		let failCursor: string | undefined;
		const asked: string[] = [];
		const source = await open(async (input, init) => {
			const url = new URL(String(input instanceof Request ? input.url : input), ORIGIN);
			if (!url.pathname.startsWith("/v1/snapshots")) return fetchApi(input, init);
			asked.push(`${url.pathname}${url.search}`);
			const detail = url.pathname.startsWith("/v1/snapshots/")
				? details[url.pathname.slice("/v1/snapshots/".length)]
				: undefined;
			if (detail !== undefined) return Response.json(detail);
			const cursor = url.searchParams.get("cursor") ?? "";
			if (failCursor !== undefined && cursor === failCursor) {
				return new Response("upstream error", { status: 502 });
			}
			return Response.json(pages[cursor] ?? { items: [] });
		});
		const survivor = (signal?: AbortSignal) =>
			source.snapshots.survivor({ id: "sbx_lost", accountId, hostId: "host_lost" }, signal);

		// Survivor on page 2 (beyond the first 100): found without fetching page 3.
		const page1Lost = Array.from({ length: 100 }, (_, at) => record(`snap_p1_${at}`, ["host_lost"], at));
		const page2Found = [record("snap_p2_lost", ["host_lost"], 100), record("snap_p2_ok", ["host_other"], 101)];
		pages = {
			"": { items: page1Lost, nextCursor: "c1" },
			c1: { items: page2Found, nextCursor: "c2" },
			c2: { items: [record("snap_p3_ok", ["host_other"], 200)] },
		};
		asked.length = 0;
		expect(await survivor()).toMatchObject({ id: "snap_p2_ok", name: "snap_p2_ok" });
		expect(asked).toHaveLength(2);
		expect(asked[1]).toContain("cursor=c1");

		// Exhausts every page before answering undefined when no copy survives.
		pages = {
			"": { items: page1Lost, nextCursor: "c1" },
			c1: { items: [record("snap_p2_lost", ["host_lost"], 100)] },
		};
		asked.length = 0;
		expect(await survivor()).toBeUndefined();
		expect(asked).toHaveLength(2);

		// Failure on a later page rejects rather than reporting no survivor.
		failCursor = "c1";
		await expect(survivor()).rejects.toThrow();
		failCursor = undefined;

		// A repeated cursor rejects rather than looping forever.
		pages = {
			"": { items: page1Lost, nextCursor: "c1" },
			c1: { items: page1Lost, nextCursor: "c1" },
		};
		await expect(survivor()).rejects.toThrow("checked");

		// Older gateway (list omits hosts) paged across multiple pages: follows up to 6 details, then rejects when more remain.
		const p1Old = Array.from({ length: 4 }, (_, at) => record(`snap_old_${at}`, undefined, at));
		const p2Old = Array.from({ length: 4 }, (_, at) => record(`snap_old_${at + 4}`, undefined, at + 4));
		details = Object.fromEntries(
			[...p1Old, ...p2Old].map((item) => [
				item.id,
				{ ...item, hosts: [{ hostId: "host_lost", state: "held", memory: false }] },
			]),
		);
		pages = {
			"": { items: p1Old, nextCursor: "c1" },
			c1: { items: p2Old },
		};
		asked.length = 0;
		await expect(survivor()).rejects.toThrow("newest");
		// 2 list pages + 6 detail calls.
		expect(asked).toHaveLength(8);

		// Gateway that omits hosts even on getSnapshot for a ready snapshot rejects rather than claiming none survived.
		details = { snap_old_0: record("snap_old_0", undefined, 0) };
		pages = { "": { items: [record("snap_old_0", undefined, 0)] } };
		await expect(survivor()).rejects.toThrow("checked");
	});

	it("has the saved snapshots' sandboxes' names with the list, asking for none, not even one it may not read", async () => {
		const { api, fetchApi } = setup();
		const made = await open(fetchApi);
		const accountId = await personalAccount(made);
		const box = await made.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		await made.snapshots.save(box.id, "golden");
		const hidden = await made.snapshots.save(box.id, "hidden");
		const asked: string[] = [];
		const source = await open(async (input, init) => {
			const { pathname } = new URL(input instanceof Request ? input.url : input, ORIGIN);
			asked.push(pathname);
			const answer = await fetchApi(input, init);
			if (pathname !== "/v1/snapshots") return answer;
			const page: { items: { id: string }[] } = await answer.json();
			return Response.json({
				items: page.items.map((each) => (each.id === hidden.id ? { ...each, sandboxName: "" } : each)),
			});
		});
		asked.length = 0;
		const saved = await source.snapshots.saved(accountId);
		expect(saved.map((entry) => [entry.name, entry.sandboxName]).sort()).toEqual([
			["golden", box.name],
			["hidden", ""],
		]);
		expect(asked).toEqual(["/v1/snapshots"]);
	});

	it("asks an older gateway for the saved snapshots' sandboxes' names, once each, with the snapshots shown", async () => {
		const { api, fetchApi } = setup();
		const made = await open(fetchApi);
		const accountId = await personalAccount(made);
		const [one, two] = [
			await made.sandboxes.create({ accountId, kind: "isolate" }),
			await made.sandboxes.create({ accountId, kind: "isolate" }),
		];
		await made.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		await made.snapshots.save(one.id, "golden");
		await made.snapshots.save(one.id, "silver");
		await made.snapshots.save(two.id, "bronze");

		const asked: string[] = [];
		let answer: (() => void) | undefined;
		const answering = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const source = await open(async (input, init) => {
			const { pathname } = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (pathname === "/v1/snapshots") {
				// As one from before the list named them.
				const page: { items: object[] } = await (await fetchApi(input, init)).json();
				return Response.json({ items: page.items.map((each) => ({ ...each, sandboxName: undefined })) });
			}
			if (!pathname.startsWith("/v1/sandboxes")) return fetchApi(input, init);
			asked.push(pathname);
			await answering;
			// A name that can't be had leaves its snapshot in the list.
			return pathname.endsWith(two.id) ? new Response(null, { status: 502 }) : fetchApi(input, init);
		});
		const shown: string[][] = [];
		const saved = source.snapshots.saved(accountId, (soFar) => shown.push(soFar.map((entry) => entry.sandboxName)));
		await expect.poll(() => asked.length).toBe(2);
		expect(shown).toEqual([["", "", ""]]);
		answer?.();
		expect((await saved).map((entry) => [entry.name, entry.sandboxName]).sort()).toEqual([
			["bronze", ""],
			["golden", one.name],
			["silver", one.name],
		]);
		expect(asked.sort()).toEqual([`/v1/sandboxes/${one.id}`, `/v1/sandboxes/${two.id}`].sort());
	});

	it("shows a multi-page saved snapshots list in bounded incremental batches, preserves row references, and stops on abort", async () => {
		const { api, fetchApi } = setup();
		const made = await open(fetchApi);
		const accountId = await personalAccount(made);
		const sandbox = await made.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		await made.snapshots.save(sandbox.id, "golden");

		let pagesFetched = 0;
		let totalPages = 5;
		const source = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname !== "/v1/snapshots") return fetchApi(input, init);
			init?.signal?.throwIfAborted();
			pagesFetched += 1;
			const at = Number(url.searchParams.get("cursor") ?? 0);
			url.searchParams.delete("cursor");
			const { items } = (await (await fetchApi(url, init)).json()) as { items: Record<string, unknown>[] };
			return Response.json({
				items: items.slice(0, 1).map((item) => ({ ...item, id: `${String(item.id)}_${at}` })),
				...(at === totalPages - 1 ? {} : { nextCursor: String(at + 1) }),
			});
		});

		const shown: (readonly unknown[])[] = [];
		const listed = await source.snapshots.saved(accountId, (soFar) => shown.push(soFar));
		expect(listed).toHaveLength(5);
		expect(shown.map((soFar) => soFar.length)).toEqual([1, 2, 4]);
		for (const soFar of shown) for (const [at, item] of soFar.entries()) expect(item).toBe(listed[at]);

		// Aborting after page 2 stops fetching pages 3..9.
		totalPages = 9;
		pagesFetched = 0;
		const controller = new AbortController();
		await expect(
			source.snapshots.saved(
				accountId,
				(soFar) => {
					if (soFar.length >= 2) controller.abort();
				},
				controller.signal,
			),
		).rejects.toThrow();
		expect(pagesFetched).toBe(2);

		// On an older gateway whose list omits sandboxName, aborting cancels per-sandbox name lookups too.
		let nameFetches = 0;
		const nameAbort = new AbortController();
		const olderSource = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname === "/v1/snapshots") {
				const { items } = (await (await fetchApi(input, init)).json()) as { items: Record<string, unknown>[] };
				return Response.json({
					items: Array.from({ length: 12 }, (_, idx) => ({
						...items[0],
						id: `snap_old_${idx}`,
						sandboxId: `sbx_old_${idx}`,
						sandboxName: undefined,
					})),
				});
			}
			if (url.pathname.startsWith("/v1/sandboxes/sbx_old_")) {
				nameFetches += 1;
				init?.signal?.throwIfAborted();
				if (nameFetches === 1) nameAbort.abort();
				await new Promise((resolve) => setTimeout(resolve, 10));
				init?.signal?.throwIfAborted();
			}
			return fetchApi(input, init);
		});
		await expect(olderSource.snapshots.saved(accountId, undefined, nameAbort.signal)).rejects.toThrow();
		expect(nameFetches).toBeLessThan(12);
	});

	it("says what kind of sandbox a snapshot is of, for a link to its files, and refuses a folder that isn't there", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const sandbox = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		await source.sandboxes.stop(sandbox.id);
		await api.service.idle();
		const {
			items: [taken],
		} = await source.snapshots.history(sandbox.id);
		if (taken === undefined) throw new Error("No snapshot");
		expect(await source.snapshots.kindOf?.(taken.id)).toBe("isolate");
		const gone = await source.snapshots.list(taken.id, "home/user/nowhere").catch((error: unknown) => error);
		expect(gone).toBeInstanceOf(FilesRefusedError);
	});

	it("asks for LIST_PAGE snapshots per page and skips GET /v1/sandboxes/{id} when saving a known sandbox", async () => {
		const { api, fetchApi } = setup();
		const requests: { readonly method: string; readonly path: string; readonly search: string }[] = [];
		const traced: typeof fetch = (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			requests.push({ method, path: url.pathname, search: url.search });
			return fetchApi(input, init);
		};
		const source = await open(traced);
		const accountId = await personalAccount(source);
		const sandbox = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();

		// Saving a sandbox this source already read needs only POST /v1/snapshots (0 GET /v1/sandboxes/{id}).
		requests.length = 0;
		const saved = await source.snapshots.save(sandbox.id, "golden");
		expect(saved.sandboxName).toBe(sandbox.name);
		expect(requests).toEqual([{ method: "POST", path: "/v1/snapshots", search: "" }]);

		// After a rename, the updated name is used without an extra GET.
		const renamed = await source.sandboxes.rename?.(sandbox.id, "renamed-box");
		expect(renamed?.name).toBe("renamed-box");
		requests.length = 0;
		const afterRename = await source.snapshots.save(sandbox.id, "silver");
		expect(afterRename.sandboxName).toBe("renamed-box");
		expect(requests).toEqual([{ method: "POST", path: "/v1/snapshots", search: "" }]);

		// Every saved snapshot is read, so in the longest pages; a sandbox's history a short page at a time, as it is shown.
		requests.length = 0;
		await source.snapshots.saved(accountId);
		expect(requests).toHaveLength(1);
		expect(new URLSearchParams(requests[0]?.search).get("limit")).toBe("500");

		requests.length = 0;
		await source.snapshots.history(sandbox.id, accountId);
		expect(requests).toHaveLength(1);
		expect(new URLSearchParams(requests[0]?.search).get("limit")).toBeNull();

		// A fresh source that has never read the sandbox falls back to GET /v1/sandboxes/{id} when the gateway omits sandboxName,
		// and skips the GET when the gateway includes sandboxName on the save response.
		const coldRequests: string[] = [];
		const cold = await open((input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			coldRequests.push(`${method} ${url.pathname}`);
			return fetchApi(input, init);
		});
		coldRequests.length = 0;
		const coldSaved = await cold.snapshots.save(sandbox.id, "bronze");
		expect(coldSaved.sandboxName).toBe("renamed-box");
		expect(coldRequests).toEqual(["POST /v1/snapshots", `GET /v1/sandboxes/${sandbox.id}`]);

		const withNameRequests: string[] = [];
		const withName = await open(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
			const method = init?.method ?? (input instanceof Request ? input.method : "GET");
			withNameRequests.push(`${method} ${url.pathname}`);
			const response = await fetchApi(input, init);
			if (method === "POST" && url.pathname === "/v1/snapshots" && response.ok) {
				const body = (await response.json()) as Record<string, unknown>;
				return Response.json({ ...body, sandboxName: "from-gateway" }, { status: response.status });
			}
			return response;
		});
		withNameRequests.length = 0;
		const fromGateway = await withName.snapshots.save(sandbox.id, "platinum");
		expect(fromGateway.sandboxName).toBe("from-gateway");
		expect(withNameRequests).toEqual(["POST /v1/snapshots"]);
	});
});

describe("a saved snapshot's hosts", () => {
	it("lists them from its details, and none from a gateway from before them", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const sandbox = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		const saved = await source.snapshots.save(sandbox.id, "golden");
		await api.service.idle();
		// An isolate's is on the host it was taken on.
		const hosts = await source.snapshots.hosts?.(saved.id);
		expect(hosts).toHaveLength(1);
		expect(hosts?.[0]).toMatchObject({ state: "held", memory: false });

		// A gateway from before them answers the snapshot without its hosts.
		const legacy: typeof fetch = async (input, init) => {
			const request =
				typeof input === "string" || input instanceof URL
					? new Request(new URL(input, ORIGIN), init)
					: new Request(input, init);
			const answer = await fetchApi(request);
			if (request.method !== "GET" || !new URL(request.url).pathname.startsWith("/v1/snapshots/")) return answer;
			const snapshot = (await answer.json()) as Record<string, unknown>;
			delete snapshot.hosts;
			return new Response(JSON.stringify(snapshot), {
				status: answer.status,
				headers: { "content-type": "application/json" },
			});
		};
		expect(await (await open(legacy)).snapshots.hosts?.(saved.id)).toBeUndefined();
	});
});

describe("keys", () => {
	it("creates a key, showing its secret once, lists it and revokes it", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		const created = await source.keys.create({ accountId, name: "CI", scopes: ["sandboxes:read"] });
		expect(created.secret).toMatch(/^ksk_/);
		expect(created.key).toMatchObject({ name: "CI", accountId, scopes: ["sandboxes:read"], createdBy: "Ada" });

		const [listed] = await source.keys.list(accountId);
		expect(listed?.id).toBe(created.key.id);
		expect(JSON.stringify(listed)).not.toContain(created.secret);

		const revoked = await source.keys.revoke(created.key.id);
		expect(revoked.revokedAt).toBeTypeOf("number");
	});
});

describe("webhooks", () => {
	it("creates, lists, updates, tests and deletes a webhook", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		const { webhook, secret } = await source.webhooks.create({
			accountId,
			url: "https://hooks.example.com/kantel",
			description: "Deploy bot",
			events: ["sandbox.created", "sandbox.stopped"],
		});
		expect(secret).toMatch(/^whsec_/);
		expect(webhook).toMatchObject({ description: "Deploy bot", enabled: true, secretPrefix: secret.slice(0, 10) });

		expect((await source.webhooks.list(accountId)).map((hook) => hook.id)).toEqual([webhook.id]);

		const updated = await source.webhooks.update(webhook.id, { enabled: false, description: "" });
		expect(updated.enabled).toBe(false);
		expect(updated.description).toBeUndefined();

		const sent = await source.webhooks.test(webhook.id);
		expect(sent).toMatchObject({ event: "sandbox.created", ok: true, status: 204 });
		expect((await source.webhooks.deliveries(webhook.id)).items.map((delivery) => delivery.id)).toContain(sent.id);

		await source.webhooks.remove(webhook.id);
		expect(await source.webhooks.list(accountId)).toEqual([]);
	});
});

describe("telemetry", () => {
	it("reads no export, saves one, tests it and turns it off", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		expect(await source.telemetry.get(accountId)).toMatchObject({ enabled: false, endpoint: "", headers: [] });

		const saved = await source.telemetry.update(accountId, {
			endpoint: "https://otel.example.com/otlp",
			headers: { "x-api-key": "secret" },
			metrics: true,
			events: false,
		});
		expect(saved).toMatchObject({
			enabled: true,
			endpoint: "https://otel.example.com/otlp",
			headers: ["x-api-key"],
			metrics: true,
			events: false,
			lastExport: { ok: true },
		});
		expect(await source.telemetry.get(accountId)).toEqual(saved);
		expect((await source.telemetry.test(accountId)).ok).toBe(true);

		await expect(source.telemetry.update(accountId, { protocol: "grpc" })).rejects.toThrow(/OTLP\/HTTP/);

		expect((await source.telemetry.update(accountId, { enabled: false })).enabled).toBe(false);
		expect((await source.telemetry.get(accountId)).endpoint).toBe("");
	});
});

describe("proxy", () => {
	it("asks for the upstream's credentials again when its address changes", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		await source.proxy.update(accountId, { upstream: { url: "http://old.example:3128", auth: "ada:lovelace" } });
		await expect(source.proxy.update(accountId, { upstream: { url: "http://new.example:3128" } })).rejects.toThrow(
			/enter Proxy-Authorization again/,
		);
		const moved = await source.proxy.update(accountId, {
			upstream: { url: "http://new.example:3128", auth: "ada:byron" },
		});
		expect(moved.upstream).toEqual({ url: "http://new.example:3128", authSet: true });
	});

	it("reads the defaults and updates the policy and upstream", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		expect(await source.proxy.get(accountId)).toEqual({
			accountId,
			enabled: false,
			policy: "open",
			allow: [],
			deny: [],
		});

		const updated = await source.proxy.update(accountId, {
			enabled: true,
			policy: "allowlist",
			allow: ["api.github.com"],
			upstream: { url: "http://upstream.example:3128", auth: "ada:lovelace" },
		});
		expect(updated).toMatchObject({
			enabled: true,
			policy: "allowlist",
			allow: ["api.github.com"],
			upstream: { url: "http://upstream.example:3128", authSet: true },
		});

		// A change that leaves the upstream out keeps it and its credentials.
		const denied = await source.proxy.update(accountId, { deny: ["evil.example"] });
		expect(denied).toMatchObject({ deny: ["evil.example"], upstream: { authSet: true } });

		const removed = await source.proxy.update(accountId, {
			upstream: { url: "http://upstream.example:3128", auth: "" },
		});
		expect(removed.upstream).toEqual({ url: "http://upstream.example:3128", authSet: false });

		// The API keeps each sandbox's log, with no switch to stop it.
		await expect(source.proxy.update(accountId, { logRequests: false })).rejects.toThrow(/always keeps/);
	});

	it("goes from Nothing to Allowed domains with the first host in one change, an IPv4 address included", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		const closed = await source.proxy.update(accountId, { policy: "closed" });
		expect(closed).toMatchObject({ policy: "closed", allow: [] });
		// Allowed domains alone can't be had: with nothing allowed the API reads it back as Nothing.
		expect(await source.proxy.update(accountId, { policy: "allowlist" })).toMatchObject({ policy: "closed" });

		const opened = await source.proxy.update(accountId, { policy: "allowlist", allow: ["1.1.1.1"] });
		expect(opened).toMatchObject({ policy: "allowlist", allow: ["1.1.1.1"] });
		expect(await source.proxy.get(accountId)).toMatchObject({ policy: "allowlist", allow: ["1.1.1.1"] });

		// Removing the last host for every sandbox is Nothing again.
		expect(await source.proxy.update(accountId, { allow: [] })).toMatchObject({ policy: "closed" });
	});

	it("never undoes a change made between its read and its write: it is made again on a fresh read", async () => {
		const { fetchApi } = setup();
		let meanwhile: (() => Promise<unknown>) | undefined;
		const puts: unknown[] = [];
		// Someone else's write lands just before this source's next PUT.
		const racing: typeof fetch = async (input, init) => {
			if (init?.method === "PUT" && String(input).includes("/proxy")) {
				puts.push(JSON.parse(String(init.body)));
				const other = meanwhile;
				meanwhile = undefined;
				if (other !== undefined) await other();
			}
			return fetchApi(input, init);
		};
		const source = await open(racing);
		const theirs = await open(fetchApi);
		const accountId = await personalAccount(source);
		await theirs.proxy.update(accountId, { enabled: true, policy: "allowlist", allow: ["api.github.com"] });

		// A change with no `expected`: the settings form's. Made again over their deny.
		meanwhile = () => theirs.proxy.update(accountId, { deny: ["evil.example"] });
		const saved = await source.proxy.update(accountId, { upstream: { url: "http://upstream.example:3128" } });
		expect(saved).toMatchObject({ deny: ["evil.example"], upstream: { url: "http://upstream.example:3128" } });
		expect(puts).toHaveLength(2);
		expect(puts[0]).toMatchObject({ deny: [], expected: { deny: [] } });

		// A change made from the caller's own read, which someone changed since: refused, for the caller to redo.
		const read = await source.proxy.get(accountId);
		await theirs.proxy.update(accountId, { allow: ["api.github.com", "pypi.org"] });
		await expect(
			source.proxy.update(accountId, { allow: [...read.allow, "crates.io"], expected: read }),
		).rejects.toMatchObject({ code: "conflict" });
		// And when someone writes between its read and its write, Kantel refuses it.
		const fresh = await source.proxy.get(accountId);
		meanwhile = () => theirs.proxy.update(accountId, { deny: [] });
		await expect(
			source.proxy.update(accountId, { allow: [...fresh.allow, "crates.io"], expected: fresh }),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await source.proxy.get(accountId)).toMatchObject({ allow: ["api.github.com", "pypi.org"], deny: [] });
	});
});

describe("environments", () => {
	const SECRET = "ghp_CONSOLESECRET123";

	it("creates one, sets its variables, files, repositories and grants, renames it and deletes it", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);

		const made = await source.environments.create({ accountId, name: "backend", description: "The API's" });
		expect(made).toMatchObject({
			accountId,
			name: "backend",
			description: "The API's",
			variables: [],
			files: [],
			repos: [],
			grants: [],
			sandboxCount: 0,
		});
		expect((await source.environments.list(accountId)).map((environment) => environment.id)).toEqual([made.id]);
		expect((await source.environments.get(made.id)).name).toBe("backend");

		await source.environments.setVariable(made.id, {
			name: "LOG_LEVEL",
			protected: false,
			value: "debug",
			bindings: [],
		});
		const withToken = await source.environments.setVariable(made.id, {
			name: "GH_TOKEN",
			protected: true,
			value: SECRET,
			bindings: [{ host: "api.github.com", pathPrefixes: ["/repos/"], methods: ["GET"] }],
		});
		expect(withToken.variables).toEqual([
			{ name: "LOG_LEVEL", protected: false, value: "debug", bindings: [], updatedAt: expect.any(Number) },
			{
				name: "GH_TOKEN",
				protected: true,
				bindings: [{ host: "api.github.com", pathPrefixes: ["/repos/"], methods: ["GET"] }],
				updatedAt: expect.any(Number),
			},
		]);
		expect(JSON.stringify(withToken)).not.toContain(SECRET);
		// New bindings without the value keep it; empty lists are any path and any method.
		const rebound = await source.environments.setVariable(made.id, {
			name: "GH_TOKEN",
			protected: true,
			bindings: [{ host: "*.github.com", pathPrefixes: [], methods: [] }],
		});
		expect(rebound.variables[1]?.bindings).toEqual([{ host: "*.github.com", pathPrefixes: [], methods: [] }]);
		await expect(
			source.environments.setVariable(made.id, { name: "NO_BINDINGS", protected: true, value: SECRET, bindings: [] }),
		).rejects.toMatchObject({ code: "invalid" });

		const npmrc = "//registry.npmjs.org/:_authToken=npm_x\n";
		const withFile = await source.environments.setFile(made.id, {
			path: "/home/user/.npmrc",
			mode: 0o600,
			content: npmrc,
		});
		expect(withFile.files).toEqual([
			{ path: "/home/user/.npmrc", mode: 0o600, sizeBytes: npmrc.length, updatedAt: expect.any(Number) },
		]);
		// Left out, the contents are kept.
		const chmod = await source.environments.setFile(made.id, { path: "/home/user/.npmrc", mode: 0o400 });
		expect(chmod.files).toEqual([
			{ path: "/home/user/.npmrc", mode: 0o400, sizeBytes: npmrc.length, updatedAt: expect.any(Number) },
		]);

		const withRepos = await source.environments.setRepos(made.id, [
			{ url: "https://github.com/lleverage-ai/kantel", ref: "main" },
			{ url: "https://github.com/lleverage-ai/docs", path: "/home/user/work/docs" },
		]);
		expect(withRepos.repos).toEqual([
			{ url: "https://github.com/lleverage-ai/kantel", ref: "main" },
			{ url: "https://github.com/lleverage-ai/docs", path: "/home/user/work/docs" },
		]);

		const withGrants = await source.environments.setGrants(made.id, [
			{ id: "grt_new_1", action: "deny", host: "api.github.com", methods: ["DELETE"], paths: ["/repos/*"] },
			{ id: "grt_new_2", action: "allow", host: "registry.npmjs.org", methods: [], paths: [] },
		]);
		expect(withGrants.grants).toEqual([
			{
				id: expect.stringMatching(/^grt_[a-z0-9]+$/),
				action: "deny",
				host: "api.github.com",
				methods: ["DELETE"],
				paths: ["/repos/*"],
			},
			{
				id: expect.stringMatching(/^grt_[a-z0-9]+$/),
				action: "allow",
				host: "registry.npmjs.org",
				methods: [],
				paths: [],
			},
		]);
		// Saved again as the page has them, they keep their IDs.
		const again = await source.environments.setGrants(made.id, withGrants.grants);
		expect(again.grants).toEqual(withGrants.grants);
		// Written from an older read, Kantel refuses with `conflict` and the grants stay as they are.
		const stale = [withGrants.grants[0]];
		await expect(
			source.environments.setGrants(
				made.id,
				[],
				stale.filter((g) => g !== undefined),
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await source.environments.get(made.id)).grants).toEqual(withGrants.grants);
		// Written from the current read, it's taken.
		const kept = await source.environments.setGrants(made.id, withGrants.grants, withGrants.grants);
		expect(kept.grants).toEqual(withGrants.grants);

		const renamed = await source.environments.update(made.id, { name: "api", description: "" });
		expect(renamed.name).toBe("api");
		expect(renamed.description).toBeUndefined();

		const fewer = await source.environments.removeVariable(made.id, "LOG_LEVEL");
		expect(fewer.variables.map((variable) => variable.name)).toEqual(["GH_TOKEN"]);
		expect((await source.environments.removeFile(made.id, "/home/user/.npmrc")).files).toEqual([]);

		await source.environments.remove(made.id);
		expect(await source.environments.list(accountId)).toEqual([]);
	});
});

describe("egress", () => {
	it("makes a sandbox from an environment and reads its protected variables, grants and log", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const environment = await source.environments.create({ accountId, name: "backend" });
		await source.environments.setVariable(environment.id, {
			name: "GH_TOKEN",
			protected: true,
			value: "ghp_CONSOLESECRET123",
			bindings: [{ host: "api.github.com", pathPrefixes: [], methods: [] }],
		});
		await source.environments.setGrants(environment.id, [
			{ id: "grt_new_1", action: "allow", host: "registry.npmjs.org", methods: [], paths: [] },
		]);

		const sandbox = await source.sandboxes.create({
			accountId,
			kind: "isolate",
			environmentIds: [environment.id],
		});
		expect(sandbox.environments).toEqual([{ id: environment.id, name: "backend" }]);
		await api.service.idle();
		const [listed] = await source.sandboxes.list(accountId);
		expect(listed?.environments).toEqual([{ id: environment.id, name: "backend" }]);
		// A console that hasn't read the environment learns its name from the list.
		const fresh = await open(fetchApi);
		const [named] = await fresh.sandboxes.list(accountId);
		expect(named?.environments).toEqual([{ id: environment.id, name: "backend" }]);

		await api.service.recordEgress(STUB_HOST_ID, [
			{
				at: 1000,
				sandboxId: sandbox.id,
				method: "GET",
				host: "api.github.com",
				port: 443,
				path: "/user?per_page=1",
				allowed: true,
				swapped: ["GH_TOKEN"],
				inspected: true,
				status: 200,
				bytesUp: 120,
				bytesDown: 900,
			},
			{
				at: 2000,
				sandboxId: sandbox.id,
				method: "POST",
				host: "api.example.com",
				port: 443,
				path: "/upload",
				allowed: false,
				code: "placeholder-unbound",
				variable: "GH_TOKEN",
				noRule: true,
				swapped: [],
				inspected: true,
				bytesUp: 0,
				bytesDown: 0,
			},
		]);
		const egress = await source.egress.get(sandbox.id);
		expect(egress).toMatchObject({
			sandboxId: sandbox.id,
			sandboxName: sandbox.name,
			accountId,
			environments: [{ id: environment.id, name: "backend" }],
			environmentGrants: [{ action: "allow", host: "registry.npmjs.org", methods: [], paths: [] }],
			grants: [],
		});
		expect(egress.protectedVariables).toEqual([
			{
				name: "GH_TOKEN",
				placeholderPrefix: expect.stringMatching(/^kph_[0-9A-Za-z]{4}$/),
				bindings: [{ host: "api.github.com", pathPrefixes: [], methods: [] }],
				environmentId: environment.id,
			},
		]);
		const log = await source.egress.log(accountId, { show: "all", sandbox: sandbox.id, search: "" });
		const from = { sandboxId: sandbox.id, sandboxName: sandbox.name };
		expect(log.items).toEqual([
			{
				...from,
				id: expect.any(String),
				at: 2000,
				method: "POST",
				host: "api.example.com",
				port: 443,
				path: "/upload",
				decision: "denied",
				// The refusal's code stands in for a reason.
				reason: "placeholder-unbound",
				code: "placeholder-unbound",
				variable: "GH_TOKEN",
				noRule: true,
				swapped: [],
				inspected: true,
				bytesUp: 0,
				bytesDown: 0,
			},
			{
				...from,
				id: expect.any(String),
				at: 1000,
				method: "GET",
				host: "api.github.com",
				port: 443,
				path: "/user",
				decision: "allowed",
				swapped: ["GH_TOKEN"],
				inspected: true,
				status: 200,
				bytesUp: 120,
				bytesDown: 900,
			},
		]);
		expect(JSON.stringify([egress, log])).not.toContain("ghp_CONSOLESECRET123");

		const granted = await source.egress.setGrants(sandbox.id, [
			{ id: "grt_new_1", action: "deny", host: "api.github.com", methods: ["DELETE"], paths: [] },
		]);
		expect(granted.grants).toEqual([
			{
				id: expect.stringMatching(/^grt_[a-z0-9]+$/),
				action: "deny",
				host: "api.github.com",
				methods: ["DELETE"],
				paths: [],
			},
		]);
		expect(granted.environmentGrants).toEqual(egress.environmentGrants);
		// A write from the read before that grant was added is refused, so it can't take the grant away.
		await expect(source.egress.setGrants(sandbox.id, [], egress.grants)).rejects.toMatchObject({ code: "conflict" });
		expect((await source.egress.get(sandbox.id)).grants).toEqual(granted.grants);
		// The list has them too: where the Egress page gets every sandbox's.
		expect((await source.sandboxes.list(accountId))[0]?.grants).toEqual(granted.grants);
	});

	/** An account with three sandboxes that have logged, and the paths its console asks for. */
	async function logged(older = false) {
		const { api, fetchApi } = setup();
		const asked: string[] = [];
		const urls: URL[] = [];
		const source = await open(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
			asked.push(url.pathname);
			urls.push(url);
			return older && url.pathname === "/v1/egress" ? Promise.resolve(notFound()) : fetchApi(input, init);
		});
		const accountId = await personalAccount(source);
		const boxes = await Promise.all(
			["a", "b", "c"].map((name) => source.sandboxes.create({ accountId, kind: "isolate", name })),
		);
		await api.service.idle();
		const log = (sandboxId: string | undefined, at: number, allowed = true) =>
			api.service.recordEgress(STUB_HOST_ID, [
				{
					at,
					sandboxId: sandboxId ?? "",
					method: "GET",
					host: "api.example.com",
					port: 443,
					allowed,
					swapped: [],
					inspected: false,
					bytesUp: 0,
					bytesDown: 0,
				},
			]);
		for (const [index, box] of boxes.entries()) await log(box.id, index + 1, index !== 1);
		asked.length = 0;
		urls.length = 0;
		return { source, accountId, boxes, log, asked, urls };
	}
	const ALL = { show: "all", sandbox: "", search: "" } as const;

	it("reads an account's log in one request, and what is new since in one more", async () => {
		const { source, accountId, boxes, log, asked } = await logged();
		const page = await source.egress.log(accountId, ALL);
		expect(page.items.map((entry) => [entry.at, entry.sandboxName])).toEqual([
			[3, "c"],
			[2, "b"],
			[1, "a"],
		]);
		expect(page).toMatchObject({ whole: true });
		expect(asked).toEqual(["/v1/egress"]);
		await log(boxes[0]?.id, 9);
		const newer = await page.newer?.();
		expect(newer?.items.map((entry) => entry.at)).toEqual([9]);
		expect((await newer?.newer())?.items).toEqual([]);
		expect(asked).toHaveLength(3);

		const denied = await source.egress.log(accountId, { ...ALL, show: "denied" });
		expect(denied.items.map((entry) => entry.at)).toEqual([2]);
		expect(denied.whole).toBeUndefined();
		// A sandbox's complete unfiltered log is `whole` for that sandbox so show/search filters need no extra GET.
		const own = await source.egress.log(accountId, { ...ALL, sandbox: boxes[2]?.id ?? "" });
		expect(own.items.map((entry) => entry.at)).toEqual([3]);
		expect(own.whole).toBe(true);
		await log(boxes[0]?.id, 10);
		await log(boxes[2]?.id, 11);
		expect((await own.newer?.())?.items.map((entry) => entry.at)).toEqual([11]);
	});

	it("asks an older gateway for each sandbox's log, and one that isn't there for no more", async () => {
		const older = await logged(true);
		const page = await older.source.egress.log(older.accountId, { ...ALL, show: "denied" });
		// All of it, for the page to filter: another filter asks nothing more.
		expect(page.items.map((entry) => entry.at)).toEqual([3, 2, 1]);
		expect(page).toMatchObject({ whole: true, unread: [] });
		expect(page.newer).toBeUndefined();
		expect(older.asked.filter((path) => path.endsWith("/egress"))).toHaveLength(4);

		// One sandbox's page needs no other's log.
		const [box] = older.boxes;
		older.asked.length = 0;
		const own = await older.source.egress.log(older.accountId, { ...ALL, sandbox: box?.id ?? "" });
		expect(own.items.map((entry) => [entry.at, entry.sandboxName])).toEqual([[1, "a"]]);
		expect(own.whole).toBe(true);
		expect(older.asked.filter((path) => path.startsWith("/v1/sandboxes"))).toEqual([`/v1/sandboxes/${box?.id}/egress`]);
		expect((await older.source.egress.log(older.accountId, { ...ALL, sandbox: "sbx_gone" })).items).toEqual([]);
		// Nor is it in another account's.
		const other = await older.source.accounts.createOrganisation({ name: "Other", slug: "other" });
		expect((await older.source.egress.log(other.id, { ...ALL, sandbox: box?.id ?? "" })).items).toEqual([]);

		const { source, accountId, asked, urls } = await logged();
		expect((await source.egress.log(accountId, { ...ALL, sandbox: "sbx_gone" })).items).toEqual([]);
		expect(asked).toEqual(["/v1/egress", "/v1/egress"]);
		// The route-support probe asks for a single entry, not a full 100-entry page.
		expect(urls[1]?.searchParams.get("limit")).toBe("1");
	});

	it("bounds concurrency and merged entry count when falling back to per-sandbox reads on an older gateway", async () => {
		const { api, fetchApi } = setup();
		let inFlight = 0;
		let maxInFlight = 0;
		const source = await open(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
			if (url.pathname === "/v1/egress") return notFound();
			if (/^\/v1\/sandboxes\/[^/]+\/egress$/.test(url.pathname)) {
				inFlight += 1;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 10));
				try {
					return await fetchApi(input, init);
				} finally {
					inFlight -= 1;
				}
			}
			return fetchApi(input, init);
		});
		const accountId = await personalAccount(source);
		const boxes = await Promise.all(
			Array.from({ length: 15 }, (_, index) =>
				source.sandboxes.create({ accountId, kind: "isolate", name: `s${index}` }),
			),
		);
		await api.service.idle();
		for (const [index, box] of boxes.entries()) {
			await api.service.recordEgress(
				STUB_HOST_ID,
				Array.from({ length: 100 }, (_, n) => ({
					at: index * 1000 + n + 1,
					sandboxId: box.id,
					method: "GET",
					host: "api.example.com",
					port: 443,
					allowed: true,
					swapped: [],
					inspected: false,
					bytesUp: 0,
					bytesDown: 0,
				})),
			);
		}
		const page = await source.egress.log(accountId, ALL);
		expect(maxInFlight).toBeLessThanOrEqual(6);
		expect(page.items).toHaveLength(1500);
		expect(page.items[0]?.at).toBe(14 * 1000 + 100);
		expect(page.items.every((entry, idx) => idx === 0 || (page.items[idx - 1]?.at ?? 0) >= entry.at)).toBe(true);
		expect(page.whole).toBe(true);
	});

	it("forwards AbortSignal to /v1/egress, more/newer pages, and legacy oneByOne workers", async () => {
		const { api, fetchApi } = setup();
		const seenSignals: (AbortSignal | null | undefined)[] = [];
		let legacy = false;
		let legacyCalls = 0;
		const legacyAbort = new AbortController();
		const source = await open(async (input, init) => {
			const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN);
			if (url.pathname === "/v1/egress") {
				seenSignals.push(init?.signal);
				init?.signal?.throwIfAborted();
				if (legacy) return notFound();
			}
			if (legacy && /^\/v1\/sandboxes\/[^/]+\/egress$/.test(url.pathname)) {
				legacyCalls += 1;
				init?.signal?.throwIfAborted();
				if (legacyCalls === 1) legacyAbort.abort();
				await new Promise((resolve) => setTimeout(resolve, 10));
				init?.signal?.throwIfAborted();
			}
			return fetchApi(input, init);
		});
		const accountId = await personalAccount(source);
		const boxes = await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				source.sandboxes.create({ accountId, kind: "isolate", name: `abort-${index}` }),
			),
		);
		await api.service.idle();
		await api.service.recordEgress(
			STUB_HOST_ID,
			Array.from({ length: 105 }, (_, n) => ({
				at: n + 1,
				sandboxId: boxes[0]!.id,
				method: "GET",
				host: "api.example.com",
				port: 443,
				allowed: true,
				swapped: [],
				inspected: false,
				bytesUp: 0,
				bytesDown: 0,
			})),
		);

		// 1. Direct /v1/egress log, more(), and newer() each forward the caller's AbortSignal.
		seenSignals.length = 0;
		const c1 = new AbortController();
		const page = await source.egress.log(accountId, ALL, c1.signal);
		expect(seenSignals[0]).toBe(c1.signal);

		const cMore = new AbortController();
		cMore.abort();
		await expect(page.more?.(cMore.signal)).rejects.toThrow();

		const cNewer = new AbortController();
		cNewer.abort();
		await expect(page.newer?.(cNewer.signal)).rejects.toThrow();

		// 2. Legacy oneByOne stops launching remaining per-sandbox fetches once aborted.
		legacy = true;
		legacyCalls = 0;
		await expect(source.egress.log(accountId, ALL, legacyAbort.signal)).rejects.toThrow();
		expect(legacyCalls).toBeLessThan(boxes.length);
	});
});

describe("a sandbox's environments", () => {
	it("makes a sandbox with several, in order, lists what each loses to a later one, and attaches and detaches", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const plain = (name: string, value: string) => ({ name, protected: false, value, bindings: [] });
		const backend = await source.environments.create({ accountId, name: "backend" });
		await source.environments.setVariable(backend.id, plain("LOG_LEVEL", "debug"));
		await source.environments.setVariable(backend.id, plain("REGION", "eu"));
		const tokens = await source.environments.create({ accountId, name: "tokens" });
		await source.environments.setVariable(tokens.id, plain("LOG_LEVEL", "info"));
		const evals = await source.environments.create({ accountId, name: "evals" });

		// Several go in the order picked.
		const sandbox = await source.sandboxes.create({
			accountId,
			kind: "isolate",
			environmentIds: [backend.id, tokens.id],
		});
		expect(sandbox.environments).toEqual([
			{ id: backend.id, name: "backend" },
			{ id: tokens.id, name: "tokens" },
		]);
		await api.service.idle();
		const environments = source.sandboxes.environments;
		if (environments === undefined) throw new Error("The console offers no sandbox environments.");
		const none = { variables: [], files: [], repos: [] };
		// The later one wins LOG_LEVEL, so backend loses it.
		expect(await environments.list(sandbox.id)).toEqual({
			environments: [
				{ id: backend.id, name: "backend", shadowed: { ...none, variables: ["LOG_LEVEL"] }, pending: false },
				{ id: tokens.id, name: "tokens", shadowed: none, pending: false },
			],
		});

		// Attached, it goes last; at a position, there.
		const { environments: attached } = await environments.attach(sandbox.id, evals.id);
		expect(attached.map((env) => env.name)).toEqual(["backend", "tokens", "evals"]);
		const { environments: moved } = await environments.attach(sandbox.id, evals.id, 0);
		expect(moved.map((env) => env.name)).toEqual(["evals", "backend", "tokens"]);
		expect((await source.sandboxes.get(sandbox.id)).environments?.map((env) => env.name)).toEqual([
			"evals",
			"backend",
			"tokens",
		]);

		const { environments: detached } = await environments.detach(sandbox.id, tokens.id);
		expect(detached.map((env) => env.name)).toEqual(["evals", "backend"]);
		// Nothing wins over backend's LOG_LEVEL now.
		expect(detached.find((env) => env.id === backend.id)?.shadowed.variables).toEqual([]);
		expect((await source.egress.get(sandbox.id)).environments).toEqual([
			{ id: evals.id, name: "evals" },
			{ id: backend.id, name: "backend" },
		]);
	});
});

describe("an environment's set-up left for the sandbox's next start", () => {
	it("is said where Kantel says so", async () => {
		const { api, fetchApi } = setup();
		let left = true;
		const source = await open(async (input, init) => {
			const response = await fetchApi(input, init);
			const { pathname } = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (!left || !/\/sandboxes\/[^/]+\/environments$/.test(pathname)) return response;
			const answer = (await response.json()) as { environments: object[] };
			const environments = answer.environments.map((env) => ({ ...env, pending: true, pendingUntilStart: true }));
			return Response.json({ ...answer, environments }, { status: response.status });
		});
		const accountId = await personalAccount(source);
		const { id } = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		const npm = await source.environments.create({ accountId, name: "npm" });
		expect((await source.sandboxes.environments?.attach(id, npm.id))?.environments[0]?.pendingUntilStart).toBe(true);
		left = false;
		expect((await source.sandboxes.environments?.list(id))?.environments[0]).not.toHaveProperty("pendingUntilStart");
	});

	it("is asked about again after a restart nobody saw: the sandbox's start is another", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const { id } = await source.sandboxes.create({ accountId: await personalAccount(source), kind: "isolate" });
		await api.service.idle();
		const before = (await source.sandboxes.get(id)).startedAt ?? 0;
		await new Promise((resolve) => setTimeout(resolve, 2));
		await source.sandboxes.stop(id);
		await api.service.idle();
		await source.sandboxes.resume(id);
		await api.service.idle();
		expect(await source.sandboxes.get(id)).toMatchObject({ state: "running" });
		expect((await source.sandboxes.get(id)).startedAt).toBeGreaterThan(before);
	});
});

describe("a change to a sandbox's rules its host hasn't taken", () => {
	it("is said where Kantel says so: its grants, and its environments", async () => {
		const { api, fetchApi } = setup();
		let behind = true;
		const source = await open(async (input, init) => {
			const response = await fetchApi(input, init);
			const { pathname } = new URL(input instanceof Request ? input.url : input, ORIGIN);
			const field = /\/sandboxes\/[^/]+\/(grants|egress)$/.test(pathname)
				? "pending"
				: /\/sandboxes\/[^/]+\/environments(\/[^/]+)?$/.test(pathname)
					? "rulesPending"
					: undefined;
			if (!behind || field === undefined) return response;
			return Response.json({ ...((await response.json()) as object), [field]: true }, { status: response.status });
		});
		const accountId = await personalAccount(source);
		const { id } = await source.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		const npm = await source.environments.create({ accountId, name: "npm" });
		const environments = source.sandboxes.environments;
		if (environments === undefined) throw new Error("The console offers no sandbox environments.");
		expect((await source.egress.setGrants(id, [])).pending).toBe(true);
		expect((await source.egress.get(id)).pending).toBe(true);
		expect((await environments.attach(id, npm.id)).rulesPending).toBe(true);
		expect((await environments.list(id)).rulesPending).toBe(true);
		expect((await environments.detach(id, npm.id)).rulesPending).toBe(true);
		// Once it has, and from a Kantel that can't say.
		behind = false;
		expect(await source.egress.get(id)).not.toHaveProperty("pending");
		expect(await environments.list(id)).not.toHaveProperty("rulesPending");
	});
});

describe("hosts", () => {
	it("makes a join token and lists the hosts for a super-admin", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		if (source.hosts === undefined) throw new Error("No hosts for a super-admin");

		const join = await source.hosts.join({ name: "rack-1" });
		expect(join.token).toMatch(/^kth_/);
		expect(join.command).toContain("https://kantel.dev/host.sh");
		expect(join.command).toContain(join.token);

		const hosts = await source.hosts.list();
		expect(hosts.map((host) => host.id)).toContain(STUB_HOST_ID);
		expect(hosts.find((host) => host.id === STUB_HOST_ID)?.state).toBe("online");
	});

	it("sets and removes a host's limit on each account's saved snapshots", async () => {
		const source = await open(setup().fetchApi);
		const set = source.hosts?.setSnapshotLimit;
		if (set === undefined) throw new Error("No saved snapshot limit for a super-admin");
		expect((await set(STUB_HOST_ID, 50 * 1024 ** 3)).savedSnapshotLimitBytes).toBe(50 * 1024 ** 3);
		expect((await source.hosts?.list())?.find((host) => host.id === STUB_HOST_ID)?.savedSnapshotLimitBytes).toBe(
			50 * 1024 ** 3,
		);
		expect((await set(STUB_HOST_ID, null)).savedSnapshotLimitBytes).toBeUndefined();
	});

	it("offers a super-admin Images only where the gateway has image patching on", async () => {
		const off = await open(setup().fetchApi);
		expect(off.hosts).toBeDefined();
		expect(off.images).toBeUndefined();

		// On, with an index it can't read: the page opens and says so.
		const baseImages = {
			indexUrl: "https://example.test/index.json",
			index: async () => {
				throw new Error("The base image index couldn't be read: unreachable");
			},
		};
		const { fetchApi } = setup({ baseImages });
		const on = await open(fetchApi);
		if (on.images === undefined) throw new Error("No Images with image patching on");
		expect((await on.images.overview()).error).toContain("couldn't be read");
		expect((await open(fetchApi, "person-bob")).images).toBeUndefined();
	});

	it("reads a sandbox's and a host's live usage, newer than a point it has", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, kind: "microvm", shape: { vcpus: 3, memoryMb: 6144 } });
		await api.service.idle();

		const read = source.sandboxes.usageSeries;
		if (read === undefined) throw new Error("No live sandbox usage");
		// Its limit is its own shape's memory, not a size preset's. Just booted, it has a reading only if a tick of the clock
		// (every 5 s) came since.
		const sandbox = await read(made.id, Date.now() - 600_000);
		expect(sandbox).toMatchObject({ intervalMs: expect.any(Number), memLimitBytes: 6144 * 1024 ** 2 });
		expect(sandbox.points.length).toBeLessThanOrEqual(1);

		const host = source.hosts?.usage;
		if (host === undefined) throw new Error("No live host usage for a super-admin");
		const usage = await host(STUB_HOST_ID, Date.now() - 600_000);
		expect(usage).toMatchObject({
			intervalMs: 5_000,
			memLimitBytes: 256 * 1024 ** 3,
			diskTotalBytes: 2048 * 1024 ** 3,
		});
		expect(usage.points.length).toBeGreaterThan(0);
		for (const point of usage.points) {
			expect(point.cpu).toBeGreaterThanOrEqual(0);
			expect(point.cpu).toBeLessThanOrEqual(1);
			expect(point.diskUsedBytes).toBeGreaterThan(0);
		}
		const newest = usage.points.at(-1)?.at ?? 0;
		expect((await host(STUB_HOST_ID, newest)).points.every((point) => point.at > newest)).toBe(true);
	});

	it("reads every graph's usage in one call, and each alone from a gateway without it", async () => {
		const { api, fetchApi } = setup({ accountHosts: true });
		const paths: string[] = [];
		const accounts: (string | null)[] = [];
		const gateway =
			(older: boolean): typeof fetch =>
			async (input, init) => {
				const { pathname, searchParams } = new URL(input instanceof Request ? input.url : input, ORIGIN);
				if (/usage/.test(pathname)) paths.push(pathname);
				if (/-usage$/.test(pathname)) accounts.push(searchParams.get("account"));
				return older && /^\/v1\/(sandbox|host)-usage$/.test(pathname) ? notFound() : fetchApi(input, init);
			};
		const now = await open(gateway(false));
		const accountId = await personalAccount(now);
		const ids: string[] = [];
		for (let at = 0; at < 3; at += 1) ids.push((await now.sandboxes.create({ accountId, kind: "microvm" })).id);
		await api.service.idle();
		const readAll = (source: ComputeSource) =>
			Promise.all([
				...ids.map((id) => source.sandboxes.usageSeries?.(id, 0)),
				source.hosts?.usage?.(STUB_HOST_ID, Date.now() - 60_000),
			]);

		const together = await readAll(now);
		expect(paths.sort()).toEqual(["/v1/host-usage", "/v1/sandbox-usage"]);
		expect(together.every((series) => series !== undefined)).toBe(true);
		await expect(now.sandboxes.usageSeries?.("sbx_gone", 0)).rejects.toThrow("no readings");
		// With the account they are in, where the page says: an account's own hosts are always in it.
		accounts.length = 0;
		await Promise.all(ids.map((id) => now.sandboxes.usageSeries?.(id, 0, accountId)));
		const bob = await open(gateway(false), "person-bob");
		const bobs = await personalAccount(bob);
		await expect(bob.ownHosts?.(bobs).usage?.(STUB_HOST_ID, 0)).rejects.toThrow("no readings");
		expect(accounts).toEqual([accountId, bobs]);

		const older = await open(gateway(true));
		paths.length = 0;
		await readAll(older);
		const alone = [...ids.map((id) => `/v1/sandboxes/${id}/usage`), `/v1/admin/hosts/${STUB_HOST_ID}/usage`];
		expect(paths.sort()).toEqual(["/v1/host-usage", "/v1/sandbox-usage", ...alone].sort());
		// Told once, it doesn't ask for them together again.
		paths.length = 0;
		await readAll(older);
		expect(paths.sort()).toEqual(alone.sort());
	});

	it("asks once for the name of an environment that can't be read, however often its sandboxes are", async () => {
		const { api, fetchApi } = setup();
		let reads = 0;
		const source = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			const response = await fetchApi(input, init);
			if (url.pathname !== "/v1/environments" || (init?.method ?? "GET") !== "GET") return response;
			reads += 1;
			return Response.json({ items: [] });
		});
		const accountId = await personalAccount(source);
		const environment = await source.environments?.create({ accountId, name: "web" });
		const named = environment === undefined ? [] : [environment.id];
		await source.sandboxes.create({ accountId, kind: "isolate", environmentIds: named });
		await api.service.idle();
		const fresh = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname !== "/v1/environments") return fetchApi(input, init);
			reads += 1;
			return Response.json({ items: [] });
		});
		reads = 0;
		for (let at = 0; at < 3; at += 1) {
			const [box] = await fresh.sandboxes.list(accountId);
			expect(box?.environments).toEqual([{ id: named[0], name: named[0] }]);
		}
		expect(reads).toBe(1);
	});

	it("shows the sandboxes without waiting for the names of their environments, which come after", async () => {
		const { api, fetchApi } = setup();
		const plain = await open(fetchApi);
		const accountId = await personalAccount(plain);
		const environment = await plain.environments?.create({ accountId, name: "web" });
		const id = environment?.id ?? "";
		await plain.sandboxes.create({ accountId, kind: "isolate", environmentIds: [id] });
		await api.service.idle();
		let answer = () => {};
		const held = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const source = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname === "/v1/environments") await held;
			return fetchApi(input, init);
		});
		const shown: Awaited<ReturnType<ComputeSource["sandboxes"]["list"]>>[] = [];
		const listed = source.sandboxes.list(accountId, (soFar) => shown.push(soFar));
		await expect.poll(() => shown.map((boxes) => boxes.map((box) => box.environments))).toEqual([[[{ id, name: id }]]]);
		answer();
		expect((await listed)[0]?.environments).toEqual([{ id, name: "web" }]);
		// Known from then on: nothing is shown before the list itself.
		await source.sandboxes.list(accountId, (soFar) => shown.push(soFar));
		expect(shown).toHaveLength(1);
	});

	it("shows a list's pages in bounded incremental batches past twenty of them, and a history's as they are asked for", async () => {
		const { api, fetchApi } = setup();
		const plain = await open(fetchApi);
		const accountId = await personalAccount(plain);
		const made = await plain.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		const sdk = createKantelClient({ baseUrl: "/v1", token: "person-ada", fetch: fetchApi });
		await sdk.runCommand(made.id, { command: "true" });
		// Each list as one record a page, 25 pages of it.
		let read = 0;
		const paged: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (!/^\/v1\/(sandboxes|sandboxes\/[^/]+\/commands)$/.test(url.pathname)) return fetchApi(input, init);
			read += 1;
			const at = Number(url.searchParams.get("cursor") ?? 0);
			url.searchParams.delete("cursor");
			const { items } = (await (await fetchApi(url, init)).json()) as { items: { id: string }[] };
			return Response.json({
				items: items.slice(0, 1).map((item) => ({ ...item, id: `${item.id}_${at}` })),
				...(at === 24 ? {} : { nextCursor: String(at + 1) }),
			});
		};
		const source = await open(paged);
		const shown: number[] = [];
		expect(await source.sandboxes.list(accountId, (soFar) => shown.push(soFar.length))).toHaveLength(25);
		expect(shown).toEqual([1, 2, 4, 8, 16]);

		read = 0;
		let page = await source.sandboxes.history(made.id);
		expect([page.items.length, read]).toEqual([1, 1]);
		let pages = 1;
		while (page.more !== undefined) {
			page = await page.more();
			pages += 1;
		}
		expect(pages).toBe(25);
	});

	it("keeps already-shown sandboxes as the same objects across incremental batches, and reads no page nobody wants", async () => {
		const { api, fetchApi } = setup();
		const plain = await open(fetchApi);
		const accountId = await personalAccount(plain);
		await plain.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		let read = 0;
		const paged: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname !== "/v1/sandboxes") return fetchApi(input, init);
			init?.signal?.throwIfAborted();
			const at = read++;
			url.searchParams.delete("cursor");
			const { items } = (await (await fetchApi(url, { headers: init?.headers ?? {} })).json()) as {
				items: { id: string }[];
			};
			return Response.json({
				items: items.map((item) => ({ ...item, id: `${item.id}_${at}` })),
				...(at === 4 ? {} : { nextCursor: String(at + 1) }),
			});
		};
		const source = await open(paged);
		const shown: (readonly unknown[])[] = [];
		const listed = await source.sandboxes.list(accountId, (soFar) => shown.push(soFar));
		expect(shown.map((soFar) => soFar.length)).toEqual([1, 2, 4]);
		for (const soFar of shown) for (const [at, box] of soFar.entries()) expect(box).toBe(listed[at]);

		read = 0;
		const unwanted = new AbortController();
		const left = source.sandboxes.list(accountId, () => unwanted.abort(), unwanted.signal);
		await expect(left).rejects.toThrow();
		expect(read).toBe(1);
	});

	it("still shows the gathered pages while the last page waits for unknown environment names", async () => {
		const { api, fetchApi } = setup();
		const plain = await open(fetchApi);
		const accountId = await personalAccount(plain);
		const environment = await plain.environments?.create({ accountId, name: "late-env" });
		const envId = environment?.id ?? "";
		await plain.sandboxes.create({ accountId, kind: "isolate" });
		await api.service.idle();
		let releaseEnvs = () => {};
		const envsHeld = new Promise<void>((resolve) => {
			releaseEnvs = resolve;
		});
		const source = await open(async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname === "/v1/environments") {
				await envsHeld;
				return fetchApi(input, init);
			}
			if (url.pathname !== "/v1/sandboxes") return fetchApi(input, init);
			const at = Number(url.searchParams.get("cursor") ?? 0);
			url.searchParams.delete("cursor");
			const { items } = (await (await fetchApi(url, init)).json()) as { items: Record<string, unknown>[] };
			return Response.json({
				items: items.slice(0, 1).map((item) => ({
					...item,
					id: `${String(item.id)}_${at}`,
					...(at === 2 ? { environmentIds: [envId] } : {}),
				})),
				...(at === 2 ? {} : { nextCursor: String(at + 1) }),
			});
		});
		const shown: Awaited<ReturnType<ComputeSource["sandboxes"]["list"]>>[] = [];
		const pending = source.sandboxes.list(accountId, (soFar) => shown.push(soFar));
		await expect.poll(() => shown.map((soFar) => soFar.length)).toEqual([1, 2, 3]);
		expect(shown[2]?.[2]?.environments).toEqual([{ id: envId, name: envId }]);
		releaseEnvs();
		const listed = await pending;
		expect(listed).toHaveLength(3);
		expect(listed[2]?.environments).toEqual([{ id: envId, name: "late-env" }]);
	});

	it("forwards abort signal to environment name fetches and skips them when aborted during page 1", async () => {
		const { api, fetchApi } = setup();
		const plain = await open(fetchApi);
		const accountId = await personalAccount(plain);
		const environment = await plain.environments?.create({ accountId, name: "web" });
		const envId = environment?.id ?? "";
		await plain.sandboxes.create({ accountId, kind: "isolate", environmentIds: [envId] });
		await api.service.idle();

		let envCalls = 0;
		const signals: (AbortSignal | undefined)[] = [];
		const paged: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname === "/v1/environments") {
				envCalls += 1;
				signals.push(init?.signal ?? undefined);
				init?.signal?.throwIfAborted();
				return fetchApi(input, init);
			}
			if (url.pathname !== "/v1/sandboxes") return fetchApi(input, init);
			init?.signal?.throwIfAborted();
			const at = Number(url.searchParams.get("cursor") ?? 0);
			url.searchParams.delete("cursor");
			const { items } = (await (await fetchApi(url, { headers: init?.headers ?? {} })).json()) as {
				items: { id: string }[];
			};
			return Response.json({
				items: items.map((item) => ({ ...item, id: `${item.id}_${at}` })),
				...(at === 2 ? {} : { nextCursor: String(at + 1) }),
			});
		};

		// Aborting inside page 1's show callback prevents learnNames from fetching /v1/environments.
		const aborted = await open(paged);
		const controller = new AbortController();
		await expect(aborted.sandboxes.list(accountId, () => controller.abort(), controller.signal)).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(envCalls).toBe(0);

		// A live load passes the caller's AbortSignal through to /v1/environments.
		const active = await open(paged);
		const liveController = new AbortController();
		const listed = await active.sandboxes.list(accountId, undefined, liveController.signal);
		expect(listed).toHaveLength(3);
		expect(envCalls).toBe(1);
		expect(signals).toEqual([liveController.signal]);
	});

	it("reads a sandbox's metrics over an hour, a day or a week, leaving out what nothing measured", async () => {
		const { api, fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, kind: "microvm" });
		await api.service.idle();
		const history = source.sandboxes.usageHistory;
		if (history === undefined) throw new Error("No usage history");
		// Just made: no readings, so no points, rather than a day of zeros.
		for (const range of ["1h", "24h", "1w"] as const) expect((await history(made.id, range)).points).toEqual([]);
		expect((await history(made.id, "24h")).intervalMs).toBe(300_000);
		expect((await history(made.id, "1w")).intervalMs).toBe(3_600_000);
	});

	it("maps a day's means for the chart: at each interval's end, a microVM's disk and IO, unmeasured ones left out", () => {
		const now = 1_000_000;
		const series = sandboxMeans(
			{
				sandboxId: "sbx_a",
				intervalSeconds: 300,
				points: [
					{ at: 100_000, cpu: 0, memoryMb: 0, runningSeconds: 0, cost: 0, measured: false },
					{
						at: 400_000,
						cpu: 0.5,
						memoryMb: 512,
						runningSeconds: 300,
						cost: 0,
						measured: true,
						diskUsedBytes: 2 * 1024 ** 3,
						ioPressure: 0.1,
					},
					// From a gateway before `measured`: one it ran in, and one it didn't.
					{ at: 700_000, cpu: 0.25, memoryMb: 256, runningSeconds: 120, cost: 0 },
					{ at: 900_000, cpu: 0, memoryMb: 0, runningSeconds: 0, cost: 0 },
				],
				totals: { runningSeconds: 0, cpuSeconds: 0, cost: { currency: "USD", total: 0, ratePerHour: 0 } },
				memLimitBytes: 4 * 1024 ** 3,
				diskTotalBytes: 20 * 1024 ** 3,
				series: { intervalMs: 5_000, points: [] },
			},
			now,
		);
		expect(series).toEqual({
			intervalMs: 300_000,
			memLimitBytes: 4 * 1024 ** 3,
			diskTotalBytes: 20 * 1024 ** 3,
			points: [
				{ at: 700_000, cpu: 0.5, memUsedBytes: 512 * 1024 ** 2, diskUsedBytes: 2 * 1024 ** 3, ioPressure: 0.1 },
				{ at: now, cpu: 0.25, memUsedBytes: 256 * 1024 ** 2 },
			],
		});
	});

	it("has no hosts for someone who isn't a super-admin", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi, "person-bob");
		expect(source.hosts).toBeUndefined();
		// Nor hosts of their own, where the deployment has account hosts off.
		expect(source.ownHosts).toBeUndefined();
	});

	it("gives anyone else their account's own hosts where the deployment has account hosts on", async () => {
		const { fetchApi } = setup({ accountHosts: true });
		const bob = await open(fetchApi, "person-bob");
		expect(bob.hosts).toBeUndefined();
		if (bob.ownHosts === undefined) throw new Error("No own hosts with account hosts on");
		const account = await personalAccount(bob);
		const own = bob.ownHosts(account);
		expect(await own.list()).toEqual([]);
		const join = await own.join({ name: "bob-laptop" });
		expect(join.token).toMatch(/^kth_/);
		expect(join.command).toContain(join.token);
		// Not another account's: Ada's personal account isn't Bob's to add hosts to.
		const ada = await open(fetchApi);
		const adas = bob.ownHosts(await personalAccount(ada));
		await expect(adas.join({})).rejects.toMatchObject({ code: "forbidden" });
		await expect(adas.list()).rejects.toMatchObject({ code: "forbidden" });
		// A super-admin manages the deployment's hosts instead.
		expect(ada.ownHosts).toBeUndefined();
	});
});

/** A host like the stub's, by another ID and name, with `change` over it. */
async function hostLike(id: string, change: Partial<BackendHost> = {}): Promise<BackendHost> {
	const [template] = (await createStubBackend().capabilities()).hosts;
	if (template === undefined) throw new Error("The stub has no host");
	return { ...template, id, name: id, ...change };
}

/** What a moved microVM can do on its new host, as the stub's microVMs can. */
const MICROVM_CAPABILITIES = {
	exec: true,
	files: true,
	javascript: true,
	python: true,
	ssh: true,
	desktop: false,
	browser: false,
	ports: true,
	docker: true,
	kvm: false,
	pause: true,
} as const;

/**
 * The stub backend with more hosts beside its own (`extra`) and a move: each waits for `gate` between its copy and
 * its start, so a test can read it mid-move, then lands on the host asked for, or fails with `refuse` where given.
 */
function movesBackend(extra: readonly BackendHost[], gate: Promise<void>, refuse?: string) {
	const stub = createStubBackend();
	return {
		...stub,
		capabilities: async () => {
			const base = await stub.capabilities();
			return { ...base, hosts: [...base.hosts, ...extra] };
		},
		moves: {
			move: async (_id, spec) => {
				await gate;
				if (refuse !== undefined) throw new KantelError("unavailable", refuse);
				const to = spec.to ?? spec.eligibleHosts?.[0];
				if (to === undefined) throw new KantelError("exhausted", "No host to move to");
				spec.onStarting?.(to);
				await new Promise((resolve) => setTimeout(resolve, 20));
				return { hostId: to, capabilities: MICROVM_CAPABILITIES };
			},
			settle: async () => ({ state: "failed" }),
			plan: async () => undefined,
		},
	} satisfies SandboxBackend;
}

describe("moving a sandbox to another host", () => {
	it("lists the other online microVM hosts of its pool it may use, by name", async () => {
		const extra = [
			await hostLike("host_c"),
			await hostLike("host_b"),
			await hostLike("host_isolates", { tiers: ["isolate"] }),
			await hostLike("host_arm", { arch: "aarch64" }),
			await hostLike("host_other_pool"),
		];
		const { api, fetchApi } = setup({ backend: movesBackend(extra, Promise.resolve()) });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, name: "mover", kind: "microvm" });
		await api.service.idle();
		const pool = await source.hosts?.pools?.create("elsewhere");
		if (pool === undefined) throw new Error("No pools for a super-admin");
		await api.store.hosts.update("host_other_pool", (host) => ({ ...host, poolId: pool.id }));
		const sandbox = await source.sandboxes.get(made.id);
		expect(sandbox.hostId).toBe(STUB_HOST_ID);
		const targets = await source.sandboxes.moveTargets?.(sandbox);
		// Its own host, an isolates-only host, another architecture and another pool's host aren't offered; none says
		// what a move does to memory yet (no dry run), so each restarts.
		expect(targets).toEqual([
			{ hostId: "host_b", hostName: "host_b" },
			{ hostId: "host_c", hostName: "host_c" },
		]);
		// Someone who can't see its host has nothing listed.
		const bob = await open(fetchApi, "person-bob");
		expect(await bob.sandboxes.moveTargets?.({ ...sandbox, hostId: "host_unseen" })).toEqual([]);
	});

	it("lists the hosts a move's dry run answers, with whether each keeps its memory and the pause expected", async () => {
		const backend = movesBackend([await hostLike("host_b"), await hostLike("host_c")], Promise.resolve());
		const plan: SandboxBackend = {
			...backend,
			moves: {
				...backend.moves,
				plan: async (_id, spec) =>
					spec.eligibleHosts.map((hostId) =>
						hostId === "host_b"
							? {
									hostId,
									memory: { kept: true },
									pauseMs: 4295,
									memoryBytes: 536_870_912,
									bytesPerSecond: 125_000_000,
									rateMeasured: false,
								}
							: {
									hostId,
									memory: {
										kept: false,
										reason: "The new host has another CPU than its host, so its memory can't be restored there",
									},
								},
					),
			},
		};
		const { api, fetchApi } = setup({ backend: plan });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, name: "mover", kind: "microvm" });
		await api.service.idle();
		const running = await source.sandboxes.get(made.id);
		expect(running.state).toBe("running");
		expect(await source.sandboxes.moveTargets?.(running)).toEqual([
			{ hostId: "host_b", hostName: "host_b", memory: "kept", pauseMs: 4295 },
			{
				hostId: "host_c",
				hostName: "host_c",
				memory: "restarts",
				restartReason: "The new host has another CPU than its host, so its memory can't be restored there",
			},
		]);
		// Nothing moved.
		expect((await source.sandboxes.get(made.id)).state).toBe("running");
	});

	it("shows it moving, by phase and to which host, and answers it running there", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { api, fetchApi } = setup({ backend: movesBackend([await hostLike("host_b")], gate) });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, name: "mover", kind: "microvm" });
		await api.service.idle();
		await source.sandboxes.stop(made.id);
		await api.service.idle();
		const stopped = await source.sandboxes.get(made.id);
		expect(stopped.state).toBe("stopped");
		const [target] = (await source.sandboxes.moveTargets?.(stopped)) ?? [];
		if (target === undefined || source.sandboxes.move === undefined) throw new Error("Nowhere to move it");

		const moving = source.sandboxes.move(made.id, { hostId: target.hostId, keepMemory: false });
		await vi.waitFor(async () => expect((await source.sandboxes.get(made.id)).state).toBe("moving"));
		const copying = await source.sandboxes.get(made.id);
		expect(copying.move).toMatchObject({ phase: "copying", hostId: "host_b", hostName: "host_b", keepMemory: false });
		expect(sandboxActions(copying.state)).toEqual({
			connect: false,
			stop: false,
			pause: false,
			resume: false,
			fork: false,
			recover: false,
		});
		release();
		const moved = await moving;
		expect(moved).toMatchObject({ id: made.id, state: "running", hostId: "host_b" });
		expect(moved.move).toBeUndefined();
	});

	it("says why a move failed, and leaves it stopped where it was", async () => {
		const reason = "host_b refused the sandbox's root image: it has no room for it";
		const { api, fetchApi } = setup({ backend: movesBackend([await hostLike("host_b")], Promise.resolve(), reason) });
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		const made = await source.sandboxes.create({ accountId, name: "mover", kind: "microvm" });
		await api.service.idle();
		await source.sandboxes.stop(made.id);
		await api.service.idle();
		await expect(source.sandboxes.move?.(made.id, { hostId: "host_b", keepMemory: false })).rejects.toThrow(reason);
		expect(await source.sandboxes.get(made.id)).toMatchObject({ state: "stopped", hostId: STUB_HOST_ID });
	});
});

describe("pools", () => {
	it("lists, makes, renames, makes default and deletes a super-admin's pools", async () => {
		const source = await open(setup().fetchApi);
		const pools = source.hosts?.pools;
		if (pools === undefined) throw new Error("No pools for a super-admin");
		const [first] = await pools.list();
		expect(first).toMatchObject({ name: "default", default: true });
		if (first === undefined) throw new Error("No default pool");

		const ci = await pools.create("ci");
		expect(ci).toMatchObject({ name: "ci", default: false, hosts: 0 });
		await expect(pools.create("ci")).rejects.toMatchObject({ code: "conflict" });
		expect((await pools.rename(ci.id, "ci-runners")).name).toBe("ci-runners");
		expect((await pools.makeDefault(ci.id)).default).toBe(true);
		expect((await pools.list()).find((pool) => pool.id === first.id)?.default).toBe(false);
		// The default isn't deleted, with Kantel's reason.
		await expect(pools.remove(ci.id)).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining("default"),
		});
		await pools.makeDefault(first.id);
		await pools.remove(ci.id);
		expect((await pools.list()).map((pool) => pool.name)).toEqual(["default"]);
	});

	it("moves a host only once it's drained, showing Kantel's reason before", async () => {
		const source = await open(setup().fetchApi);
		const hosts = source.hosts;
		if (hosts?.pools === undefined || hosts.move === undefined) throw new Error("No moves for a super-admin");
		const [defaultPool] = await hosts.pools.list();
		const ci = await hosts.pools.create("ci");
		expect((await hosts.list()).find((host) => host.id === STUB_HOST_ID)?.poolId).toBe(defaultPool?.id);

		await expect(hosts.move(STUB_HOST_ID, ci.id)).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining("Drain the host"),
		});
		await hosts.drain(STUB_HOST_ID);
		const moved = await hosts.move(STUB_HOST_ID, ci.id);
		expect(moved.poolId).toBe(ci.id);
		expect(moved.state).toBe("draining");
		expect((await hosts.pools.list()).find((pool) => pool.id === ci.id)?.hosts).toBe(1);
		// A pool with a host in it isn't deleted.
		await expect(hosts.pools.remove(ci.id)).rejects.toMatchObject({ code: "conflict" });
	});

	it("reads a host with no evacuation as none, and shows why sandboxes can't be moved off", async () => {
		const source = await open(setup().fetchApi);
		const hosts = source.hosts;
		if (hosts?.evacuate === undefined || hosts.evacuation === undefined) throw new Error("No evacuations");
		expect(await hosts.evacuation(STUB_HOST_ID)).toBeUndefined();
		expect((await hosts.list()).find((host) => host.id === STUB_HOST_ID)?.evacuation).toBeUndefined();
		// The stub's hosts don't move sandboxes: Kantel's reason, and the host not drained by it.
		await expect(hosts.evacuate(STUB_HOST_ID)).rejects.toMatchObject({
			code: "not_supported",
			message: expect.stringContaining("move sandboxes"),
		});
		expect((await hosts.list()).find((host) => host.id === STUB_HOST_ID)?.state).toBe("online");
	});

	it("names the chosen pool in a join token", async () => {
		const source = await open(setup().fetchApi);
		const hosts = source.hosts;
		if (hosts?.pools === undefined) throw new Error("No pools for a super-admin");
		const ci = await hosts.pools.create("ci");
		expect((await hosts.join({ pool: ci.id })).token).toMatch(/^kth_/);
		// The pool goes with the token: one Kantel doesn't have is refused.
		await expect(hosts.join({ pool: "pool_missing" })).rejects.toMatchObject({ code: "not_found" });
	});

	it("manages an account's own pools where the deployment has account hosts on", async () => {
		const { fetchApi } = setup({ accountHosts: true });
		const bob = await open(fetchApi, "person-bob");
		if (bob.ownHosts === undefined) throw new Error("No own hosts with account hosts on");
		const own = bob.ownHosts(await personalAccount(bob));
		if (own.pools === undefined || own.move === undefined) throw new Error("No pools for an account's own hosts");
		expect((await own.pools.list()).map((pool) => [pool.name, pool.default])).toEqual([["default", true]]);
		const agents = await own.pools.create("agents");
		expect((await own.join({ pool: agents.id })).token).toMatch(/^kth_/);
		expect((await own.pools.makeDefault(agents.id)).default).toBe(true);
		expect((await own.pools.rename(agents.id, "agent-sandboxes")).name).toBe("agent-sandboxes");
		// Not another account's: Ada's personal account's pools aren't Bob's to read.
		const ada = await open(fetchApi);
		await expect(bob.ownHosts(await personalAccount(ada)).pools?.list()).rejects.toMatchObject({ code: "forbidden" });
	});

	it("gives New sandbox the account's pools, and names the one picked in its shapes and its create", async () => {
		const { fetchApi } = setup({ accountHosts: true });
		const bob = await open(fetchApi, "person-bob");
		const accountId = await personalAccount(bob);
		const pools = bob.ownHosts?.(accountId).pools;
		if (pools === undefined || bob.sandboxes.pools === undefined) throw new Error("No pools for New sandbox");
		expect((await bob.sandboxes.pools(accountId)).map((pool) => [pool.name, pool.default])).toEqual([
			["default", true],
		]);
		const ci = await pools.create("ci");
		expect((await bob.sandboxes.pools(accountId)).map((pool) => pool.name).sort()).toEqual(["ci", "default"]);
		// ci has no hosts: its shapes have no microVMs, and a create in it is refused, naming it.
		expect((await bob.sandboxes.shapes?.(accountId, undefined, ci.id))?.microvm.available).toBe(false);
		await expect(bob.sandboxes.create({ accountId, kind: "isolate", poolId: ci.id })).rejects.toMatchObject({
			code: "unavailable",
			message: expect.stringContaining("No host in pool ci"),
		});
		await expect(bob.sandboxes.shapes?.(accountId, undefined, "pool_missing")).rejects.toMatchObject({
			code: "not_found",
		});
		// Naming none, it goes in the default pools as before: the deployment's shared host takes it.
		expect((await bob.sandboxes.create({ accountId, kind: "isolate" })).kind).toBe("isolate");
	});

	it("gives New sandbox no pools or hosts where the deployment has account hosts off, without asking a gateway that says so", async () => {
		const { fetchApi } = setup();
		const refused: string[] = [];
		const gateway =
			(older: boolean): typeof fetch =>
			async (input, init) => {
				const { pathname } = new URL(input instanceof Request ? input.url : input, ORIGIN);
				const response = await fetchApi(input, init);
				if (response.status === 501) refused.push(pathname);
				if (!older || pathname !== "/v1/whoami") return response;
				const { features: _omitted, ...withoutFeatures } = (await response.json()) as Record<string, unknown>;
				return Response.json(withoutFeatures);
			};
		const choices = async (source: ComputeSource) => {
			const accountId = await personalAccount(source);
			refused.length = 0;
			expect(await source.sandboxes.pools?.(accountId)).toEqual([]);
			return source.sandboxes.hosts?.(accountId);
		};
		expect(await choices(await open(gateway(false), "person-bob"))).toEqual([]);
		expect(refused).toEqual([]);
		// A super-admin's hosts are the deployment's, which are there all the same.
		expect(await choices(await open(gateway(false)))).toHaveLength(1);
		expect(refused).toEqual([]);
		// One from before it said is asked, and refuses.
		expect(await choices(await open(gateway(true), "person-bob"))).toEqual([]);
		expect(refused).toEqual(["/v1/pools", "/v1/hosts"]);
	});
});

describe("sticky disks", () => {
	it("has none where the deployment has sticky disks off", async () => {
		const { fetchApi } = setup();
		expect((await open(fetchApi)).stickyDisks).toBeUndefined();
		expect((await open(fetchApi, "person-bob")).stickyDisks).toBeUndefined();
	});

	it("has none behind a gateway from before sticky disks, which answers 404", async () => {
		const { fetchApi } = setup({ stickyDisks: true });
		const older: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname.startsWith("/v1/sticky-disks")) return notFound();
			const response = await fetchApi(input, init);
			if (url.pathname === "/v1/whoami" && response.ok) {
				const { features: _omitted, ...withoutFeatures } = (await response.json()) as Record<string, unknown>;
				return Response.json(withoutFeatures, { status: response.status });
			}
			return response;
		};
		expect((await open(older)).stickyDisks).toBeUndefined();
	});

	// A gateway's list has each disk's versions; one from before it did is asked for each disk.
	it.each([
		["the list", /^\/v1\/sticky-disks$/, 0],
		["a read of each, from an older gateway", /^\/v1\/sticky-disks\/sdk_/, 1],
	])("makes one in a shared pool, names its versions' hosts by %s, and deletes it", async (_, says, reads) => {
		const { fetchApi } = setup({ stickyDisks: true });
		const asked: string[] = [];
		// The API lists versions only once a sandbox commits, which the stub can't: a disk gains two here, on the stub's
		// host and on a host the caller can't see.
		const withVersions: typeof fetch = async (input, init) => {
			const response = await fetchApi(input, init);
			const request = input instanceof Request ? input : new Request(new URL(input, ORIGIN), init);
			const { pathname } = new URL(request.url);
			if (request.method !== "GET" || !pathname.startsWith("/v1/sticky-disks")) return response;
			if (pathname !== "/v1/sticky-disks") asked.push(pathname);
			const answer = (await response.json()) as Record<string, unknown>;
			const version = (id: string, hostId: string, allocatedBytes: number) => ({
				id,
				hostId,
				sandboxId: "sbx_ci",
				sizeBytes: 150 * 1024 ** 3,
				allocatedBytes,
				createdAt: 1_000,
			});
			const view = ({ versions: _none, ...disk }: Record<string, unknown>) =>
				says.test(pathname)
					? {
							...disk,
							head: "sdv_2",
							versions: [version("sdv_2", STUB_HOST_ID, 9_000), version("sdv_1", "hst_elsewhere", 8_000)],
						}
					: disk;
			const items = answer.items as Record<string, unknown>[] | undefined;
			return Response.json(items === undefined ? view(answer) : { items: items.map(view) });
		};
		const ada = await open(withVersions);
		const disks = ada.stickyDisks;
		const pools = ada.hosts?.pools;
		if (disks === undefined || pools === undefined) throw new Error("No sticky disks with them on");
		const accountId = await personalAccount(ada);
		// A super-admin may make one in the deployment's shared pools, marked so.
		const ci = await pools.create("ci");
		const choices = await disks.pools(accountId);
		expect(choices.find((pool) => pool.id === ci.id)).toMatchObject({ name: "ci", shared: true, default: false });

		const made = await disks.create({ accountId, name: "ci-cache", sizeGb: 150, poolId: ci.id, description: "CI" });
		expect(made).toMatchObject({ name: "ci-cache", sizeGb: 150, poolId: ci.id, description: "CI", versions: [] });
		await expect(disks.create({ accountId, name: "ci-cache", sizeGb: 10 })).rejects.toMatchObject({ code: "conflict" });

		const [listed] = await disks.list(accountId);
		expect(listed?.versions.map((each) => [each.hostId, each.hostName, each.allocatedBytes])).toEqual([
			[STUB_HOST_ID, expect.any(String), 9_000],
			["hst_elsewhere", undefined, 8_000],
		]);
		expect(listed?.head).toBe("sdv_2");
		expect(asked).toHaveLength(reads);

		await disks.remove(made.id);
		expect(await disks.list(accountId)).toEqual([]);
	});

	it("offers someone else only their account's own pools, none with account hosts off", async () => {
		const { fetchApi } = setup({ stickyDisks: true });
		const bob = await open(fetchApi, "person-bob");
		const disks = bob.stickyDisks;
		if (disks === undefined) throw new Error("No sticky disks with them on");
		const accountId = await personalAccount(bob);
		expect(await disks.pools(accountId)).toEqual([]);
		// Naming no pool, it joins the first sandbox's it is attached to.
		expect((await disks.create({ accountId, name: "pnpm-store", sizeGb: 20 })).poolId).toBeUndefined();

		const own = setup({ stickyDisks: true, accountHosts: true });
		const bobOwn = await open(own.fetchApi, "person-bob");
		const pools = await bobOwn.stickyDisks?.pools(await personalAccount(bobOwn));
		expect(pools?.map((pool) => [pool.name, pool.default, pool.shared])).toEqual([["default", true, undefined]]);
	});
});

describe("mounts", () => {
	const DIGEST = `sha256:${"3f2a".repeat(15)}9c01`;
	const json = (body: unknown): Response =>
		new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

	it("has none where the deployment has mounts off", async () => {
		const { fetchApi } = setup();
		expect((await open(fetchApi)).mounts).toBeUndefined();
		expect((await open(fetchApi, "person-bob")).mounts).toBeUndefined();
	});

	it("has none behind a gateway from before mounts, which answers 404", async () => {
		const { fetchApi } = setup();
		const older: typeof fetch = async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input, ORIGIN);
			if (url.pathname.startsWith("/v1/bundles")) return notFound();
			const response = await fetchApi(input, init);
			if (url.pathname === "/v1/whoami" && response.ok) {
				const { features: _omitted, ...withoutFeatures } = (await response.json()) as Record<string, unknown>;
				return Response.json(withoutFeatures, { status: response.status });
			}
			return response;
		};
		expect((await open(older)).mounts).toBeUndefined();
	});

	it("lists and deletes bundles and bucket sources, and names a sandbox's bucket mounts", async () => {
		const { api, fetchApi } = setup();
		// The stub API has mounts off, so `/v1/whoami` advertises mounts on, these routes answer here, and a sandbox's
		// read gains mounts.
		const calls: string[] = [];
		let accountId = "";
		let sandboxId = "";
		const withMounts: typeof fetch = async (input, init) => {
			const request = input instanceof Request ? input : new Request(new URL(input, ORIGIN), init);
			const url = new URL(request.url);
			const path = decodeURIComponent(url.pathname);
			if (path.startsWith("/v1/bundles") || path.startsWith("/v1/bucket-sources")) {
				calls.push(`${request.method} ${path}${url.search}`);
				if (request.method === "DELETE") return new Response(null, { status: 204 });
				if (path === "/v1/bundles") {
					return json({
						items: [{ digest: DIGEST, accountId, sizeBytes: 4_404_019, mountedBy: 1, createdAt: 1_000 }],
					});
				}
				return json({
					items: [
						{
							id: "bks_4kq9x2mt",
							accountId,
							name: "org files",
							provider: "s3",
							bucket: "org-files",
							endpoint: "https://acct.r2.cloudflarestorage.com",
							region: "auto",
							hasCredentials: true,
							mountedBy: 1,
							createdAt: 2_000,
						},
						{
							id: "bks_7hp3w8rn",
							accountId,
							name: "public datasets",
							provider: "gcs",
							bucket: "datasets",
							hasCredentials: false,
							mountedBy: 0,
							createdAt: 3_000,
						},
					],
				});
			}
			const response = await fetchApi(input, init);
			if (request.method === "GET" && path === "/v1/whoami" && response.ok) {
				const caller = (await response.json()) as { features?: Record<string, boolean> };
				return json({ ...caller, features: { ...caller.features, mounts: true } });
			}
			if (request.method !== "GET" || sandboxId === "" || path !== `/v1/sandboxes/${sandboxId}`) return response;
			const sandbox = (await response.json()) as object;
			return json({
				...sandbox,
				mounts: [
					{ path: "/mnt/skills", source: { kind: "bundle", digest: DIGEST }, status: "ready" },
					{
						path: "/mnt/org-files",
						source: { kind: "bucket", bucketSourceId: "bks_4kq9x2mt", prefix: "org/42/", refreshTtlSeconds: 60 },
						status: "failed",
						error: "This host can't mount buckets yet",
					},
					{
						path: "/mnt/new",
						source: { kind: "bucket", bucketSourceId: "bks_unknown", prefix: "" },
						status: "pending",
					},
				],
			});
		};

		const source = await open(withMounts);
		const mounts = source.mounts;
		if (mounts === undefined) throw new Error("No mounts where the deployment has them on");
		accountId = await personalAccount(source);

		expect(await mounts.bundles(accountId)).toEqual([
			{ digest: DIGEST, accountId, sizeBytes: 4_404_019, mountedBy: 1, createdAt: 1_000 },
		]);
		const sources = await mounts.bucketSources(accountId);
		expect(sources.map((bucket) => bucket.name)).toEqual(["org files", "public datasets"]);
		expect(sources[0]).toMatchObject({ endpoint: "https://acct.r2.cloudflarestorage.com", region: "auto" });
		expect(sources[1]).not.toHaveProperty("endpoint");
		expect(sources[1]).not.toHaveProperty("credentials");
		await mounts.removeBundle(accountId, DIGEST);
		await mounts.removeBucketSource("bks_7hp3w8rn");
		expect(calls).toEqual([
			`GET /v1/bundles?account=${accountId}`,
			`GET /v1/bucket-sources?account=${accountId}`,
			`DELETE /v1/bundles/${DIGEST}?account=${accountId}`,
			"DELETE /v1/bucket-sources/bks_7hp3w8rn",
		]);

		const made = await source.sandboxes.create({ accountId, name: "lab", kind: "isolate" });
		await api.service.idle();
		sandboxId = made.id;
		calls.length = 0;
		expect((await source.sandboxes.get(made.id)).mounts).toEqual([
			{ path: "/mnt/skills", source: { kind: "bundle", digest: DIGEST }, status: "ready" },
			{
				path: "/mnt/org-files",
				source: {
					kind: "bucket",
					bucketSourceId: "bks_4kq9x2mt",
					prefix: "org/42/",
					refreshTtlSeconds: 60,
					bucketSourceName: "org files",
					bucket: "org-files",
				},
				status: "failed",
				error: "This host can't mount buckets yet",
			},
			// One the console hasn't read, after reading them again: by its ID.
			{
				path: "/mnt/new",
				source: { kind: "bucket", bucketSourceId: "bks_unknown", prefix: "" },
				status: "pending",
			},
		]);
		expect(calls).toEqual([`GET /v1/bucket-sources?account=${accountId}`]);
	});
});

describe("sandbox addresses", () => {
	it("are under the domain the deployment names, never the console's own host (TASK-5220)", async () => {
		// The hosted console is on app.kantel.dev; its sandboxes are on kantel.run.
		vi.stubGlobal("location", { host: "app.kantel.dev", origin: "https://app.kantel.dev" });
		try {
			const { api, fetchApi } = setup({ sandboxDomain: "kantel.run" });
			const source = await open(fetchApi);
			expect(source.domain).toBe("kantel.run");
			const made = await source.sandboxes.create({
				accountId: await personalAccount(source),
				name: "keen",
				kind: "microvm",
			});
			await api.service.idle();
			const [listed] = await source.sandboxes.list(made.accountId);
			expect(listed?.hostname).toMatch(/^keen-[a-z0-9]+\.kantel\.run$/);
			// An SSH grant names the gateway's host, which isn't where sandboxes are: the named domain stays.
			await source.sandboxes.sshKey?.(made.id, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample ada@laptop");
			expect((await source.sandboxes.get(made.id))?.hostname).toMatch(/^keen-[a-z0-9]+\.kantel\.run$/);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("fall back to the page's host where the deployment names no domain", async () => {
		vi.stubGlobal("location", { host: "kantel.internal", origin: "https://kantel.internal" });
		try {
			const { api, fetchApi } = setup();
			const source = await open(fetchApi);
			const made = await source.sandboxes.create({
				accountId: await personalAccount(source),
				name: "lab",
				kind: "isolate",
			});
			await api.service.idle();
			const [listed] = await source.sandboxes.list(made.accountId);
			expect(listed?.hostname).toMatch(/^lab-[a-z0-9]+\.kantel\.internal$/);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("an organisation's personal tokens", () => {
	it("blocks and allows them, taking only the policy Kantel answers as saved", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const org = await source.accounts.createOrganisation({ name: "Acme", slug: "acme" });
		expect((await source.accounts.setPersonalTokens?.(org.id, "blocked"))?.personalTokens).toBe("blocked");
		expect((await source.accounts.setPersonalTokens?.(org.id, "allowed"))?.personalTokens).toBe("allowed");

		// A gateway from before them drops the unknown field from the request and the answer, and changes nothing.
		const legacy: typeof fetch = async (input, init) => {
			const request =
				typeof input === "string" || input instanceof URL
					? new Request(new URL(input, ORIGIN), init)
					: new Request(input, init);
			if (request.method !== "PATCH" || !new URL(request.url).pathname.startsWith("/v1/accounts/"))
				return fetchApi(request);
			const body = (await request.json()) as Record<string, unknown>;
			delete body.personalTokens;
			const answer = await fetchApi(
				new Request(request.url, { method: "PATCH", headers: request.headers, body: JSON.stringify(body) }),
			);
			const account = (await answer.json()) as Record<string, unknown>;
			delete account.personalTokens;
			return new Response(JSON.stringify(account), {
				status: answer.status,
				headers: { "content-type": "application/json" },
			});
		};
		const old = await open(legacy);
		await expect(old.accounts.setPersonalTokens?.(org.id, "blocked")).rejects.toThrow("doesn't support blocking");
		// And nothing was blocked.
		const listed = await (await open(fetchApi)).accounts.list();
		expect(listed.find((account) => account.id === org.id)?.personalTokens).toBe("allowed");
	});
});

describe("an account's snapshot copies", () => {
	it("turns them off and on, taking only the setting Kantel answers as saved", async () => {
		const { fetchApi } = setup();
		const source = await open(fetchApi);
		const accountId = await personalAccount(source);
		// On by default.
		expect((await source.accounts.list())[0]?.snapshotCopies).toBe(true);
		expect((await source.accounts.setSnapshotCopies?.(accountId, false))?.snapshotCopies).toBe(false);
		expect((await source.accounts.list())[0]?.snapshotCopies).toBe(false);
		expect((await source.accounts.setSnapshotCopies?.(accountId, true))?.snapshotCopies).toBe(true);

		// A gateway from before them drops the field from the request and the answer, and changes nothing.
		const legacy: typeof fetch = async (input, init) => {
			const request =
				typeof input === "string" || input instanceof URL
					? new Request(new URL(input, ORIGIN), init)
					: new Request(input, init);
			if (!new URL(request.url).pathname.startsWith("/v1/accounts")) return fetchApi(request);
			const body = request.method === "PATCH" ? ((await request.json()) as Record<string, unknown>) : undefined;
			if (body !== undefined) delete body.snapshotCopies;
			const answer = await fetchApi(
				body === undefined
					? request
					: new Request(request.url, { method: "PATCH", headers: request.headers, body: JSON.stringify(body) }),
			);
			const read = (await answer.json()) as Record<string, unknown>;
			const drop = (account: Record<string, unknown>) => {
				delete account.snapshotCopies;
			};
			if (Array.isArray(read.items)) for (const account of read.items as Record<string, unknown>[]) drop(account);
			else drop(read);
			return new Response(JSON.stringify(read), {
				status: answer.status,
				headers: { "content-type": "application/json" },
			});
		};
		const old = await open(legacy);
		// The console doesn't offer it there.
		expect((await old.accounts.list())[0]?.snapshotCopies).toBeUndefined();
		await expect(old.accounts.setSnapshotCopies?.(accountId, false)).rejects.toThrow("doesn't support keeping");
		// And nothing was turned off.
		expect((await source.accounts.list())[0]?.snapshotCopies).toBe(true);
	});
});
