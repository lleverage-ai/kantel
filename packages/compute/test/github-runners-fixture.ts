import { KantelError } from "@kantel/contracts";
import type { KeyPrincipal } from "../src/auth.ts";
import type { FailedDelivery, QueuedJob } from "../src/runners/github-app.ts";
import {
	createGithubRunners,
	type HostRoom,
	type RunnerPool,
	type RunnerSandboxes,
	type StoredGithubRunners,
} from "../src/runners/github-runners.ts";
import { createEphemeralSealer } from "../src/secrets.ts";
import { createMemoryStore } from "../src/store.ts";
import { openAccounts } from "./accounts-fixture.ts";

/** A GitHub App's private key, as GitHub gives it (PEM). */
export async function testPem(): Promise<string> {
	const pair = await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	);
	const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
	return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----\n`;
}

export const POOL: RunnerPool = { label: "kantel-8vcpu", template: "ci", resources: { vcpus: 8, memoryMb: 16_384 } };
export const PRINCIPAL: KeyPrincipal = {
	kind: "key",
	keyId: "key_runners",
	keyName: "GitHub runners: ci",
	accountId: "acc_org",
	scopes: ["sandboxes:read", "sandboxes:write", "sandboxes:delete", "exec"],
	limits: {},
	userId: "usr_admin",
	superAdmin: false,
	createdAt: 0,
};

/**
 * A host fleet's worth of sandboxes in memory: `room` runners fit, and each boots on the next `boot()`. `fail` makes
 * the named call reject, as a host or the store failing would.
 */
export function fakeSandboxes(room: { value: number }) {
	const sandboxes = new Map<string, { state: string; placementReason?: string; createdAt: number; labels: object }>();
	const runs: { sandboxId: string; command: string; env: { readonly [name: string]: string } }[] = [];
	const fail = new Set<"get" | "delete" | "run">();
	const deletedBy: string[] = [];
	/** Runner commands that have ended. */
	const ended = new Set<string>();
	const execs: { sandboxId: string; command: string }[] = [];
	const commits: { sandboxId: string; disk: string }[] = [];
	/** What an exec answers, when set: a `beforeCommit` that takes as long as a test wants. */
	const hooks: {
		onExec?: () => Promise<number>;
		/** Why a create is refused as it is asked for, when it is. */
		refuse?: (template: string) => Error | undefined;
		/** Runs once a create has answered: placement, which goes on after it. */
		onCreated?: (sandboxId: string, template: string) => void;
	} = {};
	/** The template of every sandbox made, in order. */
	const created: string[] = [];
	let next = 0;
	const failing = (call: "get" | "delete" | "run") => {
		if (fail.has(call)) throw new KantelError("unavailable", `${call} failed`);
	};
	const api: RunnerSandboxes = {
		async create(_principal, body) {
			const refusal = hooks.refuse?.(body.template ?? "");
			if (refusal !== undefined) throw refusal;
			if (room.value <= 0) {
				throw new KantelError("exhausted", "No host can take a microVM (full)", { reason: "insufficient_capacity" });
			}
			room.value--;
			const id = `sbx_${++next}`;
			sandboxes.set(id, { state: "starting", createdAt: 0, labels: body.labels ?? {} });
			created.push(body.template ?? "");
			hooks.onCreated?.(id, body.template ?? "");
			return { id, state: "starting" };
		},
		async get(_principal, sandboxId) {
			failing("get");
			return sandboxes.get(sandboxId);
		},
		async delete(principal, sandboxId) {
			failing("delete");
			deletedBy.push(principal.keyId);
			if (sandboxes.delete(sandboxId)) room.value++;
		},
		async exec(_principal, sandboxId, command) {
			execs.push({ sandboxId, command });
			return (await hooks.onExec?.()) ?? 0;
		},
		async commit(_principal, sandboxId, disk) {
			commits.push({ sandboxId, disk });
		},
		async run(_principal, sandboxId, command, env) {
			failing("run");
			runs.push({ sandboxId, command, env });
			return `cmd_${runs.length}`;
		},
		async commandRunning(_principal, _sandboxId, commandId) {
			return !ended.has(commandId);
		},
		async listMadeBy(_accountId, _keyId, labels) {
			return [...sandboxes]
				.filter(([, sandbox]) =>
					Object.entries(labels).every(([key, value]) => (sandbox.labels as Record<string, string>)[key] === value),
				)
				.map(([id, sandbox]) => ({ id, createdAt: sandbox.createdAt }));
		},
	};
	return {
		api,
		runs,
		sandboxes,
		fail,
		deletedBy,
		ended,
		execs,
		commits,
		hooks,
		created,
		/** Every starting sandbox is running now. */
		boot() {
			for (const sandbox of sandboxes.values()) if (sandbox.state === "starting") sandbox.state = "running";
		},
	};
}

/** GitHub's runners as the App sees them: `failRemove` makes removals fail, as an outage would. */
export function fakeGithub() {
	const registered: { name: string; labels: readonly string[]; scope: unknown }[] = [];
	const removed: number[] = [];
	const removedFrom: unknown[] = [];
	const state: {
		failRemove: boolean;
		onRegister?: (name: string) => Promise<void>;
		/** A webhook that lands while GitHub is asked to remove a runner. */
		onRemove?: () => Promise<void>;
	} = { failRemove: false };
	const runs = new Map<number, { event: string; headBranch?: string; headRepository?: string }>();
	/** What GitHub says of a job when it is asked (polling); absent, it is in progress. */
	const jobs = new Map<
		number,
		{ status: string; conclusion?: string; runId?: number; runnerId?: number; runnerName?: string }
	>();
	/** The installation's repositories, and the jobs GitHub has queued in each, as reconciling reads them. */
	const repositories = ["octo-org/app"];
	const queued = new Map<string, QueuedJob[]>();
	/** Each repository whose queued jobs were read, in order. */
	const listed: string[] = [];
	/** The App's failed deliveries, and those it was asked to send again. */
	const deliveries: FailedDelivery[] = [];
	const redelivered: number[] = [];
	/** The App's installations, by owner. */
	const installations = new Map<string, number>();
	/** Deliveries whose redelivery GitHub refuses; and what a lookup of an installation waits for first. */
	const failRedelivery = new Set<number>();
	const lookups: { wait?: Promise<void> } = {};
	return {
		registered,
		removed,
		removedFrom,
		state,
		runs,
		jobs,
		repositories,
		queued,
		listed,
		deliveries,
		redelivered,
		installations,
		failRedelivery,
		lookups,
		app: () => ({
			async registration() {
				return { url: "https://github.com/apps/ci", permissions: {}, events: [] };
			},
			async lastDelivery() {
				return undefined;
			},
			async runnerGroups() {
				return [];
			},
			async findInstallation(owner: string) {
				await lookups.wait;
				return installations.get(owner);
			},
			async listRepositories(_installation: number) {
				return [...repositories];
			},
			async queuedJobs(_installation: number, repository: string) {
				listed.push(repository);
				return queued.get(repository) ?? [];
			},
			async failedDeliveries(since: number) {
				return deliveries.filter((delivery) => delivery.deliveredAt >= since);
			},
			async redeliver(deliveryId: number) {
				if (failRedelivery.has(deliveryId)) throw new KantelError("unavailable", "GitHub answered 502");
				redelivered.push(deliveryId);
			},
			async generateJitConfig(
				_installation: number,
				scope: unknown,
				runner: { name: string; labels: readonly string[] },
			) {
				await state.onRegister?.(runner.name);
				registered.push({ ...runner, scope });
				return { runnerId: registered.length, encodedJitConfig: `jit-for-${runner.name}` };
			},
			async findRunner(_installation: number, _scope: unknown, name: string) {
				const index = registered.findIndex((runner) => runner.name === name);
				return index < 0 || removed.includes(index + 1) ? undefined : index + 1;
			},
			async removeRunner(_installation: number, scope: unknown, runnerId: number) {
				await state.onRemove?.();
				if (state.failRemove) throw new KantelError("unavailable", "GitHub answered 503");
				removed.push(runnerId);
				removedFrom.push(scope);
			},
			async getRun(_installation: number, _repository: string, runId: number) {
				return runs.get(runId);
			},
			async getJob(_installation: number, _repository: string, jobId: number) {
				return jobs.get(jobId) ?? { status: "in_progress" };
			},
		}),
	};
}

export async function setUp(
	options: {
		room?: number;
		repositories?: string[];
		scope?: "organization" | "repository";
		pool?: Partial<RunnerPool>;
		/** Every pool, in place of `POOL` with `pool`'s changes. */
		pools?: RunnerPool[];
		owner?: string;
	} = {},
) {
	const store = await openAccounts(createMemoryStore(), "acc_org");
	const sealer = createEphemeralSealer();
	const clock = { now: 1_000_000 };
	const room = { value: options.room ?? 10 };
	const sandboxes = fakeSandboxes(room);
	const github = fakeGithub();
	const key = { revoked: false };
	/** Runs after each listing of runners, before the pass acts on it: a webhook landing at that moment. */
	const afterListing: { hook?: () => Promise<void> } = {};
	const machines = store.githubRunnerMachines;
	const watched = {
		...store,
		githubRunnerMachines: {
			...machines,
			get: (id: string) => machines.get(id),
			async list(where?: Parameters<typeof machines.list>[0]) {
				const listed = await machines.list(where);
				await afterListing.hook?.();
				return listed;
			},
		},
	};
	/** Work a broker left running after its answer (a webhook's pass), until `settled` waits for it. */
	const pending = new Set<Promise<unknown>>();
	const settled = async () => {
		while (pending.size > 0) {
			const waiting = [...pending];
			pending.clear();
			await Promise.allSettled(waiting);
		}
	};
	const wakes: number[] = [];
	/** The JSON lines the brokers logged. */
	const lines: object[] = [];
	/** What the brokers are told of a host whose sandbox went, or that came back. */
	const hosts = new Map<string, HostRoom>([["host_one", { labels: {}, counted: true }]]);
	const broker = (gatewayId: string) =>
		createGithubRunners({
			store: watched,
			now: () => clock.now,
			sealer: () => sealer,
			sandboxes: sandboxes.api,
			principalOf: async (keyId) => (keyId === PRINCIPAL.keyId && !key.revoked ? PRINCIPAL : undefined),
			cleanupPrincipalOf: async (keyId) => (keyId === PRINCIPAL.keyId ? PRINCIPAL : undefined),
			github: () => github.app(),
			gatewayId,
			roomAt: async (sign) => hosts.get(sign.hostId),
			wakeAt: (at) => {
				wakes.push(at);
			},
			background: (work) => {
				pending.add(work);
			},
			logLine: (line) => {
				lines.push(JSON.parse(line));
			},
		});
	const runners = broker("gw_one");
	const sealed = await runners.seal("ghr_one", "unused in these tests: the App is a stand-in");
	const record: StoredGithubRunners = {
		id: "ghr_one",
		accountId: "acc_org",
		name: "ci",
		appId: 1,
		owner: options.owner ?? "octo-org",
		scope: options.scope ?? "organization",
		...(options.scope === "repository" ? {} : { runnerGroupId: 7 }),
		...(options.repositories === undefined ? {} : { repositories: options.repositories }),
		pools: options.pools ?? [{ ...POOL, ...options.pool }],
		enabled: true,
		keyId: PRINCIPAL.keyId,
		privateKey: sealed.privateKey,
		webhookSecret: sealed.webhookSecret,
		createdAt: clock.now,
		updatedAt: clock.now,
	};
	await store.githubRunners.put(record);
	/** A delivery as GitHub sends it, signed with `secret`. */
	const signed = async (event: string, payload: object, secret = sealed.secret) => {
		const body = JSON.stringify(payload);
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
		const signature = `sha256=${[...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
		return new Request("https://kantel.example/v1/github-runners/ghr_one/webhook", {
			method: "POST",
			headers: { "x-github-event": event, "x-hub-signature-256": signature },
			body,
		});
	};
	/** Delivers a signed request, then waits for the pass it started: as a test reads it, the delivery's work is done. */
	const deliver = async (event: string, payload: object, secret = sealed.secret) => {
		const response = await runners.receive("ghr_one", await signed(event, payload, secret));
		await settled();
		return response;
	};
	const jobPayload = (action: string, id: number, extra: object = {}, repository = "octo-org/app") => ({
		action,
		installation: { id: 42 },
		repository: { full_name: repository },
		workflow_job: { id, run_id: 900, name: `job ${id}`, labels: ["kantel-8vcpu"], ...extra },
	});
	const job = (action: string, id: number, extra: object = {}, repository = "octo-org/app") =>
		deliver("workflow_job", jobPayload(action, id, extra, repository));
	const status = async () => {
		const record = await store.githubRunners.get("ghr_one");
		if (record === undefined) throw new Error("gone");
		return (await runners.view(record, "https://kantel.example/hook", true)).status?.[0];
	};
	return {
		store,
		clock,
		room,
		sandboxes,
		github,
		runners,
		broker,
		key,
		deliver,
		job,
		status,
		afterListing,
		signed,
		jobPayload,
		settled,
		wakes,
		lines,
		hosts,
	};
}
