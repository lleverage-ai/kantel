// Upgrading an isolate to a microVM (`POST /sandboxes/{id}/upgrade`) and `autoUpgrade`: the same sandbox, its ID and
// settings kept, its `/workspace` files in the microVM, its usage split at the upgrade, a failure that leaves the
// isolate as it was, idempotency, commands that wait for it, a command run again once after an automatic upgrade, and
// who may do it.
import { createKantelClient, KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import {
	type BackendEgress,
	type ExecRequest,
	type ExecResult,
	type SandboxBackend,
	type UpgradedPlacement,
	type UpgradeOutcome,
	type UpgradeSpec,
	upgradeOutcomeUnknown,
} from "../src/backend.ts";
import { UPGRADE_STALE_MS } from "../src/due.ts";
import { HOST_REVOKED_REASON } from "../src/error-causes.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { needsMicrovmOf } from "../src/needs-microvm.ts";
import { PLACEHOLDER_RATES } from "../src/service.ts";
import { type ComputeStore, createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { TAR_END_BYTES, TarCheck, type TarEntry, tarFileBytes, tarHead } from "../src/tar.ts";
import { bytesToBase64 } from "../src/util.ts";
import { keptCommands, policyUpdates } from "./whole.ts";

const BASE_URL = "http://compute.test/v1";
const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"root-token": { userId: "usr_root", name: "Root", email: "root@example.com", superAdmin: true },
};
const KEY = bytesToBase64(new Uint8Array(32).fill(7));
/** A command's answer when the isolate's runtime says it needs a microVM. */
const NEEDS_TAR = {
	exitCode: 127,
	stdout: "",
	stderr: "tar: not available in an isolate, which runs only its shell's own commands. Use a microVM.\n",
	needsMicrovm: { command: "tar", reason: "tar is not available in an isolate." },
} as const;
const opened: ComputeApi[] = [];

afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
});

interface Options {
	/** Stands in for the backend's upgrade: undefined lets the stub do it. */
	readonly upgrade?: (
		sandboxId: string,
		spec: UpgradeSpec,
		operationId: string,
	) => Promise<UpgradedPlacement> | undefined;
	/** Stands in for the backend's settling of an upgrade: undefined lets the stub do it. */
	readonly settle?: (sandboxId: string, operationId: string) => Promise<UpgradeOutcome> | undefined;
	/** Answers a stop instead of the stub, as a host away would (`unavailable`), where it throws. */
	readonly stop?: (sandboxId: string) => void;
	/** Runs before the stub takes a snapshot (to hold it while something else happens). */
	readonly takeSnapshot?: (sandboxId: string) => Promise<void>;
	/** Answers a command in place of the stub's shell, or `undefined` to let the stub run it. */
	readonly exec?: (sandboxId: string, request: ExecRequest) => ExecResult | undefined | Promise<ExecResult | undefined>;
	/** Takes egress updates, as a host does; absent, the backend takes none (as the stub). */
	readonly updateEgress?: (sandboxId: string, egress: BackendEgress | undefined, revision?: number) => Promise<void>;
	/** Answers commands' results by their ID, as a host that keeps them does. */
	readonly results?: Map<string, ExecResult>;
	/** Takes a command's kill, as a host does, after the stub's. */
	readonly kill?: (sandboxId: string, commandId: string) => void;
	readonly now?: () => number;
	readonly store?: ComputeStore;
	/** The stub to stand on: another gateway's, for one sharing its store. */
	readonly stub?: ReturnType<typeof createStubBackend>;
	readonly startHoldMs?: number;
}

function setup(options: Options = {}) {
	const stub = options.stub ?? createStubBackend();
	const upgrades: { readonly sandboxId: string; readonly spec: UpgradeSpec; readonly operationId: string }[] = [];
	const backend: SandboxBackend = {
		...stub,
		exec: async (sandboxId, request) => {
			const result = (await options.exec?.(sandboxId, request)) ?? (await stub.exec(sandboxId, request));
			if (request.commandId !== undefined) options.results?.set(request.commandId, result);
			return result;
		},
		upgrade: async (sandboxId, spec, operationId) => {
			upgrades.push({ sandboxId, spec, operationId });
			const instead = options.upgrade?.(sandboxId, spec, operationId);
			if (instead !== undefined) return instead;
			return stub.upgrade(sandboxId, spec, operationId);
		},
		settleUpgrade: async (sandboxId, operationId) => {
			const instead = options.settle?.(sandboxId, operationId);
			if (instead !== undefined) return instead;
			return stub.settleUpgrade(sandboxId, operationId);
		},
		takeSnapshot: async (sandboxId, snapshotOptions) => {
			await options.takeSnapshot?.(sandboxId);
			return stub.takeSnapshot(sandboxId, snapshotOptions);
		},
		stop: async (sandboxId, stopOptions) => {
			options.stop?.(sandboxId);
			return stub.stop(sandboxId, stopOptions);
		},
		...(options.updateEgress === undefined ? {} : { policyUpdates: policyUpdates({ egress: options.updateEgress }) }),
		...(options.kill === undefined
			? {}
			: {
					killCommand: async (sandboxId: string, commandId: string) => {
						await stub.killCommand(sandboxId, commandId);
						options.kill?.(sandboxId, commandId);
					},
				}),
		...(options.results === undefined
			? {}
			: { keptCommands: keptCommands({ result: async (_sandboxId, commandId) => options.results?.get(commandId) }) }),
	};
	const api = createComputeApi({
		backend,
		secretsKey: KEY,
		...(options.store === undefined ? {} : { store: options.store }),
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.startHoldMs === undefined ? {} : { startHoldMs: options.startHoldMs, startPollMs: 10 }),
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
		fetch: async () => new Response(null, { status: 204 }),
	});
	opened.push(api);
	const client = (token: string): KantelClient =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	return { api, stub, upgrades, client, tom: client("tom-token") };
}

async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

/** An isolate with some files: a directory, a file, an executable script and a link. */
async function isolateWithFiles(tom: KantelClient, extra: Parameters<KantelClient["createSandbox"]>[0] = {}) {
	const sandbox = await tom.createSandbox({
		name: "tickets",
		labels: { ticket: "PROJ-12" },
		env: { REGION: "eu" },
		wait: true,
		...extra,
	});
	expect(sandbox.type).toBe("isolate");
	const made = await tom.runCommand(sandbox.id, {
		command:
			"mkdir -p src && echo hello > src/a.txt && printf '#!/bin/sh\\necho run\\n' > run.sh && chmod 755 run.sh && ln -s src/a.txt link",
	});
	expect(made.exitCode).toBe(0);
	return sandbox;
}

describe("upgrading an isolate to a microVM", () => {
	it("keeps the sandbox, its settings and its files, at /home/user/workspace and through /workspace", async () => {
		const { tom, upgrades } = setup();
		const sandbox = await isolateWithFiles(tom);
		const upgraded = await tom.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({
			id: sandbox.id,
			name: "tickets",
			subdomain: sandbox.subdomain,
			labels: { ticket: "PROJ-12" },
			type: "microvm",
			state: "running",
			size: "default",
			image: "ubuntu-26.04",
			capabilities: { ssh: true, docker: true },
		});
		expect(upgraded.upgradedFrom?.type).toBe("isolate");
		expect(upgrades).toHaveLength(1);
		expect(upgrades[0]?.spec).toMatchObject({ sandboxId: sandbox.id, type: "microvm", env: { REGION: "eu" } });

		// Its files, where a microVM keeps work, and where the isolate had them.
		expect((await tom.readFile(sandbox.id, { path: "/home/user/workspace/src/a.txt" })).content).toBe("hello\n");
		const run = await tom.runCommand(sandbox.id, {
			command:
				"cat /workspace/src/a.txt; readlink /workspace; readlink /home/user/workspace/link; /workspace/run.sh; echo $REGION",
		});
		expect(run.stdout).toBe("hello\n/home/user/workspace\nsrc/a.txt\nrun\neu\n");
		expect(run.cwd).toBe("/home/user");

		const events = (await tom.listEvents({ sandboxId: sandbox.id })).items;
		const event = events.find((each) => each.type === "sandbox.upgraded");
		expect(event?.data).toMatchObject({
			from: "isolate",
			to: "microvm",
			previousState: "running",
			path: "host",
			files: 4,
			bytes: 6 + "#!/bin/sh\necho run\n".length,
		});
		expect(events.map((each) => each.type)).not.toContain("sandbox.deleted");

		// Upgraded already: answered as it is, nothing made again.
		expect((await tom.upgradeSandbox(sandbox.id, {})).type).toBe("microvm");
		expect(upgrades).toHaveLength(1);
	});

	it("makes the size and shape asked for", async () => {
		const { tom, upgrades } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const large = await tom.upgradeSandbox(sandbox.id, { size: "large", image: "ubuntu-26.04" });
		expect(large).toMatchObject({ size: "large", image: "ubuntu-26.04", resources: { vcpus: 4, memoryMb: 8192 } });
		expect(upgrades[0]?.spec).toMatchObject({ size: "large", image: "ubuntu-26.04" });

		const other = await tom.createSandbox({ wait: true });
		const shaped = await tom.upgradeSandbox(other.id, { resources: { vcpus: 3, memoryMb: 6144 } });
		expect(shaped.resources).toMatchObject({ vcpus: 3, memoryMb: 6144 });
		const third = await tom.createSandbox({ wait: true });
		const both = await failure(
			tom.upgradeSandbox(third.id, { size: "small", resources: { vcpus: 1, memoryMb: 1024 } }),
		);
		expect(both.status).toBe(400);
		expect((await tom.getSandbox(third.id)).type).toBe("isolate");
	});

	it("carries its environments, protected variables and grants", async () => {
		const { tom, upgrades } = setup();
		const environment = await tom.createEnvironment({ name: "backend" });
		await tom.setEnvironmentVariable(environment.id, "LOG_LEVEL", { value: "debug" });
		await tom.setEnvironmentVariable(environment.id, "GH_TOKEN", {
			protected: true,
			value: "ghp_TESTSECRETVALUE123",
			bindings: [{ host: "api.github.com", pathPrefixes: ["/repos/"], methods: ["GET"] }],
		});
		const sandbox = await tom.createSandbox({ environment: "backend", wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		const placeholder = (await tom.runCommand(sandbox.id, { command: "echo $GH_TOKEN" })).stdout.trim();
		expect(placeholder).toMatch(/^kph_/);

		const upgraded = await tom.upgradeSandbox(sandbox.id, {});
		expect(upgraded.environmentIds).toEqual([environment.id]);
		expect(upgraded.grants).toMatchObject([{ action: "allow", host: "example.com" }]);
		const spec = upgrades[0]?.spec;
		expect(spec?.env).toMatchObject({ LOG_LEVEL: "debug", GH_TOKEN: placeholder });
		expect(spec?.egress?.grants?.map((grant) => grant.host)).toEqual(expect.arrayContaining(["example.com"]));
		expect(spec?.egress?.protected).toBeDefined();
		expect(JSON.stringify(spec)).not.toContain("ghp_TESTSECRETVALUE123");
		// The same placeholder in the microVM: the host swaps it for the value as it did in the isolate.
		expect((await tom.runCommand(sandbox.id, { command: "echo $GH_TOKEN" })).stdout.trim()).toBe(placeholder);
	});

	it("brings a stopped isolate back as a running microVM with the files it stopped with", async () => {
		const { tom } = setup();
		const sandbox = await isolateWithFiles(tom);
		await tom.stopSandbox(sandbox.id, { wait: true });
		expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped");
		const upgraded = await tom.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", state: "running" });
		expect((await tom.runCommand(sandbox.id, { command: "cat /workspace/src/a.txt" })).stdout).toBe("hello\n");
		const types = (await tom.listEvents({ sandboxId: sandbox.id })).items.map((event) => event.type);
		expect(types).toEqual(expect.arrayContaining(["sandbox.upgraded", "sandbox.running"]));
	});

	it("isn't due the stop its isolate was stopped for", async () => {
		let refuses = true;
		const { tom, api } = setup({
			updateEgress: async () => {
				if (refuses) throw new KantelError("not_supported", "this host can't enforce egress grants");
			},
		});
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		await vi.waitFor(async () => expect((await tom.getSandbox(sandbox.id)).state).toBe("stopped"));
		refuses = false;
		expect(await tom.upgradeSandbox(sandbox.id, {})).toMatchObject({ type: "microvm", state: "running" });
		expect((await tom.runCommand(sandbox.id, { command: "echo hi" })).stdout).toBe("hi\n");
		await api.service.sweep();
		expect((await tom.getSandbox(sandbox.id)).state).toBe("running");
	});

	it("ends the isolate's time and starts the microVM's at the upgrade, each at its own rate", async () => {
		let at = 1_000_000;
		const { tom, api } = setup({ now: () => at });
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		const isolateRate = (await tom.getSandbox(sandbox.id)).cost.ratePerHour;
		at += 3_600_000;
		await tom.upgradeSandbox(sandbox.id, {});
		at += 3_600_000;
		const view = await tom.getSandbox(sandbox.id);
		const microvmRate = 4 * PLACEHOLDER_RATES.microvmPerVcpuHour + 2 * PLACEHOLDER_RATES.microvmPerGbHour;
		expect(view.cost.ratePerHour).toBeCloseTo(microvmRate, 6);
		expect(view.usage.runningSeconds).toBeCloseTo(7200, 0);
		expect(view.cost.total).toBeCloseTo(isolateRate + microvmRate, 4);
		expect(isolateRate).toBeLessThan(microvmRate);
		const runs = (await api.store.sandboxes.get(sandbox.id))?.runs;
		expect(runs).toEqual([{ from: 1_000_000, to: 4_600_000, ratePerHour: isolateRate }, { from: 4_600_000 }]);
	});

	it("leaves the isolate as it was when the microVM can't be made", async () => {
		const { tom, api } = setup({
			upgrade: () => Promise.reject(new KantelError("exhausted", "No host has room for the microVM")),
		});
		const sandbox = await isolateWithFiles(tom);
		const before = await tom.getSandbox(sandbox.id);
		const refused = await failure(tom.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(429);
		expect(refused.message).toContain("No host has room");
		const after = await tom.getSandbox(sandbox.id);
		expect(after).toMatchObject({
			type: "isolate",
			state: "running",
			stopsAt: before.stopsAt,
			startedAt: before.startedAt,
		});
		expect(after.upgradedFrom).toBeUndefined();
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored?.runs).toHaveLength(1);
		expect(stored?.runs[0]?.to).toBeUndefined();
		expect((await tom.runCommand(sandbox.id, { command: "cat src/a.txt" })).stdout).toBe("hello\n");
		const types = (await tom.listEvents({ sandboxId: sandbox.id })).items.map((event) => event.type);
		expect(types).not.toContain("sandbox.upgraded");
	});

	it("is said to have failed at putting the isolate back, which the sweep then does", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const clock = { at: 1_000_000 };
		const store = createMemoryStore();
		const { tom, api } = setup({
			store,
			now: () => clock.at,
			upgrade: () => {
				vi.spyOn(store.sandboxes, "get").mockRejectedValueOnce(new Error("the store is away"));
				return Promise.reject(new KantelError("exhausted", "No host has room for the microVM"));
			},
			settle: async () => ({ state: "failed" }),
		});
		const { id } = await isolateWithFiles(tom);
		expect((await failure(tom.upgradeSandbox(id, {}))).message).toContain("No host has room");
		expect((await store.sandboxes.get(id))?.state).toBe("starting");
		expect(log.mock.calls).toEqual([
			[expect.stringMatching(new RegExp(`^kantel: undoing an upgrade failed for ${id} \\(Error\\)`))],
		]);
		log.mockRestore();
		clock.at += UPGRADE_STALE_MS;
		await api.service.sweep();
		await api.service.idle();
		expect((await store.sandboxes.get(id))?.state).toBe("running");
	});

	it("is done once for one Idempotency-Key", async () => {
		const { tom, upgrades } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const first = await tom.upgradeSandbox(sandbox.id, { size: "small" }, { idempotencyKey: "up-1" });
		const again = await tom.upgradeSandbox(sandbox.id, { size: "small" }, { idempotencyKey: "up-1" });
		expect(again).toMatchObject({ id: first.id, type: "microvm", size: "small" });
		expect(upgrades).toHaveLength(1);
		expect((await failure(tom.upgradeSandbox(sandbox.id, { size: "large" }, { idempotencyKey: "up-1" }))).status).toBe(
			422,
		);
	});

	it("holds commands and file calls made meanwhile until the microVM runs them", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { tom, stub } = setup({
			upgrade: async (sandboxId, spec, operationId) => {
				await held;
				return stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>;
			},
		});
		const sandbox = await isolateWithFiles(tom);
		const upgrading = tom.upgradeSandbox(sandbox.id, {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await tom.getSandbox(sandbox.id)).state).toBe("starting");
		const command = tom.runCommand(sandbox.id, { command: "test -L /workspace && cat /workspace/src/a.txt" });
		const read = tom.readFile(sandbox.id, { path: "/home/user/workspace/src/a.txt" });
		let answered = false;
		void command.then(() => {
			answered = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(answered).toBe(false);
		release();
		expect((await upgrading).type).toBe("microvm");
		expect((await command).stdout).toBe("hello\n");
		expect((await read).content).toBe("hello\n");
	});

	it("answers wait: false at once, starting, and finishes on its own", async () => {
		const { tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const answered = await tom.upgradeSandbox(sandbox.id, { wait: false });
		expect(answered.state).toBe("starting");
		expect((await tom.runCommand(sandbox.id, { command: "test -L /workspace && echo vm" })).stdout).toBe("vm\n");
		expect((await tom.getSandbox(sandbox.id)).type).toBe("microvm");
	});

	it("needs sandboxes:write", async () => {
		const { tom, client } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const runner = client(
			(await tom.createApiKey({ name: "runner", scopes: ["sandboxes:read", "exec", "files"] })).secret,
		);
		const refused = await failure(runner.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(403);
		expect((await tom.getSandbox(sandbox.id)).type).toBe("isolate");
		const writer = client(
			(await tom.createApiKey({ name: "writer", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		expect((await writer.upgradeSandbox(sandbox.id, {})).type).toBe("microvm");
	});

	it("refuses an isolate that is neither running nor stopped", async () => {
		const { tom } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.deleteSandbox(sandbox.id);
		expect((await failure(tom.upgradeSandbox(sandbox.id, {}))).status).toBe(404);
	});
});

describe("a command that needs a microVM", () => {
	it("says so, and the isolate stays one without autoUpgrade", async () => {
		const { tom, upgrades } = setup();
		const sandbox = await tom.createSandbox({ wait: true });
		const command = await tom.runCommand(sandbox.id, { command: "gi" + "t status" });
		expect(command.exitCode).toBe(127);
		expect(command.needsMicrovm).toMatchObject({ command: "gi" + "t", inferred: true });
		expect(command.rerunAs).toBeUndefined();
		expect((await tom.getSandbox(sandbox.id)).type).toBe("isolate");
		expect(upgrades).toHaveLength(0);
		// A typo isn't one.
		expect((await tom.runCommand(sandbox.id, { command: "gti status" })).needsMicrovm).toBeUndefined();
	});

	it("with autoUpgrade, upgrades the isolate and runs the command again there, once", async () => {
		let upgraded = false;
		const { tom, upgrades, stub } = setup({
			// The isolate refuses the program, as an isolate host's shell does; the microVM has it.
			exec: (_id, request) => {
				if (!request.command.startsWith("tar ")) return undefined;
				if (upgraded) return { exitCode: 0, stdout: `tar in ${request.cwd}\n`, stderr: "", timedOut: false };
				// As the isolate's runtime says it, not read from the shell's answer.
				return { ...NEEDS_TAR, timedOut: false };
			},
			upgrade: async (sandboxId, spec, operationId) => {
				const placed = await (stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
		});
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		expect(sandbox.autoUpgrade).toBe(true);
		const answer = await tom.runCommand(sandbox.id, { command: "tar --version" });
		expect(answer).toMatchObject({ state: "exited", exitCode: 0, stdout: "tar in /workspace\n" });
		expect(answer.rerunOf).toBeDefined();
		expect(upgrades).toHaveLength(1);
		const first = await tom.getCommand(sandbox.id, answer.rerunOf as string);
		expect(first).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" }, rerunAs: answer.id });
		expect((await tom.getSandbox(sandbox.id)).type).toBe("microvm");
		expect((await tom.listCommands(sandbox.id)).items.map((command) => command.id).sort()).toEqual(
			[answer.id, first.id].sort(),
		);

		// Detached (as the CLI runs commands): the first ends only once its run again has started, naming it.
		const other = await tom.createSandbox({ autoUpgrade: true, wait: true });
		upgraded = false;
		const started = await tom.runCommand(other.id, { command: "tar -tf x.tar", detached: true });
		let ended = await tom.getCommand(other.id, started.id);
		for (let tries = 0; ended.state === "running" && tries < 200; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			ended = await tom.getCommand(other.id, started.id);
		}
		expect(ended).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" } });
		expect(ended.rerunAs).toBeDefined();
		let again = await tom.getCommand(other.id, ended.rerunAs as string);
		for (let tries = 0; again.state === "running" && tries < 200; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			again = await tom.getCommand(other.id, again.id);
		}
		expect(again).toMatchObject({ state: "exited", exitCode: 0, rerunOf: started.id, stdout: "tar in /workspace\n" });
	});

	it("with autoUpgrade, keeps the first answer and says why when the upgrade fails", async () => {
		const { tom } = setup({
			upgrade: () => Promise.reject(new KantelError("unavailable", "No host runs microvm sandboxes")),
			exec: (_id, request) => (request.command.startsWith("tar ") ? { ...NEEDS_TAR, timedOut: false } : undefined),
		});
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.updateSandbox(sandbox.id, { autoUpgrade: true });
		const answer = await tom.runCommand(sandbox.id, { command: "tar -xf a.tar" });
		expect(answer).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" } });
		expect(answer.rerunAs).toBeUndefined();
		expect(answer.stderr).toContain("couldn't be upgraded to a microVM: No host runs microvm sandboxes");
		expect((await tom.getSandbox(sandbox.id)).type).toBe("isolate");
		expect((await tom.updateSandbox(sandbox.id, { autoUpgrade: false })).autoUpgrade).toBeUndefined();
	});
});

describe("commands that need a microVM, at once", () => {
	/** `tar slow` answers, needing a microVM, only once `release`d; `tar fast` at once. Each runs in the microVM. */
	function twoCommands() {
		let upgraded = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const ran: string[] = [];
		const made = setup({
			exec: async (_id, request) => {
				if (!request.command.startsWith("tar ")) return undefined;
				ran.push(request.command);
				if (upgraded)
					return { exitCode: 0, stdout: `${request.command} in the microVM\n`, stderr: "", timedOut: false };
				// Run in the isolate: its answer comes once released, whenever the upgrade happens.
				if (request.command === "tar slow") await gate;
				return { ...NEEDS_TAR, timedOut: false };
			},
			upgrade: async (sandboxId, spec, operationId) => {
				const placed = await (made.stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
		});
		return { ...made, release: () => release(), ran };
	}

	it("runs each again once in the microVM, though another command's upgrade made it", async () => {
		const { tom, upgrades, release, ran } = twoCommands();
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		const slow = tom.runCommand(sandbox.id, { command: "tar slow" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const fast = await tom.runCommand(sandbox.id, { command: "tar fast" });
		expect(fast).toMatchObject({ exitCode: 0, rerunOf: expect.any(String) });
		expect((await tom.getSandbox(sandbox.id)).type).toBe("microvm");
		// Its answer comes once the sandbox is a microVM already: it is run again there all the same.
		release();
		const answered = await slow;
		expect(answered).toMatchObject({ state: "exited", exitCode: 0, stdout: "tar slow in the microVM\n" });
		const first = await tom.getCommand(sandbox.id, answered.rerunOf as string);
		expect(first).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" }, rerunAs: answered.id });
		expect(upgrades).toHaveLength(1);
		expect(ran.filter((command) => command === "tar slow")).toHaveLength(2);
	});

	it("runs one again once another gateway's upgrade ends, however long that takes", async () => {
		const store = createMemoryStore();
		let upgraded = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// One gateway upgrades it for its own command, and is slow about it.
		const a = setup({
			store,
			exec: (_id, request) =>
				request.command === "tar fast" && !upgraded ? { ...NEEDS_TAR, timedOut: false } : undefined,
			upgrade: async (sandboxId, spec, operationId) => {
				await gate;
				const placed = await (a.stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
		});
		// Another, holding a start for 30 ms at a time, gets its command's answer while that upgrade is under way.
		let answer: () => void = () => undefined;
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const b = setup({
			store,
			stub: a.stub,
			startHoldMs: 30,
			exec: async (_id, request) => {
				if (request.command !== "tar slow") return undefined;
				if (upgraded) return { exitCode: 0, stdout: "in the microVM\n", stderr: "", timedOut: false };
				await answered;
				return { ...NEEDS_TAR, timedOut: false };
			},
		});
		const sandbox = await a.tom.createSandbox({ autoUpgrade: true, wait: true });
		const slow = b.tom.runCommand(sandbox.id, { command: "tar slow" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const fast = a.tom.runCommand(sandbox.id, { command: "tar fast" });
		for (let tries = 0; tries < 100 && (await store.sandboxes.get(sandbox.id))?.upgrading === undefined; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		answer();
		await new Promise((resolve) => setTimeout(resolve, 150));
		release();
		expect(await slow).toMatchObject({ exitCode: 0, stdout: "in the microVM\n", rerunOf: expect.any(String) });
		expect((await fast).rerunOf).toBeDefined();
	});

	it.each(["another gateway's", "its own"])(
		"runs none again once its caller lost their access during %s upgrade",
		async (whose) => {
			const store = createMemoryStore();
			let release: () => void = () => undefined;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			// What it says in the isolate comes once the upgrade it waits for is under way.
			let answer: () => void = () => undefined;
			const answered = new Promise<void>((resolve) => {
				answer = resolve;
			});
			const ran: string[] = [];
			const exec = async (_id: string, request: ExecRequest): Promise<ExecResult | undefined> => {
				if (!request.command.startsWith("tar ")) return undefined;
				ran.push(request.command);
				await answered;
				return { ...NEEDS_TAR, timedOut: false };
			};
			const a = setup({
				store,
				exec,
				upgrade: async (sandboxId, spec, operationId) => {
					await gate;
					return a.stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>;
				},
			});
			const b = setup({ store, stub: a.stub, startHoldMs: 30, exec });
			const sandbox = await a.tom.createSandbox({ autoUpgrade: true, wait: true });
			const until = async (is: () => Promise<boolean>) => {
				for (let tries = 0; tries < 200 && !(await is()); tries++)
					await new Promise((resolve) => setTimeout(resolve, 5));
			};
			const upgrading = async () => (await store.sandboxes.get(sandbox.id))?.upgrading !== undefined;
			const { key, secret } = await a.tom.createApiKey({ name: "runner", scopes: ["exec"] });
			const own = whose === "its own";
			const command = (own ? a : b).client(secret).runCommand(sandbox.id, { command: "tar mine" });
			await until(async () => ran.length > 0);
			const other = own ? undefined : a.tom.upgradeSandbox(sandbox.id, { wait: true });
			if (!own) await until(upgrading);
			answer();
			await until(upgrading);
			await a.tom.revokeApiKey(key.id);
			await new Promise((resolve) => setTimeout(resolve, 100));
			release();
			await other;
			// It ends as it did in the isolate.
			expect(await command).toMatchObject({ state: "exited", exitCode: NEEDS_TAR.exitCode });
			expect((await command).rerunOf).toBeUndefined();
			expect(ran).toEqual(["tar mine"]);
			expect((await store.sandboxes.get(sandbox.id))?.type).toBe("microvm");
		},
	);

	it("runs one again when its gateway read the isolate just before another's upgrade began", async () => {
		const store = createMemoryStore();
		let upgraded = false;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let answer: () => void = () => undefined;
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const exec = async (_id: string, request: { command: string }) => {
			if (!request.command.startsWith("tar ")) return undefined;
			if (upgraded) return { exitCode: 0, stdout: `${request.command} in the microVM\n`, stderr: "", timedOut: false };
			if (request.command === "tar two") await answered;
			return { ...NEEDS_TAR, timedOut: false };
		};
		// One gateway upgrades the isolate for its command, held until released.
		const a = setup({
			store,
			exec,
			upgrade: async (sandboxId, spec, operationId) => {
				await gate;
				const placed = await (a.stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
		});
		// The other reads the sandbox as the isolate it was until it tries its own upgrade: both read it before either
		// upgrade began, and this one's begins second, while the first is still starting.
		const sandbox = await a.tom.createSandbox({ autoUpgrade: true, wait: true });
		const isolate = await store.sandboxes.get(sandbox.id);
		let stale = false;
		const sandboxes = Object.create(store.sandboxes) as typeof store.sandboxes;
		sandboxes.get = async (id) => (stale && id === sandbox.id ? isolate : store.sandboxes.get(id));
		sandboxes.update = (id, ...rest) => {
			if (id === sandbox.id) stale = false;
			return store.sandboxes.update(id, ...rest);
		};
		const b = setup({ store: { ...store, sandboxes }, stub: a.stub, startHoldMs: 30, exec });
		const two = b.tom.runCommand(sandbox.id, { command: "tar two" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const one = a.tom.runCommand(sandbox.id, { command: "tar one" });
		for (let tries = 0; tries < 100 && (await store.sandboxes.get(sandbox.id))?.upgrading === undefined; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		stale = true;
		answer();
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(stale).toBe(false);
		release();
		expect(await one).toMatchObject({ exitCode: 0, stdout: "tar one in the microVM\n", rerunOf: expect.any(String) });
		const again = await two;
		expect(again).toMatchObject({ exitCode: 0, stdout: "tar two in the microVM\n", rerunOf: expect.any(String) });
		expect(again.stderr).not.toContain("couldn't be upgraded");
	});

	it("isn't run again once autoUpgrade is turned off, though the sandbox upgraded meanwhile", async () => {
		const { tom, release, ran } = twoCommands();
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		const slow = tom.runCommand(sandbox.id, { command: "tar slow" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		await tom.runCommand(sandbox.id, { command: "tar fast" });
		await tom.updateSandbox(sandbox.id, { autoUpgrade: false });
		release();
		const answered = await slow;
		expect(answered).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" } });
		expect(answered.rerunAs).toBeUndefined();
		expect(ran.filter((command) => command === "tar slow")).toHaveLength(1);
	});
});

describe("a command killed while autoUpgrade runs it again", () => {
	/** A sandbox with autoUpgrade whose `tar` needs a microVM, its upgrade held until `release`, and its runs in the microVM. */
	function held(
		options: { readonly holdRerun?: boolean; readonly untold?: () => boolean; readonly store?: ComputeStore } = {},
	) {
		let upgraded = false;
		let release = (): void => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const reruns: string[] = [];
		const kills: string[] = [];
		const rerunsKilled = new Map<string, () => void>();
		const made = setup({
			exec: (_id, request) => {
				if (!request.command.startsWith("tar ")) return undefined;
				if (!upgraded) return { ...NEEDS_TAR, timedOut: false };
				reruns.push(request.commandId ?? "");
				if (options.holdRerun !== true) return { exitCode: 0, stdout: "tar\n", stderr: "", timedOut: false };
				// Runs until it is killed.
				return new Promise<ExecResult>((resolve) =>
					rerunsKilled.set(request.commandId ?? "", () =>
						resolve({ exitCode: 137, stdout: "", stderr: "", timedOut: false }),
					),
				);
			},
			upgrade: async (sandboxId, spec, operationId) => {
				await gate;
				const placed = await (made.stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
			kill: (_id, commandId) => {
				if (options.untold?.() === true) throw new KantelError("unavailable", "the host disconnected");
				kills.push(commandId);
				rerunsKilled.get(commandId)?.();
			},
			...(options.store === undefined ? {} : { store: options.store }),
		});
		return { ...made, release: () => release(), reruns, kills };
	}

	const until = async (check: () => Promise<boolean> | boolean) => {
		for (let tries = 0; tries < 300 && !(await check()); tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(await check()).toBe(true);
	};

	it("isn't run again when it is killed while its isolate upgrades, attached or detached", async () => {
		for (const detached of [false, true]) {
			const { tom, upgrades, release, reruns } = held();
			const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
			const answer = tom.runCommand(sandbox.id, { command: "tar -xf a.tar", detached });
			await until(() => upgrades.length === 1);
			const [first] = (await tom.listCommands(sandbox.id)).items;
			if (first === undefined) throw new Error("no command");
			expect((await tom.killCommand(sandbox.id, first.id)).state).toBe("killed");
			release();
			// The upgrade itself is done; the command isn't run again.
			await until(async () => (await tom.getSandbox(sandbox.id)).type === "microvm");
			const answered = await answer;
			if (!detached) expect(answered).toMatchObject({ id: first.id, state: "killed" });
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(reruns).toEqual([]);
			const commands = (await tom.listCommands(sandbox.id)).items;
			expect(commands.map((command) => command.id)).toEqual([first.id]);
			expect(commands[0]).toMatchObject({ state: "killed" });
			expect(commands[0]?.rerunAs).toBeUndefined();
		}
	});

	it("isn't run again when the kill lands as its run again is being recorded", async () => {
		for (const detached of [false, true]) {
			// The kill lands after the first was given its run again's ID, before that run is recorded.
			const store = createMemoryStore();
			const put = store.commands.put.bind(store.commands);
			let killing: Promise<unknown> | undefined;
			store.commands.put = async (record) => {
				if (record.rerunOf !== undefined && killing === undefined) {
					killing = made.tom.killCommand(record.sandboxId, record.rerunOf);
					await killing;
				}
				return put(record);
			};
			const made = held({ store });
			const { tom, release, reruns } = made;
			const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
			const answer = tom.runCommand(sandbox.id, { command: "tar -xf a.tar", detached });
			release();
			await until(() => killing !== undefined);
			const answered = await answer;
			await until(async () => (await tom.listCommands(sandbox.id)).items.every((each) => each.state !== "running"));
			expect(reruns).toEqual([]);
			const commands = (await tom.listCommands(sandbox.id)).items;
			const first = commands.find((command) => command.rerunOf === undefined);
			const rerun = commands.find((command) => command.rerunOf !== undefined);
			expect(first).toMatchObject({ state: "killed" });
			expect(rerun).toMatchObject({ state: "killed", rerunOf: first?.id });
			// The killed original still names the run again it had, attached or detached.
			expect(first?.rerunAs).toBe(rerun?.id);
			if (!detached) expect(answered).toMatchObject({ id: rerun?.id, state: "killed" });
		}
	});

	it("has its kill reach its run again once that has started, attached or detached", async () => {
		for (const detached of [false, true]) {
			const { tom, release, reruns, kills } = held({ holdRerun: true });
			const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
			const answer = tom.runCommand(sandbox.id, { command: "tar -xf a.tar", detached });
			release();
			await until(() => reruns.length === 1);
			const first = (await tom.listCommands(sandbox.id)).items.find((command) => command.rerunOf === undefined);
			if (first === undefined) throw new Error("no command");
			const killed = await tom.killCommand(sandbox.id, first.id);
			// Killed whichever it was when the kill came: the first still running, or ended naming its run again.
			const rerunId = killed.rerunAs ?? (await tom.getCommand(sandbox.id, first.id)).rerunAs;
			expect(rerunId).toBe(reruns[0]);
			expect(kills).toContain(reruns[0]);
			await until(async () => (await tom.getCommand(sandbox.id, rerunId as string)).state === "killed");
			const answered = await answer;
			if (!detached) expect(answered).toMatchObject({ id: rerunId, state: "killed" });
			expect((await tom.listCommands(sandbox.id)).items.filter((command) => command.state === "running")).toEqual([]);
		}
	});

	it("says its kill may have left its run again running, on every read, until that is told", async () => {
		let untold = true;
		const { tom, release, reruns } = held({ holdRerun: true, untold: () => untold });
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		const { id } = await tom.runCommand(sandbox.id, { command: "tar -xf a.tar", detached: true });
		release();
		await until(() => reruns.length === 1);
		await until(async () => (await tom.getCommand(sandbox.id, id)).rerunAs !== undefined);
		// Its run again runs, as it should: nobody has stopped it.
		expect(await tom.getCommand(sandbox.id, id)).not.toHaveProperty("mayBeRunning");
		const reads = async () => {
			const [read, { items }, followed] = await Promise.all([
				tom.getCommand(sandbox.id, id),
				tom.listCommands(sandbox.id),
				tom.followCommand(sandbox.id, id, { waitMs: 0 }),
			]);
			return [read, items.find((item) => item.id === id), followed.command];
		};
		const killed = await tom.killCommand(sandbox.id, id);
		expect(killed.rerunAs).toBe(reruns[0]);
		for (const read of [killed, ...(await reads())]) expect(read?.mayBeRunning).toBe(true);
		untold = false;
		const again = await tom.killCommand(sandbox.id, id);
		for (const read of [again, ...(await reads())]) expect(read).not.toHaveProperty("mayBeRunning");
	});
});

describe("a command run again in the microVM, a gateway gone or its store failing part way", () => {
	/** A store whose calls about commands stop being answered from the one `after` says, as for a gateway that has gone. */
	function goingStore(memory: ComputeStore) {
		let left = Number.POSITIVE_INFINITY;
		const never = new Promise<never>(() => undefined);
		const counted = <A extends unknown[], T>(call: (...args: A) => Promise<T>) =>
			((...args: A) => (left-- > 0 ? call(...args) : never)) as (...args: A) => Promise<T>;
		const { commands } = memory;
		const store: ComputeStore = {
			...memory,
			commandHead: counted(memory.commandHead.bind(memory)),
			commands: {
				...commands,
				get: counted(commands.get.bind(commands)),
				put: counted(commands.put.bind(commands)),
				update: counted(commands.update.bind(commands)),
				delete: counted(commands.delete.bind(commands)),
			},
		};
		return { store, goesAfter: (calls: number) => (left = calls), gone: () => left < 0 };
	}

	/** Gateways over one store and one host, on which `tar` needs a microVM, and there runs until it is killed. */
	async function shared(store: ComputeStore = createMemoryStore(), refuses: () => void = () => undefined) {
		const stub = createStubBackend();
		let clock = Date.now();
		const sent = new Map<string, (result: ExecResult) => void>();
		const told: string[] = [];
		let upgraded = false;
		// A host that keeps its commands by ID, but for the isolate's: the microVM knows nothing of those.
		const results = Object.assign(new Map<string, ExecResult>(), {
			get: (id: string) => {
				if (!sent.has(id)) throw new KantelError("not_found", "no such command");
				return told.includes(id) ? { exitCode: 137, stdout: "", stderr: "", timedOut: false } : undefined;
			},
		});
		const gateway = (over: ComputeStore) =>
			setup({
				stub,
				store: over,
				now: () => clock,
				results,
				exec: (_id, { command, commandId = "" }) => {
					if (!command.startsWith("tar ")) return undefined;
					if (!upgraded) return { ...NEEDS_TAR, timedOut: false };
					return new Promise<ExecResult>((resolve) => sent.set(commandId, resolve));
				},
				upgrade: async (sandboxId, spec, operationId) => {
					const placed = await (stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
					upgraded = true;
					return placed;
				},
				kill: (_id, commandId) => {
					refuses();
					told.push(commandId);
					sent.get(commandId)?.({ exitCode: 137, stdout: "", stderr: "", timedOut: false });
				},
			});
		/** One that goes: what it was doing is never done, nor waited for as the test ends. */
		const going = () => {
			const { store: over, goesAfter, gone } = goingStore(store);
			const made = gateway(over);
			opened.splice(opened.indexOf(made.api), 1);
			return { ...made, goesAfter, gone };
		};
		const next = gateway(store);
		const { id } = await next.tom.createSandbox({ autoUpgrade: true, wait: true });
		const both = async () => {
			const { items } = await next.tom.listCommands(id);
			return {
				first: items.find(({ rerunOf }) => rerunOf === undefined),
				rerun: items.find(({ rerunOf }) => rerunOf !== undefined),
			};
		};
		return { store, id, next, going, both, sent, told, passes: (ms: number) => (clock += ms) };
	}

	it("says what its kill left running wherever the gateway that kills it goes, and the next kill ends that", async () => {
		for (let calls = 0, done = false; !done; calls++) {
			const { id, next, going, both, sent, told } = await shared();
			const answer = next.tom.runCommand(id, { command: "tar -xf a.tar" });
			await vi.waitFor(() => expect(sent.size).toBe(1));
			const { first, rerun } = await both();
			if (first === undefined || rerun === undefined) throw new Error("not run again");
			const killer = going();
			killer.goesAfter(calls);
			await Promise.race([
				killer.tom.killCommand(id, first.id).then(() => (done = true)),
				vi.waitFor(() => expect(killer.gone()).toBe(true)),
			]);
			const read = await next.tom.getCommand(id, first.id);
			const said = read.state === "running" || read.mayBeRunning === true;
			if (!told.includes(rerun.id)) expect({ calls, said }).toEqual({ calls, said: true });
			const killed = await next.tom.killCommand(id, first.id);
			expect(told).toContain(rerun.id);
			expect(killed).toMatchObject({ rerunAs: rerun.id });
			expect(killed.mayBeRunning).toBeUndefined();
			await answer;
			const { items } = await next.tom.listCommands(id);
			expect(items.map(({ state }) => state)).toEqual(["killed", expect.stringMatching(/killed|exited/)]);
		}
	});

	it("leaves neither running for good, and each says the other, wherever the gateway that runs it goes", async () => {
		for (let calls = 0, done = false; !done; calls++) {
			const { id, next, going, both, sent, told, passes } = await shared();
			const runner = going();
			runner.goesAfter(calls);
			runner.tom.runCommand(id, { command: "tar -xf a.tar" }).catch(() => undefined);
			await vi.waitFor(() => expect(runner.gone() || sent.size === 1).toBe(true));
			// It went all the way, and waits for its run again.
			done = !runner.gone();
			passes(11 * 60_000);
			const { first, rerun } = await both();
			if (rerun === undefined) continue;
			expect(first).toMatchObject({ rerunAs: rerun.id });
			expect(rerun).toMatchObject({ rerunOf: first?.id });
			// One never sent is known to nobody, and isn't said to run still.
			expect({ calls, state: rerun.state }).toEqual({ calls, state: sent.has(rerun.id) ? "running" : "exited" });
			await next.tom.killCommand(id, first?.id ?? "");
			if (sent.has(rerun.id)) expect(told).toContain(rerun.id);
			expect((await both()).rerun?.state).not.toBe("running");
		}
	});

	it.each(["read", "forgotten"] as const)(
		"isn't run again, and says so, where it can't be %s before that",
		async (what) => {
			const memory = createMemoryStore();
			let failing = 0;
			let rerunId = "";
			const fails = <A extends unknown[], T>(call: (...args: A) => Promise<T>, only: (id: string) => boolean) =>
				((id: string, ...rest: unknown[]) => {
					if (rerunId !== "" && only(id) && failing-- > 0) return Promise.reject(new Error("the store went away"));
					return call(...([id, ...rest] as unknown as A));
				}) as unknown as (...args: A) => Promise<T>;
			const { commands } = memory;
			const store: ComputeStore = {
				...memory,
				commands: {
					...commands,
					put: async (record) => {
						await commands.put(record);
						if (record.rerunOf !== undefined) {
							rerunId = record.id;
							failing = what === "read" ? 1 : 2;
						}
					},
					get: fails(commands.get.bind(commands), (id) => id !== rerunId),
					delete: fails(commands.delete.bind(commands), (id) => id === rerunId),
				},
			};
			const { id, next, sent } = await shared(store);
			const answer = await next.tom.runCommand(id, { command: "tar -xf a.tar" });
			expect(answer).toMatchObject({ exitCode: 127, state: "exited" });
			if (what === "read") expect(answer.stderr).toContain("couldn't be run again in the microVM");
			expect(answer.stderr).not.toContain("the store went away");
			await vi.waitFor(async () => expect(await memory.commands.get(rerunId)).toBeUndefined());
			expect(sent.size).toBe(0);
			const { items } = await next.tom.listCommands(id);
			expect(items.map(({ id: command, rerunAs }) => [command, rerunAs])).toEqual([[answer.id, undefined]]);
		},
	);

	it.each(["killed", "left as its gateway closes"] as const)(
		"isn't sent where it is %s in the last check before that, and its host can't be told",
		async (how) => {
			const memory = createMemoryStore();
			let rerunId = "";
			let checking = false;
			let checked: () => void = () => undefined;
			const held = new Promise<void>((resolve) => (checked = resolve));
			const { commands } = memory;
			const store: ComputeStore = {
				...memory,
				commands: {
					...commands,
					put: async (record) => {
						await commands.put(record);
						if (record.rerunOf !== undefined) rerunId = record.id;
					},
					get: async (id) => {
						// What it runs again is read just before it is sent: held until the test has done its part.
						if (rerunId !== "" && id !== rerunId && !checking) {
							checking = true;
							const read = await commands.get(id);
							await held;
							return read;
						}
						return commands.get(id);
					},
				},
			};
			const { id, next, sent } = await shared(store, () => {
				throw new KantelError("not_supported", "its host can't stop commands");
			});
			const answer = next.tom.runCommand(id, { command: "tar -xf a.tar" }).catch(() => undefined);
			await vi.waitFor(() => expect(checking).toBe(true));
			let closing: Promise<void> | undefined;
			if (how === "killed") expect((await next.tom.killCommand(id, rerunId)).state).toBe("killed");
			else closing = next.api.close();
			checked();
			await answer;
			await closing;
			expect(sent.size).toBe(0);
			expect((await memory.commands.get(rerunId))?.state).toBe(how === "killed" ? "killed" : undefined);
		},
	);

	it("isn't taken as lost by another gateway while its run again goes on", async () => {
		const { store, id, next, going, both, sent, passes } = await shared();
		const answer = next.tom.runCommand(id, { command: "tar -xf a.tar" });
		await vi.waitFor(() => expect(sent.size).toBe(1));
		const { first, rerun } = await both();
		passes(2 * 60_000);
		expect((await going().tom.getCommand(id, first?.id ?? "")).state).toBe("running");
		sent.get(rerun?.id ?? "")?.({ exitCode: 0, stdout: "done\n", stderr: "", timedOut: false });
		expect(await answer).toMatchObject({ id: rerun?.id, exitCode: 0 });
		expect(await store.commands.get(first?.id ?? "")).toMatchObject({ exitCode: 127, rerunAs: rerun?.id });
	});
});

describe("needsMicrovmOf", () => {
	it("reads an isolate shell's refusal, and only a microVM's programs from command not found", () => {
		const result = (stderr: string, exitCode = 127) => ({ exitCode, stdout: "", stderr, timedOut: false });
		expect(
			needsMicrovmOf(
				result("tar: not available in an isolate, which runs only its shell's own commands. Use a microVM.\n"),
			),
		).toMatchObject({ command: "tar" });
		expect(needsMicrovmOf(result("bash: npm: command not found\n"))).toMatchObject({ command: "npm" });
		expect(needsMicrovmOf(result("bash: gti: command not found\n"))).toBeUndefined();
		expect(needsMicrovmOf(result("bash: npm: command not found\n", 1))).toBeUndefined();
		const said = { command: "pip install", reason: "Packages need a microVM." };
		expect(needsMicrovmOf({ ...result("anything", 1), needsMicrovm: said })).toEqual(said);
	});
});

describe("tarHead", () => {
	it("makes a tar the archive check reads back, long names and links included", () => {
		const long = `${"d".repeat(70)}/${"f".repeat(70)}.txt`;
		const entries: TarEntry[] = [
			{ kind: "directory", name: "src" },
			{ kind: "file", name: "src/a.txt", size: 6 },
			{ kind: "directory", name: "d".repeat(70) },
			{ kind: "file", name: long, mode: 0o755, size: 1000 },
			{ kind: "symlink", name: "link", target: "src/a.txt" },
		];
		const check = new TarCheck({ maxBytes: 1 << 20 });
		for (const entry of entries) {
			const head = tarHead(entry, 0);
			expect(head.length % 512).toBe(0);
			check.push(head);
			if (entry.kind === "file") check.push(new Uint8Array(tarFileBytes(entry.size)));
		}
		check.push(new Uint8Array(TAR_END_BYTES));
		expect(check.end()).toEqual({ files: 2, directories: 2, symlinks: 1, bytes: 1006 });
	});
});

describe("an upgrade's outcome, when its answer is lost", () => {
	it("asks the backend, and publishes the microVM its host made though the answer never came", async () => {
		const { tom, stub, upgrades } = setup({
			// The host did it, then its answer was lost.
			upgrade: async (sandboxId, spec, operationId) => {
				await stub.upgrade(sandboxId, spec, operationId);
				throw upgradeOutcomeUnknown("The host didn't answer within the call's time");
			},
		});
		const sandbox = await isolateWithFiles(tom);
		const upgraded = await tom.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", state: "running" });
		expect(upgrades).toHaveLength(1);
		expect((await tom.runCommand(sandbox.id, { command: "cat /workspace/src/a.txt" })).stdout).toBe("hello\n");
	});

	it("keeps it starting while that can't be told, and the sweep settles it once the host answers", async () => {
		let at = 1_000_000;
		let hostBack = false;
		const { tom, api, stub } = setup({
			now: () => at,
			upgrade: async (sandboxId, spec, operationId) => {
				await stub.upgrade(sandboxId, spec, operationId);
				throw upgradeOutcomeUnknown("The host went away during the upgrade");
			},
			settle: (sandboxId, operationId) =>
				hostBack
					? undefined
					: Promise.reject(new KantelError("unavailable", `The host is away (${sandboxId} ${operationId})`)),
		});
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		const refused = await failure(tom.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(503);
		expect(refused.message).toContain("isn't known");
		// Neither put back (and billed as a running isolate) nor taken for a microVM.
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ state: "starting", type: "isolate" });
		expect(stored?.upgrading?.operationId).toMatch(/^upg_/);
		await api.service.sweep();
		expect((await api.store.sandboxes.get(sandbox.id))?.state).toBe("starting");
		hostBack = true;
		at += UPGRADE_STALE_MS + 1;
		await api.service.sweep();
		const settled = await api.store.sandboxes.get(sandbox.id);
		expect(settled).toMatchObject({ state: "running", type: "microvm" });
		expect(settled?.upgrading).toBeUndefined();
	});

	it("puts back an isolate whose upgrading gateway died, once its backend says the upgrade never finished", async () => {
		let at = 1_000_000;
		const store = createMemoryStore();
		let hang: (error: Error) => void = () => undefined;
		const first = setup({
			now: () => at,
			store,
			// The gateway dies mid-upgrade: its call never ends.
			upgrade: () =>
				new Promise<UpgradedPlacement>((_resolve, reject) => {
					hang = reject;
				}),
		});
		const sandbox = await first.tom.createSandbox({ wait: true, autoStopMinutes: null });
		const before = await store.sandboxes.get(sandbox.id);
		void first.tom.upgradeSandbox(sandbox.id, { wait: false });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await store.sandboxes.get(sandbox.id))?.state).toBe("starting");
		// Another gateway, with no part in it, settles it once it has gone quiet.
		const other = setup({ now: () => at, store, settle: () => Promise.resolve({ state: "failed" as const }) });
		await other.api.service.sweep();
		expect((await store.sandboxes.get(sandbox.id))?.state).toBe("starting");
		at += UPGRADE_STALE_MS + 1;
		await other.api.service.sweep();
		const back = await store.sandboxes.get(sandbox.id);
		expect(back).toMatchObject({ state: "running", type: "isolate", runs: before?.runs });
		expect(back?.upgrading).toBeUndefined();
		hang(new KantelError("unavailable", "the gateway went"));
	});
});

describe("an upgrade settled by the sweep on more than one gateway", () => {
	it("is settled by one of them at a time", async () => {
		let at = 1_000_000;
		const store = createMemoryStore();
		let hang: (error: Error) => void = () => undefined;
		const first = setup({
			now: () => at,
			store,
			upgrade: () =>
				new Promise<UpgradedPlacement>((_resolve, reject) => {
					hang = reject;
				}),
		});
		const sandbox = await first.tom.createSandbox({ wait: true, autoStopMinutes: null });
		void first.tom.upgradeSandbox(sandbox.id, { wait: false });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Two gateways' sweeps find it gone quiet; the first's settling is held.
		let release: (outcome: UpgradeOutcome) => void = () => undefined;
		const asked: string[] = [];
		const a = setup({
			now: () => at,
			store,
			settle: () => {
				asked.push("a");
				return new Promise<UpgradeOutcome>((resolve) => {
					release = resolve;
				});
			},
		});
		const b = setup({
			now: () => at,
			store,
			settle: () => {
				asked.push("b");
				return Promise.resolve({ state: "failed" as const });
			},
		});
		at += UPGRADE_STALE_MS + 1;
		const sweeping = a.api.service.sweep();
		try {
			for (let tries = 0; tries < 100 && asked.length === 0; tries++) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			await b.api.service.sweep();
			expect(asked).toEqual(["a"]);
		} finally {
			release({ state: "failed" });
			await sweeping;
			hang(new KantelError("unavailable", "the gateway went"));
		}
		expect(await store.sandboxes.get(sandbox.id)).toMatchObject({ state: "running", type: "isolate" });
		// One that couldn't be told is let go at once, for the next sweep on any gateway.
		const unknown = setup({
			now: () => at,
			store,
			upgrade: () => Promise.reject(upgradeOutcomeUnknown("no answer")),
			settle: () => Promise.reject(new KantelError("unavailable", "The host is away")),
		});
		const other = await unknown.tom.createSandbox({ wait: true, autoStopMinutes: null });
		await failure(unknown.tom.upgradeSandbox(other.id, {}));
		const quiet = (await store.sandboxes.get(other.id))?.upgrading?.heartbeatAt;
		at += UPGRADE_STALE_MS + 1;
		await unknown.api.service.sweep();
		const left = await store.sandboxes.get(other.id);
		expect(left).toMatchObject({ state: "starting", type: "isolate" });
		expect(left?.upgrading?.heartbeatAt).toBe(quiet);
	});
});

describe("an upgrade's egress and billing", () => {
	it("enforces a grant revoked while it was upgrading before the microVM runs", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const updates: { revision?: number; hosts: string[]; state?: string }[] = [];
		let storeOf: ComputeStore | undefined;
		const { tom, stub, api } = setup({
			upgrade: async (sandboxId, spec, operationId) => {
				await held;
				return stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>;
			},
			updateEgress: async (sandboxId, egress, revision) => {
				const state = (await storeOf?.sandboxes.get(sandboxId))?.state;
				updates.push({
					...(revision === undefined ? {} : { revision }),
					hosts: (egress?.grants ?? []).map((grant) => grant.host),
					...(state === undefined ? {} : { state }),
				});
			},
		});
		storeOf = api.store;
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		const upgrading = tom.upgradeSandbox(sandbox.id, {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Revoked while the microVM is made: sent with the old grant.
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		updates.length = 0;
		release();
		const upgraded = await upgrading;
		expect(upgraded.type).toBe("microvm");
		const stored = await api.store.sandboxes.get(sandbox.id);
		// Sent to the microVM, without the grant, while it was still starting: it never ran with the old one.
		expect(updates.at(0)).toMatchObject({ hosts: [], state: "starting", revision: stored?.egressRevision });
		expect(stored?.egressApplied).toBe(stored?.egressRevision);
	});

	it("says it is the microVM it became when its host is revoked after replacing the isolate, before it is published", async () => {
		let root: KantelClient | undefined;
		const { tom, stub, api, client } = setup({
			// The host replaces the isolate, then is revoked before the control plane publishes the microVM.
			upgrade: async (sandboxId, spec, operationId) => {
				const placed = await (stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				await root?.revokeHost(STUB_HOST_ID);
				return placed;
			},
		});
		root = client("root-token");
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.upgradeSandbox(sandbox.id, {}).catch(() => undefined);
		const after = await tom.getSandbox(sandbox.id);
		expect(after).toMatchObject({ state: "error", reason: HOST_REVOKED_REASON, type: "microvm" });
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored?.upgrading).toBeUndefined();
		expect(stored?.upgradedFrom).toMatchObject({ type: "isolate" });
		expect(stored?.pendingProvision).toBeUndefined();
		const events = (await tom.listEvents({ sandboxId: sandbox.id })).items.map((event) => event.type);
		expect(events).toContain("sandbox.upgraded");
	});

	it("keeps the microVM it became when its egress can't be enforced there and it is stopped instead", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let storeOf: ComputeStore | undefined;
		const { tom, stub, api } = setup({
			upgrade: async (sandboxId, spec, operationId) => {
				await held;
				return stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>;
			},
			// The microVM's host refuses the egress changed while it was made.
			updateEgress: async (sandboxId) => {
				if ((await storeOf?.sandboxes.get(sandboxId))?.state === "starting") {
					throw new KantelError("not_supported", "this host can't enforce egress grants");
				}
			},
		});
		storeOf = api.store;
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		const upgrading = tom.upgradeSandbox(sandbox.id, {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		release();
		await upgrading;
		let stopped = await tom.getSandbox(sandbox.id);
		for (let tries = 0; stopped.state !== "stopped" && tries < 300; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			stopped = await tom.getSandbox(sandbox.id);
		}
		// Stopped, never running with egress its host doesn't enforce, and a microVM: the isolate is gone.
		expect(stopped).toMatchObject({ state: "stopped", type: "microvm" });
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored?.upgrading).toBeUndefined();
		expect(stored?.upgradedFrom).toMatchObject({ type: "isolate" });
		const [snapshot] = (await tom.listSnapshots({ sandboxId: sandbox.id })).items;
		expect(snapshot?.sandboxType).toBe("microvm");
		const events = (await tom.listEvents({ sandboxId: sandbox.id })).items.map((event) => event.type);
		expect(events).toContain("sandbox.upgraded");
		// Started again, it starts as the microVM it is, from its own snapshot.
		const started = await tom.startSandbox(sandbox.id, { wait: true });
		expect(started).toMatchObject({ type: "microvm", state: "running" });
	});

	/** An upgrade held until `release`, then refused; the egress updates its backend takes, with the record's state then. */
	function failingHeld(refuseEgress: boolean | "unavailable" = false, stopAway?: { away: boolean; refused: number }) {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const updates: { revision?: number; hosts: string[]; state?: string }[] = [];
		let storeOf: ComputeStore | undefined;
		const made = setup({
			upgrade: async () => {
				await held;
				throw new KantelError("exhausted", "No host has room for the microVM");
			},
			updateEgress: async (sandboxId, egress, revision) => {
				const state = (await storeOf?.sandboxes.get(sandboxId))?.state;
				updates.push({
					...(revision === undefined ? {} : { revision }),
					hosts: (egress?.grants ?? []).map((grant) => grant.host),
					...(state === undefined ? {} : { state }),
				});
				if (refuseEgress === "unavailable" && state === "starting") {
					throw new KantelError("unavailable", "the isolate's host is away");
				}
				if (refuseEgress === true && state === "starting") {
					throw new KantelError("not_supported", "this host can't enforce egress grants");
				}
			},
			stop: () => {
				if (stopAway?.away === true) {
					stopAway.refused++;
					throw new KantelError("unavailable", "the isolate's host is away");
				}
			},
		});
		storeOf = made.api.store;
		return { ...made, release: () => release(), updates };
	}

	it("gives the isolate a grant revoked while it was upgrading before it runs again, when the upgrade fails", async () => {
		const { tom, api, release, updates } = failingHeld();
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		const before = await api.store.sandboxes.get(sandbox.id);
		const upgrading = failure(tom.upgradeSandbox(sandbox.id, {}));
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Revoked while the microVM is being made: a starting sandbox is left to reconcile as it comes back.
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		updates.length = 0;
		release();
		expect((await upgrading).status).toBe(429);
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ type: "isolate", state: "running", runs: before?.runs, stopsAt: before?.stopsAt });
		expect(stored?.upgrading).toBeUndefined();
		// Sent to the isolate, without the grant, while it was still starting: it never ran again with the old one.
		expect(updates.at(0)).toMatchObject({ hosts: [], state: "starting", revision: stored?.egressRevision });
		expect(stored?.egressApplied).toBe(stored?.egressRevision);
	});

	for (const [how, refuse] of [
		["its host refuses its egress", true],
		["its egress can't be got to its host", "unavailable"],
	] as const) {
		it(`keeps the isolate from use when ${how} and its stop doesn't reach its host, until it is stopped`, async () => {
			const stopAway = { away: true, refused: 0 };
			const { tom, api, release } = failingHeld(refuse, stopAway);
			const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
			await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
			const upgrading = failure(tom.upgradeSandbox(sandbox.id, {}));
			await new Promise((resolve) => setTimeout(resolve, 20));
			await tom.putSandboxGrants(sandbox.id, { grants: [] });
			release();
			await upgrading;
			// The stop didn't reach its host: running again as it was, but owed the stop.
			let stored = await api.store.sandboxes.get(sandbox.id);
			for (let tries = 0; tries < 250 && (stopAway.refused === 0 || stored?.state !== "running"); tries++) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				stored = await api.store.sandboxes.get(sandbox.id);
			}
			expect(stored).toMatchObject({ type: "isolate", state: "running" });
			expect(stored?.stopFor).toBeDefined();
			// Its host back before the sweep: nothing uses it all the same.
			stopAway.away = false;
			expect((await failure(tom.runCommand(sandbox.id, { command: "echo hi" }))).status).toBe(409);
			expect((await failure(tom.readFile(sandbox.id, { path: "a.txt" }))).status).toBe(409);
			// The sweep stops it.
			await api.service.sweep();
			let swept = await api.store.sandboxes.get(sandbox.id);
			for (let tries = 0; tries < 100 && swept?.state !== "stopped"; tries++) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				swept = await api.store.sandboxes.get(sandbox.id);
			}
			expect(swept?.state).toBe("stopped");
		}, 15_000);
	}

	it("gives the isolate a revocation it never took before its upgrade, when the upgrade fails", async () => {
		let away = false;
		const updates: { hosts: string[]; state?: string }[] = [];
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let storeOf: ComputeStore | undefined;
		const { tom, api } = setup({
			upgrade: async () => {
				await held;
				throw new KantelError("exhausted", "No host has room for the microVM");
			},
			updateEgress: async (sandboxId, egress) => {
				const state = (await storeOf?.sandboxes.get(sandboxId))?.state;
				if (away) throw new KantelError("unavailable", "The host is away");
				updates.push({
					hosts: (egress?.grants ?? []).map((grant) => grant.host),
					...(state === undefined ? {} : { state }),
				});
			},
		});
		storeOf = api.store;
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Revoked just before the upgrade, and never taken by the isolate's host: it still has the grant.
		away = true;
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		await new Promise((resolve) => setTimeout(resolve, 20));
		away = false;
		updates.length = 0;
		const upgrading = failure(tom.upgradeSandbox(sandbox.id, {}));
		await new Promise((resolve) => setTimeout(resolve, 20));
		release();
		expect((await upgrading).status).toBe(429);
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ type: "isolate", state: "running" });
		expect(updates.at(0)).toMatchObject({ hosts: [], state: "starting" });
		expect(stored?.egressApplied).toBe(stored?.egressRevision);
	});

	it("leaves a stopped isolate stopped when its upgrade fails, its egress left to its next start", async () => {
		const { tom, api, release, updates } = failingHeld();
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		await tom.stopSandbox(sandbox.id, { wait: true });
		const upgrading = failure(tom.upgradeSandbox(sandbox.id, {}));
		await new Promise((resolve) => setTimeout(resolve, 20));
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		updates.length = 0;
		release();
		expect((await upgrading).status).toBe(429);
		expect(await api.store.sandboxes.get(sandbox.id)).toMatchObject({ type: "isolate", state: "stopped" });
		expect(updates).toEqual([]);
	});

	it("stops the isolate rather than run it with egress its host refuses, when the upgrade fails", async () => {
		const { tom, api, release } = failingHeld(true);
		const sandbox = await tom.createSandbox({ wait: true });
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "allow", host: "example.com" }] });
		const states: string[] = [];
		const update = api.store.sandboxes.update.bind(api.store.sandboxes);
		api.store.sandboxes.update = async (id, change, ...rest) => {
			const written = await update(id, change, ...rest);
			if (written !== undefined) states.push(written.state);
			return written;
		};
		const upgrading = failure(tom.upgradeSandbox(sandbox.id, {}));
		await new Promise((resolve) => setTimeout(resolve, 20));
		await tom.putSandboxGrants(sandbox.id, { grants: [] });
		release();
		await upgrading;
		let stopped = await api.store.sandboxes.get(sandbox.id);
		for (let tries = 0; stopped?.state !== "stopped" && tries < 300; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			stopped = await api.store.sandboxes.get(sandbox.id);
		}
		expect(stopped).toMatchObject({ type: "isolate", state: "stopped" });
		expect(stopped?.upgrading).toBeUndefined();
		// Never running again with the grant it had: straight from starting to its stop.
		expect(states.slice(states.indexOf("starting"))).not.toContain("running");
		expect(stopped?.runs.every((run) => run.to !== undefined)).toBe(true);
	});

	it("prices every run the isolate had as an isolate's, its stops and starts too", async () => {
		let at = 1_000_000;
		const { tom, api } = setup({ now: () => at });
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		const isolateRate = (await tom.getSandbox(sandbox.id)).cost.ratePerHour;
		at += 3_600_000;
		await tom.stopSandbox(sandbox.id, { wait: true });
		at += 3_600_000;
		await tom.startSandbox(sandbox.id, { wait: true });
		at += 3_600_000;
		await tom.stopSandbox(sandbox.id, { wait: true });
		// Upgraded from stopped, so both earlier runs are closed already.
		await tom.upgradeSandbox(sandbox.id, {});
		at += 3_600_000;
		const view = await tom.getSandbox(sandbox.id);
		const microvmRate = view.cost.ratePerHour;
		expect(view.cost.total).toBeCloseTo(2 * isolateRate + microvmRate, 4);
		const runs = (await api.store.sandboxes.get(sandbox.id))?.runs ?? [];
		expect(runs.slice(0, 2).every((run) => run.ratePerHour === isolateRate)).toBe(true);
		expect(runs.at(-1)?.ratePerHour).toBeUndefined();
	});
});

describe("autoUpgrade's limits", () => {
	it("never upgrades on a needsMicrovm read from the command's own output", async () => {
		const { tom, upgrades } = setup({
			// The guest prints the refusal itself, and exits 127: read from its answer, as a host reads one.
			exec: (_id, request) => {
				if (!request.command.startsWith("fake")) return undefined;
				const printed = { exitCode: 127, stdout: "", stderr: NEEDS_TAR.stderr, timedOut: false };
				return { ...printed, needsMicrovm: needsMicrovmOf(printed) };
			},
		});
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		const answer = await tom.runCommand(sandbox.id, { command: "fake-tar" });
		expect(answer.needsMicrovm).toMatchObject({ command: "tar", inferred: true });
		expect(answer.rerunAs).toBeUndefined();
		expect(upgrades).toHaveLength(0);
		expect((await tom.getSandbox(sandbox.id)).type).toBe("isolate");
	});

	it("is set only with sandboxes:write, and then any key that may run commands may cause the upgrade", async () => {
		const { tom, client, upgrades } = setup({
			exec: (_id, request) => (request.command.startsWith("tar ") ? { ...NEEDS_TAR, timedOut: false } : undefined),
		});
		const runner = client((await tom.createApiKey({ name: "runner", scopes: ["sandboxes:read", "exec"] })).secret);
		const sandbox = await tom.createSandbox({ wait: true });
		expect((await failure(runner.updateSandbox(sandbox.id, { autoUpgrade: true }))).status).toBe(403);
		expect((await failure(runner.createSandbox({ autoUpgrade: true }))).status).toBe(403);
		expect((await tom.getSandbox(sandbox.id)).autoUpgrade).toBeUndefined();
		await tom.updateSandbox(sandbox.id, { autoUpgrade: true });
		// The opt-in, made with sandboxes:write, lets an exec-only key's command upgrade it.
		const answer = await runner.runCommand(sandbox.id, { command: "tar -xf a.tar" });
		expect(answer.rerunOf).toBeDefined();
		expect(upgrades).toHaveLength(1);
		expect((await tom.getSandbox(sandbox.id)).type).toBe("microvm");
	});

	it("doesn't let a reader of a detached command record its end before its run again is", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let upgraded = false;
		const results = new Map<string, ExecResult>();
		const { tom, stub } = setup({
			results,
			exec: (_id, request) =>
				request.command.startsWith("tar ")
					? upgraded
						? { exitCode: 0, stdout: "listed\n", stderr: "", timedOut: false }
						: { ...NEEDS_TAR, timedOut: false }
					: undefined,
			upgrade: async (sandboxId, spec, operationId) => {
				await held;
				const placed = await (stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
		});
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		const started = await tom.runCommand(sandbox.id, { command: "tar -tf x.tar", detached: true });
		for (let tries = 0; tries < 100 && !results.has(started.id); tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		// Its end is in, needing a microVM, and its backend says so: a reader asking meanwhile sees it running still.
		expect(results.get(started.id)?.needsMicrovm?.command).toBe("tar");
		for (let look = 0; look < 3; look++) {
			expect((await tom.getCommand(sandbox.id, started.id)).state).toBe("running");
		}
		release();
		let ended = await tom.getCommand(sandbox.id, started.id);
		for (let tries = 0; ended.state === "running" && tries < 200; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			ended = await tom.getCommand(sandbox.id, started.id);
		}
		expect(ended).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" } });
		expect(ended.rerunAs).toBeDefined();
	});
});

describe("an upgraded sandbox's snapshots from before", () => {
	it("are an isolate's still: forked or saved from, they make isolates with its files", async () => {
		const { tom, api } = setup();
		const sandbox = await isolateWithFiles(tom);
		await tom.stopSandbox(sandbox.id, { wait: true });
		const [automatic] = (await tom.listSnapshots({ sandboxId: sandbox.id })).items;
		expect(automatic?.sandboxType).toBe("isolate");
		await tom.startSandbox(sandbox.id, { wait: true });
		await tom.upgradeSandbox(sandbox.id, {});
		expect((await tom.getSandbox(sandbox.id)).type).toBe("microvm");
		const snapshotId = automatic?.id as string;

		const [fork] = (await tom.forkSandbox(sandbox.id, { snapshotId, wait: true })).items;
		expect(fork).toMatchObject({ type: "isolate", state: "running" });
		expect((await tom.runCommand(fork?.id as string, { command: "cat src/a.txt" })).stdout).toBe("hello\n");
		expect((await api.store.sandboxes.get(fork?.id as string))?.image).toBeUndefined();

		const saved = await tom.saveSnapshot({ name: "before-upgrade", sandboxId: sandbox.id, snapshotId });
		expect(saved.sandboxType).toBe("isolate");
		const made = await tom.createSandbox({ from: saved.id, wait: true });
		expect(made.type).toBe("isolate");
		expect((await tom.runCommand(made.id, { command: "cat src/a.txt" })).stdout).toBe("hello\n");

		// Forked live, it is the microVM it is now.
		const [live] = (await tom.forkSandbox(sandbox.id, { wait: true })).items;
		expect(live?.type).toBe("microvm");
	});

	it("keep the isolate's memory: a fork from one asks for what that isolate had", async () => {
		const { tom, api } = setup();
		const sandbox = await isolateWithFiles(tom, { resources: { memoryMb: 384 } });
		await tom.stopSandbox(sandbox.id, { wait: true });
		const [automatic] = (await tom.listSnapshots({ sandboxId: sandbox.id })).items;
		await tom.startSandbox(sandbox.id, { wait: true });
		await tom.upgradeSandbox(sandbox.id, {});
		const [fork] = (await tom.forkSandbox(sandbox.id, { snapshotId: automatic?.id as string, wait: true })).items;
		expect(fork?.type).toBe("isolate");
		const stored = await api.store.sandboxes.get(fork?.id as string);
		expect(stored?.shape).toEqual({ vcpus: 0, memoryMb: 384 });
		expect(stored?.resources?.memoryMb).toBe(384);
	});

	for (const [what, take] of [
		["snapshot", (tom: KantelClient, id: string) => tom.takeSnapshot(id, {})],
		["save", (tom: KantelClient, id: string) => tom.saveSnapshot({ name: "across", sandboxId: id })],
	] as const) {
		it(`are never taken across an upgrade: a ${what} whose sandbox upgrades meanwhile is refused`, async () => {
			let release: () => void = () => undefined;
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let holding = false;
			const { tom, api } = setup({ takeSnapshot: async () => (holding ? held : undefined) });
			const sandbox = await isolateWithFiles(tom);
			holding = true;
			// Read as an isolate, its bytes taken only once it has become a microVM.
			const taking = failure(take(tom, sandbox.id));
			await new Promise((resolve) => setTimeout(resolve, 20));
			holding = false;
			await tom.upgradeSandbox(sandbox.id, {});
			release();
			expect((await taking).status).toBe(409);
			const stored = await api.store.sandboxes.get(sandbox.id);
			expect(stored?.type).toBe("microvm");
			expect(stored?.latestSnapshotId).toBeUndefined();
			// No snapshot says it is an isolate's that isn't.
			expect((await tom.listSnapshots({ sandboxId: sandbox.id })).items).toEqual([]);
		});
	}

	it("never label a microVM's stop snapshot an isolate's when the stop read it before its upgrade ended", async () => {
		const store = createMemoryStore();
		// The stop reads the sandbox as the isolate it was, until it moves it to stopping.
		let stale: StoredSandbox | undefined;
		const sandboxes = Object.create(store.sandboxes) as typeof store.sandboxes;
		sandboxes.get = async (id) => (stale !== undefined && id === stale.id ? stale : store.sandboxes.get(id));
		sandboxes.update = (id, change, ...rest) => {
			stale = undefined;
			return store.sandboxes.update(id, change, ...rest);
		};
		const { tom } = setup({ store: { ...store, sandboxes } });
		const sandbox = await isolateWithFiles(tom);
		const isolate = await store.sandboxes.get(sandbox.id);
		await tom.upgradeSandbox(sandbox.id, {});
		stale = isolate;
		await tom.stopSandbox(sandbox.id, { wait: true });
		const [snapshot] = (await tom.listSnapshots({ sandboxId: sandbox.id })).items;
		expect(snapshot?.sandboxType).toBe("microvm");
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({ type: "microvm", latestSnapshotId: snapshot?.id });
	});

	it("are never what the microVM resumes from once its own newest is deleted", async () => {
		const { tom, api } = setup();
		const sandbox = await isolateWithFiles(tom);
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.startSandbox(sandbox.id, { wait: true });
		await tom.upgradeSandbox(sandbox.id, {});
		const taken = await tom.takeSnapshot(sandbox.id, {});
		expect(taken.sandboxType).toBe("microvm");
		expect((await api.store.sandboxes.get(sandbox.id))?.latestSnapshotId).toBe(taken.id);
		await tom.deleteSnapshot(taken.id);
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored?.latestSnapshotId).toBeUndefined();
		expect(stored?.latestSnapshotAt).toBeUndefined();
	});
});

/** A microVM's saved snapshot, `name`, holding a project's checkout outside /home/user/workspace and a file in it. */
async function projectSnapshot(tom: KantelClient, name = "project") {
	const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
	const made = await tom.runCommand(vm.id, {
		command:
			"mkdir -p /home/user/repo /home/user/workspace/src && echo cloned > /home/user/repo/README && echo theirs > /home/user/workspace/src/a.txt && echo kept > /home/user/workspace/only-theirs",
	});
	expect(made.exitCode).toBe(0);
	return tom.saveSnapshot({ name, sandboxId: vm.id });
}

describe("upgrading an isolate into a snapshot", () => {
	it("starts the microVM from the snapshot, the isolate's files laid over its own", async () => {
		const { tom, upgrades } = setup();
		const saved = await projectSnapshot(tom);
		const sandbox = await isolateWithFiles(tom);
		const upgraded = await tom.upgradeSandbox(sandbox.id, { from: "project" });
		expect(upgraded).toMatchObject({
			id: sandbox.id,
			name: "tickets",
			labels: { ticket: "PROJ-12" },
			type: "microvm",
			state: "running",
			// The snapshot's machine, as a create from it gets.
			size: "large",
			upgradedFrom: { type: "isolate", snapshotId: saved.id },
		});
		expect(upgrades[0]?.spec).toMatchObject({ intoSnapshot: expect.any(String), env: { REGION: "eu" } });
		expect(upgrades[0]?.spec.fromSnapshot).toBeUndefined();
		const run = await tom.runCommand(sandbox.id, {
			command:
				"cat /home/user/repo/README /workspace/src/a.txt /workspace/only-theirs; readlink /workspace; /workspace/run.sh",
		});
		// The snapshot's files outside it untouched, the isolate's winning a clash, nothing of the snapshot's deleted.
		expect(run.stdout).toBe("cloned\nhello\nkept\n/home/user/workspace\nrun\n");
		// Counted among the snapshot's uses, as a create from it is.
		expect((await tom.getSnapshot(saved.id)).uses).toBe(1);
	});

	it("lays the isolate's links and directories over the snapshot's files, and merges directories, as a host does", async () => {
		const { tom } = setup();
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		const made = await tom.runCommand(vm.id, {
			command:
				"mkdir -p /home/user/workspace/src && echo kept > /home/user/workspace/src/only-theirs && echo theirs > /home/user/workspace/link && echo theirs > /home/user/workspace/build",
		});
		expect(made.exitCode).toBe(0);
		const saved = await tom.saveSnapshot({ name: "files", sandboxId: vm.id });
		const sandbox = await isolateWithFiles(tom);
		const built = await tom.runCommand(sandbox.id, { command: "mkdir build && echo built > build/out.js" });
		expect(built.exitCode).toBe(0);
		await tom.upgradeSandbox(sandbox.id, { from: saved.id });
		const run = await tom.runCommand(sandbox.id, {
			command:
				"readlink /home/user/workspace/link; cat /workspace/src/a.txt /workspace/src/only-theirs /workspace/build/out.js",
		});
		expect(run.stdout).toBe("src/a.txt\nhello\nkept\nbuilt\n");
	});

	for (const [what, at] of [
		["link", "link"],
		["file", "run.sh"],
	] as const) {
		it(`fails, the isolate and the snapshot's directory as they were, when the isolate's ${what} meets a directory`, async () => {
			const { tom, api } = setup();
			const vm = await tom.createSandbox({ type: "microvm", wait: true });
			const made = await tom.runCommand(vm.id, {
				command: `mkdir -p /home/user/workspace/${at} && echo kept > /home/user/workspace/${at}/kept.txt`,
			});
			expect(made.exitCode).toBe(0);
			const saved = await tom.saveSnapshot({ name: "a-directory", sandboxId: vm.id });
			const sandbox = await isolateWithFiles(tom);
			const refused = await failure(tom.upgradeSandbox(sandbox.id, { from: saved.id }));
			expect(refused.status).toBe(400);
			expect(refused.message).toContain(`can't be laid over the directory /home/user/workspace/${at}`);
			const stored = await api.store.sandboxes.get(sandbox.id);
			expect(stored).toMatchObject({ type: "isolate", state: "running" });
			expect(stored?.upgrading).toBeUndefined();
			const isolate = await tom.runCommand(sandbox.id, { command: "readlink link; cat src/a.txt; ./run.sh" });
			expect(isolate.stdout).toBe("src/a.txt\nhello\nrun\n");
			expect((await tom.getSnapshot(saved.id)).uses).toBe(0);
			const fromIt = await tom.createSandbox({ from: saved.id, wait: true });
			const kept = await tom.runCommand(fromIt.id, { command: `cat /home/user/workspace/${at}/kept.txt` });
			expect(kept.stdout).toBe("kept\n");
		});
	}

	// Only at the workspace: the stub's machines always have a real /home/user (`restore`), so a link above it is the
	// hosts' tests'.
	it("fails, the isolate and what the link points at as they were, when the snapshot has a link at /home/user/workspace", async () => {
		const outside = "/opt/project";
		const { tom, api } = setup();
		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		const made = await tom.runCommand(vm.id, {
			command: `mkdir -p ${outside} && (rmdir /home/user/workspace 2>/dev/null; ln -s ${outside} /home/user/workspace) && echo theirs > ${outside}/kept.txt`,
		});
		expect(made.exitCode).toBe(0);
		const saved = await tom.saveSnapshot({ name: "linked", sandboxId: vm.id });
		const sandbox = await isolateWithFiles(tom);
		const refused = await failure(tom.upgradeSandbox(sandbox.id, { from: saved.id }));
		expect(refused.status).toBe(400);
		expect(refused.message).toContain("/home/user/workspace is a symbolic link; nothing is extracted through one");
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ type: "isolate", state: "running" });
		expect(stored?.upgrading).toBeUndefined();
		const isolate = await tom.runCommand(sandbox.id, { command: "cat src/a.txt; ./run.sh" });
		expect(isolate.stdout).toBe("hello\nrun\n");
		expect((await tom.getSnapshot(saved.id)).uses).toBe(0);
		const fromIt = await tom.createSandbox({ from: saved.id, wait: true });
		const kept = await tom.runCommand(fromIt.id, { command: `ls -A ${outside}; cat ${outside}/kept.txt` });
		expect(kept.stdout).toBe("kept.txt\ntheirs\n");
	});

	it("refuses a snapshot saved with an older guest agent before anything is written, the isolate as it was", async () => {
		const older = new Set<string>();
		const { tom, api } = setup({ stub: createStubBackend({ olderGuestSnapshots: older }) });
		const saved = await projectSnapshot(tom);
		const ref = (await api.store.snapshots.get(saved.id))?.ref;
		if (ref === undefined) throw new Error("no ref");
		older.add(ref);
		const sandbox = await isolateWithFiles(tom);
		const refused = await failure(tom.upgradeSandbox(sandbox.id, { from: saved.id }));
		expect(refused.status).toBe(501);
		expect(refused.code).toBe("not_supported");
		expect(refused.message).toContain(
			"the snapshot was saved with an older Kantel guest agent, which can't lay an isolate's files into it safely: save it again from a sandbox started afresh on a current host to upgrade into it",
		);
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ type: "isolate", state: "running" });
		expect(stored?.upgrading).toBeUndefined();
		const isolate = await tom.runCommand(sandbox.id, { command: "cat src/a.txt; ./run.sh" });
		expect(isolate.stdout).toBe("hello\nrun\n");
		expect((await tom.getSnapshot(saved.id)).uses).toBe(0);
		// Saved again from a sandbox on a current agent, it upgrades.
		older.clear();
		expect((await tom.upgradeSandbox(sandbox.id, { from: saved.id })).type).toBe("microvm");
	});

	it("takes the snapshot by its ID, and gives a saved name's newest", async () => {
		const { tom } = setup();
		const first = await projectSnapshot(tom);
		const byId = await tom.createSandbox({ wait: true });
		expect((await tom.upgradeSandbox(byId.id, { from: first.id })).upgradedFrom?.snapshotId).toBe(first.id);

		const vm = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.runCommand(vm.id, { command: "mkdir -p /home/user/repo && echo newer > /home/user/repo/README" });
		const second = await tom.saveSnapshot({ name: "project", sandboxId: vm.id, replace: true });
		const byName = await tom.createSandbox({ wait: true });
		const upgraded = await tom.upgradeSandbox(byName.id, { from: "project" });
		expect(upgraded.upgradedFrom?.snapshotId).toBe(second.id);
		expect((await tom.runCommand(byName.id, { command: "cat /home/user/repo/README" })).stdout).toBe("newer\n");
	});

	it("refuses as a create from it does, leaving the isolate as it was", async () => {
		const { tom, client, upgrades } = setup();
		const sandbox = await isolateWithFiles(tom);
		const check = async (body: Parameters<KantelClient["upgradeSandbox"]>[1], status: number, text: string) => {
			const refused = await failure(tom.upgradeSandbox(sandbox.id, body));
			expect(refused.status).toBe(status);
			expect(refused.message).toContain(text);
			expect(await tom.getSandbox(sandbox.id)).toMatchObject({ type: "isolate", state: "running" });
		};
		await check({ from: "nothing-by-this-name" }, 404, "snapshot named nothing-by-this-name");

		// An isolate's snapshot.
		const other = await isolateWithFiles(tom);
		const isolateSaved = await tom.saveSnapshot({ name: "isolate-files", sandboxId: other.id });
		await check({ from: isolateSaved.id }, 400, "is of an isolate");

		// One that keeps its disk, and one that holds memory, as a create from them.
		const saved = await projectSnapshot(tom);
		await check({ from: saved.id, resources: { diskGb: 40 } }, 400, "leave out diskGb");
		const vm = await tom.createSandbox({ type: "microvm", size: "large", wait: true });
		await tom.stopSandbox(vm.id, { keepMemory: true, wait: true });
		const [paused] = (await tom.listSnapshots({ sandboxId: vm.id })).items;
		await check({ from: paused?.id as string, size: "small" }, 400, "holds its sandbox's memory");
		const least = await tom.saveSnapshot({ name: "big-checks", sandboxId: vm.id, minMemoryMb: 16_384 });
		await check({ from: least.id }, 400, "needs at least 16 GB of memory");

		// Another account's: not one it may use.
		const ann = client("root-token");
		const theirs = await ann.createSandbox({ type: "microvm", wait: true });
		const theirSaved = await ann.saveSnapshot({ name: "theirs", sandboxId: theirs.id });
		await check({ from: theirSaved.id }, 404, "snapshot");
		expect(upgrades).toHaveLength(0);
		expect((await tom.runCommand(sandbox.id, { command: "cat src/a.txt" })).stdout).toBe("hello\n");
	});

	it("puts the isolate back, its snapshot no longer used, when the microVM can't be made from it", async () => {
		const { tom, api } = setup({
			upgrade: () => Promise.reject(new KantelError("unavailable", "The snapshot's host is away")),
		});
		const saved = await projectSnapshot(tom);
		const sandbox = await isolateWithFiles(tom);
		const refused = await failure(tom.upgradeSandbox(sandbox.id, { from: saved.id }));
		expect(refused.message).toContain("The snapshot's host is away");
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ type: "isolate", state: "running" });
		expect(stored?.upgrading).toBeUndefined();
		expect(stored?.upgradedFrom).toBeUndefined();
		expect((await tom.getSnapshot(saved.id)).uses).toBe(0);
	});

	it("no longer depends on the snapshot once it fails, its host revoked meanwhile", async () => {
		let root: KantelClient | undefined;
		const { tom, api, client } = setup({
			upgrade: async () => {
				await root?.revokeHost(STUB_HOST_ID);
				throw new KantelError("unavailable", "The snapshot's host is away");
			},
		});
		root = client("root-token");
		const saved = await projectSnapshot(tom);
		const sandbox = await isolateWithFiles(tom);
		await failure(tom.upgradeSandbox(sandbox.id, { from: saved.id }));
		const stored = await api.store.sandboxes.get(sandbox.id);
		expect(stored).toMatchObject({ type: "isolate", state: "error", reason: HOST_REVOKED_REASON });
		expect(stored?.upgrading).toBeUndefined();
		expect([...(await api.store.snapshotDependents([saved]))]).toEqual([]);
	});

	it("depends on the snapshot while it is under way, and refuses one deleted before it began", async () => {
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let snapshotDeleted = false;
		const { tom, api, stub } = setup({
			upgrade: async (sandboxId, spec, operationId) => {
				await held;
				return stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>;
			},
		});
		const saved = await projectSnapshot(tom);
		const sandbox = await isolateWithFiles(tom);
		const upgrading = tom.upgradeSandbox(sandbox.id, { from: saved.id });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await api.store.sandboxes.get(sandbox.id))?.upgrading?.snapshotId).toBe(saved.id);
		release();
		expect((await upgrading).upgradedFrom?.snapshotId).toBe(saved.id);
		expect((await api.store.sandboxes.get(sandbox.id))?.upgrading).toBeUndefined();

		// Deleted between its check and the record that depends on it: refused, the isolate as it was.
		const other = await isolateWithFiles(tom);
		const store = api.store;
		const gone = await projectSnapshot(tom, "gone");
		const get = store.snapshots.get.bind(store.snapshots);
		let reads = 0;
		store.snapshots.get = async (id) => {
			if (id === gone.id && !snapshotDeleted && ++reads === 2) {
				snapshotDeleted = true;
				await tom.deleteSnapshot(gone.id);
			}
			return get(id);
		};
		const refused = await failure(tom.upgradeSandbox(other.id, { from: gone.id }));
		store.snapshots.get = get;
		expect(refused.status).toBe(409);
		expect(refused.message).toContain("deleted while it was being used");
		expect(await tom.getSandbox(other.id)).toMatchObject({ type: "isolate", state: "running" });
	});
});

describe("autoUpgrade into a named snapshot", () => {
	const needsTar = (upgraded: () => boolean) => (_id: string, request: ExecRequest) => {
		if (!request.command.startsWith("tar ")) return undefined;
		if (upgraded()) return undefined;
		return { ...NEEDS_TAR, timedOut: false };
	};

	it("upgrades into what autoUpgradeFrom names and runs the command again there", async () => {
		let upgraded = false;
		const { tom, upgrades, stub } = setup({
			exec: needsTar(() => upgraded),
			upgrade: async (sandboxId, spec, operationId) => {
				const placed = await (stub.upgrade(sandboxId, spec, operationId) as Promise<UpgradedPlacement>);
				upgraded = true;
				return placed;
			},
		});
		const saved = await projectSnapshot(tom);
		const sandbox = await tom.createSandbox({ autoUpgrade: true, autoUpgradeFrom: "project", wait: true });
		expect(sandbox).toMatchObject({ autoUpgrade: true, autoUpgradeFrom: "project" });
		const answer = await tom.runCommand(sandbox.id, { command: "tar --version; cat /home/user/repo/README" });
		expect(answer.rerunOf).toBeDefined();
		expect(answer.stdout).toContain("cloned\n");
		expect(upgrades).toHaveLength(1);
		expect(upgrades[0]?.spec.intoSnapshot).toBeDefined();
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({
			type: "microvm",
			upgradedFrom: { snapshotId: saved.id },
			autoUpgradeFrom: "project",
		});
	});

	it("is checked when set, set or cleared later by PATCH, and read again at the upgrade", async () => {
		const { tom } = setup({ exec: needsTar(() => false) });
		expect((await failure(tom.createSandbox({ autoUpgradeFrom: "missing" }))).status).toBe(404);
		expect((await failure(tom.createSandbox({ type: "microvm", autoUpgradeFrom: "missing" }))).status).toBe(400);
		const other = await isolateWithFiles(tom);
		await tom.saveSnapshot({ name: "isolate-files", sandboxId: other.id });
		expect((await failure(tom.createSandbox({ autoUpgradeFrom: "isolate-files" }))).message).toContain(
			"is of an isolate",
		);

		await projectSnapshot(tom);
		const sandbox = await tom.createSandbox({ autoUpgrade: true, wait: true });
		expect(sandbox.autoUpgradeFrom).toBeUndefined();
		expect((await failure(tom.updateSandbox(sandbox.id, { autoUpgradeFrom: "missing" }))).status).toBe(404);
		expect((await tom.updateSandbox(sandbox.id, { autoUpgradeFrom: "project" })).autoUpgradeFrom).toBe("project");
		// Labels changed alone leave it.
		expect((await tom.updateSandbox(sandbox.id, { labels: { a: "b" } })).autoUpgradeFrom).toBe("project");
		expect((await tom.updateSandbox(sandbox.id, { autoUpgradeFrom: null })).autoUpgradeFrom).toBeUndefined();

		// Gone by the upgrade: the command's answer stands, saying why.
		await tom.updateSandbox(sandbox.id, { autoUpgradeFrom: "project" });
		const saved = (await tom.listSnapshots({ kind: "saved" })).items.find((each) => each.name === "project");
		await tom.deleteSnapshot(saved?.id as string);
		const answer = await tom.runCommand(sandbox.id, { command: "tar -xf a.tar" });
		expect(answer).toMatchObject({ exitCode: 127, needsMicrovm: { command: "tar" } });
		expect(answer.rerunAs).toBeUndefined();
		expect(answer.stderr).toContain("couldn't be upgraded to a microVM: No such snapshot named project");
		expect((await tom.getSandbox(sandbox.id)).type).toBe("isolate");
	});
});
