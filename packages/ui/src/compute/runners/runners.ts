// GitHub Actions runners as the console shows them: a GitHub App connected to an account, its kinds of runner (each a
// `runs-on` label), and the jobs GitHub has asked it to run.

import { compactAge, DAY, duration, MINUTE } from "../../primitives/format.ts";
import type { Status } from "../../tokens/tokens.ts";
import {
	memoryRangeFor,
	onGrid,
	type Pool,
	presetOf,
	type SandboxesSource,
	type SandboxShape,
	type SandboxShapes,
	type Template,
} from "../compute-model.ts";

/** What a person sets of a kind of runner. */
export interface RunnerKindInput {
	/** The template's name or ID. */
	readonly template: string;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb?: number;
	/** The pool's ID. Absent: Kantel chooses one for a new kind. */
	readonly poolId?: string;
	/** The most runners at once. */
	readonly maxRunners: number;
}

/** What a change of a kind says: only what the person changed, its size whole. The rest stays as it then is. */
export interface RunnerKindChange {
	readonly template?: string;
	readonly size?: SandboxShape;
	readonly poolId?: string;
	readonly maxRunners?: number;
}

/** A kind of runner, its queue and its runners now. */
export interface RunnerKind extends RunnerKindInput {
	/** What a job's `runs-on` names. */
	readonly label: string;
	readonly queued: number;
	readonly starting: number;
	readonly idle: number;
	readonly busy: number;
	/** When its oldest waiting job was queued, and why that has no runner yet. */
	readonly waitingSince?: number;
	readonly waitingFor?: string;
}

/** A GitHub App whose jobs get runners. */
export interface RunnersConnection {
	readonly id: string;
	readonly accountId: string;
	/** The GitHub organisation or person it is installed on. */
	readonly owner: string;
	/** The organisation's runner group its runners join. Absent: they are registered on each job's repository. */
	readonly runnerGroupId?: number;
	readonly enabled: boolean;
	readonly webhookUrl: string;
	readonly lastWebhookAt?: number;
	readonly lastError?: { readonly at: number; readonly message: string };
	readonly kinds: readonly RunnerKind[];
	/** Shown jobs returned alongside the connection so the page polls in one request; absent, loaded via `source.jobs`. */
	readonly jobs?: readonly RunnerJob[];
}

export interface RunnerJob {
	/** GitHub's ID for it, and for the workflow run it is part of. */
	readonly id: string;
	readonly runId: number;
	readonly name: string;
	readonly repository: string;
	/** Its `runs-on` labels, and the kind of runner that takes it. */
	readonly labels: readonly string[];
	readonly kind?: string;
	readonly state: "queued" | "in_progress" | "completed" | "ignored";
	/** GitHub's word for how it ended: `success`, `failure`, `cancelled`. */
	readonly conclusion?: string;
	readonly queuedAt: number;
	readonly startedAt?: number;
	readonly completedAt?: number;
	readonly reason?: string;
	/** The runner's sandbox that took it. */
	readonly sandboxId?: string;
}

export interface RunnerGroup {
	readonly id: number;
	readonly name: string;
	readonly publicRepositories: boolean;
}

/** What GitHub says of the App: what is wrong, in sentences, and where to install it. */
export interface RunnersCheck {
	readonly problems: readonly string[];
	/** The one of `problems` that a new webhook secret puts right. */
	readonly secretProblem?: string;
	readonly installUrl?: string;
	readonly runnerGroups?: readonly RunnerGroup[];
}

/** `watch` and `following` are the account's sandboxes', a runner's among them: absent, the page reads on a timer alone. */
export interface RunnersSource extends Pick<SandboxesSource, "watch" | "following"> {
	list(accountId: string): Promise<readonly RunnersConnection[]>;
	/** Its jobs, newest first. */
	jobs(id: string): Promise<readonly RunnerJob[]>;
	/** Asks GitHub about the App. */
	check(id: string): Promise<RunnersCheck>;
	/** Sends the browser to GitHub with the App filled in: `owner`'s, or absent, the person's own. */
	makeApp(input: { readonly accountId: string; readonly owner?: string }): Promise<void>;
	/** Connects the App GitHub has just made, with what it sent the browser back with. */
	finishApp(back: GithubReturn): Promise<RunnersConnection>;
	/** Connects an App made by hand. */
	connect(input: {
		readonly accountId: string;
		readonly owner: string;
		readonly appId: number;
		/** The file GitHub gave its private key in: read as it is sent, and not kept. */
		readonly privateKey: Blob;
		/** Absent: runners are registered on each job's repository. */
		readonly runnerGroupId?: number;
	}): Promise<{ readonly connection: RunnersConnection; readonly webhookSecret: string }>;
	update(id: string, change: { readonly enabled?: boolean; readonly runnerGroupId?: number }): Promise<void>;
	/** Replaces the webhook secret, and answers the new one: GitHub's webhooks are refused until the App has it. */
	newSecret(id: string): Promise<string>;
	/** Deletes its runners, whatever they are running. The App stays on GitHub. */
	disconnect(id: string): Promise<void>;
	addKind(id: string, label: string, kind: RunnerKindInput): Promise<void>;
	changeKind(id: string, label: string, change: RunnerKindChange): Promise<void>;
	removeKind(id: string, label: string): Promise<void>;
	pools(accountId: string): Promise<readonly Pool[]>;
	templates(accountId: string): Promise<readonly RunnerTemplate[]>;
	/** What the hosts offer: a kind's memory is held to its rules, as a new sandbox's is. */
	shapes(accountId: string): Promise<SandboxShapes>;
}

export type RunnerTemplate = Pick<Template, "id" | "name">;

/**
 * The template a kind's form is set to, as it is saved: the one picked, else the kind's own, in the words it has it in
 * (an ID or a name), and for a new kind the only one there is. None while one has to be chosen: the kind's own has gone
 * from `templates` (undefined until they are read).
 */
export function kindTemplate(
	kind: Pick<RunnerKind, "template"> | undefined,
	templates: readonly RunnerTemplate[] | undefined,
	picked: string | undefined,
): string | undefined {
	const named = (ref: string | undefined) => templates?.find((each) => each.id === ref || each.name === ref);
	const chosen = named(picked);
	if (kind === undefined) return (chosen ?? (templates?.length === 1 ? templates[0] : undefined))?.name;
	const own = named(kind.template);
	if (chosen !== undefined && chosen !== own) return chosen.name;
	return templates === undefined || own !== undefined ? kind.template : undefined;
}

/**
 * What is wrong with a kind's memory: a new sandbox's rules (`memoryRangeFor`), but for the most the hosts have now, as a
 * runner too large for them waits for one that isn't.
 */
export function kindMemoryError(shapes: SandboxShapes, { vcpus, memoryMb }: SandboxShape): string | undefined {
	const { microvm } = shapes;
	const largest = vcpus * microvm.memoryMbPerVcpu.max;
	const range = memoryRangeFor(
		{ ...shapes, microvm: { ...microvm, memoryMb: { ...microvm.memoryMb, max: largest } } },
		vcpus,
	);
	if (onGrid(range, memoryMb) === memoryMb) return undefined;
	if (memoryMb >= RUNNER_MEMORY_MIN_MB && presetOf(shapes, { vcpus, memoryMb }) !== undefined) return undefined;
	return `From ${range.min / 1024} to ${range.max / 1024}, in steps of ${range.step / 1024}.`;
}

/** The least memory a kind takes, whatever preset a host has. */
const RUNNER_MEMORY_MIN_MB = 512;

/**
 * What `input` changes of `kind`, and what `tried` says an earlier save of the same form sent: one that failed may have
 * been kept all the same, so a setting put back to what it was is sent again.
 */
export function kindChange(
	kind: RunnerKind,
	input: RunnerKindInput,
	tried: ReadonlySet<string> = new Set(),
): RunnerKindChange {
	const { template, vcpus, memoryMb, diskGb, poolId, maxRunners } = input;
	const resized = vcpus !== kind.vcpus || memoryMb !== kind.memoryMb || diskGb !== kind.diskGb;
	return {
		...(template === kind.template && !tried.has("template") ? {} : { template }),
		...(resized || tried.has("size") ? { size: { vcpus, memoryMb, ...(diskGb === undefined ? {} : { diskGb }) } } : {}),
		...(poolId === undefined || (poolId === kind.poolId && !tried.has("poolId")) ? {} : { poolId }),
		...(maxRunners === kind.maxRunners && !tried.has("maxRunners") ? {} : { maxRunners }),
	};
}

/** What GitHub sends the browser back to the Runners page with, once an App is made. */
export interface GithubReturn {
	readonly code: string;
	readonly state: string;
}

/** The query parameters GitHub adds, making an App and installing it: the console takes them out of the address. */
export const GITHUB_RETURN_PARAMS = ["code", "state", "installation_id", "setup_action"] as const;

/** GitHub's return in the Runners page's query, once it has made an App. */
export function githubReturnOf(search: string): GithubReturn | undefined {
	const params = new URLSearchParams(search);
	const [code, state] = [params.get("code"), params.get("state")];
	return code === null || state === null ? undefined : { code, state };
}

/** A queue older than this is worth looking at: a runner takes a minute or two when there is room. */
const STUCK_MS = 10 * MINUTE;

/** The oldest waiting job across the kinds. */
export function oldestWait(
	kinds: readonly RunnerKind[],
	now: number,
): { readonly text: string; readonly stuck: boolean } | undefined {
	const since = Math.min(...kinds.map((kind) => kind.waitingSince ?? Number.POSITIVE_INFINITY));
	if (since === Number.POSITIVE_INFINITY) return undefined;
	return { text: waitText(since, now), stuck: now - since >= STUCK_MS };
}

/** "45s", "12m", "3h 5m": a wait, to the minute once it is over one. */
export function waitText(since: number, now: number): string {
	const waited = Math.max(0, now - since);
	return duration(waited < MINUTE ? waited : waited - (waited % MINUTE));
}

/** "2 busy, 1 starting", or "None". */
export function runnersText(kind: Pick<RunnerKind, "starting" | "idle" | "busy">): string {
	const parts = (["busy", "idle", "starting"] as const).filter((state) => kind[state] > 0);
	return parts.length === 0 ? "None" : parts.map((state) => `${kind[state]} ${state}`).join(", ");
}

/** A last failure is worth showing for a day: Kantel keeps it for good. */
export const recentError = (connection: RunnersConnection, now: number) =>
	connection.lastError !== undefined && now - connection.lastError.at < DAY ? connection.lastError : undefined;

/** How many ended jobs the page lists under those waiting and running. */
const ENDED_SHOWN = 20;

/** Every waiting job, oldest first, then the running ones, then the latest that ended. */
export function shownJobs(jobs: readonly RunnerJob[]): readonly RunnerJob[] {
	const waiting = jobs.filter((job) => job.state === "queued").sort((a, b) => a.queuedAt - b.queuedAt);
	const running = jobs.filter((job) => job.state === "in_progress");
	const ended = jobs.filter((job) => job.state === "completed" || job.state === "ignored");
	return [...waiting, ...running, ...ended.slice(0, ENDED_SHOWN)];
}

const CONCLUSIONS: { readonly [conclusion: string]: { status: Status; text: string } } = {
	success: { status: "done", text: "Succeeded" },
	failure: { status: "error", text: "Failed" },
	timed_out: { status: "error", text: "Timed out" },
	cancelled: { status: "idle", text: "Cancelled" },
	skipped: { status: "idle", text: "Skipped" },
};

/** A job's page on GitHub, with its log. */
export const jobHref = ({ repository, runId, id }: Pick<RunnerJob, "repository" | "runId" | "id">): string =>
	`https://github.com/${repository}/actions/runs/${runId}/job/${id}`;

/** A job's state in words, why, and since when. Why its kind has no runner for it is the kind's to say, once. */
export function jobState(
	job: RunnerJob,
	kinds: readonly RunnerKind[],
	now: number,
): { readonly status: Status; readonly text: string; readonly why?: string; readonly when: string } {
	const why = (reason: string | undefined) => (reason === undefined ? {} : { why: reason });
	const ago = (at: number) => (now - at < MINUTE ? "just now" : `${compactAge(at, now)} ago`);
	if (job.state === "queued") {
		const taken = kinds.some((each) => each.label === job.kind);
		const stuck = now - job.queuedAt >= STUCK_MS;
		return {
			status: stuck ? "approval" : "waiting",
			text: stuck ? "Still waiting" : "Waiting",
			...why(taken ? undefined : `No runner is labelled ${job.kind ?? job.labels.join(", ")}`),
			when: waitText(job.queuedAt, now),
		};
	}
	if (job.state === "in_progress") {
		return { status: "working", text: "Running", when: waitText(job.startedAt ?? job.queuedAt, now) };
	}
	if (job.state === "ignored") return { status: "idle", text: "Ignored", ...why(job.reason), when: ago(job.queuedAt) };
	const ended = CONCLUSIONS[job.conclusion ?? ""] ?? { status: "idle" as const, text: "Ended" };
	return {
		...ended,
		...(job.conclusion === undefined ? why(job.reason) : {}),
		when: ago(job.completedAt ?? job.queuedAt),
	};
}

/** What a kind's label may be, as GitHub and Kantel take it. */
export const RUNNER_LABEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;
