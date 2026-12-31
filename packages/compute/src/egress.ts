/**
 * What sandboxes may reach, and the Git signing done for them on their hosts: worked out from the account's proxy
 * settings, their environments and their own grants (`egressFor`), numbered as it changes, sent to each sandbox's host
 * until the host has it, and what the hosts then report. A sandbox whose host can't enforce it is stopped.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import type {
	BackendEgress,
	BackendEgressGrant,
	BackendGitSigning,
	Placement,
	ReportedSigning,
	ResolvedSigningKey,
	SandboxBackend,
} from "./backend.ts";
import { placedBase } from "./base-status.ts";
import { egressPage, encodeArrivals } from "./egress-log.ts";
import {
	clonePath,
	copyBinding,
	copyGrant,
	gitSigningAad,
	nextSecretsVersion,
	variableAad,
} from "./environment-forms.ts";
import {
	type EnvironmentResolution,
	environmentIdsOf,
	protectedWinners,
	resolveEnvironments,
	secretsVersionOf,
	signingVersionOf,
} from "./environment-resolution.ts";
import type { Events } from "./events.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { Sealer } from "./secrets.ts";
import type { ComputeStore, StoredEgressEntry, StoredEnvironment, StoredSandbox } from "./store.ts";
import type { StoredSecrets } from "./stored-secrets.ts";
import { clip, HOUR_MS, randomId, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type SandboxState = computeSchema.SandboxState;

type EventType = computeSchema.EventType;

/** What decides a sandbox's egress besides its account's proxy settings. */
export type EgressSubject = Pick<
	StoredSandbox,
	| "environmentId"
	| "environmentIds"
	| "placeholders"
	| "grants"
	| "egressRevision"
	| "env"
	| "secretsFloor"
	| "signingFloor"
>;

/** A destination a protected value may go to, as the host's proxy is given it: every list present, empty for any. */
export interface ProtectedBinding {
	readonly host: string;
	readonly pathPrefixes: readonly string[];
	readonly methods: readonly string[];
}

/** One protected variable as a sandbox's host is given it: the sandbox's placeholder and the value it stands for. */
export interface ProtectedEntry {
	readonly placeholder: string;
	readonly name: string;
	readonly value: string;
	readonly bindings: readonly ProtectedBinding[];
}

/** A sandbox's protected values, the answer to its host's `secrets.fetch`. */
export interface ProtectedTable {
	readonly version: number;
	readonly entries: readonly ProtectedEntry[];
}

/** One request or connection a host's egress proxy reports for a sandbox: never a value nor a query string. */
export interface ReportedEgress {
	readonly at: number;
	readonly sandboxId: string;
	readonly method: string;
	readonly host: string;
	readonly port: number;
	readonly path?: string;
	readonly allowed: boolean;
	readonly reason?: string;
	readonly rule?: string;
	readonly code?: string;
	readonly swapped: readonly string[];
	readonly inspected: boolean;
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}
/** How long after a host failed to take a sandbox's egress or Git signing it is sent again. */
const PUSH_AGAIN_MS = 10_000;
/** The egress log entries kept per sandbox, newest first. */
export const MAX_EGRESS_ENTRIES = 1000;
/**
 * How long a sandbox's log may hold more than that, and by about how many: a trim reads the whole log's places, so it
 * isn't made at every report, of up to 100 entries and as often as they fill.
 */
export const EGRESS_TRIM_MS = 10_000;
const EGRESS_TRIM_ENTRIES = 500;
/** How long a deleted sandbox's egress log stays readable before background pruning removes it. */
const DELETED_EGRESS_RETENTION_MS = 24 * 3_600_000;
/** Egress pruning batch size and max batches per sweep so historical backlogs drain without spiking DO CPU. */
const EGRESS_PRUNE_BATCH = 500;
const EGRESS_PRUNE_BATCHES_PER_SWEEP = 4;
const EGRESS_PRUNE_PAUSE_MS = 25;
/** How many of a placeholder's characters the API shows: `kph_` and 4 more, to tell it apart, never to use it. */
export const PLACEHOLDER_PREFIX_CHARS = 8;
/** Why a sandbox whose host can't enforce its egress grants or protected variables is stopped. */
export const UNENFORCED = "Its host doesn't enforce egress grants or protected variables";
/** Why a microVM whose host can't apply its host-side Git signing configuration is stopped. */
export const UNSUPPORTED_SIGNING = "Its host doesn't support host-side Git signing";
/** What a host reports when it enforces egress grants and protected variables (`HOST_FEATURES` in @kantel/hosts). */
const EGRESS_POLICY_FEATURE = "egress-policy";
const GIT_SIGNING_FEATURE = "git-signing";

/** A grant as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
export function grantRule(grant: computeSchema.EgressGrant): string {
	return [
		grant.action,
		...(grant.methods === undefined || grant.methods.length === 0 ? [] : [grant.methods.join(",")]),
		grant.host,
		...(grant.paths === undefined || grant.paths.length === 0 ? [] : [grant.paths.join(",")]),
	].join(" ");
}

const backendGrant = (grant: computeSchema.EgressGrant): BackendEgressGrant => ({
	action: grant.action,
	host: grant.host,
	...(grant.methods === undefined || grant.methods.length === 0 ? {} : { methods: [...grant.methods] }),
	...(grant.paths === undefined || grant.paths.length === 0 ? {} : { paths: [...grant.paths] }),
	rule: grantRule(grant),
});
const whole = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

/** A host's report as a log entry: checked field by field, as a host is trusted with no more than its own sandboxes. */
function egressEntryFrom(
	record: ReportedEgress,
	sandbox: Pick<StoredSandbox, "id" | "accountId">,
	at: number,
): StoredEgressEntry {
	const text = (value: unknown, length: number): string | undefined =>
		typeof value === "string" && value !== "" ? clip(value, length) : undefined;
	// Never a query string or a fragment, even when a host sends one.
	const path = text(record.path, 2048)?.split(/[?#]/, 1)[0];
	const reason = text(record.reason, 500);
	const rule = text(record.rule, 500);
	const code = text(record.code, 64);
	const status = whole(record.status);
	const swapped: unknown[] = Array.isArray(record.swapped) ? [...record.swapped] : [];
	return {
		id: randomId("egr", 12),
		sandboxId: sandbox.id,
		accountId: sandbox.accountId,
		// Whole, as a page's cursor has it.
		at: typeof record.at === "number" && Number.isFinite(record.at) ? Math.floor(record.at) : at,
		method: text(record.method, 16)?.toUpperCase() ?? "CONNECT",
		host: text(record.host, 253) ?? "",
		port: whole(record.port),
		...(path === undefined || path === "" ? {} : { path }),
		decision: record.allowed === true ? "allowed" : "denied",
		...(reason === undefined ? {} : { reason }),
		...(rule === undefined ? {} : { rule }),
		...(code === undefined ? {} : { code }),
		swapped: swapped.filter((name): name is string => typeof name === "string").map((name) => clip(name, 255)),
		inspected: record.inspected === true,
		...(status === 0 ? {} : { status }),
		bytesUp: whole(record.bytesUp),
		bytesDown: whole(record.bytesDown),
	};
}

/** States where a microVM may still be running on its host and hold cached signing authority. */
export const SIGNING_LIVE_STATES: ReadonlySet<SandboxState> = new Set(["running", "stopping", "error"]);

type EgressResolution = {
	egress?: BackendEgress;
	egressRevision?: number;
	gitSigning?: BackendGitSigning;
	clearGitSigning?: boolean;
	signingVersion?: number;
	signingState?: string;
};

export interface EgressOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly secrets: StoredSecrets;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	readonly fence: Pick<AccountFence, "accountOpen" | "accountsOpen">;
	readonly emit: Events["emit"];
	/** Stops a sandbox whose egress isn't what its host enforces. */
	readonly beginStop: (
		sandbox: StoredSandbox,
		keepMemory: boolean,
		reason: string | undefined,
		actor: undefined,
		still?: (current: StoredSandbox) => boolean,
		handBack?: boolean,
	) => Promise<{ readonly work: Promise<void> }>;
	/** Asks the deployment to wake at a time, for an update to be sent again. */
	readonly wake: (at: number) => Promise<void>;
}

export interface Egress {
	environmentsOf(sandbox: Pick<StoredSandbox, "environmentIds" | "environmentId">): Promise<StoredEnvironment[]>;
	resolved(environments: readonly StoredEnvironment[]): EnvironmentResolution;
	/** What a subject's egress and signing are now, with the revisions that number them. */
	egressFor(accountId: string, subject?: EgressSubject): Promise<EgressResolution>;
	backendEgressOf(egress: EgressResolution): Omit<EgressResolution, "signingState">;
	/** What of its signing a boot sends, for the sandbox's record. */
	sentSigningOf(
		egress: Pick<EgressResolution, "signingVersion" | "signingState">,
	): Pick<EgressResolution, "signingVersion" | "signingState">;
	bootEgressFor(
		accountId: string,
		subject: EgressSubject,
	): Promise<{
		readonly spec: () => Omit<EgressResolution, "signingState">;
		readonly signing: Pick<EgressResolution, "signingVersion" | "signingState">;
	}>;

	// Changes, sent to the hosts of the sandboxes they are for.
	bumpEgress(sandboxId: string): Promise<StoredSandbox | undefined>;
	pushEgress(sandboxes: readonly StoredSandbox[]): void;
	pushSigning(sandboxes: readonly StoredSandbox[]): void;
	pushEnvironment(environment: Pick<StoredEnvironment, "id" | "accountId">, version: number | undefined): Promise<void>;
	pushEnvironmentSigning(environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">): Promise<void>;
	deliverEgress(sandbox: StoredSandbox): Promise<void>;
	deliverSigning(sandbox: StoredSandbox): Promise<{ version: number; state: string } | undefined>;
	/** The sandboxes an update is on its way to from this gateway. */
	readonly delivering: { has(sandboxId: string): boolean };
	readonly deliveringSigning: { has(sandboxId: string): boolean };
	enforceStop(
		sandboxId: string,
		reason: string,
		wait: boolean,
		evaluated: Pick<StoredSandbox, "state" | "egressRevision" | "signingFloor">,
		placement?: Placement,
		publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>,
		fence?: (sandbox: StoredSandbox) => boolean,
	): Promise<boolean>;
	/** Whether a failure is the host's word that it can't enforce this at all. */
	unenforceable(error: unknown): boolean;

	// The sandboxes an environment is in, and what they can take.
	sandboxesWith(
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		account?: readonly StoredSandbox[],
	): Promise<StoredSandbox[]>;
	liveFrom(environment: Pick<StoredEnvironment, "id" | "accountId">): Promise<StoredSandbox[]>;
	shadowsProtected(environment: Pick<StoredEnvironment, "id" | "accountId">, name: string): Promise<boolean>;
	requireEnforcing(sandboxes: readonly StoredSandbox[]): Promise<void>;
	requireSigningCapable(sandboxes: readonly StoredSandbox[]): Promise<void>;

	hasPendingSigning(
		sandbox: Pick<StoredSandbox, "signingFloor" | "signingApplied" | "signingAppliedState">,
		environments: readonly StoredEnvironment[],
	): boolean;
	signingStateToken(environments: readonly StoredEnvironment[], floor: number | undefined): string;
	markSigningApplied(
		sandboxId: string,
		version: number | undefined,
		state: string | undefined,
	): Promise<StoredSandbox | undefined>;

	sandboxEgressView(sandbox: StoredSandbox, limit: number): Promise<computeSchema.SandboxEgress>;
	egressEntryView(entry: StoredEgressEntry): computeSchema.EgressEntry;
	sweepDeletedEgress(): void;

	// What a host asks for or reports over its link: each is `ComputeService`'s method of its name.
	protectedTable(hostId: string, sandboxId: string): Promise<ProtectedTable | undefined>;
	signingKey(hostId: string, sandboxId: string): Promise<ResolvedSigningKey | undefined>;
	recordEgress(hostId: string, records: readonly ReportedEgress[]): Promise<void>;
	recordSigning(hostId: string, records: readonly ReportedSigning[]): Promise<void>;
}

export function createEgress(options: EgressOptions): Egress {
	const { store, backend, now, secrets, requireSealer, emit, beginStop, wake } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	const { later, patchSandbox, undeleted } = options.records;
	const { accountOpen, accountsOpen } = options.fence;

	/** Cursor and last completed full-pass time for background pruning of deleted sandboxes' egress rows. */
	let egressPruneSeq = 0;
	let egressPrunedAt = Number.NEGATIVE_INFINITY;
	let pruningEgress = false;

	/** How many entries each sandbox's log was given here since it was last trimmed. */
	const untrimmed = new Map<string, number>();
	let trimming: ReturnType<typeof setTimeout> | undefined;
	/** Trims these logs, one after another. One that fails is tried again with the next. */
	async function trimLogs(sandboxIds: readonly string[]): Promise<void> {
		let failed: { readonly error: unknown } | undefined;
		for (const sandboxId of sandboxIds) {
			untrimmed.delete(sandboxId);
			try {
				await store.egressWrites.trim(sandboxId, MAX_EGRESS_ENTRIES);
			} catch (error) {
				failed = { error };
				if (!closed.aborted) grown(sandboxId, 0);
			}
		}
		if (failed !== undefined) throw failed.error;
	}
	/** Has a log trimmed, now that it has `count` more entries: at once if it was given many, or else in a while. */
	function grown(sandboxId: string, count: number): void {
		const total = (untrimmed.get(sandboxId) ?? 0) + count;
		untrimmed.set(sandboxId, total);
		if (closed.aborted || total >= EGRESS_TRIM_ENTRIES) keepGoing(trimLogs([sandboxId]), "egress-trim");
		else trimming ??= setTimeout(trimGrown, EGRESS_TRIM_MS);
	}
	function trimGrown(): void {
		if (trimming !== undefined) clearTimeout(trimming);
		trimming = undefined;
		keepGoing(trimLogs([...untrimmed.keys()]), "egress-trim");
	}
	// What is owed is done before the gateway goes: `close` waits for it.
	closed.addEventListener("abort", trimGrown, { once: true });

	/** A sandbox's environments as they are now, in order; one deleted meanwhile is left out. */
	async function environmentsOf(
		sandbox: Pick<StoredSandbox, "environmentIds" | "environmentId">,
	): Promise<StoredEnvironment[]> {
		const found = await Promise.all(environmentIdsOf(sandbox).map((id) => store.environments.get(id)));
		return found.filter((environment): environment is StoredEnvironment => environment !== undefined);
	}

	/** What `environments` give a sandbox, in order (`resolveEnvironments`). */
	const resolved = (environments: readonly StoredEnvironment[]): EnvironmentResolution =>
		resolveEnvironments(environments, clonePath);

	/**
	 * Canonical token for the committed signing inputs of a sandbox: the ordered (id, signingVersion) pairs of its
	 * attached environments that have (or had) a signing key, plus its own `signingFloor`. Empty string when none apply.
	 */
	const signingStateToken = (environments: readonly StoredEnvironment[], floor: number | undefined): string => {
		const parts: string[] = [];
		for (const environment of environments) {
			const version = environment.signingVersion ?? environment.gitSigning?.version;
			if (version !== undefined) parts.push(`${environment.id}=${version}`);
		}
		if (floor !== undefined) parts.push(`floor=${floor}`);
		return parts.join(",");
	};

	const hasPendingSigning = (
		sandbox: Pick<StoredSandbox, "signingFloor" | "signingApplied" | "signingAppliedState">,
		environments: readonly StoredEnvironment[],
	): boolean => {
		const state = signingStateToken(environments, sandbox.signingFloor);
		const appliedState = sandbox.signingAppliedState ?? "";
		if (state !== appliedState) return true;
		const version = signingVersionOf(environments, sandbox.signingFloor);
		return version !== undefined && (sandbox.signingApplied ?? Number.NEGATIVE_INFINITY) < version;
	};

	const backendEgressOf = (egress: EgressResolution): Omit<EgressResolution, "signingState"> => {
		const { signingState: _state, ...rest } = egress;
		return rest;
	};

	const sentSigningOf = (egress: { readonly signingVersion?: number; readonly signingState?: string }) => ({
		...(egress.signingVersion === undefined ? {} : { signingVersion: egress.signingVersion }),
		...(egress.signingState === undefined ? {} : { signingState: egress.signingState }),
	});

	/**
	 * A sandbox's egress for the backend, `{ egress }` to spread into a spec: the account's proxy settings when they're
	 * on, with its protected variables' hosts (never a value) and its environment's and its own grants. With the proxy
	 * off, a sandbox with protected variables or grants still goes through it, open but for the grants, so its
	 * placeholders are swapped. With neither, nothing.
	 */
	const egressFor = async (accountId: string, subject?: EgressSubject): Promise<EgressResolution> => {
		// The revision goes with no egress too: a boot states its egress, none being the host's default, and an update
		// read before it (an empty egress included) is then older and refused.
		const revision = subject?.egressRevision === undefined ? {} : { egressRevision: subject.egressRevision };
		const [proxy, environments] = await Promise.all([
			store.proxies.get(accountId),
			subject === undefined ? [] : environmentsOf(subject),
		]);
		const resolution = resolved(environments);
		const signingWinner = subject === undefined ? undefined : resolution.gitSigning;
		const resolvedSigningVersion =
			subject === undefined ? undefined : signingVersionOf(environments, subject.signingFloor);
		const resolvedSigningState =
			subject === undefined ? undefined : signingStateToken(environments, subject.signingFloor);
		const signing =
			subject === undefined
				? {}
				: signingWinner !== undefined
					? {
							gitSigning: {
								format: signingWinner.item.format,
								keyId: signingWinner.item.keyId,
								fingerprint: signingWinner.item.fingerprint,
								publicKey: signingWinner.item.publicKey,
								version: resolvedSigningVersion ?? signingWinner.item.version,
							},
							signingVersion: resolvedSigningVersion ?? signingWinner.item.version,
							signingState: resolvedSigningState,
						}
					: {
							clearGitSigning: true as const,
							...(resolvedSigningVersion === undefined ? {} : { signingVersion: resolvedSigningVersion }),
							signingState: resolvedSigningState,
						};
		const bound = subject === undefined ? [] : protectedWinners(subject, resolution).map(({ winner }) => winner.item);
		const grants = [...resolution.grants, ...(subject?.grants ?? [])];
		const on = proxy?.enabled;
		if (!on && bound.length === 0 && grants.length === 0) return { ...revision, ...signing };
		const base: BackendEgress = proxy?.enabled
			? {
					defaultAction: proxy.defaultAction,
					allow: [...proxy.allow],
					deny: [...proxy.deny],
					...(proxy.upstream === undefined
						? {}
						: { upstream: { url: proxy.upstream.url, headers: { ...(await secrets.upstream.open(proxy)) } } }),
					attribution: proxy.attribution,
				}
			: { defaultAction: "allow", allow: [], deny: [], attribution: false };
		return {
			egress: {
				...base,
				...(bound.length === 0
					? {}
					: {
							protected: {
								version: secretsVersionOf(environments, subject?.secretsFloor) ?? now(),
								intercept: unique(bound.flatMap((variable) => variable.bindings.map((binding) => binding.host))),
							},
						}),
				...(grants.length === 0 ? {} : { grants: grants.map(backendGrant) }),
				...(subject?.egressRevision === undefined ? {} : { revision: subject.egressRevision }),
			},
			...revision,
			...signing,
		};
	};

	/**
	 * `egressFor` a sandbox already stored `starting`, for its boot. A failure (the upstream's header values can't be
	 * opened, say) is thrown by `spec`, called as it boots, so it ends in `error`, said so: thrown here, before its boot,
	 * it would leave it `starting` with nothing to end it.
	 */
	const bootEgressFor = (accountId: string, subject: EgressSubject) =>
		egressFor(accountId, subject).then(
			(egress) => ({ spec: () => backendEgressOf(egress), signing: sentSigningOf(egress) }),
			(error: unknown) => ({
				spec: (): ReturnType<typeof backendEgressOf> => {
					throw error;
				},
				signing: {},
			}),
		);

	/**
	 * Moves a sandbox's `egressRevision` on, after a change to what its egress is made of has been written: an egress
	 * read after this has the change in it and a later revision than any read before, which its host then ignores.
	 */
	const bumpEgress = (sandboxId: string) =>
		patchSandbox(sandboxId, (current) => ({ ...current, egressRevision: later(current.egressRevision) }));

	/** A refusal by a host that can't enforce egress grants or protected variables. */
	const unenforceable = (error: unknown) => error instanceof KantelError && error.code === "not_supported";

	/**
	 * Takes a starting or running sandbox out of service because its egress, as stored, isn't what its host enforces
	 * (its host lacks the feature, or a boot couldn't get its egress there). It is first made due to stop now, durably
	 * (`stopsAt`, with `stopFor` the reason), so that whatever happens next it is stopped: then it is stopped as the
	 * sweep stops a sandbox past its time, and a stop that doesn't reach its host (its link lost) leaves it running and
	 * due, for the sweep to stop once its host is connected (and one whose gateway went before it was carried out, once
	 * its claim on it lapses, `STOP_LEASE_MS`).
	 *
	 * Only for what was found unenforceable: the sandbox in the state and at the `egressRevision` the refused delivery
	 * (or the boot) was for. A newer egress (a clear, a boot's fresh revision) or another lifecycle step since leaves it
	 * to its own delivery, and it answers `false`. A boot gives its `placement`, written with the intent, so the stop
	 * and its retries know the host. `publishing` is what else changes with the intent: a boot's (an upgrade's microVM,
	 * its type, which its stop and snapshot are then), or an undone upgrade's (the isolate's runs and stop times as they
	 * were, `restoreUpgrade`). `wait` awaits the stop (never from inside the sandbox's own queued work,
	 * which the stop queues behind).
	 */
	async function enforceStop(
		sandboxId: string,
		reason: string,
		wait: boolean,
		evaluated: Pick<StoredSandbox, "state" | "egressRevision" | "signingFloor">,
		placement?: Placement,
		publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>,
		/**
		 * Only while this holds (a settled create's attempt, `settleLostCreate`) is it made due to stop. Its move to
		 * `stopping`, which is what sends the stop, is then fenced to that intent and the lifecycle it was made in, which
		 * making it due doesn't move on and any later attempt does: so it stops the attempt it was decided for, never a
		 * later one.
		 */
		fence: (sandbox: StoredSandbox) => boolean = () => true,
	): Promise<boolean> {
		const at = now();
		const due = await patchSandbox(sandboxId, (current) =>
			fence(current) &&
			current.state === evaluated.state &&
			current.egressRevision === evaluated.egressRevision &&
			current.signingFloor === evaluated.signingFloor &&
			// Its host revoked under its boot (`strandOn`): its boot ends it `error`, not a stop its host can't take.
			(placement === undefined || !(current.strandedOn ?? []).includes(placement.hostId))
				? {
						...current,
						...publishing?.(current),
						...(placement === undefined
							? {}
							: {
									hostId: placement.hostId,
									resources: placement.resources ?? current.resources,
									capabilities: placement.capabilities,
									...placedBase(placement),
								}),
						stopsAt: at,
						stopFor: reason,
					}
				: undefined,
		);
		if (due === undefined) return false;
		const lifecycle = due.lifecycle ?? 0;
		const still = (current: StoredSandbox) => current.stopFor === reason && (current.lifecycle ?? 0) === lifecycle;
		const began = await beginStop(due, false, reason, undefined, still, true).catch(() => undefined);
		if (began !== undefined) {
			if (wait) await began.work.catch(() => undefined);
			else keepGoing(began.work);
		}
		return true;
	}

	/** Records that a sandbox's backend took its egress at `revision`: `egressApplied` only moves on. */
	const markApplied = (sandboxId: string, revision: number | undefined) =>
		revision === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) =>
					(current.egressApplied ?? Number.NEGATIVE_INFINITY) >= revision
						? undefined
						: { ...current, egressApplied: revision },
				);

	/**
	 * Sends a sandbox (as just read) its egress as it is now, and records the revision once its backend has taken it.
	 * What its egress is made of is read after the sandbox, so the revision sent is never later than what was read with
	 * it. A failure leaves `egressApplied` behind, for the sweep to send again.
	 */
	async function deliverEgress(sandbox: StoredSandbox): Promise<void> {
		const update = backend.updateEgress?.bind(backend);
		if (update === undefined) return;
		const { egress } = await egressFor(sandbox.accountId, sandbox);
		await update(sandbox.id, egress, sandbox.egressRevision);
		await markApplied(sandbox.id, sandbox.egressRevision);
	}

	/** A send a host failed at is tried again soon, by the sweep: until then its sandbox runs on what it had. */
	const againSoon = (error: unknown): never => {
		wake(now() + PUSH_AGAIN_MS).catch(() => undefined);
		throw error;
	};

	/** How many sends of each sandbox's egress are under way, by ID: the sweep leaves those sandboxes be. */
	const delivering = new Map<string, number>();

	/**
	 * Sends each running sandbox its egress as it is now, to the backend, where it can take it while the sandbox runs:
	 * the sandbox is read again first. A starting one is left to its boot, which reconciles before it runs; one whose
	 * update fails (its host away) is sent again by the sweep, as it is then.
	 */
	const pushEgress = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.updateEgress === undefined) return;
		for (const sandbox of sandboxes) {
			delivering.set(sandbox.id, (delivering.get(sandbox.id) ?? 0) + 1);
			const work = (async () => {
				const current = await store.sandboxes.get(sandbox.id);
				if (current === undefined || current.state !== "running") return;
				try {
					await deliverEgress(current);
				} catch (error) {
					if (!unenforceable(error)) throw error;
					// Its host can't enforce what its egress now holds (a grant written as it was placed on a host without the
					// feature): it doesn't run on without it. Stopped, its disk kept; it starts again only where it is enforced.
					await enforceStop(current.id, UNENFORCED, true, current);
				}
			})();
			keepGoing(
				work.catch(againSoon).finally(() => {
					const left = (delivering.get(sandbox.id) ?? 1) - 1;
					if (left > 0) delivering.set(sandbox.id, left);
					else delivering.delete(sandbox.id);
				}),
			);
		}
	};

	/**
	 * The sandboxes that have an environment, but deleted ones. Environments and their sandboxes share an account:
	 * `account`, the account's sandboxes as `undeleted` read them, when the caller has them already.
	 */
	const sandboxesWith = async (
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		account?: readonly StoredSandbox[],
	) =>
		(account ?? (await undeleted({ accountId: environment.accountId }))).filter(
			(sandbox) => sandbox.state !== "deleted" && environmentIdsOf(sandbox).includes(environment.id),
		);

	/** The sandboxes with an environment that run, or are starting (and will reconcile when they run). */
	const liveFrom = async (environment: Pick<StoredEnvironment, "id" | "accountId">) =>
		(await sandboxesWith(environment)).filter((sandbox) => sandbox.state === "running" || sandbox.state === "starting");

	/**
	 * Whether a variable of this name in an environment decides which protected value a running sandbox's placeholder
	 * stands for: one with other environments has a placeholder of the name, so the variable shadows (or shadowed) one.
	 */
	const shadowsProtected = async (environment: Pick<StoredEnvironment, "id" | "accountId">, name: string) =>
		(await liveFrom(environment)).some(
			(sandbox) => environmentIdsOf(sandbox).length > 1 && Object.hasOwn(sandbox.placeholders ?? {}, name),
		);

	/**
	 * A sandbox's next protected-values version: past every version it may have been given, which is at most the newest
	 * of its environments' and its floor, and past now.
	 */
	const nextFloorOf = async (sandbox: StoredSandbox): Promise<number> =>
		nextSecretsVersion(secretsVersionOf(await environmentsOf(sandbox), sandbox.secretsFloor) ?? 0, now());

	/**
	 * Tells the hosts of an environment's running sandboxes that its protected values changed, so they drop what they
	 * hold and fetch them again, and gives them its egress as it is now (the hosts to intercept, the grants). A starting
	 * one's revision moves on too, so its boot sees the change and reconciles.
	 */
	async function pushEnvironment(
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		version: number | undefined,
	): Promise<void> {
		const live = await liveFrom(environment);
		const bumped = (
			await Promise.all(
				live.map(async (sandbox) => {
					if (version === undefined) return bumpEgress(sandbox.id);
					// Its protected values changed: its own version moves past any it was given, from all its environments
					// (this one as it is now), so one of several whose version is behind another's still counts as a change.
					const floor = await nextFloorOf(sandbox);
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
						egressRevision: later(current.egressRevision),
					}));
				}),
			)
		).filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
		const running = bumped.filter((sandbox) => sandbox.state === "running");
		const updateSecrets = backend.updateSecrets?.bind(backend);
		if (version !== undefined && updateSecrets !== undefined) {
			for (const sandbox of running) {
				if (sandbox.secretsFloor !== undefined) keepGoing(updateSecrets(sandbox.id, sandbox.secretsFloor));
			}
		}
		pushEgress(running);
	}

	/** Records that a sandbox's backend took its signing config at `version` / `state`: `signingApplied` only moves on. */
	const markSigningApplied = (sandboxId: string, version: number | undefined, state: string | undefined) =>
		version === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) => {
					const applied = current.signingApplied ?? Number.NEGATIVE_INFINITY;
					if (applied > version) return undefined;
					const nextState = state === undefined || state === "" ? undefined : state;
					if (applied === version && current.signingAppliedState === nextState) return undefined;
					return { ...current, signingApplied: version, signingAppliedState: nextState };
				});

	/**
	 * Sends a live (or booting) microVM its current host-side Git signing config (or null to clear), and records
	 * `signingApplied` and `signingAppliedState` only once the host acknowledges it. A failure leaves them behind the
	 * committed policy so the sweep retries once the host is reachable again.
	 */
	async function deliverSigning(sandbox: StoredSandbox): Promise<{ version: number; state: string } | undefined> {
		if (sandbox.type !== "microvm") return undefined;
		const update = backend.updateSigning?.bind(backend);
		if (update === undefined) return undefined;
		let current = sandbox;
		let environments = await environmentsOf(current);
		let resolution = resolved(environments);
		let winner = resolution.gitSigning;
		let resolvedVersion = signingVersionOf(environments, current.signingFloor);
		let state = signingStateToken(environments, current.signingFloor);
		const appliedState = current.signingAppliedState ?? "";
		if (winner === undefined && resolvedVersion === undefined && appliedState === "") return undefined;
		// If committed signing inputs changed (e.g. a key or environment deletion committed before `signingFloor` was
		// written, or a lower-versioned attached environment changed under a higher-versioned one) without producing a
		// version strictly past what the host last acknowledged, raise `signingFloor` first so the host rejects older
		// in-flight `signing.fetch` responses and serves this version on any subsequent fetch.
		if (
			state !== appliedState &&
			(resolvedVersion === undefined || resolvedVersion <= (current.signingApplied ?? Number.NEGATIVE_INFINITY))
		) {
			const floor = nextSecretsVersion(
				Math.max(resolvedVersion ?? 0, current.signingApplied ?? 0, current.signingFloor ?? 0),
				now(),
			);
			const bumped = await patchSandbox(current.id, (latest) => ({
				...latest,
				signingFloor: Math.max(floor, latest.signingFloor ?? 0),
			}));
			if (bumped === undefined) return undefined;
			current = bumped;
			environments = await environmentsOf(current);
			resolution = resolved(environments);
			winner = resolution.gitSigning;
			resolvedVersion = signingVersionOf(environments, current.signingFloor);
			state = signingStateToken(environments, current.signingFloor);
		}
		const version = resolvedVersion ?? now();
		const signing: BackendGitSigning | null =
			winner === undefined
				? null
				: {
						format: winner.item.format,
						keyId: winner.item.keyId,
						fingerprint: winner.item.fingerprint,
						publicKey: winner.item.publicKey,
						version,
					};
		try {
			await update(current.id, signing, version);
		} catch (error) {
			// A sandbox in `error` may never have been created on a host or already be gone there; `not_found` confirms
			// no running VM remains on any host to hold cached signing authority.
			if (current.state === "error" && error instanceof KantelError && error.code === "not_found") {
				await markSigningApplied(current.id, version, state);
				return { version, state };
			}
			throw error;
		}
		await markSigningApplied(current.id, version, state);
		return { version, state };
	}

	/** How many sends of each sandbox's Git signing config are under way, by ID: the sweep leaves those sandboxes be. */
	const deliveringSigning = new Map<string, number>();

	const pushSigning = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.updateSigning === undefined) return;
		for (const sandbox of sandboxes) {
			if (sandbox.type !== "microvm") continue;
			deliveringSigning.set(sandbox.id, (deliveringSigning.get(sandbox.id) ?? 0) + 1);
			const work = (async () => {
				const current = await store.sandboxes.get(sandbox.id);
				if (current === undefined || !SIGNING_LIVE_STATES.has(current.state) || current.type !== "microvm") return;
				try {
					await deliverSigning(current);
				} catch (error) {
					if (!unenforceable(error)) throw error;
					// Its host doesn't support host-side Git signing: don't leave a running VM pretending signing applied.
					if (current.state === "running") {
						await enforceStop(current.id, UNSUPPORTED_SIGNING, true, current);
					}
				}
			})();
			keepGoing(
				work.catch(againSoon).finally(() => {
					const left = (deliveringSigning.get(sandbox.id) ?? 1) - 1;
					if (left > 0) deliveringSigning.set(sandbox.id, left);
					else deliveringSigning.delete(sandbox.id);
				}),
			);
		}
	};

	/** Moves every potentially live or booting sandbox of `environment` past its previous signing version and pushes to hosts. */
	async function pushEnvironmentSigning(
		environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">,
	): Promise<void> {
		const tracked = (await sandboxesWith(environment)).filter(
			(sandbox) => sandbox.state === "starting" || SIGNING_LIVE_STATES.has(sandbox.state),
		);
		const bumped = (
			await Promise.all(
				tracked.map(async (sandbox) => {
					const currentVersion = signingVersionOf(await environmentsOf(sandbox), sandbox.signingFloor) ?? 0;
					const floor = nextSecretsVersion(Math.max(currentVersion, environment.signingVersion ?? 0), now());
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						signingFloor: Math.max(floor, current.signingFloor ?? 0),
						egressRevision: later(current.egressRevision),
					}));
				}),
			)
		).filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
		pushSigning(bumped.filter((sandbox) => SIGNING_LIVE_STATES.has(sandbox.state)));
	}

	/**
	 * Refuses a change that needs its sandboxes' hosts to enforce egress grants or protected variables when one of them
	 * says it doesn't: it would drop them and carry on, and the change would show as applied. A sandbox on no host yet
	 * is placed only where they are enforced.
	 */
	async function requireEnforcing(sandboxes: readonly StoredSandbox[]): Promise<void> {
		const placed = sandboxes.filter(
			(sandbox) => sandbox.hostId !== undefined && (sandbox.state === "running" || sandbox.state === "starting"),
		);
		if (placed.length === 0) return;
		const { hosts } = await backend.capabilities();
		for (const sandbox of placed) {
			const host = hosts.find((each) => each.id === sandbox.hostId);
			// A backend that names no features (the stub) enforces what it is given however its sandboxes run.
			if (host?.features === undefined || host.features.includes(EGRESS_POLICY_FEATURE)) continue;
			throw new KantelError(
				"not_supported",
				`The sandbox ${sandbox.name}'s host (${host.name}) doesn't enforce egress grants or protected variables; upgrade its kantel-host first`,
			);
		}
	}

	async function requireSigningCapable(sandboxes: readonly StoredSandbox[]): Promise<void> {
		const placed = sandboxes.filter(
			(sandbox) =>
				sandbox.type === "microvm" &&
				sandbox.hostId !== undefined &&
				(sandbox.state === "running" || sandbox.state === "starting"),
		);
		if (placed.length === 0) return;
		const { hosts } = await backend.capabilities();
		for (const sandbox of placed) {
			const host = hosts.find((each) => each.id === sandbox.hostId);
			// A backend that names no features (the stub) accepts signing without host-feature checks.
			if (host?.features === undefined || host.features.includes(GIT_SIGNING_FEATURE)) continue;
			throw new KantelError(
				"not_supported",
				`The sandbox ${sandbox.name}'s host (${host.name}) doesn't support host-side Git signing; upgrade its kantel-host first`,
			);
		}
	}

	const egressEntryView = (entry: StoredEgressEntry): computeSchema.EgressEntry => ({
		id: entry.id,
		at: entry.at,
		method: entry.method,
		host: entry.host,
		port: entry.port,
		...(entry.path === undefined ? {} : { path: entry.path }),
		decision: entry.decision,
		...(entry.reason === undefined ? {} : { reason: entry.reason }),
		...(entry.rule === undefined ? {} : { rule: entry.rule }),
		...(entry.code === undefined ? {} : { code: entry.code }),
		swapped: [...entry.swapped],
		inspected: entry.inspected,
		...(entry.status === undefined ? {} : { status: entry.status }),
		bytesUp: entry.bytesUp,
		bytesDown: entry.bytesDown,
	});

	async function sandboxEgressView(sandbox: StoredSandbox, limit: number): Promise<computeSchema.SandboxEgress> {
		// Where to follow from first: what arrives as the log is read is then in it or in what follows.
		const arrivals = await store.egressReads.arrivals({ accountId: sandbox.accountId, sandboxId: sandbox.id });
		const [environments, log] = await Promise.all([
			environmentsOf(sandbox),
			egressPage(store.egressReads, [sandbox.id], { size: limit }),
		]);
		const resolution = resolved(environments);
		// One whose variable is gone, plain now or shadowed no longer resolves: it isn't protected any more.
		const protectedVariables: computeSchema.SandboxProtectedVariable[] = protectedWinners(sandbox, resolution).map(
			({ name, placeholder, winner }) => ({
				name,
				placeholderPrefix: placeholder.slice(0, PLACEHOLDER_PREFIX_CHARS),
				bindings: winner.item.bindings.map(copyBinding),
				environmentId: winner.environment.id,
			}),
		);
		const [first] = environments;
		return {
			sandboxId: sandbox.id,
			sandboxName: sandbox.name,
			accountId: sandbox.accountId,
			...(first === undefined ? {} : { environment: { id: first.id, name: first.name } }),
			environments: environments.map((environment) => ({ id: environment.id, name: environment.name })),
			protectedVariables,
			environmentGrants: resolution.grants.map(copyGrant),
			grants: (sandbox.grants ?? []).map(copyGrant),
			entries: log.items.map(egressEntryView),
			followCursor: encodeArrivals(arrivals),
		};
	}

	/**
	 * Prunes egress entries belonging to deleted or missing sandboxes once past `DELETED_EGRESS_RETENTION_MS`, walking
	 * by `seq` in bounded batches so historical backlogs drain smoothly without blocking the DO event loop.
	 */
	function sweepDeletedEgress(): void {
		if (pruningEgress) return;
		if (egressPruneSeq === 0 && now() - egressPrunedAt < HOUR_MS) return;
		pruningEgress = true;
		keepGoing(
			(async () => {
				try {
					const before = now() - DELETED_EGRESS_RETENTION_MS;
					for (let step = 0; step < EGRESS_PRUNE_BATCHES_PER_SWEEP && !closed.aborted; step += 1) {
						const result = await store.egressWrites.pruneDeleted(egressPruneSeq, before, EGRESS_PRUNE_BATCH);
						if (result.done) {
							egressPruneSeq = 0;
							egressPrunedAt = now();
							return;
						}
						egressPruneSeq = result.nextAfterSeq;
						if (step + 1 < EGRESS_PRUNE_BATCHES_PER_SWEEP) {
							await pauseUnlessClosed(EGRESS_PRUNE_PAUSE_MS);
						}
					}
				} catch {
					// Retried on the next sweep.
				} finally {
					pruningEgress = false;
				}
			})(),
			"egress-cleanup",
		);
	}

	return {
		environmentsOf,
		resolved,
		egressFor,
		backendEgressOf,
		sentSigningOf,
		bootEgressFor,
		bumpEgress,
		pushEgress,
		pushSigning,
		pushEnvironment,
		pushEnvironmentSigning,
		deliverEgress,
		deliverSigning,
		delivering,
		deliveringSigning,
		enforceStop,
		unenforceable,
		sandboxesWith,
		liveFrom,
		shadowsProtected,
		requireEnforcing,
		requireSigningCapable,
		hasPendingSigning,
		signingStateToken,
		markSigningApplied,
		sandboxEgressView,
		egressEntryView,
		sweepDeletedEgress,

		async protectedTable(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			// Only the host the sandbox is on: another host asking learns nothing, not even that it exists.
			if (sandbox === undefined || sandbox.state === "deleted" || sandbox.hostId !== hostId) return undefined;
			const environments = await environmentsOf(sandbox);
			// No environment left (deleted, or detached): nothing resolves, at a version past any it was given.
			if (environments.length === 0) return { version: Math.max(now(), sandbox.secretsFloor ?? 0), entries: [] };
			const entries: ProtectedEntry[] = [];
			for (const { name, placeholder, winner } of protectedWinners(sandbox, resolved(environments))) {
				const variable = winner.item;
				if (variable.sealed === undefined) continue;
				const value = await requireSealer().openText(variable.sealed, variableAad(winner.environment.id, name));
				entries.push({
					placeholder,
					name,
					value,
					bindings: variable.bindings.map((binding) => ({
						host: binding.host,
						pathPrefixes: [...(binding.pathPrefixes ?? [])],
						methods: [...(binding.methods ?? [])],
					})),
				});
			}
			return { version: secretsVersionOf(environments, sandbox.secretsFloor) ?? now(), entries };
		},

		async signingKey(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "deleted") return undefined;
			let allowedHost = sandbox.hostId === hostId;
			if (!allowedHost && sandbox.state === "starting" && backend.placedOn !== undefined) {
				allowedHost = (await backend.placedOn(sandbox.id).catch(() => undefined)) === hostId;
			}
			if (!allowedHost) return undefined;
			const environments = await environmentsOf(sandbox);
			const version = signingVersionOf(environments, sandbox.signingFloor) ?? now();
			const winner = resolved(environments).gitSigning;
			if (winner === undefined) return { version, enabled: false };
			const signing = winner.item;
			const sealer = requireSealer();
			const privateKey = await sealer.openText(signing.sealedKey, gitSigningAad(winner.environment.id, "privateKey"));
			const passphrase =
				signing.sealedPassphrase === undefined
					? undefined
					: await sealer.openText(signing.sealedPassphrase, gitSigningAad(winner.environment.id, "passphrase"));
			return {
				version,
				enabled: true,
				format: signing.format,
				keyId: signing.keyId,
				fingerprint: signing.fingerprint,
				allowedEmails: [...signing.allowedEmails],
				privateKey,
				...(passphrase === undefined ? {} : { passphrase }),
			};
		},

		async recordEgress(hostId, records) {
			const bySandbox = new Map<string, ReportedEgress[]>();
			for (const record of records) {
				if (typeof record?.sandboxId !== "string") continue;
				const batch = bySandbox.get(record.sandboxId) ?? [];
				batch.push(record);
				bySandbox.set(record.sandboxId, batch);
			}
			const sandboxes = await store.sandboxesRead([...bySandbox.keys()]);
			// A host reports only its own live sandboxes, in an open account; anything else is dropped.
			const own = sandboxes.filter((sandbox) => sandbox.hostId === hostId && sandbox.state !== "deleted");
			const open = await accountsOpen(unique(own.map((sandbox) => sandbox.accountId)));
			const at = now();
			const byAccount = new Map<string, StoredEgressEntry[]>();
			for (const sandbox of own) {
				if (!open.has(sandbox.accountId)) continue;
				const batch = bySandbox.get(sandbox.id)?.slice(-MAX_EGRESS_ENTRIES) ?? [];
				const entries = batch.map((record) => egressEntryFrom(record, sandbox, at));
				const added = byAccount.get(sandbox.accountId);
				if (added === undefined) byAccount.set(sandbox.accountId, entries);
				else for (const entry of entries) added.push(entry);
			}
			let failed: { readonly error: unknown } | undefined;
			try {
				for (const entries of byAccount.values()) await store.egressWrites.append(entries);
			} catch (error) {
				failed = { error };
			}
			for (const { id, accountId } of own) {
				if (byAccount.has(accountId)) grown(id, bySandbox.get(id)?.length ?? 0);
			}
			// Checked again once written (`accountOpen`): a report that lands as its account closes goes, and so does what one
			// that failed partway wrote, its error kept.
			try {
				const still = await accountsOpen([...byAccount.keys()]);
				const closing = own.filter(({ accountId }) => byAccount.has(accountId) && !still.has(accountId));
				for (const { id } of closing) await store.egressWrites.deleteForSandbox(id);
			} catch (error) {
				failed ??= { error };
			}
			if (failed !== undefined) throw failed.error;
		},

		async recordSigning(hostId, records) {
			const batch = records.slice(-100);
			for (const record of batch) {
				if (typeof record?.sandboxId !== "string" || record.sandboxId === "") continue;
				const sandbox = await store.sandboxes.get(record.sandboxId);
				if (sandbox === undefined || sandbox.state === "deleted" || sandbox.hostId !== hostId) continue;
				if (!(await accountOpen(sandbox.accountId))) continue;
				const type: EventType = record.allowed ? "sandbox.git_signed" : "sandbox.git_sign_refused";
				const format = record.format === "gpg" || record.format === "ssh" ? record.format : undefined;
				const objectType =
					record.objectType === "commit" || record.objectType === "tag" || record.objectType === "unknown"
						? record.objectType
						: undefined;
				await emit(type, sandbox.accountId, {
					sandbox,
					data: {
						...(format === undefined ? {} : { format }),
						...(typeof record.keyId === "string" && record.keyId !== "" ? { keyId: clip(record.keyId, 64) } : {}),
						...(typeof record.fingerprint === "string" && record.fingerprint !== ""
							? { fingerprint: clip(record.fingerprint, 128) }
							: {}),
						...(objectType === undefined ? {} : { objectType }),
						...(typeof record.committer === "string" && record.committer !== ""
							? { committer: clip(record.committer, 320) }
							: {}),
						...(typeof record.object === "string" && record.object !== "" ? { object: clip(record.object, 128) } : {}),
						...(typeof record.reason === "string" && record.reason !== "" ? { reason: clip(record.reason, 500) } : {}),
					},
				}).catch(() => undefined);
			}
		},
	};
}
