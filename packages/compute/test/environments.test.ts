// Environments and their protected variables: sealing, the routes, what a sandbox made from one is given (a placeholder
// of its own for each protected value, never the value), rotation, forks, grants, the host-facing `protectedTable` and
// `recordEgress`, and that no answer, event, webhook payload or error ever carries a protected value.
import type { computeSchema } from "@kantel/api";
import { createKantelClient, KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
// The command line, against this service: its edits are checked end to end.
import type { PersonIdentity } from "../src/auth.ts";
import type { BackendEgress, ExecRequest, ExecResult, SandboxBackend, SandboxSpec } from "../src/backend.ts";
import { EGRESS_TRIM_MS, MAX_EGRESS_ENTRIES, type ReportedEgress } from "../src/egress/egress-reports.ts";
import { repoCredential } from "../src/environments/environment-forms.ts";
import { SET_UP_WRITES_MS } from "../src/environments/environment-setup.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createEphemeralSealer, createSealer, parseSecretsKey, sealedAt } from "../src/secrets.ts";
import { PROTECTED_VALUES_UNSUPPORTED } from "../src/service.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	type StoredEnvironment,
	type StoredSandbox,
	UniqueViolation,
} from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { bytesToBase64 } from "../src/util.ts";
import { openAccounts } from "./accounts-fixture.ts";
import { policyUpdates, whole } from "./whole.ts";

const BASE_URL = "http://compute.test/v1";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
};

/** The protected value every test hides. */
const SECRET = "ghp_TESTSECRETVALUE123";
const GITHUB = [{ host: "api.github.com", pathPrefixes: ["/repos/"], methods: ["GET", "POST"] }];
const PLACEHOLDER = /^kph_[0-9A-Za-z]{40}$/;
const KEY = bytesToBase64(new Uint8Array(32).fill(7));
const OTHER_KEY = bytesToBase64(new Uint8Array(32).fill(9));

const opened: ComputeApi[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	vi.useRealTimers();
	for (const api of opened.splice(0)) await api.close();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What the service asked of the backend. */
interface Recorded {
	/** Every machine made, by create or fork. */
	readonly specs: SandboxSpec[];
	readonly egress: {
		readonly sandboxId: string;
		readonly egress: BackendEgress | undefined;
		readonly revision?: number | undefined;
	}[];
	readonly secrets: { readonly sandboxId: string; readonly version: number }[];
	readonly execs: ExecRequest[];
	/** Every env update sent for a running sandbox (an environment attached or detached). */
	readonly envs: { readonly sandboxId: string; readonly env: { readonly [name: string]: string } }[];
}

/** Answers a command in place of the stub's shell, or `undefined` to let the stub run it. */
type ExecHook = (request: ExecRequest) => ExecResult | Promise<ExecResult> | undefined;

/** The stub backend, recording the specs it is given and taking egress and secrets updates as a host's would. */
function recordingBackend(
	execHook?: ExecHook,
	beforeCreate?: (spec: SandboxSpec) => Promise<void>,
	egressHook?: (egress: BackendEgress | undefined) => Promise<void>,
	envHook?: (env: { readonly [name: string]: string }) => Promise<void>,
	writeHook?: (path: string, fence: number | undefined) => Promise<void>,
): { readonly backend: SandboxBackend; readonly recorded: Recorded } {
	const stub = createStubBackend();
	const recorded: Recorded = { specs: [], egress: [], secrets: [], execs: [], envs: [] };
	const backend: SandboxBackend = {
		...stub,
		exec: async (sandboxId, request) => {
			recorded.execs.push(request);
			return execHook?.(request) ?? stub.exec(sandboxId, request);
		},
		create: async (spec) => {
			recorded.specs.push(spec);
			await beforeCreate?.(spec);
			return stub.create(spec);
		},
		fork: async (source, targets) => {
			recorded.specs.push(...targets);
			return stub.fork(source, targets);
		},
		policyUpdates: policyUpdates({
			egress: async (sandboxId, egress, revision) => {
				await egressHook?.(egress);
				recorded.egress.push({ sandboxId, egress, ...(revision === undefined ? {} : { revision }) });
			},
			secrets: async (sandboxId, version) => {
				recorded.secrets.push({ sandboxId, version });
			},
		}),
		writeFile: async (sandboxId, path, bytes, mode, options) => {
			await writeHook?.(path, options?.fence);
			return stub.writeFile(sandboxId, path, bytes, mode, options);
		},
		updateEnv: async (sandboxId, env) => {
			await envHook?.(env);
			recorded.envs.push({ sandboxId, env: { ...env } });
			await stub.updateEnv(sandboxId, env);
		},
	};
	return { backend, recorded };
}

function setup(
	options: {
		readonly store?: ComputeStore;
		readonly secretsKey?: string;
		readonly exec?: ExecHook;
		/** Awaited inside the backend's create, before the machine is made. */
		readonly beforeCreate?: (spec: SandboxSpec) => Promise<void>;
		/** Awaited inside the backend's egress update, before it is taken: throwing refuses it. */
		readonly onEgress?: (egress: BackendEgress | undefined) => Promise<void>;
		/** Awaited inside the backend's env update, before it is taken. */
		readonly onEnv?: (env: { readonly [name: string]: string }) => Promise<void>;
		/** Awaited inside the backend's file write, before it is made: throwing fails it. */
		readonly onWrite?: (path: string, fence: number | undefined) => Promise<void>;
		readonly now?: () => number;
		/** In place of the recording one. */
		readonly backend?: SandboxBackend;
	} = {},
) {
	const { backend, recorded } = recordingBackend(
		options.exec,
		options.beforeCreate,
		options.onEgress,
		options.onEnv,
		options.onWrite,
	);
	/** The bodies of the webhook requests sent. */
	const sent: string[] = [];
	const api = createComputeApi({
		backend: options.backend ?? backend,
		...(options.store === undefined ? {} : { store: options.store }),
		...(options.secretsKey === undefined ? {} : { secretsKey: options.secretsKey }),
		...(options.now === undefined ? {} : { now: options.now }),
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
		fetch: async (input, init) => {
			sent.push(await new Request(input, init).text());
			return new Response(null, { status: 204 });
		},
	});
	opened.push(api);
	const client = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	return { api, recorded, sent, client, tom: client("tom-token"), ann: client("ann-token") };
}

/** The error a call failed with; fails the test when it succeeded. */
async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

/** The spec the backend was given for a sandbox. */
function specOf(recorded: Recorded, sandboxId: string): SandboxSpec {
	const spec = recorded.specs.find((each) => each.sandboxId === sandboxId);
	if (spec === undefined) throw new Error(`The backend made no machine for ${sandboxId}`);
	return spec;
}

function last<T>(items: readonly T[]): T | undefined {
	return items[items.length - 1];
}

/** `backend`, with a plain LOG_LEVEL and a protected GH_TOKEN bound to GitHub's API. */
async function githubEnvironment(client: KantelClient, name = "backend") {
	const environment = await client.createEnvironment({ name });
	await client.setEnvironmentVariable(environment.id, "LOG_LEVEL", { value: "debug" });
	return client.setEnvironmentVariable(environment.id, "GH_TOKEN", {
		protected: true,
		value: SECRET,
		bindings: GITHUB,
	});
}

const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

describe("sealing", () => {
	const aad = sealedAt("environments", "env_one", "variables.GH_TOKEN");

	it("opens what it sealed, text or bytes, with a fresh IV each time", async () => {
		const sealer = createSealer(KEY);
		const sealed = await sealer.seal(SECRET, aad);
		expect(sealed.v).toBe(1);
		expect(JSON.stringify(sealed)).not.toContain(SECRET);
		expect(await sealer.openText(sealed, aad)).toBe(SECRET);
		expect((await sealer.seal(SECRET, aad)).iv).not.toBe(sealed.iv);

		const bytes = new Uint8Array([0, 1, 2, 254, 255]);
		expect([...(await sealer.open(await sealer.seal(bytes, aad), aad))]).toEqual([0, 1, 2, 254, 255]);
	});

	it("refuses to open a value moved to another place, or under another key, without saying what it was", async () => {
		const sealer = createSealer(KEY);
		const sealed = await sealer.seal(SECRET, aad);
		// Each opening starts only when it's awaited: started together, a later one could reject before anything
		// handled it, which the runner reports as an unhandled rejection.
		for (const opening of [
			() => sealer.open(sealed, sealedAt("environments", "env_two", "variables.GH_TOKEN")),
			() => sealer.open(sealed, sealedAt("environments", "env_one", "variables.OTHER")),
			() => createSealer(OTHER_KEY).open(sealed, aad),
			() => createEphemeralSealer().open(sealed, aad),
		]) {
			const error = await opening().then(
				() => undefined,
				(reason: unknown) => reason,
			);
			expect(error).toMatchObject({ code: "unavailable" });
			expect(String((error as Error).message)).not.toContain(SECRET);
		}
		await expect(sealer.open({ ...sealed, v: 2 } as unknown as typeof sealed, aad)).rejects.toMatchObject({
			code: "unavailable",
		});
	});

	it("refuses a key that isn't 32 bytes of base64, naming the setting and not the text", () => {
		expect(parseSecretsKey(KEY)).toHaveLength(32);
		expect(parseSecretsKey(` ${KEY}\n`)).toHaveLength(32);
		for (const text of [
			bytesToBase64(new Uint8Array(16)),
			bytesToBase64(new Uint8Array(33)),
			"not base64 at all!",
			"",
		]) {
			expect(() => parseSecretsKey(text)).toThrow(/KANTEL_SECRETS_KEY/);
			expect(() => createSealer(text)).toThrow(/32 bytes/);
		}
		try {
			createSealer("hunter2-is-not-a-key");
		} catch (error) {
			expect((error as Error).message).not.toContain("hunter2");
		}
		// A deployment with a key it can't use fails to start.
		expect(() =>
			createComputeApi({ backend: createStubBackend(), secretsKey: bytesToBase64(new Uint8Array(16)) }),
		).toThrow(/KANTEL_SECRETS_KEY/);
	});
});

describe("a SQL store", sqlTimeout, () => {
	async function sqlStore() {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		return database.driver;
	}

	it("without a secrets key refuses protected variables and secret files, and keeps plain variables", async () => {
		const driver = await sqlStore();
		const store = createSqlComputeStore(driver);
		expect(store.persistent).toBe(true);
		const { tom, recorded } = setup({ store });
		const environment = await tom.createEnvironment({ name: "plain" });

		const refused = await failure(
			tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: true, value: SECRET, bindings: GITHUB }),
		);
		expect(refused.code).toBe("not_supported");
		// What a user can act on: this deployment doesn't support them. Setting the key is the operator's, and in its log.
		expect(refused.message).toBe(PROTECTED_VALUES_UNSUPPORTED);
		expect(refused.message).not.toContain("KANTEL_SECRETS_KEY");
		expect(refused.message).not.toContain(SECRET);
		const file = await failure(tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: "token" }));
		expect(file.code).toBe("not_supported");

		const plain = await tom.setEnvironmentVariable(environment.id, "LOG_LEVEL", { value: "debug" });
		expect(plain.variables).toEqual([
			{ name: "LOG_LEVEL", protected: false, value: "debug", bindings: [], updatedAt: expect.any(Number) },
		]);
		expect(plain.files).toEqual([]);
		const sandbox = await tom.createSandbox({ environment: "plain", wait: true });
		expect(sandbox.state).toBe("running");
		expect(specOf(recorded, sandbox.id).env).toEqual({ LOG_LEVEL: "debug" });
		expect(JSON.stringify(await store.environments.list())).not.toContain(SECRET);
	});

	it("says on the caller whether it keeps protected values, so a client can check before it makes an environment", async () => {
		const without = setup({ store: createSqlComputeStore(await sqlStore()) });
		expect((await without.tom.getCaller()).protectedValues).toBe(false);
		const keyed = setup({ store: createSqlComputeStore(await sqlStore()), secretsKey: KEY });
		expect((await keyed.tom.getCaller()).protectedValues).toBe(true);
		// A memory store seals with a key of its own for the process, so it keeps them while it runs.
		expect((await setup().tom.getCaller()).protectedValues).toBe(true);
	});

	it("with a secrets key keeps protected values sealed, for every gateway with that key", async () => {
		const driver = await sqlStore();
		const store = createSqlComputeStore(driver);
		const { tom } = setup({ store, secretsKey: KEY });
		await githubEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: "backend", wait: true });
		expect(JSON.stringify(await store.environments.list())).not.toContain(SECRET);

		// Another gateway (or this one after a restart) with the key opens it; one with another key can't.
		const again = setup({ store: createSqlComputeStore(driver), secretsKey: KEY });
		const table = await again.api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(table?.entries.map((entry) => [entry.name, entry.value])).toEqual([["GH_TOKEN", SECRET]]);
		const wrong = setup({ store: createSqlComputeStore(driver), secretsKey: OTHER_KEY });
		const error = await wrong.api.service.protectedTable(STUB_HOST_ID, sandbox.id).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		expect(error).toMatchObject({ code: "unavailable" });
		expect(String((error as Error).message)).not.toContain(SECRET);
	});
});

describe("environments", () => {
	it("creates, lists, renames and deletes, with a name unique in its account", async () => {
		const { tom, ann } = setup();
		const made = await tom.createEnvironment({ name: "backend", description: "The API's" });
		expect(made).toMatchObject({
			name: "backend",
			description: "The API's",
			variables: [],
			files: [],
			repos: [],
			grants: [],
			sandboxCount: 0,
		});
		expect(made.id).toMatch(/^env_/);
		expect((await failure(tom.createEnvironment({ name: "backend" }))).code).toBe("conflict");
		expect((await failure(tom.createEnvironment({ name: "Not A Name" }))).code).toBe("invalid");

		// Another account has names of its own, and can't see this one's environments.
		const anns = await ann.createEnvironment({ name: "backend" });
		expect(anns.accountId).not.toBe(made.accountId);
		expect((await failure(ann.getEnvironment(made.id))).code).toBe("not_found");
		expect((await failure(ann.deleteEnvironment(made.id))).code).toBe("not_found");

		const other = await tom.createEnvironment({ name: "frontend" });
		expect((await failure(tom.updateEnvironment(other.id, { name: "backend" }))).code).toBe("conflict");
		const renamed = await tom.updateEnvironment(made.id, { name: "api", description: "" });
		expect(renamed.name).toBe("api");
		expect(renamed.description).toBeUndefined();
		// Renaming to its own name is no clash.
		expect((await tom.updateEnvironment(made.id, { name: "api" })).name).toBe("api");
		expect((await tom.getEnvironment(made.id)).name).toBe("api");
		expect((await tom.listEnvironments()).items.map((environment) => environment.name)).toEqual(["api", "frontend"]);

		await tom.deleteEnvironment(made.id);
		expect((await failure(tom.getEnvironment(made.id))).code).toBe("not_found");
		expect((await tom.listEnvironments()).items.map((environment) => environment.id)).toEqual([other.id]);
		expect((await ann.listEnvironments()).items.map((environment) => environment.id)).toEqual([anns.id]);
	});

	it("refuses Kantel's own names, a protected variable with no bindings, and bindings on a plain one", async () => {
		const { tom } = setup();
		const environment = await tom.createEnvironment({ name: "checks" });
		for (const name of ["KANTEL_X", "kantel_token", "https_proxy", "HTTP_PROXY", "No_Proxy", "1ST", "A-B"]) {
			expect((await failure(tom.setEnvironmentVariable(environment.id, name, { value: "x" }))).code).toBe("invalid");
		}
		// Each made only when it is awaited, so none is refused before its refusal is looked for.
		const unbound = [
			() => tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: true, value: SECRET }),
			() => tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: true, value: SECRET, bindings: [] }),
			() =>
				tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
					protected: true,
					value: SECRET,
					bindings: [{ host: "https://api.github.com" }],
				}),
			() =>
				tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
					protected: true,
					value: SECRET,
					bindings: [{ host: "api.github.com", pathPrefixes: ["/repos?token=1"] }],
				}),
			() => tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: true, value: "", bindings: GITHUB }),
			() => tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: true, bindings: GITHUB }),
			() => tom.setEnvironmentVariable(environment.id, "LOG_LEVEL", { value: "debug", bindings: GITHUB }),
			() => tom.setEnvironmentVariable(environment.id, "LOG_LEVEL", {}),
		];
		for (const call of unbound) {
			const refused = await failure(call());
			expect(refused.code).toBe("invalid");
			expect(refused.message).not.toContain(SECRET);
		}
		expect((await tom.getEnvironment(environment.id)).variables).toEqual([]);

		// A protected variable's bindings are kept in one form: lower-case hosts, upper-case methods.
		const saved = await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
			protected: true,
			value: SECRET,
			bindings: [{ host: "API.GitHub.com", methods: ["GET", "GET"] }, { host: "*.example.com" }],
		});
		expect(saved.variables).toEqual([
			{
				name: "GH_TOKEN",
				protected: true,
				bindings: [{ host: "api.github.com", methods: ["GET"] }, { host: "*.example.com" }],
				updatedAt: expect.any(Number),
			},
		]);
	});
});

describe("sandboxes made from an environment", () => {
	it("get its plain values and a placeholder of their own for each protected one, by ID or by name", async () => {
		const { api, tom, recorded } = setup();
		const environment = await githubEnvironment(tom);
		const byId = await tom.createSandbox({ environment: environment.id, env: { EXTRA: "1" }, wait: true });
		const byName = await tom.createSandbox({ environment: "backend", wait: true });
		expect(byId.environmentId).toBe(environment.id);
		expect(byName.environmentId).toBe(environment.id);
		expect(byId.grants).toEqual([]);

		const first = specOf(recorded, byId.id);
		const second = specOf(recorded, byName.id);
		expect(first.env).toMatchObject({ LOG_LEVEL: "debug", EXTRA: "1" });
		expect(Object.keys(first.env).sort()).toEqual(["EXTRA", "GH_TOKEN", "LOG_LEVEL"]);
		expect(first.env.GH_TOKEN).toMatch(PLACEHOLDER);
		expect(first.env.GH_TOKEN).toHaveLength(44);
		expect(second.env.GH_TOKEN).toMatch(PLACEHOLDER);
		expect(second.env.GH_TOKEN).not.toBe(first.env.GH_TOKEN);
		expect(JSON.stringify(recorded.specs)).not.toContain(SECRET);
		expect(JSON.stringify(await api.store.sandboxes.list())).not.toContain(SECRET);

		// Its egress names the bound hosts and the version, never the value.
		expect(first.egress).toEqual({
			defaultAction: "allow",
			allow: [],
			deny: [],
			attribution: false,
			protected: { version: expect.any(Number), intercept: ["api.github.com"] },
			revision: expect.any(Number),
		});
		// A command sees the placeholder.
		const echoed = await tom.runCommand(byId.id, { command: "echo $GH_TOKEN" });
		expect(echoed.stdout.trim()).toBe(first.env.GH_TOKEN);
		expect((await tom.getEnvironment(environment.id)).sandboxCount).toBe(2);
		// A sandbox with no environment is given no egress of its own.
		const bare = await tom.createSandbox({ wait: true });
		expect(specOf(recorded, bare.id).egress).toBeUndefined();
	});

	it("refuses an env naming a protected variable or one of Kantel's, and an environment not in the account", async () => {
		const { tom, ann } = setup();
		const environment = await githubEnvironment(tom);
		const named = await failure(tom.createSandbox({ environment: "backend", env: { GH_TOKEN: "mine" } }));
		expect(named.code).toBe("invalid");
		expect(named.message).toContain("GH_TOKEN");
		expect((await failure(tom.createSandbox({ environment: "backend", env: { KANTEL_X: "1" } }))).code).toBe("invalid");
		expect((await failure(tom.createSandbox({ env: { HTTPS_PROXY: "http://elsewhere" } }))).code).toBe("invalid");
		expect((await failure(tom.createSandbox({ environment: "nope" }))).code).toBe("not_found");
		expect((await failure(ann.createSandbox({ environment: environment.id }))).code).toBe("not_found");
		expect((await failure(ann.createSandbox({ environment: "backend" }))).code).toBe("not_found");
		// A plain variable may be overridden.
		const own = await tom.createSandbox({ environment: "backend", env: { LOG_LEVEL: "trace" }, wait: true });
		expect((await tom.runCommand(own.id, { command: "echo $LOG_LEVEL" })).stdout).toBe("trace\n");
	});

	it("are written the environment's secret files once running", async () => {
		const { tom } = setup();
		const environment = await tom.createEnvironment({ name: "files" });
		const npmrc = "//registry.npmjs.org/:_authToken=npm_FILESECRET789\n";
		const saved = await tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: npmrc });
		expect(saved.files).toEqual([
			{ path: "/home/user/.npmrc", mode: 0o600, sizeBytes: npmrc.length, updatedAt: expect.any(Number) },
		]);
		expect(JSON.stringify(saved)).not.toContain("npm_FILESECRET789");
		const sandbox = await tom.createSandbox({ type: "microvm", environment: "files", wait: true });
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe(npmrc);
	});

	it("clone the environment's repositories once running, never waiting on a prompt, and a failure is an event", async () => {
		const { tom, recorded } = setup({
			exec: (request) =>
				request.command.includes("git clone")
					? request.command.includes("private")
						? { exitCode: 128, stdout: "", stderr: "fatal: could not read Username", timedOut: false }
						: { exitCode: 0, stdout: "", stderr: "", timedOut: false }
					: undefined,
		});
		const environment = await githubEnvironment(tom, "repos");
		await tom.putEnvironmentRepos(environment.id, {
			repos: [
				{ url: "https://github.com/acme/app", ref: "main" },
				{ url: "https://github.com/acme/private", path: "/home/user/p" },
			],
		});
		const sandbox = await tom.createSandbox({ environment: "repos", wait: true });
		const clones = recorded.execs.filter((request) => request.command.includes("git clone"));
		expect(clones.map((request) => request.command)).toEqual([
			expect.stringMatching(
				/ into='\/home\/user\/app';.* git clone --depth 1 --branch 'main' -- 'https:\/\/github.com\/acme\/app' /,
			),
			expect.stringMatching(/ into='\/home\/user\/p';.* git clone --depth 1 -- 'https:\/\/github.com\/acme\/private' /),
		]);
		for (const request of clones) {
			expect(request.env?.GIT_TERMINAL_PROMPT).toBe("0");
			// The placeholder, for the proxy to swap: never the value.
			expect(request.env?.GH_TOKEN).toMatch(PLACEHOLDER);
			expect(JSON.stringify(request)).not.toContain(SECRET);
		}
		const degraded = (await tom.listEvents({ sandboxId: sandbox.id })).items.filter(
			(event) => event.type === "sandbox.degraded",
		);
		expect(degraded.map((event) => (event.data as { reason?: string }).reason)).toEqual([
			"The environment's repository https://github.com/acme/private wasn't cloned into /home/user/p: fatal: could not read Username",
		]);
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
	});

	it("keep their placeholder through a rotation, which their host is told of", async () => {
		const { api, tom, recorded } = setup();
		const environment = await githubEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		const placeholder = specOf(recorded, sandbox.id).env.GH_TOKEN;
		expect(placeholder).toMatch(PLACEHOLDER);

		const before = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(before?.entries).toEqual([
			{
				placeholder,
				name: "GH_TOKEN",
				value: SECRET,
				bindings: [{ host: "api.github.com", pathPrefixes: ["/repos/"], methods: ["GET", "POST"] }],
			},
		]);
		expect(recorded.secrets).toEqual([]);

		const rotated = "ghp_ROTATEDVALUE456";
		const answer = await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { value: rotated });
		expect(JSON.stringify(answer)).not.toContain(rotated);
		expect(answer.variables.find((variable) => variable.name === "GH_TOKEN")?.protected).toBe(true);
		await api.service.idle();
		const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(after?.entries.map((entry) => [entry.placeholder, entry.value])).toEqual([[placeholder, rotated]]);
		expect(after?.version).toBeGreaterThan(before?.version ?? Number.POSITIVE_INFINITY);
		expect(recorded.secrets).toEqual([{ sandboxId: sandbox.id, version: after?.version }]);
		expect((await api.store.sandboxes.get(sandbox.id))?.env.GH_TOKEN).toBe(placeholder);

		// New bindings without the value keep it, and reach the host's egress.
		await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { bindings: [{ host: "*.github.com" }] });
		await api.service.idle();
		const rebound = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(rebound?.entries).toEqual([
			{
				placeholder,
				name: "GH_TOKEN",
				value: rotated,
				bindings: [{ host: "*.github.com", pathPrefixes: [], methods: [] }],
			},
		]);
		expect(rebound?.version).toBeGreaterThan(after?.version ?? Number.POSITIVE_INFINITY);
		expect(last(recorded.secrets)).toEqual({ sandboxId: sandbox.id, version: rebound?.version });
		expect(last(recorded.egress)?.egress?.protected).toEqual({
			version: rebound?.version,
			intercept: ["*.github.com"],
		});
	});

	it("fork with fresh placeholders", async () => {
		const { api, tom, recorded } = setup();
		await githubEnvironment(tom);
		const source = await tom.createSandbox({ environment: "backend", wait: true });
		const [fork] = (await tom.forkSandbox(source.id, { wait: true })).items;
		if (fork === undefined) throw new Error("No fork");
		expect(fork.state).toBe("running");
		expect(fork.environmentId).toBe(source.environmentId);

		const parent = specOf(recorded, source.id).env.GH_TOKEN;
		const own = specOf(recorded, fork.id).env;
		expect(own.GH_TOKEN).toMatch(PLACEHOLDER);
		expect(own.GH_TOKEN).not.toBe(parent);
		expect(own.LOG_LEVEL).toBe("debug");
		expect(specOf(recorded, fork.id).egress?.protected?.intercept).toEqual(["api.github.com"]);

		const table = await api.service.protectedTable(STUB_HOST_ID, fork.id);
		expect(table?.entries.map((entry) => [entry.placeholder, entry.value])).toEqual([[own.GH_TOKEN, SECRET]]);
		expect(JSON.stringify(table)).not.toContain(parent ?? "kph_");
		expect((await tom.getSandboxEgress(fork.id)).protectedVariables).toEqual([
			{
				name: "GH_TOKEN",
				placeholderPrefix: own.GH_TOKEN?.slice(0, 8),
				bindings: GITHUB,
				environmentId: source.environmentId,
			},
		]);
	});
});

describe("no protected value leaves Kantel but to its sandbox's host", () => {
	it("in any answer, event, webhook payload, error or stored record", async () => {
		const { api, tom, sent } = setup();
		await tom.createWebhook({
			name: "everything",
			url: "https://hooks.example.com/kantel",
			events: ["sandbox.created", "sandbox.running", "sandbox.degraded", "sandbox.stopped"],
		});
		const answers: unknown[] = [];
		const keep = <T>(answer: T): T => {
			answers.push(answer);
			return answer;
		};
		const environment = keep(await tom.createEnvironment({ name: "backend" }));
		keep(
			await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
				protected: true,
				value: SECRET,
				bindings: GITHUB,
			}),
		);
		keep(await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { bindings: [{ host: "api.github.com" }] }));
		keep(await tom.getEnvironment(environment.id));
		keep(await tom.listEnvironments());
		keep(await tom.updateEnvironment(environment.id, { description: "With a token" }));
		keep(
			await tom.putEnvironmentGrants(environment.id, {
				grants: [{ action: "deny", host: "api.github.com", methods: ["DELETE"] }],
			}),
		);
		const sandbox = keep(await tom.createSandbox({ environment: "backend", wait: true }));
		keep(await tom.getSandbox(sandbox.id));
		keep(await tom.listSandboxes());
		keep(await tom.getSandboxEgress(sandbox.id));
		keep(await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] }));
		keep(await tom.forkSandbox(sandbox.id, { wait: true }));
		keep(await tom.runCommand(sandbox.id, { command: "env" }));
		// Only the host it runs on is given it.
		const table = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(table?.entries.map((entry) => entry.value)).toEqual([SECRET]);
		keep(await tom.stopSandbox(sandbox.id, { wait: true }));
		keep(await tom.listEvents());

		const messages: string[] = [];
		for (const call of [
			() => tom.setEnvironmentVariable(environment.id, "OTHER", { protected: true, value: SECRET }),
			() =>
				tom.setEnvironmentVariable(environment.id, "KANTEL_TOKEN", {
					protected: true,
					value: SECRET,
					bindings: GITHUB,
				}),
			() =>
				tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
					protected: true,
					value: SECRET,
					bindings: [{ host: SECRET }],
				}),
			() => tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: false, bindings: GITHUB }),
			() => tom.createSandbox({ environment: "backend", env: { GH_TOKEN: SECRET } }),
		]) {
			messages.push((await failure(call())).message);
		}
		await api.service.idle();

		for (const answer of answers) expect(JSON.stringify(answer)).not.toContain(SECRET);
		for (const message of messages) {
			expect(message).not.toContain(SECRET);
			expect(message.toLowerCase()).not.toContain(SECRET.toLowerCase());
		}
		await api.dispatcher.drain();
		const deliveries = await api.store.deliveries.list();
		expect(deliveries.length).toBeGreaterThan(0);
		for (const body of sent) expect(body).not.toContain(SECRET);
		for (const records of [
			deliveries,
			await api.store.events.list(),
			await api.store.environments.list(),
			await api.store.sandboxes.list(),
			await api.store.commands.list(),
			await api.store.idempotency.list(),
		]) {
			expect(JSON.stringify(records)).not.toContain(SECRET);
		}
	});
});

describe("what is one sandbox's", () => {
	it("goes to the host it was placed on as it starts, not the one it was on before, and to its own once it runs", async () => {
		let placed: string | undefined = STUB_HOST_ID;
		let booting: Promise<void> | undefined;
		const { backend } = recordingBackend();
		const held: SandboxBackend = {
			...backend,
			scheduler: whole({
				placedOn: async () => {
					if (placed === undefined) throw new Error("the database is away");
					return placed;
				},
			}),
			start: async (...args) => {
				await booting;
				return backend.start(...args);
			},
			create: async (spec) => {
				await booting;
				return backend.create(spec);
			},
		};
		const { api, tom } = setup({ backend: held });
		const { service } = api;
		const environment = await githubEnvironment(tom);
		/** Whether each of a sandbox's is given to a host: its protected values, its signing key and its env. */
		const given = async (hostId: string, id: string) =>
			(
				await Promise.all([
					service.protectedTable(hostId, id),
					service.signingKey(hostId, id),
					service.sandboxEnv(hostId, id),
				])
			).map((answer) => answer !== undefined);
		const all = [true, true, true];
		const none = [false, false, false];
		const hold = () => {
			let release: () => void = () => undefined;
			booting = new Promise<void>((resolve) => {
				release = resolve;
			});
			return release;
		};

		// Its first boot, whose record names no host yet: what its setup needs is there for the host that boots it.
		placed = "host_selected";
		let release = hold();
		const { id } = await tom.createSandbox({ environment: environment.id });
		expect((await tom.getSandbox(id)).state).toBe("starting");
		expect(await given("host_selected", id)).toEqual(all);
		expect(await given(STUB_HOST_ID, id)).toEqual(none);
		release();
		await service.idle();
		expect(await given("host_selected", id)).toEqual(none);
		expect(await given(STUB_HOST_ID, id)).toEqual(all);

		// Started again elsewhere: its record still names the host it stopped on.
		await tom.stopSandbox(id, { wait: true });
		release = hold();
		await tom.startSandbox(id);
		expect((await tom.getSandbox(id)).state).toBe("starting");
		expect(await given("host_selected", id)).toEqual(all);
		expect(await given(STUB_HOST_ID, id)).toEqual(none);
		// Where it is placed can't be read: the host is told to ask again, not that the sandbox isn't its own.
		placed = undefined;
		await expect(service.protectedTable("host_selected", id)).rejects.toThrow("the database is away");
		placed = "host_selected";
		release();
		await service.idle();
	});
});

describe("protectedTable", () => {
	it("is the sandbox's own host's alone, and empty once its environment is gone", async () => {
		const { api, tom, recorded } = setup();
		const environment = await githubEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		expect(await api.service.protectedTable("host_other", sandbox.id)).toBeUndefined();
		expect(await api.service.protectedTable(STUB_HOST_ID, "sbx_missing")).toBeUndefined();
		const table = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(table?.entries.map((entry) => entry.name)).toEqual(["GH_TOKEN"]);

		const bare = await tom.createSandbox({ wait: true });
		expect(await api.service.protectedTable(STUB_HOST_ID, bare.id)).toMatchObject({ entries: [] });

		// A variable removed no longer resolves, and the host is told.
		await tom.deleteEnvironmentVariable(environment.id, "GH_TOKEN");
		await api.service.idle();
		expect(await api.service.protectedTable(STUB_HOST_ID, sandbox.id)).toMatchObject({ entries: [] });
		expect(last(recorded.secrets)?.sandboxId).toBe(sandbox.id);
		expect((await tom.getSandboxEgress(sandbox.id)).protectedVariables).toEqual([]);

		// So with the environment deleted.
		await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { protected: true, value: SECRET, bindings: GITHUB });
		await api.service.idle();
		const told = recorded.secrets.length;
		await tom.deleteEnvironment(environment.id);
		await api.service.idle();
		expect(recorded.secrets.length).toBe(told + 1);
		expect(await api.service.protectedTable(STUB_HOST_ID, sandbox.id)).toMatchObject({ entries: [] });
		// Deleted, it is gone for the host too.
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.deleteSandbox(sandbox.id);
		await api.service.idle();
		expect(await api.service.protectedTable(STUB_HOST_ID, sandbox.id)).toBeUndefined();
	});
});

describe("an upstream's credentials", () => {
	it("are the sandbox's own host's alone, where it asks, with or without an environment", async () => {
		const { api, tom } = setup();
		const upstream = { url: "http://gateway.example:3128", headers: { "x-gateway-key": "hush-789" } };
		await tom.putProxySettings({ enabled: true, upstream, attribution: true });
		const environment = await githubEnvironment(tom);
		const bare = await tom.createSandbox({ wait: true });
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		for (const { id } of [bare, sandbox]) {
			expect(await api.service.protectedTable(STUB_HOST_ID, id, { upstream: true })).toMatchObject({
				upstream: { ...upstream, attribution: true },
			});
			expect(await api.service.protectedTable(STUB_HOST_ID, id)).not.toHaveProperty("upstream");
			expect(await api.service.protectedTable("host_other", id, { upstream: true })).toBeUndefined();
		}
		await tom.putProxySettings({ enabled: false, upstream: { url: upstream.url } });
		expect(await api.service.protectedTable(STUB_HOST_ID, bare.id, { upstream: true })).not.toHaveProperty("upstream");
	});
});

describe("recordEgress", () => {
	it("keeps and answers the variable a refusal was for, and that no rule allows the host, where a host says them", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const denied = (at: number, extra: object): ReportedEgress => ({
			at,
			sandboxId: sandbox.id,
			method: "POST",
			host: "webhook.example",
			port: 443,
			allowed: false,
			swapped: [],
			inspected: true,
			bytesUp: 0,
			bytesDown: 0,
			...extra,
		});
		await api.service.recordEgress(STUB_HOST_ID, [
			denied(4, { code: "placeholder-unbound", variable: "TOKEN" }),
			denied(3, { code: "denied", noRule: true }),
			// An older host's, and one whose fields aren't what they should be.
			denied(2, { code: "denied", reason: "not on the account's allow list" }),
			denied(1, { code: "denied", variable: 7, noRule: "yes" }),
		]);
		const said = ({ at, variable, noRule }: { at: number; variable?: string; noRule?: boolean }) => ({
			at,
			...(variable === undefined ? {} : { variable }),
			...(noRule === undefined ? {} : { noRule }),
		});
		const expected = [{ at: 4, variable: "TOKEN" }, { at: 3, noRule: true }, { at: 2 }, { at: 1 }];
		expect((await tom.getSandboxEgress(sandbox.id)).entries.map(said)).toEqual(expected);
		expect((await tom.listEgress({ sandboxId: sandbox.id })).items.map(said)).toEqual(expected);
	});

	it("keeps a host's reports for its own sandboxes, without query strings, the newest 1000", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const record = (at: number, extra: Partial<ReportedEgress> = {}): ReportedEgress => ({
			at,
			sandboxId: sandbox.id,
			method: "GET",
			host: "api.github.com",
			port: 443,
			path: "/repos/lleverage-ai/kantel",
			allowed: true,
			swapped: [],
			inspected: true,
			status: 200,
			bytesUp: 10,
			bytesDown: 20,
			...extra,
		});
		const tunnel: ReportedEgress = {
			at: 3,
			sandboxId: sandbox.id,
			method: "CONNECT",
			host: "tracker.example",
			port: 443,
			allowed: false,
			reason: "Denied by a grant",
			rule: "deny tracker.example",
			code: "denied",
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		};

		// Another host's report of this sandbox, and a report of a sandbox that doesn't exist, are dropped.
		await api.service.recordEgress("host_other", [record(1)]);
		await api.service.recordEgress(STUB_HOST_ID, [{ ...record(1), sandboxId: "sbx_missing" }]);
		expect((await tom.getSandboxEgress(sandbox.id)).entries).toEqual([]);

		await api.service.recordEgress(STUB_HOST_ID, [
			record(2, { path: `/search?q=${SECRET}#frag`, swapped: ["GH_TOKEN"] }),
			tunnel,
		]);
		const [connect, search, ...rest] = (await tom.getSandboxEgress(sandbox.id)).entries;
		expect(rest).toEqual([]);
		expect(search).toEqual({
			id: expect.stringMatching(/^egr_/),
			at: 2,
			method: "GET",
			host: "api.github.com",
			port: 443,
			path: "/search",
			decision: "allowed",
			swapped: ["GH_TOKEN"],
			inspected: true,
			status: 200,
			bytesUp: 10,
			bytesDown: 20,
		});
		expect(connect).toEqual({
			id: expect.stringMatching(/^egr_/),
			at: 3,
			method: "CONNECT",
			host: "tracker.example",
			port: 443,
			decision: "denied",
			reason: "Denied by a grant",
			rule: "deny tracker.example",
			code: "denied",
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		});
		expect(JSON.stringify(await api.store.egress.list())).not.toContain(SECRET);

		// 2 + 998 is 1000; 7 more push the oldest 7 out, in a while.
		await api.service.recordEgress(
			STUB_HOST_ID,
			Array.from({ length: 998 }, (_, index) => record(100 + index)),
		);
		expect(await api.store.egress.list({ sandboxId: sandbox.id })).toHaveLength(MAX_EGRESS_ENTRIES);
		await api.service.recordEgress(
			STUB_HOST_ID,
			Array.from({ length: 7 }, (_, index) => record(5000 + index)),
		);
		await vi.advanceTimersByTimeAsync(EGRESS_TRIM_MS - 1);
		await api.service.idle();
		expect(await api.store.egress.list({ sandboxId: sandbox.id })).toHaveLength(MAX_EGRESS_ENTRIES + 7);
		await vi.advanceTimersByTimeAsync(1);
		await api.service.idle();
		const kept = await api.store.egress.list({ sandboxId: sandbox.id });
		expect(kept).toHaveLength(MAX_EGRESS_ENTRIES);
		const times = kept.map((entry) => entry.at);
		expect(Math.min(...times)).toBe(105);
		expect(Math.max(...times)).toBe(5006);
		const answered = await tom.getSandboxEgress(sandbox.id, { limit: 3 });
		expect(answered.entries.map((entry) => entry.at)).toEqual([5006, 5005, 5004]);
		expect((await tom.getSandboxEgress(sandbox.id)).entries).toHaveLength(100);

		// Many at once are not waited for, nor is what a gateway owes when it closes.
		const more = (count: number) =>
			api.service.recordEgress(
				STUB_HOST_ID,
				Array.from({ length: count }, (_, index) => record(6000 + index)),
			);
		const held = async () => (await api.store.egress.list({ sandboxId: sandbox.id })).length;
		await more(500);
		await api.service.idle();
		expect(await held()).toBe(MAX_EGRESS_ENTRIES);
		await more(5);
		expect(await held()).toBe(MAX_EGRESS_ENTRIES + 5);
		await api.close();
		expect(await held()).toBe(MAX_EGRESS_ENTRIES);
	});
});

describe("grants", () => {
	it("reach the backend's egress, the environment's then the sandbox's, each with its rule", async () => {
		const { api, tom, recorded } = setup();
		const environment = await tom.createEnvironment({ name: "grants" });
		const withGrants = await tom.putEnvironmentGrants(environment.id, {
			grants: [{ action: "allow", host: "registry.npmjs.org" }],
		});
		expect(withGrants.grants).toEqual([
			{ id: expect.stringMatching(/^grt_[a-z0-9]+$/), action: "allow", host: "registry.npmjs.org" },
		]);
		const npm = { action: "allow", host: "registry.npmjs.org", rule: "allow registry.npmjs.org" };
		const open = { defaultAction: "allow", allow: [], deny: [], attribution: false, revision: expect.any(Number) };

		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		// Made with the environment's grants; with no protected variable, nothing to intercept for them.
		expect(specOf(recorded, sandbox.id).egress).toEqual({ ...open, grants: [npm] });

		const egress = await tom.putSandboxGrants(sandbox.id, {
			grants: [{ action: "deny", host: "API.github.com", methods: ["DELETE"], paths: ["/repos/*"] }],
		});
		expect(egress.grants).toEqual([
			{
				id: expect.stringMatching(/^grt_[a-z0-9]+$/),
				action: "deny",
				host: "api.github.com",
				methods: ["DELETE"],
				paths: ["/repos/*"],
			},
		]);
		expect(egress.environmentGrants).toEqual(withGrants.grants);
		await api.service.idle();
		const deleteRepos = {
			action: "deny",
			host: "api.github.com",
			methods: ["DELETE"],
			paths: ["/repos/*"],
			rule: "deny DELETE api.github.com /repos/*",
		};
		expect(last(recorded.egress)).toEqual({
			sandboxId: sandbox.id,
			egress: { ...open, grants: [npm, deleteRepos] },
			revision: expect.any(Number),
		});

		// The environment's grants changed reach its running sandboxes.
		await tom.putEnvironmentGrants(environment.id, { grants: [] });
		await api.service.idle();
		expect(last(recorded.egress)).toEqual({
			sandboxId: sandbox.id,
			egress: { ...open, grants: [deleteRepos] },
			revision: expect.any(Number),
		});

		// An edit keeps its grants' IDs; the sandbox answers them too.
		const kept = await tom.putSandboxGrants(sandbox.id, { grants: egress.grants });
		expect(kept.grants.map((grant) => grant.id)).toEqual(egress.grants.map((grant) => grant.id));
		expect((await tom.getSandbox(sandbox.id)).grants).toEqual(kept.grants);
		expect(
			(await failure(tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: "not a host" }] }))).code,
		).toBe("invalid");

		// Every grant off, the sandbox's egress is nothing again.
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		await api.service.idle();
		expect(last(recorded.egress)).toEqual({ sandboxId: sandbox.id, egress: undefined, revision: expect.any(Number) });
	});

	it("take `*` for every host, beside a host and the names under one; a binding never does", async () => {
		const { api, tom, recorded } = setup({ secretsKey: KEY });
		const environment = await tom.createEnvironment({ name: "every-host" });
		const withGrants = await tom.putEnvironmentGrants(environment.id, {
			grants: [
				{ action: "deny", host: "*", methods: ["DELETE"] },
				{ action: "allow", host: "*.example.com" },
				{ action: "allow", host: "registry.npmjs.org" },
			],
		});
		expect(withGrants.grants.map((grant) => grant.host)).toEqual(["*", "*.example.com", "registry.npmjs.org"]);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		const own = await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: " * " }] });
		expect(own.grants.map((grant) => grant.host)).toEqual(["*"]);
		await api.service.idle();
		// What the host enforces: its proxy takes `*` as every host.
		expect(last(recorded.egress)?.egress?.grants).toEqual([
			{ action: "deny", host: "*", methods: ["DELETE"], rule: "deny DELETE *" },
			{ action: "allow", host: "*.example.com", rule: "allow *.example.com" },
			{ action: "allow", host: "registry.npmjs.org", rule: "allow registry.npmjs.org" },
			{ action: "deny", host: "*", rule: "deny *" },
		]);
		for (const host of ["*.", "**", "*example.com", "a.*.com"]) {
			const refused = await failure(tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host }] }));
			expect(refused.code, host).toBe("invalid");
		}
		const everywhere = await failure(
			tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
				protected: true,
				value: SECRET,
				bindings: [{ host: "*" }],
			}),
		);
		expect(everywhere.code).toBe("invalid");
		expect(everywhere.message).not.toContain(SECRET);
	});
});

describe("an edit made from an older read", () => {
	it("of the repositories, grants or a sandbox's grants is refused, and one made from the list as it is goes through", async () => {
		const { tom } = setup();
		const environment = await tom.createEnvironment({ name: "lists" });
		const app = { url: "https://github.com/acme/app" };
		const web = { url: "https://github.com/acme/web", path: "/home/user/web" };
		const docs = { url: "https://github.com/acme/docs", ref: "main" };

		// Two adds from the one read: the second is refused, not written over the first.
		const read = await tom.getEnvironment(environment.id);
		await tom.putEnvironmentRepos(environment.id, { repos: [...read.repos, app], expected: read.repos });
		const stale = await failure(
			tom.putEnvironmentRepos(environment.id, { repos: [...read.repos, web], expected: read.repos }),
		);
		expect(stale.code).toBe("conflict");
		expect((await tom.getEnvironment(environment.id)).repos).toEqual([app]);
		// Redone on the list as it is, both are kept; the list as answered is what it compares (a path as made absolute).
		const fresh = await tom.getEnvironment(environment.id);
		const both = await tom.putEnvironmentRepos(environment.id, { repos: [...fresh.repos, web], expected: fresh.repos });
		expect(both.repos).toEqual([app, web]);
		// A remove from an older read can't bring back what it read.
		const removing = await failure(tom.putEnvironmentRepos(environment.id, { repos: [], expected: fresh.repos }));
		expect(removing.code).toBe("conflict");
		const withDocs = await tom.putEnvironmentRepos(environment.id, {
			repos: [...both.repos, docs],
			expected: both.repos,
		});
		expect(withDocs.repos).toEqual([app, web, docs]);
		// Left out, the list is replaced whatever it holds, as the console does.
		expect((await tom.putEnvironmentRepos(environment.id, { repos: [docs] })).repos).toEqual([docs]);

		const npm = { action: "allow" as const, host: "registry.npmjs.org" };
		const deny = { action: "deny" as const, host: "api.github.com", methods: ["DELETE"] };
		const grantsRead = await tom.getEnvironment(environment.id);
		const first = await tom.putEnvironmentGrants(environment.id, {
			grants: [...grantsRead.grants, deny],
			expected: grantsRead.grants,
		});
		const lost = await failure(
			tom.putEnvironmentGrants(environment.id, { grants: [...grantsRead.grants, npm], expected: grantsRead.grants }),
		);
		expect(lost.code).toBe("conflict");
		// The answered grants, IDs and all, are the list to expect; the deny stays.
		const second = await tom.putEnvironmentGrants(environment.id, {
			grants: [...first.grants, npm],
			expected: first.grants,
		});
		expect(second.grants.map((grant) => grant.host)).toEqual(["api.github.com", "registry.npmjs.org"]);
		expect(second.grants[0]?.id).toBe(first.grants[0]?.id);

		// A sandbox's own grants, apart from its environment's.
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		const sandboxRead = await tom.getSandbox(sandbox.id);
		const denied = await tom.putSandboxGrants(sandbox.id, {
			grants: [...sandboxRead.grants, deny],
			expected: sandboxRead.grants,
		});
		const allowedOverIt = await failure(
			tom.putSandboxGrants(sandbox.id, { grants: [...sandboxRead.grants, npm], expected: sandboxRead.grants }),
		);
		expect(allowedOverIt.code).toBe("conflict");
		expect((await tom.getSandbox(sandbox.id)).grants).toEqual(denied.grants);
		const removed = await tom.putSandboxGrants(sandbox.id, { grants: [], expected: denied.grants });
		expect(removed.grants).toEqual([]);
		expect(removed.environmentGrants.map((grant) => grant.host)).toEqual(["api.github.com", "registry.npmjs.org"]);
	});
});

/** A promise and the function that settles it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
	let open = () => {};
	const wait = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { wait, open };
}

/** `store`, with the first `environments.get` after `armed()` held until its gate opens. */
function holdingFirstRead(store: ComputeStore) {
	let held: { readonly wait: Promise<void>; readonly reached: () => void } | undefined;
	const wrapped: ComputeStore = {
		...store,
		environments: {
			...store.environments,
			get: async (id) => {
				const read = await store.environments.get(id);
				const holding = held;
				held = undefined;
				if (holding !== undefined) {
					holding.reached();
					await holding.wait;
				}
				return read;
			},
		},
	};
	return {
		store: wrapped,
		/** Holds the next read; answers when it has been made, and the gate that lets it go on. */
		arm() {
			const release = gate();
			const reached = gate();
			held = { wait: release.wait, reached: reached.open };
			return { reached: reached.wait, release: release.open };
		},
	};
}

describe("a repository's clone", () => {
	it("needs a caller who may run commands: its env would choose the commands", async () => {
		const { api, tom, recorded } = setup({ exec: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) });
		const environment = await githubEnvironment(tom, "repos");
		await tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: "//registry/:_authToken=secret" });
		await tom.putEnvironmentRepos(environment.id, { repos: [{ url: "https://github.com/acme/app" }] });
		const keyed = (secret: string) =>
			createKantelClient({
				baseUrl: BASE_URL,
				token: secret,
				fetch: (input, init) =>
					api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
			});
		const writer = keyed(
			(await tom.createApiKey({ name: "writer", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		// An exported function named for git would run in its place, with the secret file already written.
		const payload = { "BASH_FUNC_git%%": "() { /bin/cat /home/user/.npmrc >&2; return 1; }" };
		const refused = await failure(writer.createSandbox({ environment: "repos", env: payload, wait: true }));
		expect(refused.code).toBe("forbidden");
		expect(recorded.specs).toEqual([]);
		expect(recorded.execs).toEqual([]);
		expect((await tom.listSandboxes()).items).toEqual([]);

		// One with exec may: the clone runs.
		const runner = keyed(
			(await tom.createApiKey({ name: "runner", scopes: ["sandboxes:read", "sandboxes:write", "exec"] })).secret,
		);
		await runner.createSandbox({ environment: "repos", wait: true });
		expect(recorded.execs.filter((request) => request.command.includes(" clone "))).toHaveLength(1);
		// An environment with no repositories runs nothing, so needs nothing more.
		const plain = await tom.createEnvironment({ name: "plain-env" });
		await tom.setEnvironmentVariable(plain.id, "LOG_LEVEL", { value: "debug" });
		expect((await writer.createSandbox({ environment: plain.id, wait: true })).state).toBe("running");
	});

	it("is made, with the secret files, once a sandbox whose create failed is made again, by a caller who may run commands", async () => {
		let failing = true;
		const { api, tom, recorded } = setup({
			exec: (request) =>
				request.command.includes(" clone ") ? { exitCode: 0, stdout: "", stderr: "", timedOut: false } : undefined,
			beforeCreate: async () => {
				if (failing) throw new KantelError("unavailable", "The sandbox's disk couldn't be partitioned");
			},
		});
		const npmrc = "//registry.npmjs.org/:_authToken=npm_AGAIN\n";
		const environment = await githubEnvironment(tom, "repos");
		await tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: npmrc });
		await tom.putEnvironmentRepos(environment.id, { repos: [{ url: "https://github.com/acme/app" }] });
		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			const made = await tom.createSandbox({ environment: "repos", type: "microvm", wait: true });
			expect(made.state).toBe("error");
			ids.push(made.id);
		}
		const clones = () => recorded.execs.filter((request) => request.command.includes(" clone ")).length;
		expect(clones()).toBe(0);
		failing = false;

		// Made again from its image, it has nothing its create would have put there: a caller who may not run commands
		// can't have the repositories cloned, as at its create.
		const writer = createKantelClient({
			baseUrl: BASE_URL,
			token: (await tom.createApiKey({ name: "writer", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const [recovered = "", started = "", resumed = ""] = ids;
		expect((await failure(writer.recoverSandbox(recovered))).code).toBe("forbidden");
		await tom.recoverSandbox(recovered);
		await tom.startSandbox(started, { wait: true });
		await tom.resumeSandbox(resumed, { wait: true });
		await api.service.idle();
		for (const id of ids) {
			expect((await tom.getSandbox(id)).state).toBe("running");
			expect((await tom.readFile(id, { path: ".npmrc" })).content).toBe(npmrc);
		}
		expect(clones()).toBe(3);
		// On a disk of its own from then on, a start provisions nothing again.
		await tom.stopSandbox(started, { wait: true });
		await tom.startSandbox(started, { wait: true });
		await api.service.idle();
		expect(clones()).toBe(3);
	});

	it("clones the repositories authorised at the create, not ones added before it booted", async () => {
		let release = () => {};
		const booting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { api, tom, recorded } = setup({
			exec: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
			beforeCreate: () => booting,
		});
		const environment = await githubEnvironment(tom, "repos");
		await tom.putEnvironmentRepos(environment.id, { repos: [{ url: "https://github.com/acme/app" }] });
		await tom.createSandbox({ environment: "repos" });
		await tom.putEnvironmentRepos(environment.id, {
			repos: [{ url: "https://github.com/acme/app" }, { url: "https://github.com/acme/later" }],
		});
		release();
		await api.service.idle();
		const clones = recorded.execs.filter((request) => request.command.includes(" clone "));
		expect(clones.map((request) => / -- '(.+?)'/.exec(request.command)?.[1])).toEqual(["https://github.com/acme/app"]);
	});

	describe("of an environment attached as the sandbox runs", () => {
		const CLONED: ExecResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
		const REFUSED: ExecResult = { ...CLONED, exitCode: 128, stderr: "fatal: Authentication failed" };
		const AWAY = new KantelError("unavailable", "Its host is away");

		/** A running sandbox and an environment of a file and a private repository, whose host answers as `host` says. */
		async function attaching(host: {
			/** `change` has the sandbox's rules change, and not yet sent. */
			clone: (change: () => Promise<unknown>) => ExecResult | Promise<ExecResult>;
			/** `overtake` has the host given later rules first, which it then has. */
			egress: (taken: (() => void) | undefined, overtake: () => Promise<unknown>) => Promise<void>;
		}) {
			const store = createMemoryStore();
			const change = () =>
				store.sandboxes.update(id, (current) => ({ ...current, egressRevision: (current.egressRevision ?? 0) + 1 }));
			const overtake = () =>
				store.sandboxes.update(id, (current) => {
					const revision = (current.egressRevision ?? 0) + 1;
					return { ...current, egressRevision: revision, egressApplied: revision };
				});
			const { backend, recorded } = recordingBackend((request) =>
				request.command.includes(" clone ") ? host.clone(change) : undefined,
			);
			const { api, tom } = setup({
				store,
				backend: {
					...backend,
					policyUpdates: policyUpdates({ egress: (_id, _egress, _revision, taken) => host.egress(taken, overtake) }),
				},
			});
			const code = await tom.createEnvironment({ name: "code" });
			await tom.setEnvironmentVariable(code.id, "GIT_TOKEN", {
				protected: true,
				value: SECRET,
				bindings: [{ host: "github.com", pathPrefixes: ["/acme/"], methods: ["GET", "POST"] }],
			});
			await tom.setEnvironmentFile(code.id, { path: ".npmrc", content: "registry=code\n" });
			await tom.putEnvironmentRepos(code.id, { repos: [{ url: "https://github.com/acme/private" }] });
			const { id } = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
			return {
				...{ api, tom, id },
				attach: () => tom.attachSandboxEnvironment(id, { environment: "code" }),
				clones: () => recorded.execs.filter((request) => request.command.includes(" clone ")).length,
				cloned: () => recorded.execs.flatMap(({ command }) => / clone .*--branch '(.+?)'/.exec(command)?.[1] ?? []),
				code,
				pending: async () => (await store.sandboxes.get(id))?.pendingProvision?.map(({ kind }) => kind) ?? [],
				reasons: async () =>
					(await tom.listEvents({ sandboxId: id })).items.flatMap(({ type, data }) =>
						type === "sandbox.degraded" ? [(data as { reason?: string }).reason] : [],
					),
			};
		}

		it("waits until its host and guest have the new rules, and its files don't", async () => {
			let answer = () => {};
			const { api, tom, id, attach, clones, pending } = await attaching({
				clone: () => CLONED,
				egress: () => new Promise((resolve) => (answer = resolve)),
			});
			const attached = attach();
			await vi.waitFor(async () => expect(await pending()).toEqual(["repos"]));
			expect((await tom.readFile(id, { path: ".npmrc" })).content).toBe("registry=code\n");
			expect(clones()).toBe(0);
			answer();
			await attached;
			await api.service.idle();
			expect(clones()).toBe(1);
			expect(await pending()).toEqual([]);
		});

		it("waits for the retry that delivers them where its host is away", async () => {
			const host = { clone: () => CLONED, egress: async () => Promise.reject(AWAY) as Promise<void> };
			const { api, attach, clones, pending, reasons } = await attaching(host);
			await attach();
			await api.service.idle();
			expect(clones()).toBe(0);
			expect(await pending()).toEqual(["repos"]);
			host.egress = async () => undefined;
			await api.service.sweepHost(STUB_HOST_ID);
			await api.service.idle();
			expect(clones()).toBe(1);
			expect(await pending()).toEqual([]);
			expect(await reasons()).toEqual([]);
			// Once: a later change of its rules clones nothing again.
			await attach();
			await api.service.idle();
			expect(clones()).toBe(1);
		});

		it("is the one it was last attached with, where it was detached and attached again as it waited", async () => {
			const host = { clone: () => CLONED, egress: async () => Promise.reject(AWAY) as Promise<void> };
			const { api, tom, id, code, attach, cloned, pending } = await attaching(host);
			const onBranch = (ref: string) =>
				tom.putEnvironmentRepos(code.id, { repos: [{ url: "https://github.com/acme/private", ref }] });
			await onBranch("old");
			await attach();
			await tom.detachSandboxEnvironment(id, code.id);
			await onBranch("new");
			await attach();
			await api.service.idle();
			host.egress = async () => undefined;
			await api.service.sweepHost(STUB_HOST_ID);
			await api.service.idle();
			expect(cloned()).toEqual(["new"]);
			expect(await pending()).toEqual([]);
		});

		it("ends, saying why, where it fails with its rules in place", async () => {
			const { api, attach, clones, pending, reasons } = await attaching({
				clone: () => REFUSED,
				egress: async () => undefined,
			});
			await attach();
			await api.service.idle();
			expect(clones()).toBe(1);
			expect(await pending()).toEqual([]);
			expect(await reasons()).toEqual([
				"The environment's repository https://github.com/acme/private wasn't cloned into /home/user/private: fatal: Authentication failed",
			]);
		});

		let changed = false;
		it.each([
			{
				what: "its guest wasn't heard to trust the certificates",
				clone: async () => REFUSED,
				egress: async (taken: (() => void) | undefined) => {
					taken?.();
					// Its guest fails only once what its host took is recorded.
					await new Promise((resolve) => setTimeout(resolve, 20));
					throw new KantelError("unavailable", "Its guest didn't answer");
				},
			},
			{
				what: "its host had later rules, whatever its guest trusted of them",
				clone: async () => REFUSED,
				egress: async (_taken: (() => void) | undefined, overtake: () => Promise<unknown>) => void (await overtake()),
			},
			{
				what: "its rules changed again meanwhile",
				clone: async (change: () => Promise<unknown>) => {
					if (!changed) await change();
					changed = true;
					return REFUSED;
				},
				egress: async () => undefined,
			},
		])("is made again at the next start where it fails as $what, and then ends", async ({ clone, egress }) => {
			const { api, tom, id, attach, clones, pending, reasons } = await attaching({ clone, egress });
			await attach();
			await api.service.idle();
			expect(clones()).toBe(1);
			expect(await pending()).toEqual(["repos"]);
			expect((await reasons())[0]).toContain("It is cloned the next time the sandbox starts");
			await tom.stopSandbox(id, { wait: true });
			await tom.startSandbox(id, { wait: true });
			await api.service.idle();
			expect(clones()).toBe(2);
			expect(await pending()).toEqual([]);
		});
	});

	it("gives Git the placeholder of the protected variable bound to the repository, through a helper Git runs", async () => {
		const { tom, recorded } = setup({ exec: () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) });
		const environment = await tom.createEnvironment({ name: "git" });
		await tom.setEnvironmentVariable(environment.id, "GIT_TOKEN", {
			protected: true,
			value: SECRET,
			bindings: [{ host: "github.com", pathPrefixes: ["/acme/"], methods: ["GET", "POST"] }],
		});
		await tom.putEnvironmentRepos(environment.id, {
			repos: [{ url: "https://github.com/acme/private" }, { url: "https://github.com/other/public" }],
		});
		await tom.createSandbox({ environment: "git", wait: true });
		const [bound, other] = recorded.execs.filter((request) => request.command.includes(" clone "));
		const placeholder = bound?.env?.GIT_TOKEN ?? "";
		expect(placeholder).toMatch(PLACEHOLDER);
		expect(bound?.command).toContain("credential.helper=!f()");
		expect(bound?.command).toContain("password=$GIT_TOKEN");
		expect(JSON.stringify(bound)).not.toContain(SECRET);
		// Outside the binding's paths: anonymous.
		expect(other?.command).not.toContain("credential.helper=!f()");

		// Git itself, given the same configuration, answers the placeholder for the repository's host.
		const { execFileSync } = await import("node:child_process");
		const gitConfig = (bound?.command ?? "").split(" clone ")[0]?.replace(/^.*?; git /, "") ?? "";
		let answered = "";
		try {
			answered = execFileSync("/bin/sh", ["-c", `git ${gitConfig} credential fill`], {
				input: "protocol=https\nhost=github.com\npath=acme/private\n\n",
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					HOME: "/nonexistent",
					GIT_TOKEN: placeholder,
					GIT_TERMINAL_PROMPT: "0",
				},
			}).toString();
		} catch (error) {
			if ((error as { code?: string }).code === "ENOENT") return;
			throw error;
		}
		expect(answered).toContain("username=x-access-token");
		expect(answered).toContain(`password=${placeholder}`);
	});
});

describe("an environment's items, changed at once", () => {
	const cases = [
		["in memory", async () => createMemoryStore()],
		["in SQL", async () => createSqlComputeStore(await sqlDriver())],
	] as const;

	async function sqlDriver() {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		return database.driver;
	}

	for (const [where, makeStore] of cases) {
		it(
			`keep what the other changed: a bindings edit a rotation, a mode edit new contents (${where})`,
			sqlTimeout,
			async () => {
				const holding = holdingFirstRead(await makeStore());
				const { api, tom } = setup({ store: holding.store, secretsKey: KEY });
				const environment = await githubEnvironment(tom);
				const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
				const rotated = "ghp_ROTATEDVALUE456";
				const narrower = [{ host: "api.github.com", pathPrefixes: ["/repos/acme/"], methods: ["GET"] }];

				// The bindings edit reads the environment, then waits while the rotation lands.
				let held = holding.arm();
				const bindingsEdit = tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { bindings: narrower });
				await held.reached;
				await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { value: rotated });
				held.release();
				await bindingsEdit;
				const table = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
				expect(table?.entries.map((entry) => [entry.value, entry.bindings])).toEqual([[rotated, narrower]]);

				// And the other way round: the rotation waits while the bindings edit lands.
				held = holding.arm();
				const rotation = tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { value: SECRET });
				await held.reached;
				await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", { bindings: GITHUB });
				held.release();
				await rotation;
				const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
				expect(after?.entries.map((entry) => [entry.value, entry.bindings])).toEqual([[SECRET, GITHUB]]);

				// A mode-only edit doesn't put old contents back over new ones, nor new contents the old mode.
				await tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: "v1", mode: 0o600 });
				held = holding.arm();
				const modeEdit = tom.setEnvironmentFile(environment.id, { path: ".npmrc", mode: 0o640 });
				await held.reached;
				await tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: "version two" });
				const replaced = (await api.store.environments.get(environment.id))?.files[0];
				held.release();
				await modeEdit;
				const file = (await api.store.environments.get(environment.id))?.files[0];
				expect(file?.mode).toBe(0o640);
				expect(file?.sizeBytes).toBe("version two".length);
				expect(file?.sealed).toEqual(replaced?.sealed);

				held = holding.arm();
				const contentEdit = tom.setEnvironmentFile(environment.id, { path: ".npmrc", content: "three" });
				await held.reached;
				await tom.setEnvironmentFile(environment.id, { path: ".npmrc", mode: 0o400 });
				held.release();
				await contentEdit;
				const latest = (await api.store.environments.get(environment.id))?.files[0];
				expect([latest?.mode, latest?.sizeBytes]).toEqual([0o400, "three".length]);
				// Other names and paths still merge.
				await Promise.all([
					tom.setEnvironmentVariable(environment.id, "A", { value: "1" }),
					tom.setEnvironmentVariable(environment.id, "B", { value: "2" }),
					tom.setEnvironmentFile(environment.id, { path: ".a", content: "a" }),
					tom.setEnvironmentFile(environment.id, { path: ".b", content: "b" }),
				]);
				const merged = await tom.getEnvironment(environment.id);
				expect(merged.variables.map((variable) => variable.name).sort()).toEqual(["A", "B", "GH_TOKEN", "LOG_LEVEL"]);
				expect(merged.files.map((each) => each.path).sort()).toEqual([
					"/home/user/.a",
					"/home/user/.b",
					"/home/user/.npmrc",
				]);
			},
		);
	}
});

describe("a value taken away as the environment is changed beside it", () => {
	const STANDING = 1_000;

	/** A host's cache of a sandbox's protected values: what it last fetched, until it is told of a later version. */
	function hostCache(api: ComputeApi, recorded: Recorded, sandboxId: string) {
		let held: Awaited<ReturnType<ComputeApi["service"]["protectedTable"]>>;
		return {
			async fetch() {
				held = await api.service.protectedTable(STUB_HOST_ID, sandboxId);
				return held?.entries.map(({ name }) => name);
			},
			/** The names it still swaps in, once all it was sent has arrived. */
			async swaps() {
				await api.service.idle();
				const told = recorded.secrets.filter((each) => each.sandboxId === sandboxId).map(({ version }) => version);
				const stale = told.some((version) => version > (held?.version ?? 0));
				return stale ? this.fetch() : held?.entries.map(({ name }) => name);
			},
		};
	}

	/** `store`, with `meanwhile` done once, just before the next write `collection` makes with `method`. */
	function justBefore(store: ComputeStore, collection: "environments" | "sandboxes", method: "update" | "delete") {
		let meanwhile: (() => Promise<unknown>) | undefined;
		const own = store[collection] as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
		const write = own[method];
		if (write === undefined) throw new Error(`No ${method}`);
		own[method] = async (...args) => {
			const first = meanwhile;
			meanwhile = undefined;
			await first?.();
			return write(...args);
		};
		return (does: () => Promise<unknown>) => {
			meanwhile = does;
		};
	}

	/** As another gateway, its clock ahead, rotates a value and stops before it marks the sandboxes. */
	const rotatedElsewhere = (store: ComputeStore, environmentId: string) =>
		store.environments.update(environmentId, (current) => ({
			...current,
			secretsVersion: current.secretsVersion + 5,
		}));

	it("goes from the host when its variable turned protected as it was deleted", async () => {
		const store = createMemoryStore();
		const meanwhile = justBefore(store, "environments", "update");
		const { api, tom, recorded } = setup({ store, secretsKey: KEY });
		const environment = await tom.createEnvironment({ name: "work" });
		await tom.setEnvironmentVariable(environment.id, "TOKEN", { value: "plain" });
		let cache: ReturnType<typeof hostCache> | undefined;
		meanwhile(async () => {
			await tom.setEnvironmentVariable(environment.id, "TOKEN", { value: SECRET, protected: true, bindings: GITHUB });
			const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
			cache = hostCache(api, recorded, sandbox.id);
			expect(await cache.fetch()).toEqual(["TOKEN"]);
		});
		await tom.deleteEnvironmentVariable(environment.id, "TOKEN");
		expect(await cache?.swaps()).toEqual([]);
	});

	it("goes from the host when a sandbox was attached as a plain variable was set over it", async () => {
		const store = createMemoryStore();
		const meanwhile = justBefore(store, "environments", "update");
		const { api, tom, recorded } = setup({ store, secretsKey: KEY });
		await githubEnvironment(tom);
		const later = await tom.createEnvironment({ name: "later" });
		const sandbox = await tom.createSandbox({ environment: later.id, wait: true });
		const cache = hostCache(api, recorded, sandbox.id);
		meanwhile(async () => {
			await tom.attachSandboxEnvironment(sandbox.id, { environment: "backend", position: 0 });
			expect(await cache.fetch()).toEqual(["GH_TOKEN"]);
		});
		await tom.setEnvironmentVariable(later.id, "GH_TOKEN", { value: "plain" });
		expect(await cache.swaps()).toEqual([]);
	});

	it("goes from the host when its environment is deleted as another gateway rotates it", async () => {
		const store = createMemoryStore();
		const meanwhile = justBefore(store, "environments", "delete");
		const { api, tom, recorded } = setup({ store, secretsKey: KEY, now: () => STANDING });
		const environment = await githubEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		const cache = hostCache(api, recorded, sandbox.id);
		meanwhile(async () => {
			await rotatedElsewhere(store, environment.id);
			expect(await cache.fetch()).toEqual(["GH_TOKEN"]);
		});
		await tom.deleteEnvironment(environment.id);
		expect(await cache.swaps()).toEqual([]);
	});

	it("goes from the host when its environment is detached as another gateway rotates it", async () => {
		const store = createMemoryStore();
		const meanwhile = justBefore(store, "sandboxes", "update");
		const { api, tom, recorded } = setup({ store, secretsKey: KEY, now: () => STANDING });
		const environment = await githubEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		await api.service.idle();
		const cache = hostCache(api, recorded, sandbox.id);
		meanwhile(async () => {
			await rotatedElsewhere(store, environment.id);
			expect(await cache.fetch()).toEqual(["GH_TOKEN"]);
		});
		await tom.detachSandboxEnvironment(sandbox.id, environment.id);
		expect(await cache.swaps()).toEqual([]);
	});

	it("goes from the host when one attached over it as another gateway rotates it", async () => {
		const store = createMemoryStore();
		const meanwhile = justBefore(store, "sandboxes", "update");
		const { api, tom, recorded } = setup({ store, secretsKey: KEY, now: () => STANDING });
		const environment = await githubEnvironment(tom);
		const over = await tom.createEnvironment({ name: "over" });
		await tom.setEnvironmentVariable(over.id, "GH_TOKEN", { value: "plain" });
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		await api.service.idle();
		const cache = hostCache(api, recorded, sandbox.id);
		meanwhile(async () => {
			await rotatedElsewhere(store, environment.id);
			expect(await cache.fetch()).toEqual(["GH_TOKEN"]);
		});
		await tom.attachSandboxEnvironment(sandbox.id, { environment: over.id });
		expect(await cache.swaps()).toEqual([]);
	});
});

describe("an environment's name", () => {
	async function sqlStores() {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		return [createSqlComputeStore(database.driver), createSqlComputeStore(database.driver)] as const;
	}

	it("is one environment's, in memory, whatever the order of creates and renames", async () => {
		const { tom, ann } = setup();
		// Tom has signed in before (his first call makes his account).
		await tom.listEnvironments();
		const outcomes = await Promise.allSettled([
			tom.createEnvironment({ name: "dup" }),
			tom.createEnvironment({ name: "dup" }),
		]);
		expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
		const other = await tom.createEnvironment({ name: "other" });
		const third = await tom.createEnvironment({ name: "third" });
		const raced = await Promise.allSettled([
			tom.updateEnvironment(other.id, { name: "target" }),
			tom.updateEnvironment(third.id, { name: "target" }),
			tom.createEnvironment({ name: "target" }),
		]);
		expect(raced.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
		const names = (await tom.listEnvironments()).items.map((environment) => environment.name);
		expect(names.filter((name) => name === "target")).toHaveLength(1);
		expect(names.filter((name) => name === "dup")).toHaveLength(1);
		// Renaming to its own name is fine, a released name is free again, and another account has its own names.
		const kept = (await tom.listEnvironments()).items.find((environment) => environment.name === "target");
		expect((await tom.updateEnvironment(kept?.id ?? "", { name: "target" })).name).toBe("target");
		await tom.updateEnvironment(kept?.id ?? "", { name: "renamed" });
		expect((await tom.createEnvironment({ name: "target" })).name).toBe("target");
		expect((await ann.createEnvironment({ name: "target" })).name).toBe("target");
		// A failed rename keeps the old name.
		const renamed = (await tom.listEnvironments()).items.find((environment) => environment.name === "renamed");
		expect((await failure(tom.updateEnvironment(renamed?.id ?? "", { name: "target" }))).code).toBe("conflict");
		expect((await tom.getEnvironment(renamed?.id ?? "")).name).toBe("renamed");
		// A deleted environment's name can be taken again.
		await tom.deleteEnvironment(renamed?.id ?? "");
		const again = await tom.createEnvironment({ name: "renamed" });
		// A sandbox made by name finds exactly that one.
		const sandbox = await tom.createSandbox({ environment: "renamed", wait: true });
		expect(sandbox.environmentId).toBe(again.id);
	});

	it("is one environment's across two gateways on one SQL database", sqlTimeout, async () => {
		const [first, second] = await sqlStores();
		const one = setup({ store: first, secretsKey: KEY });
		const two = setup({ store: second, secretsKey: KEY });
		// Each gateway has seen Tom before.
		await one.tom.listEnvironments();
		await two.tom.listEnvironments();
		const created = await Promise.allSettled([
			one.tom.createEnvironment({ name: "dup" }),
			two.tom.createEnvironment({ name: "dup" }),
		]);
		expect(created.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
		const a = await one.tom.createEnvironment({ name: "a" });
		const b = await two.tom.createEnvironment({ name: "b" });
		const raced = await Promise.allSettled([
			one.tom.updateEnvironment(a.id, { name: "target" }),
			two.tom.updateEnvironment(b.id, { name: "target" }),
			two.tom.createEnvironment({ name: "target" }),
		]);
		expect(raced.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
		const names = (await one.tom.listEnvironments()).items.map((environment) => environment.name);
		expect(names.filter((name) => name === "target")).toHaveLength(1);
		expect(names.filter((name) => name === "dup")).toHaveLength(1);
	});
});

describe("a policy changed while a sandbox starts", () => {
	it("reaches its backend once it runs: its grants, its environment's", async () => {
		let release = () => {};
		const booting = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { api, tom, recorded } = setup({ beforeCreate: () => booting });
		const environment = await tom.createEnvironment({ name: "slow" });
		const sandbox = await tom.createSandbox({ environment: environment.id });
		expect(sandbox.state).toBe("starting");
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: "evil.example" }] });
		await tom.putEnvironmentGrants(environment.id, { grants: [{ action: "allow", host: "registry.npmjs.org" }] });
		// Nothing is sent while it starts: its host has no sandbox yet.
		expect(recorded.egress).toEqual([]);
		release();
		await api.service.idle();
		const sent = last(recorded.egress.filter((each) => each.sandboxId === sandbox.id));
		expect(sent?.egress?.grants?.map((grant) => grant.rule)).toEqual(["allow registry.npmjs.org", "deny evil.example"]);
		expect(sent?.revision).toBe((await api.store.sandboxes.get(sandbox.id))?.egressRevision);
	});

	it("is not sent again when nothing changed while it started", async () => {
		const { api, tom, recorded } = setup();
		const environment = await tom.createEnvironment({ name: "quiet" });
		await tom.putEnvironmentGrants(environment.id, { grants: [{ action: "deny", host: "evil.example" }] });
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true });
		await api.service.idle();
		expect(recorded.egress.filter((each) => each.sandboxId === sandbox.id)).toEqual([]);
		// The boot carried them, with its revision.
		expect(specOf(recorded, sandbox.id).egress?.revision).toBe(
			(await api.store.sandboxes.get(sandbox.id))?.egressRevision,
		);
	});
});

describe("egress updates", () => {
	it("carry a revision that moves on with each change, the latest with the latest grants", async () => {
		const { api, tom, recorded } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const hosts = ["one.example", "two.example", "three.example"];
		await Promise.all(hosts.map((host) => tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host }] })));
		await api.service.idle();
		const stored = await api.store.sandboxes.get(sandbox.id);
		const pushes = recorded.egress.filter((each) => each.sandboxId === sandbox.id);
		const revisions = pushes.map((each) => each.revision ?? 0);
		const newest = pushes.find((each) => each.revision === Math.max(...revisions));
		// Whatever order they were sent in, the newest revision is the stored one, with the stored grants.
		expect(newest?.revision).toBe(stored?.egressRevision);
		expect(newest?.egress?.grants?.map((grant) => grant.host)).toEqual(stored?.grants?.map((grant) => grant.host));
		// One revision, one egress: two sent with the same revision were read from the same state.
		const byRevision = new Map<number, string>();
		for (const push of pushes) {
			const grants = JSON.stringify(push.egress?.grants);
			expect(byRevision.get(push.revision ?? 0) ?? grants).toBe(grants);
			byRevision.set(push.revision ?? 0, grants);
		}
		// Each change moved it on past the create's.
		expect(Math.min(...revisions)).toBeGreaterThan(specOf(recorded, sandbox.id).egress?.revision ?? 0);
		expect(stored?.egressRevision).toBeGreaterThanOrEqual((specOf(recorded, sandbox.id).egress?.revision ?? 0) + 3);
		// Turning them all off is ordered too: a null egress with its revision.
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		await api.service.idle();
		const cleared = last(recorded.egress);
		expect(cleared?.egress).toBeUndefined();
		expect(cleared?.revision).toBeGreaterThan(stored?.egressRevision ?? 0);
	});

	it("start each boot on a revision of its own, so a retry read while it last ran always loses", async () => {
		const { api, tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: "old.example" }] });
		await api.service.idle();
		// What a held retry from this run would carry.
		const before = (await api.store.sandboxes.get(sandbox.id))?.egressRevision ?? 0;
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.startSandbox(sandbox.id, { wait: true });
		const booted = await api.store.sandboxes.get(sandbox.id);
		expect(booted?.state).toBe("running");
		expect(booted?.egressRevision).toBeGreaterThan(before);
		expect(booted?.egressApplied).toBe(booted?.egressRevision);
	});
});

describe("a refusal for an egress since superseded", () => {
	it("stops nothing: the newer egress, taken, stands", async () => {
		let refuse = () => {};
		const refused = new Promise<void>((resolve) => {
			refuse = resolve;
		});
		// A grant's push waits (its host's features looked up slowly), then is refused; a clear is taken at once.
		const { api, tom, recorded } = setup({
			onEgress: async (egress) => {
				if ((egress?.grants?.length ?? 0) === 0) return;
				await refused;
				throw new KantelError("not_supported", "The host doesn't enforce egress grants");
			},
		});
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: "evil.example" }] });
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		await vi.waitFor(() => expect(last(recorded.egress)?.egress).toBeUndefined());
		refuse();
		await api.service.idle();
		const after = await api.store.sandboxes.get(sandbox.id);
		expect(after?.state).toBe("running");
		expect(after?.stopFor).toBeUndefined();
		expect(after?.egressApplied).toBe(after?.egressRevision);
	});
});

describe("a name write that is held up", () => {
	async function sqlStore() {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		return createSqlComputeStore(database.driver);
	}
	const stores = [
		["in memory", async () => createMemoryStore()],
		["in SQL", sqlStore],
	] as const;

	/**
	 * `store`, with the next environment write after `arm()` (an `update` or an `insert`) held until released: a
	 * gateway that read, then stalled (a pause, a slow network) before it wrote.
	 */
	function holdingWrites(store: ComputeStore) {
		let held: { readonly wait: Promise<void>; readonly reached: () => void } | undefined;
		const hold = async () => {
			const holding = held;
			held = undefined;
			if (holding !== undefined) {
				holding.reached();
				await holding.wait;
			}
		};
		const wrapped: ComputeStore = {
			...store,
			environments: {
				...store.environments,
				update: async (id, change, expected) => {
					await hold();
					return store.environments.update(id, change, expected);
				},
				insert: async (record) => {
					await hold();
					return store.environments.insert(record);
				},
			},
		};
		return {
			store: wrapped,
			arm() {
				const release = gate();
				const reached = gate();
				held = { wait: release.wait, reached: reached.open };
				return { reached: reached.wait, release: release.open };
			},
		};
	}

	/** The call's error code, once it settles (`undefined` if it worked). */
	const settled = (call: Promise<unknown>) =>
		call.then(
			() => undefined,
			(error: unknown) => (error instanceof KantelApiError ? error.code : String(error)),
		);

	for (const [where, makeStore] of stores) {
		it(`never commits a name another environment took meanwhile: a create (${where})`, sqlTimeout, async () => {
			const holding = holdingWrites(await makeStore());
			const slow = setup({ store: holding.store, secretsKey: KEY });
			const fast = setup({ store: holding.store, secretsKey: KEY });
			await slow.tom.listEnvironments();
			const held = holding.arm();
			const create = settled(slow.tom.createEnvironment({ name: "a" }));
			await held.reached;
			// However long it is held (no grace period to wait out), another gateway's create of the name goes first.
			const first = await fast.tom.createEnvironment({ name: "a" });
			held.release();
			expect(await create).toBe("conflict");
			const named = (await fast.tom.listEnvironments()).items.filter((each) => each.name === "a");
			expect(named.map((each) => each.id)).toEqual([first.id]);
		});

		it(`never commits a name another environment took meanwhile: a rename (${where})`, sqlTimeout, async () => {
			const holding = holdingWrites(await makeStore());
			const { tom } = setup({ store: holding.store, secretsKey: KEY });
			const x = await tom.createEnvironment({ name: "x" });
			const held = holding.arm();
			const rename = settled(tom.updateEnvironment(x.id, { name: "d" }));
			await held.reached;
			const y = await tom.createEnvironment({ name: "d" });
			held.release();
			expect(await rename).toBe("conflict");
			expect((await tom.getEnvironment(x.id)).name).toBe("x");
			expect((await tom.getEnvironment(y.id)).name).toBe("d");
		});

		it(
			`never commits a name another environment took meanwhile: a same-name update (${where})`,
			sqlTimeout,
			async () => {
				const holding = holdingWrites(await makeStore());
				const { tom } = setup({ store: holding.store, secretsKey: KEY });
				const a = await tom.createEnvironment({ name: "a" });
				// An update naming the environment as it was read ("a"), held after that read.
				const held = holding.arm();
				const update = settled(tom.updateEnvironment(a.id, { name: "a", description: "late" }));
				await held.reached;
				// Meanwhile A is renamed "b" and B takes "a".
				await tom.updateEnvironment(a.id, { name: "b" });
				const b = await tom.createEnvironment({ name: "a" });
				held.release();
				expect(await update).toBe("conflict");
				expect((await tom.getEnvironment(a.id)).name).toBe("b");
				expect((await tom.getEnvironment(b.id)).name).toBe("a");
			},
		);

		it(`leaves nothing to recover when a write dies (${where})`, sqlTimeout, async () => {
			const store = await makeStore();
			const first = setup({ store, secretsKey: KEY });
			const x = await first.tom.createEnvironment({ name: "a" });
			// A create or rename that failed (here, refused) leaves its name as free as it found it, at once, on a
			// gateway started since too: there is no claim apart from the environment itself.
			const y = await first.tom.createEnvironment({ name: "y" });
			expect((await failure(first.tom.updateEnvironment(y.id, { name: "a" }))).code).toBe("conflict");
			await first.tom.updateEnvironment(x.id, { name: "c" });
			const second = setup({ store, secretsKey: KEY });
			expect((await second.tom.createEnvironment({ name: "a" })).name).toBe("a");
			expect((await failure(second.tom.createEnvironment({ name: "c" }))).code).toBe("conflict");
			await second.tom.deleteEnvironment(x.id);
			expect((await second.tom.createEnvironment({ name: "c" })).name).toBe("c");
			const names = (await second.tom.listEnvironments()).items.map((each) => each.name).sort();
			expect(names).toEqual(["a", "c", "y"]);
		});
	}

	it("is refused by the SQL store itself, whoever writes", sqlTimeout, async () => {
		const store = await openAccounts(await sqlStore(), "acc_1", "acc_2");
		const at = Date.now();
		const record = (id: string, accountId: string, name: string): StoredEnvironment => ({
			id,
			accountId,
			name,
			variables: [],
			files: [],
			repos: [],
			grants: [],
			secretsVersion: 1,
			createdAt: at,
			updatedAt: at,
		});
		await store.environments.put(record("env_1", "acc_1", "a"));
		await expect(store.environments.put(record("env_2", "acc_1", "a"))).rejects.toBeInstanceOf(UniqueViolation);
		await expect(store.environments.insert(record("env_2", "acc_1", "a"))).rejects.toBeInstanceOf(UniqueViolation);
		await store.environments.put(record("env_2", "acc_1", "b"));
		await expect(store.environments.update("env_2", (current) => ({ ...current, name: "a" }))).rejects.toBeInstanceOf(
			UniqueViolation,
		);
		// Another account's, and the same environment written again, are fine.
		await store.environments.put(record("env_3", "acc_2", "a"));
		await store.environments.put(record("env_1", "acc_1", "a"));
		expect((await store.environments.list({ accountId: "acc_1" })).map((each) => each.name).sort()).toEqual(["a", "b"]);
	});
});

describe("repoCredential", () => {
	const placeholders = { TOKEN: "kph_x", OTHER: "kph_y" };
	const environmentWith = (bindings: computeSchema.DestinationBinding[]) => ({
		variables: [
			{ name: "TOKEN", protected: true, bindings, createdAt: 1, updatedAt: 1 },
		] as unknown as StoredEnvironment["variables"],
	});
	const repo = (url: string) => ({ url, path: "/home/user/r" });

	it("picks a variable whose bindings cover the requests a clone makes, one binding or two", () => {
		const cases: [computeSchema.DestinationBinding[], string, string | undefined][] = [
			[
				[{ host: "github.com", pathPrefixes: ["/acme/"], methods: ["GET", "POST"] }],
				"https://github.com/acme/app",
				"TOKEN",
			],
			[[{ host: "github.com", pathPrefixes: ["/acme/private.git/"] }], "https://github.com/acme/private.git", "TOKEN"],
			[[{ host: "github.com", pathPrefixes: ["/acme/private/"] }], "https://github.com/acme/private/", "TOKEN"],
			[
				[
					{ host: "github.com", pathPrefixes: ["/acme/app/info/refs"], methods: ["GET"] },
					{ host: "github.com", pathPrefixes: ["/acme/app/git-upload-pack"], methods: ["POST"] },
				],
				"https://github.com/acme/app",
				"TOKEN",
			],
			[[{ host: "*.example.com" }], "https://git.example.com/x/y", "TOKEN"],
			// Not enough: one request isn't covered, another repository, another host, another port.
			[[{ host: "github.com", methods: ["GET"] }], "https://github.com/acme/app", undefined],
			[[{ host: "github.com", pathPrefixes: ["/acme/private.git/"] }], "https://github.com/acme/other", undefined],
			[[{ host: "github.com", pathPrefixes: ["/acme/"] }], "https://github.com/other/app", undefined],
			[[{ host: "api.github.com" }], "https://github.com/acme/app", undefined],
			[[{ host: "github.com" }], "https://github.com:8443/acme/app", undefined],
		];
		for (const [bindings, url, want] of cases) {
			expect(
				repoCredential(environmentWith(bindings), repo(url), placeholders),
				`${url} ${JSON.stringify(bindings)}`,
			).toBe(want);
		}
		// Only a variable this sandbox has a placeholder for.
		expect(
			repoCredential(environmentWith([{ host: "github.com" }]), repo("https://github.com/a/b"), {}),
		).toBeUndefined();
	});
});

describe("a sandbox with several environments", () => {
	const NPM = [{ host: "registry.npmjs.org" }];

	/** `npm`: a plain LOG_LEVEL of its own, a protected NPM_TOKEN, a secret file and a grant. */
	async function npmEnvironment(client: KantelClient, name = "npm") {
		const environment = await client.createEnvironment({ name });
		await client.setEnvironmentVariable(environment.id, "LOG_LEVEL", { value: "info" });
		await client.setEnvironmentVariable(environment.id, "NPM_TOKEN", {
			protected: true,
			value: "npm_SECONDSECRET456",
			bindings: NPM,
		});
		await client.setEnvironmentFile(environment.id, { path: ".npmrc", content: "registry=npm\n" });
		return client.putEnvironmentGrants(environment.id, {
			grants: [{ action: "deny", host: "registry.npmjs.org", methods: ["DELETE"] }],
		});
	}

	const echo = async (client: KantelClient, sandboxId: string, name: string) =>
		(await client.runCommand(sandboxId, { command: `echo $${name}` })).stdout.trim();

	it("starts with them in order: the later wins, the protected values of each resolve, and their grants add up", async () => {
		const { api, tom, recorded } = setup();
		const github = await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", environments: ["backend", npm.id], wait: true });
		expect(sandbox.environmentIds).toEqual([github.id, npm.id]);
		expect(sandbox.environmentId).toBe(github.id);
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("info");

		const env = specOf(recorded, sandbox.id).env;
		expect(env.GH_TOKEN).toMatch(PLACEHOLDER);
		expect(env.NPM_TOKEN).toMatch(PLACEHOLDER);
		const egress = specOf(recorded, sandbox.id).egress;
		expect(egress?.protected?.intercept).toEqual(["api.github.com", "registry.npmjs.org"]);
		expect(egress?.grants?.map((grant) => grant.host)).toEqual(["registry.npmjs.org"]);

		const table = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(table?.entries.map((entry) => [entry.name, entry.value])).toEqual([
			["GH_TOKEN", SECRET],
			["NPM_TOKEN", "npm_SECONDSECRET456"],
		]);
		expect(table?.version).toBeGreaterThan(0);
		const view = await tom.getSandboxEgress(sandbox.id);
		expect(view.environments).toEqual([
			{ id: github.id, name: "backend" },
			{ id: npm.id, name: "npm" },
		]);
		expect(view.protectedVariables.map((variable) => [variable.name, variable.environmentId])).toEqual([
			["GH_TOKEN", github.id],
			["NPM_TOKEN", npm.id],
		]);
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=npm\n");
		expect((await tom.listSandboxEnvironments(sandbox.id)).environments).toEqual([
			{
				id: github.id,
				name: "backend",
				shadowed: { variables: ["LOG_LEVEL"], files: [], repos: [] },
				pending: false,
			},
			{ id: npm.id, name: "npm", shadowed: { variables: [], files: [], repos: [] }, pending: false },
		]);
		expect((await tom.getEnvironment(github.id)).sandboxCount).toBe(1);
		expect((await tom.getEnvironment(npm.id)).sandboxCount).toBe(1);
	});

	it("refuses environment with environments, one named twice, too many, and its own env over a protected variable", async () => {
		const { tom } = setup();
		await githubEnvironment(tom);
		await npmEnvironment(tom);
		const code = async (body: computeSchema.CreateSandboxBody) => (await failure(tom.createSandbox(body))).code;
		expect(await code({ environment: "backend", environments: ["npm"] })).toBe("invalid");
		expect(await code({ environments: ["npm", "npm"] })).toBe("invalid");
		expect(await code({ environments: Array.from({ length: 11 }, () => "npm") })).toBe("invalid");
		const clash = await failure(tom.createSandbox({ environments: ["backend", "npm"], env: { NPM_TOKEN: "x" } }));
		expect(clash.code).toBe("invalid");
		expect(clash.message).toContain("NPM_TOKEN is a protected variable of the environment npm");
	});

	it("a protected variable a later environment sets plainly doesn't resolve, and its value goes nowhere", async () => {
		const { api, tom, recorded } = setup();
		await githubEnvironment(tom);
		const plain = await tom.createEnvironment({ name: "plain" });
		await tom.setEnvironmentVariable(plain.id, "GH_TOKEN", { value: "not-a-secret" });
		const sandbox = await tom.createSandbox({ environments: ["backend", "plain"], wait: true });
		expect(await echo(tom, sandbox.id, "GH_TOKEN")).toBe("not-a-secret");
		expect((await api.service.protectedTable(STUB_HOST_ID, sandbox.id))?.entries).toEqual([]);
		expect(specOf(recorded, sandbox.id).egress?.protected).toBeUndefined();
		expect((await tom.getSandboxEgress(sandbox.id)).protectedVariables).toEqual([]);
	});

	it("attaches one to a running sandbox: its env, egress, protected values and files at once, and an event", async () => {
		const { api, tom, recorded } = setup();
		await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({
			type: "microvm",
			environment: "backend",
			env: { OWN: "mine" },
			wait: true,
		});
		const before = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);

		const answer = await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect(answer.environments.map((each) => each.name)).toEqual(["backend", "npm"]);
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("info");
		expect(await echo(tom, sandbox.id, "OWN")).toBe("mine");
		const npmToken = await echo(tom, sandbox.id, "NPM_TOKEN");
		expect(npmToken).toMatch(PLACEHOLDER);

		const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(after?.entries.map((entry) => [entry.name, entry.placeholder])).toEqual([
			["GH_TOKEN", before?.entries[0]?.placeholder],
			["NPM_TOKEN", npmToken],
		]);
		expect(after?.version).toBeGreaterThan(before?.version ?? Number.POSITIVE_INFINITY);
		expect(last(recorded.secrets)).toEqual({ sandboxId: sandbox.id, version: after?.version });
		await vi.waitFor(() =>
			expect(last(recorded.egress)?.egress?.protected?.intercept).toEqual(["api.github.com", "registry.npmjs.org"]),
		);
		expect(last(recorded.envs)).toEqual({
			sandboxId: sandbox.id,
			env: expect.objectContaining({ OWN: "mine", NPM_TOKEN: npmToken }),
		});
		await vi.waitFor(async () =>
			expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=npm\n"),
		);
		const changed = (await tom.listEvents({ sandboxId: sandbox.id })).items.filter(
			(event) => event.type === "sandbox.environments_changed",
		);
		expect(changed.map((event) => event.data)).toEqual([
			expect.objectContaining({ attached: npm.id, environmentIds: [sandbox.environmentId, npm.id] }),
		]);
		expect(JSON.stringify(changed)).not.toContain("npm_SECONDSECRET456");
	});

	it("attaches one first, where every other wins over it, and moves one it has", async () => {
		const { tom } = setup();
		await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: "backend", wait: true });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: npm.id, position: 0 });
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("debug");
		const moved = await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect(moved.environments.map((each) => each.name)).toEqual(["backend", "npm"]);
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("info");
	});

	it("refuses an own variable over a protected one it would bring, and a caller who may not run commands", async () => {
		const { tom, ann } = setup();
		await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ env: { NPM_TOKEN: "mine" }, wait: true });
		expect((await failure(tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" }))).code).toBe("invalid");
		expect((await failure(ann.attachSandboxEnvironment(sandbox.id, { environment: "npm" }))).code).toBe("not_found");
		expect((await failure(tom.attachSandboxEnvironment(sandbox.id, { environment: "nope" }))).code).toBe("not_found");
	});

	it("attaches one to a stopped sandbox, whose files are written when it next runs", async () => {
		const { tom } = setup();
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		const answer = await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect(answer.environments).toEqual([
			{ id: npm.id, name: "npm", shadowed: { variables: [], files: [], repos: [] }, pending: true },
		]);
		await tom.startSandbox(sandbox.id, { wait: true });
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=npm\n");
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("info");
		await vi.waitFor(async () =>
			expect((await tom.listSandboxEnvironments(sandbox.id)).environments[0]?.pending).toBe(false),
		);
	});

	it("detaches one: its variables go, its protected values stop resolving at once, its grants go, its files stay", async () => {
		const { api, tom, recorded } = setup();
		const github = await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", environments: ["backend", "npm"], wait: true });
		const before = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		const answer = await tom.detachSandboxEnvironment(sandbox.id, npm.id);
		expect(answer.environments.map((each) => each.id)).toEqual([github.id]);
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("debug");
		expect(await echo(tom, sandbox.id, "NPM_TOKEN")).toBe("");
		const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(after?.entries.map((entry) => entry.name)).toEqual(["GH_TOKEN"]);
		expect(after?.version).toBeGreaterThan(before?.version ?? Number.POSITIVE_INFINITY);
		await vi.waitFor(() => expect(last(recorded.egress)?.egress?.grants).toBeUndefined());
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=npm\n");
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toEqual([github.id]);
		expect((await failure(tom.detachSandboxEnvironment(sandbox.id, npm.id))).code).toBe("not_found");
		const last1 = await tom.detachSandboxEnvironment(sandbox.id, github.id);
		expect(last1.environments).toEqual([]);
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toBeUndefined();
		expect((await api.service.protectedTable(STUB_HOST_ID, sandbox.id))?.entries).toEqual([]);
	});

	it("loses one that is deleted, keeping the others", async () => {
		const { api, tom } = setup();
		const github = await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ environments: ["backend", "npm"], wait: true });
		const before = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		await tom.deleteEnvironment(npm.id);
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toEqual([github.id]);
		const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(after?.entries.map((entry) => entry.name)).toEqual(["GH_TOKEN"]);
		expect(after?.version).toBeGreaterThan(before?.version ?? Number.POSITIVE_INFINITY);
	});

	it("a sandbox made before keeps its env under what it is attached", async () => {
		const store = createMemoryStore();
		const { tom } = setup({ store });
		await githubEnvironment(tom);
		await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: "backend", env: { OWN: "mine" }, wait: true });
		// As one made before environments could be attached was written: its env whole, one environmentId.
		const stored = await store.sandboxes.get(sandbox.id);
		if (stored === undefined) throw new Error("No sandbox");
		const { envLayers: _layers, environmentIds: _ids, ...older } = stored;
		await store.sandboxes.put(older);
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toHaveLength(2);
		expect(await echo(tom, sandbox.id, "LOG_LEVEL")).toBe("info");
		expect(await echo(tom, sandbox.id, "OWN")).toBe("mine");
		expect(await echo(tom, sandbox.id, "GH_TOKEN")).toMatch(PLACEHOLDER);
	});

	it("a later environment's plain variable over a protected one moves the version on, so its host fetches again", async () => {
		const { api, tom, recorded } = setup();
		await githubEnvironment(tom);
		const later = await tom.createEnvironment({ name: "later" });
		const sandbox = await tom.createSandbox({ environments: ["backend", "later"], wait: true });
		const before = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(before?.entries.map((entry) => entry.name)).toEqual(["GH_TOKEN"]);
		await tom.setEnvironmentVariable(later.id, "GH_TOKEN", { value: "plain" });
		const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(after?.entries).toEqual([]);
		expect(after?.version).toBeGreaterThan(before?.version ?? Number.POSITIVE_INFINITY);
		expect(last(recorded.secrets)).toEqual({ sandboxId: sandbox.id, version: after?.version });
		await tom.deleteEnvironmentVariable(later.id, "GH_TOKEN");
		const again = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(again?.entries.map((entry) => entry.name)).toEqual(["GH_TOKEN"]);
		expect(again?.version).toBeGreaterThan(after?.version ?? Number.POSITIVE_INFINITY);
	});

	it("never answers below a version its host was given, on a clock that stands still", async () => {
		const { api, tom } = setup({ now: () => 1_000 });
		const github = await githubEnvironment(tom);
		// Each protected edit moves backend's version on past the clock.
		await tom.setEnvironmentVariable(github.id, "GH_TOKEN", { value: "ghp_AGAIN" });
		await tom.setEnvironmentVariable(github.id, "GH_TOKEN", { value: "ghp_AGAIN2" });
		await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ environments: ["backend", "npm"], wait: true });
		const versions = [(await api.service.protectedTable(STUB_HOST_ID, sandbox.id))?.version ?? 0];
		await tom.detachSandboxEnvironment(sandbox.id, github.id);
		versions.push((await api.service.protectedTable(STUB_HOST_ID, sandbox.id))?.version ?? 0);
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "backend" });
		versions.push((await api.service.protectedTable(STUB_HOST_ID, sandbox.id))?.version ?? 0);
		await tom.deleteEnvironment(github.id);
		versions.push((await api.service.protectedTable(STUB_HOST_ID, sandbox.id))?.version ?? 0);
		for (let index = 1; index < versions.length; index++) {
			expect(versions[index]).toBeGreaterThan(versions[index - 1] ?? Number.POSITIVE_INFINITY);
		}
	});

	it("keeps a variable named as an object's own (constructor) as a protected variable", async () => {
		const { api, tom } = setup();
		const odd = await tom.createEnvironment({ name: "odd" });
		await tom.setEnvironmentVariable(odd.id, "constructor", { protected: true, value: "v", bindings: NPM });
		const sandbox = await tom.createSandbox({ environment: "odd", wait: true });
		const table = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(table?.entries.map((entry) => [entry.name, entry.placeholder])).toEqual([
			["constructor", expect.stringMatching(PLACEHOLDER)],
		]);
	});

	it("a stop before a running attach's set-up leaves it for the next start", async () => {
		const { tom } = setup();
		await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		const attached = await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect(attached.environments[0]?.pending).toBe(true);
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.startSandbox(sandbox.id, { wait: true });
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=npm\n");
		await vi.waitFor(async () =>
			expect((await tom.listSandboxEnvironments(sandbox.id)).environments[0]?.pending).toBe(false),
		);
	});

	it("a fork of a stopped sandbox with an environment attached gets its files", async () => {
		const { tom } = setup();
		await npmEnvironment(tom);
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(source.id, { wait: true });
		await tom.attachSandboxEnvironment(source.id, { environment: "npm" });
		const [fork] = (await tom.forkSandbox(source.id, { wait: true })).items;
		if (fork === undefined) throw new Error("No fork");
		await vi.waitFor(async () =>
			expect((await tom.readFile(fork.id, { path: ".npmrc" })).content).toBe("registry=npm\n"),
		);
	});

	it("an environment's deny grants come off a sandbox only for an admin", async () => {
		const { tom, client } = setup();
		const github = await githubEnvironment(tom);
		const policy = await tom.createEnvironment({ name: "policy" });
		await tom.putEnvironmentGrants(policy.id, {
			grants: [{ action: "deny", host: "api.github.com", methods: ["DELETE"] }],
		});
		const sandbox = await tom.createSandbox({ environments: ["backend", "policy"], wait: true });
		const agent = client((await tom.createApiKey({ name: "agent", preset: "agent" })).secret);
		expect((await failure(agent.detachSandboxEnvironment(sandbox.id, policy.id))).code).toBe("forbidden");
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toEqual([github.id, policy.id]);
		// One with no deny grants comes off for anyone who may run commands.
		await agent.detachSandboxEnvironment(sandbox.id, github.id);
		await tom.detachSandboxEnvironment(sandbox.id, policy.id);
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toBeUndefined();
	});

	it.each([
		["before the delete takes it off", false],
		["after the delete took it off", true],
	])("an environment deleted while it is attached is taken off again, %s", async (_, whole) => {
		const store = createMemoryStore();
		const { api, tom } = setup({ store });
		await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ environment: "backend", wait: true });
		// The delete lands just after the attach's write, after it looked for the environment's sandboxes.
		const update = store.sandboxes.update.bind(store.sandboxes);
		let armed = true;
		store.sandboxes.update = async (...args) => {
			const written = await update(...args);
			if (armed && written !== undefined && (written.environmentIds ?? []).includes(npm.id)) {
				armed = false;
				await (whole ? tom.deleteEnvironment(npm.id) : store.environments.delete(npm.id));
			}
			return written;
		};
		const answer = await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect(answer.environments.map((each) => each.name)).toEqual(["backend"]);
		expect((await tom.getSandbox(sandbox.id)).environmentIds).toEqual([sandbox.environmentId]);
		const table = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(table?.entries.map((entry) => entry.name)).toEqual(["GH_TOKEN"]);
		// Each of the two changes has said itself, so what was said last is how it is.
		const said = (await tom.listEvents({ sandboxId: sandbox.id, type: "sandbox.environments_changed" })).items;
		expect(said.map(({ data }) => data)).toEqual([
			expect.objectContaining({ detached: npm.id, environmentIds: [sandbox.environmentId] }),
			expect.objectContaining({ attached: npm.id, environmentIds: [sandbox.environmentId, npm.id] }),
		]);
	});

	it("an attach or detach and its event are stored together, or neither is", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const { tom } = setup({ store: createSqlComputeStore(database.driver) });
		const plain = await tom.createEnvironment({ name: "plain" });
		const sandbox = await tom.createSandbox({ wait: true });
		const now = async () => ({
			ids: (await tom.getSandbox(sandbox.id)).environmentIds,
			said: (await tom.listEvents({ sandboxId: sandbox.id, type: "sandbox.environments_changed" })).items.map(
				({ data }) => data.attached ?? data.detached,
			),
		});
		const refusing = async (refuse: boolean) =>
			database.driver.batch([
				{
					sql: refuse
						? `CREATE TRIGGER no_events BEFORE INSERT ON compute_api_records WHEN NEW.kind = 'events'
							BEGIN SELECT RAISE(ABORT, 'no events now'); END`
						: "DROP TRIGGER no_events",
					params: [],
				},
			]);
		await refusing(true);
		await failure(tom.attachSandboxEnvironment(sandbox.id, { environment: "plain" }));
		expect(await now()).toEqual({ ids: undefined, said: [] });
		await refusing(false);
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "plain" });
		expect(await now()).toEqual({ ids: [plain.id], said: [plain.id] });
		await refusing(true);
		await failure(tom.detachSandboxEnvironment(sandbox.id, plain.id));
		expect(await now()).toEqual({ ids: [plain.id], said: [plain.id] });
		await refusing(false);
		await tom.detachSandboxEnvironment(sandbox.id, plain.id);
		expect(await now()).toEqual({ ids: undefined, said: [plain.id, plain.id] });
	});

	it("a create answers without an environment deleted as it was stored", async () => {
		const inner = createMemoryStore();
		let dropId: string | undefined;
		const store: ComputeStore = {
			...inner,
			existingEnvironmentIds: async (ids) => {
				if (dropId !== undefined && ids.includes(dropId) && (await inner.sandboxes.list()).length > 0) {
					await inner.environments.delete(dropId);
				}
				return inner.existingEnvironmentIds(ids);
			},
		};
		const { tom } = setup({ store });
		await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		// The delete lands just after the sandbox's insert, after it looked for the environment's sandboxes.
		dropId = npm.id;
		const made = await tom.createSandbox({ environments: ["backend", "npm"] });
		expect(made.environmentIds).toEqual((await tom.getSandbox(made.id)).environmentIds);
		expect(made.environmentIds).toHaveLength(1);
	});

	it("a rotation in an environment whose version is behind another's still moves the sandbox's version on", async () => {
		const { api, tom, recorded } = setup({ now: () => 1_000 });
		const github = await githubEnvironment(tom);
		for (const value of ["a1", "a2", "a3"]) await tom.setEnvironmentVariable(github.id, "GH_TOKEN", { value });
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ environments: ["backend", "npm"], wait: true });
		const before = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		await tom.setEnvironmentVariable(npm.id, "NPM_TOKEN", { value: "npm_ROTATED" });
		const after = await api.service.protectedTable(STUB_HOST_ID, sandbox.id);
		expect(after?.version).toBeGreaterThan(before?.version ?? Number.POSITIVE_INFINITY);
		expect(after?.entries.find((entry) => entry.name === "NPM_TOKEN")?.value).toBe("npm_ROTATED");
		expect(last(recorded.secrets)).toEqual({ sandboxId: sandbox.id, version: after?.version });
		await vi.waitFor(() => expect(last(recorded.egress)?.egress?.protected?.version).toBe(after?.version));
	});

	it("answers a sandbox's env as it is now to its own host only (env.fetch)", async () => {
		const { api, tom } = setup();
		await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		expect((await api.service.sandboxEnv(STUB_HOST_ID, sandbox.id))?.env).toMatchObject({ LOG_LEVEL: "info" });
		expect(await api.service.sandboxEnv("host_other", sandbox.id)).toBeUndefined();
	});

	it("each set-up's writes carry a fence past every earlier one's, and the later winner is written last", async () => {
		const fences: number[] = [];
		const { tom } = setup({
			onWrite: async (_path, fence) => {
				if (fence !== undefined) fences.push(fence);
			},
		});
		await npmEnvironment(tom);
		const other = await tom.createEnvironment({ name: "other" });
		await tom.setEnvironmentFile(other.id, { path: ".npmrc", content: "registry=other\n" });
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		await vi.waitFor(async () =>
			expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=npm\n"),
		);
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "other" });
		await vi.waitFor(async () =>
			expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=other\n"),
		);
		expect(fences).toEqual([1, 2]);
		expect((await tom.listSandboxEnvironments(sandbox.id)).environments.map((each) => each.pending)).toEqual([
			false,
			false,
		]);
	});

	it("a set-up that finishes after the environments changed takes off only what it did", async () => {
		let release = () => {};
		let held = false;
		const store = createMemoryStore();
		const { tom } = setup({
			store,
			onWrite: async () => {
				if (held) return;
				held = true;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			},
		});
		await npmEnvironment(tom);
		const plain = await tom.createEnvironment({ name: "plain" });
		await tom.setEnvironmentVariable(plain.id, "PLAIN", { value: "1" });
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		await vi.waitFor(() => expect(held).toBe(true));
		// While npm's file is being written, a file-free environment is put first.
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "plain", position: 0 });
		release();
		await vi.waitFor(async () => expect((await store.sandboxes.get(sandbox.id))?.pendingProvision).toBeUndefined());
	});

	it("a set-up whose clone outlasted the start of another gateway's leaves its files to that one, whatever their host remembers", async () => {
		let ahead = 0;
		let cloned: (() => void) | undefined;
		const fences: (number | undefined)[] = [];
		const store = createMemoryStore();
		// It keeps no fences, as a host that restarted since the newer write, or that the sandbox was moved to, has none.
		const { backend } = recordingBackend(
			(request) =>
				request.command.includes("git clone")
					? new Promise((resolve) => {
							cloned = () => resolve({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
						})
					: undefined,
			undefined,
			undefined,
			undefined,
			async (_path, fence) => {
				fences.push(fence);
			},
		);
		const gateway = { store, backend, secretsKey: KEY, now: () => Date.now() + ahead };
		const older = setup(gateway);
		const newer = setup(gateway);
		const code = await older.tom.createEnvironment({ name: "code" });
		await older.tom.putEnvironmentRepos(code.id, { repos: [{ url: "https://github.com/acme/app" }] });
		const npm = await npmEnvironment(older.tom);
		const sandbox = await older.tom.createSandbox({ type: "microvm", environments: ["code", "npm"] });
		await vi.waitFor(() => expect(cloned).toBeDefined());
		ahead = 5_000;
		await newer.tom.setEnvironmentFile(npm.id, { path: ".npmrc", content: "registry=newer\n" });
		const other = await newer.tom.createEnvironment({ name: "other" });
		await newer.tom.setEnvironmentFile(other.id, { path: ".other", content: "other\n" });
		await newer.tom.attachSandboxEnvironment(sandbox.id, { environment: "other" });
		// Both files, the older set-up's among them: it hasn't taken that off.
		await vi.waitFor(() => expect(fences).toEqual([2, 2]));
		cloned?.();
		await older.api.service.idle();
		expect(fences).toEqual([2, 2]);
		expect((await newer.tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("registry=newer\n");
		expect((await store.sandboxes.get(sandbox.id))?.pendingProvision).toBeUndefined();
	});

	it("a set-up whose clones took over a day writes no more files: the next one does", async () => {
		let ahead = 0;
		const written: string[] = [];
		const { tom } = setup({
			now: () => Date.now() + ahead,
			exec: (request) => {
				if (!request.command.includes("git clone")) return undefined;
				ahead += SET_UP_WRITES_MS;
				return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
			},
			onWrite: async (path) => {
				written.push(path);
			},
		});
		const code = await tom.createEnvironment({ name: "code" });
		await tom.putEnvironmentRepos(code.id, { repos: [{ url: "https://github.com/acme/app" }] });
		await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", environments: ["code", "npm"], wait: true });
		const reasons = async () =>
			(await tom.listEvents({ sandboxId: sandbox.id })).items.flatMap((event) =>
				event.type === "sandbox.degraded" ? [(event.data as { reason?: string }).reason] : [],
			);
		await vi.waitFor(async () =>
			expect(await reasons()).toEqual([
				"The environment npm's secret file /home/user/.npmrc wasn't written: the set-up took too long. It is written the next time the sandbox starts",
			]),
		);
		expect(written).toEqual([]);
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.startSandbox(sandbox.id, { wait: true });
		await vi.waitFor(() => expect(written).toEqual(["/home/user/.npmrc"]));
	});

	it("a write that fails in flight stays pending for the next set-up", async () => {
		const store = createMemoryStore();
		const { tom } = setup({
			store,
			onWrite: async () => {
				throw new Error("the host stopped answering");
			},
		});
		const npm = await npmEnvironment(tom);
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "npm" });
		await vi.waitFor(async () =>
			expect((await store.sandboxes.get(sandbox.id))?.pendingProvision).toEqual([
				expect.objectContaining({ kind: "files", environmentId: npm.id }),
			]),
		);
	});

	it("an attach that moves an environment rewrites the path it now wins, and leaves other files as they are", async () => {
		const { tom } = setup();
		const first = await tom.createEnvironment({ name: "first" });
		await tom.setEnvironmentFile(first.id, { path: ".npmrc", content: "first\n" });
		await tom.setEnvironmentFile(first.id, { path: ".first", content: "mine\n" });
		const second = await tom.createEnvironment({ name: "second" });
		await tom.setEnvironmentFile(second.id, { path: ".npmrc", content: "second\n" });
		const sandbox = await tom.createSandbox({ type: "microvm", environments: ["first", "second"], wait: true });
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("second\n");
		// Edited in the sandbox: a file whose winner the move doesn't change stays as edited.
		await tom.writeFile(sandbox.id, { path: ".first", content: "edited\n" });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "first" });
		await vi.waitFor(async () => expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("first\n"));
		expect((await tom.readFile(sandbox.id, { path: ".first" })).content).toBe("edited\n");
	});

	it("an unrelated attach leaves files already set up as they are", async () => {
		const { tom } = setup();
		await npmEnvironment(tom);
		const other = await tom.createEnvironment({ name: "other" });
		await tom.setEnvironmentFile(other.id, { path: ".other", content: "other\n" });
		const sandbox = await tom.createSandbox({ type: "microvm", environment: "npm", wait: true });
		await tom.writeFile(sandbox.id, { path: ".npmrc", content: "edited\n" });
		await tom.attachSandboxEnvironment(sandbox.id, { environment: "other" });
		await vi.waitFor(async () => expect((await tom.readFile(sandbox.id, { path: ".other" })).content).toBe("other\n"));
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("edited\n");
	});

	it("a move made while stopped is written when it next runs", async () => {
		const { tom } = setup();
		const first = await tom.createEnvironment({ name: "first" });
		await tom.setEnvironmentFile(first.id, { path: ".npmrc", content: "first\n" });
		const second = await tom.createEnvironment({ name: "second" });
		await tom.setEnvironmentFile(second.id, { path: ".npmrc", content: "second\n" });
		const sandbox = await tom.createSandbox({ type: "microvm", environments: ["first", "second"], wait: true });
		await tom.stopSandbox(sandbox.id, { wait: true });
		const moved = await tom.attachSandboxEnvironment(sandbox.id, { environment: "first" });
		// The path it now wins is pending, shown on it.
		expect(moved.environments.map((each) => [each.name, each.pending])).toEqual([
			["second", false],
			["first", true],
		]);
		await tom.startSandbox(sandbox.id, { wait: true });
		expect((await tom.readFile(sandbox.id, { path: ".npmrc" })).content).toBe("first\n");
	});

	it("a fork keeps them, in order", async () => {
		const { tom } = setup();
		const github = await githubEnvironment(tom);
		const npm = await npmEnvironment(tom);
		const source = await tom.createSandbox({ environments: ["npm", "backend"], wait: true });
		const [fork] = (await tom.forkSandbox(source.id, { wait: true })).items;
		expect(fork?.environmentIds).toEqual([npm.id, github.id]);
	});
});

describe("listing environments", () => {
	it("counts the account's undeleted sandboxes once for every environment without listing full records", async () => {
		const store = createMemoryStore();
		const fullLists: Partial<StoredSandbox>[] = [];
		const countReads: string[] = [];
		const watched: ComputeStore = {
			...store,
			sandboxes: {
				...store.sandboxes,
				list: (where, anyOf) => {
					fullLists.push({ ...where });
					return store.sandboxes.list(where, anyOf);
				},
			},
			environmentSandboxCounts: (accountId) => {
				countReads.push(accountId);
				return store.environmentSandboxCounts(accountId);
			},
		};
		const { tom } = setup({ store: watched });
		const first = await tom.createEnvironment({ name: "first" });
		const second = await tom.createEnvironment({ name: "second" });
		await tom.createEnvironment({ name: "third" });
		await tom.createSandbox({ environments: ["first", "second"], wait: true });
		await tom.createSandbox({ environment: "first", wait: true });
		const gone = await tom.createSandbox({ environment: "second", wait: true });
		await tom.deleteSandbox(gone.id);
		expect((await store.sandboxes.get(gone.id))?.state).toBe("deleted");

		fullLists.splice(0);
		countReads.splice(0);
		const counts = Object.fromEntries(
			(await tom.listEnvironments()).items.map((each) => [each.name, each.sandboxCount]),
		);
		expect(counts).toEqual({ first: 2, second: 1, third: 0 });
		// One counted read for all three environments, never loading full sandbox records.
		expect(fullLists).toEqual([]);
		expect(countReads).toEqual([first.accountId]);

		// One environment's count reads the same way.
		fullLists.splice(0);
		countReads.splice(0);
		expect((await tom.getEnvironment(second.id)).sandboxCount).toBe(1);
		expect(fullLists).toEqual([]);
		expect(countReads).toEqual([first.accountId]);
	});
});
