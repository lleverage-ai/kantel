// Sample GitHub runners for the Runners page's stories and the console's recorded mode.

import { HOUR, MINUTE } from "../../primitives/format.ts";
import type { Pool, SandboxShapes } from "../compute-model.ts";
import type {
	RunnerJob,
	RunnerKind,
	RunnersCheck,
	RunnersConnection,
	RunnersSource,
	RunnerTemplate,
} from "./runners.ts";

export type RunnerScenario = "working" | "not-installed" | "no-kinds" | "broken" | "long-names";

const SECRET_PROBLEM = "Kantel refused GitHub's last webhook: the App's webhook secret isn't the one Kantel has.";
const SAMPLE_SECRET = "sample-webhook-secret-not-a-real-one";

const CHECKS: { readonly [scenario in RunnerScenario]: RunnersCheck } = {
	working: { problems: [], runnerGroups: groups() },
	"no-kinds": { problems: [], runnerGroups: groups() },
	"long-names": { problems: [], runnerGroups: groups() },
	"not-installed": {
		problems: [],
		installUrl: "https://github.com/apps/kantel-runners-octo-org/installations/new",
	},
	broken: {
		problems: [SECRET_PROBLEM],
		secretProblem: SECRET_PROBLEM,
		runnerGroups: groups(),
	},
};

function groups() {
	return [
		{ id: 1, name: "Default", publicRepositories: false },
		{ id: 4, name: "Release builds", publicRepositories: false },
		{ id: 7, name: "Open source", publicRepositories: true },
	];
}

function sampleKinds(scenario: RunnerScenario, now: number): RunnerKind[] {
	if (scenario === "no-kinds" || scenario === "not-installed") return [];
	const base = { template: "github-runner", diskGb: 100, poolId: "pool_ci", starting: 0, idle: 0, queued: 0, busy: 0 };
	const eight: RunnerKind = {
		...base,
		label: "kantel-8vcpu",
		vcpus: 8,
		memoryMb: 24_576,
		maxRunners: 10,
		queued: 2,
		busy: 1,
		waitingSince: now - 14 * MINUTE,
		waitingFor: "No host can take a microVM of 8 vCPUs and 24 GB (the hosts in ci are full)",
	};
	if (scenario === "broken") {
		return [
			{ ...eight, queued: 1, busy: 0, waitingSince: now - 5 * HOUR - 12 * MINUTE, waitingFor: "Runners are paused" },
		];
	}
	const kinds: RunnerKind[] = [
		{ ...base, label: "kantel-2vcpu", vcpus: 2, memoryMb: 4_096, maxRunners: 20, idle: 1 },
		eight,
		{ ...base, label: "kantel-16vcpu", vcpus: 16, memoryMb: 49_152, maxRunners: 2, poolId: "pool_default" },
	];
	if (scenario !== "long-names") return kinds;
	const long = "continuous-integration-for-every-repository-we-maintain-32vcpu";
	return [{ ...eight, label: long, template: "github-runner-with-every-toolchain-we-have-ever-needed" }, ...kinds];
}

function sampleJobs(scenario: RunnerScenario, now: number): RunnerJob[] {
	if (scenario === "no-kinds" || scenario === "not-installed") return [];
	const job = (id: number, name: string, rest: Partial<RunnerJob>): RunnerJob => ({
		id: String(id),
		runId: 4000 + id,
		name,
		repository: "octo-org/engine",
		labels: ["kantel-8vcpu"],
		kind: "kantel-8vcpu",
		state: "queued",
		queuedAt: now,
		...rest,
	});
	if (scenario === "broken") return [job(9, "Tests", { queuedAt: now - 5 * HOUR - 12 * MINUTE })];
	const jobs = [
		job(9, "Tests (Go)", { queuedAt: now - 3 * MINUTE }),
		job(8, "Tests (TypeScript)", { queuedAt: now - 14 * MINUTE }),
		job(7, "Browser gates", {
			state: "in_progress",
			queuedAt: now - 9 * MINUTE,
			startedAt: now - 8 * MINUTE,
			sandboxId: "sbx_4q8w2e",
		}),
		job(6, "Lint", {
			kind: "kantel-2vcpu",
			labels: ["kantel-2vcpu"],
			state: "completed",
			conclusion: "success",
			queuedAt: now - 22 * MINUTE,
			startedAt: now - 21 * MINUTE,
			completedAt: now - 19 * MINUTE,
			sandboxId: "sbx_1a7s3d",
		}),
		job(5, "Tests (Go)", {
			state: "completed",
			conclusion: "failure",
			queuedAt: now - 70 * MINUTE,
			completedAt: now - 58 * MINUTE,
			sandboxId: "sbx_9z6x5c",
		}),
	];
	const { kind: _kind, ...other } = job(4, "Deploy", {
		labels: ["ubuntu-24.04-arm"],
		state: "ignored",
		queuedAt: now - 2 * HOUR,
		reason: "No runner kind has the labels ubuntu-24.04-arm",
	});
	if (scenario !== "long-names") return [...jobs, other];
	const name = "Tests (ubuntu, node 24, postgres 18, shard 11 of 12, with coverage and the slow browser suite)";
	return [job(10, name, { repository: "octo-org/the-analytical-engine-and-all-of-its-attendant-tooling" }), ...jobs];
}

/** The Runners page's source over sample data: changes last as long as it does. */
export function createRunnerFixtures(options: {
	readonly scenario: RunnerScenario;
	readonly empty: boolean;
	readonly now: () => number;
	readonly accountId: string;
	readonly gate: <T>(make: () => T | Promise<T>) => Promise<T>;
	readonly pools: () => readonly Pool[];
	readonly templates: () => Promise<readonly RunnerTemplate[]>;
	readonly shapes: () => SandboxShapes;
}): RunnersSource {
	const { scenario, gate, now } = options;
	const start = now();
	const connections = new Map<string, RunnersConnection>();
	/** Those given a new webhook secret, whose last refused webhook says nothing of now. */
	const replaced = new Set<string>();
	const connection = (id: string, owner: string, kinds: readonly RunnerKind[]): RunnersConnection => ({
		id,
		accountId: options.accountId,
		owner,
		runnerGroupId: 1,
		enabled: true,
		webhookUrl: `https://kantel.example.com/v1/github-runners/${id}/webhook`,
		kinds,
	});
	if (!options.empty) {
		connections.set("ghr_sample", {
			...connection("ghr_sample", "octo-org", sampleKinds(scenario, start)),
			...(scenario === "not-installed"
				? {}
				: { lastWebhookAt: start - (scenario === "broken" ? 6 * HOUR : 2 * MINUTE) }),
			...(scenario === "broken"
				? {
						enabled: false,
						lastError: { at: start - 6 * HOUR, message: "GitHub answered 403 to a just-in-time runner" },
					}
				: {}),
		});
	}
	const change = (id: string, make: (current: RunnersConnection) => RunnersConnection) => {
		const current = connections.get(id);
		if (current === undefined) throw new Error("No such connection");
		connections.set(id, make(current));
	};
	const connect = (owner: string) => {
		const made = connection(`ghr_${connections.size + 1}`, owner, []);
		connections.set(made.id, made);
		return made;
	};
	return {
		list: (accountId) => gate(() => [...connections.values()].filter((each) => each.accountId === accountId)),
		jobs: (id) => gate(() => (id === "ghr_sample" ? sampleJobs(scenario, start) : [])),
		check: (id) =>
			gate(() =>
				id !== "ghr_sample" ? CHECKS["not-installed"] : replaced.has(id) ? CHECKS.working : CHECKS[scenario],
			),
		makeApp: () => gate(() => Promise.reject(new Error("The sample data can't make a GitHub App."))),
		finishApp: () => gate(() => connect("octo-org")),
		connect: (input) => gate(() => ({ connection: connect(input.owner), webhookSecret: SAMPLE_SECRET })),
		update: (id, changes) => gate(() => change(id, (current) => ({ ...current, ...changes }))),
		newSecret: (id) =>
			gate(() => {
				replaced.add(id);
				return SAMPLE_SECRET;
			}),
		disconnect: (id) =>
			gate(() => {
				connections.delete(id);
			}),
		addKind: (id, label, input) =>
			gate(() =>
				change(id, (current) => ({
					...current,
					kinds: [...current.kinds, { label, queued: 0, starting: 0, idle: 0, busy: 0, ...input }],
				})),
			),
		changeKind: (id, label, { size, ...rest }) =>
			gate(() =>
				change(id, (current) => ({
					...current,
					kinds: current.kinds.map((kind) => (kind.label === label ? { ...kind, ...rest, ...size } : kind)),
				})),
			),
		removeKind: (id, label) =>
			gate(() =>
				change(id, (current) => ({ ...current, kinds: current.kinds.filter((kind) => kind.label !== label) })),
			),
		pools: () => gate(options.pools),
		templates: options.templates,
		shapes: () => gate(options.shapes),
	};
}
