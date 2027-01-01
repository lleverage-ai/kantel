/**
 * What hosts report of their sandboxes: the requests and connections their egress proxies saw, kept as each sandbox's
 * log, trimmed to its newest, answered to the API and pruned once the sandbox is deleted; and the Git signings they
 * did or refused, which become events. Several logs read as one are `egress-log.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import type { AccountFence } from "../accounts/account-fence.ts";
import type { ReportedSigning, SandboxBackend } from "../backend.ts";
import { copyBinding, copyGrant } from "../environments/environment-forms.ts";
import { protectedWinners } from "../environments/environment-resolution.ts";
import type { EmittedEvent, Events } from "../events.ts";
import { isHeardOfSigning, isServedBy, SIGNED_AHEAD_MS, signedBefore } from "../hosts/serving-host.ts";
import type { ComputeStore, ReadSandbox, StoredEgressEntry, StoredSandbox, StoredSetting } from "../store.ts";
import { clip, DAY_MS, HOUR_MS, randomId, sha256Hex, unique } from "../util.ts";
import type { GatewayWork } from "../work.ts";
import { rulesPending } from "./egress-delivery.ts";
import { egressPage, encodeArrivals } from "./egress-log.ts";
import type { EgressResolver } from "./egress-resolution.ts";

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
	readonly variable?: string;
	readonly noRule?: boolean;
	readonly swapped: readonly string[];
	readonly inspected: boolean;
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}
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
/** How long ago a host may say it signed: it keeps what it did until it is told of, so older is of a clock that isn't set. */
const SIGNED_AGO_MS = 365 * DAY_MS;
/** About how many of a host's decisions that can't be placed are written to the log an hour: as many as a host keeps. */
const UNPLACED_AN_HOUR = 1000;
/** How many of a placeholder's characters the API shows: `kph_` and 4 more, to tell it apart, never to use it. */
export const PLACEHOLDER_PREFIX_CHARS = 8;

const whole = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

/** The ID of the event of a host's decision `id` for a sandbox: the same each time it is reported, and no other host's. */
const signingEventId = async (hostId: string, sandboxId: string, id: string): Promise<string> =>
	`evt_${(await sha256Hex(JSON.stringify([hostId, sandboxId, id]))).slice(0, 24)}`;

/** A host's signing decision for `sandbox` as its event, checked field by field as a log entry is. */
async function signingEventFrom(
	hostId: string,
	record: ReportedSigning,
	sandbox: ReadSandbox,
	now: number,
): Promise<EmittedEvent> {
	const text = (value: unknown, length: number): string | undefined =>
		typeof value === "string" && value !== "" ? clip(value, length) : undefined;
	const { at, id } = record;
	const named = typeof id === "string" && id !== "" && id.length <= 128;
	const sane = Number.isSafeInteger(at) && at >= now - SIGNED_AGO_MS && at <= now + SIGNED_AHEAD_MS;
	const format = record.format === "gpg" || record.format === "ssh" ? record.format : undefined;
	const objectType =
		record.objectType === "commit" || record.objectType === "tag" || record.objectType === "unknown"
			? record.objectType
			: undefined;
	const keyId = text(record.keyId, 64);
	const fingerprint = text(record.fingerprint, 128);
	const committer = text(record.committer, 320);
	const object = text(record.object, 128);
	const reason = text(record.reason, 500);
	return {
		id: named ? await signingEventId(hostId, sandbox.id, id) : randomId("evt"),
		type: record.allowed ? "sandbox.git_signed" : "sandbox.git_sign_refused",
		sandbox,
		data: {
			...(sane ? { occurredAt: at } : {}),
			...(format === undefined ? {} : { format }),
			...(keyId === undefined ? {} : { keyId }),
			...(fingerprint === undefined ? {} : { fingerprint }),
			...(objectType === undefined ? {} : { objectType }),
			...(committer === undefined ? {} : { committer }),
			...(object === undefined ? {} : { object }),
			...(reason === undefined ? {} : { reason }),
		},
	};
}

/**
 * A decision as the log has it: which it was, by which key, of what. Not its committer nor its reason, which a sandbox may
 * have written: the object names the one, and neither belongs in a log.
 */
function unplacedText(record: ReportedSigning): string {
	const { id, sandboxId, at, allowed, format, keyId, fingerprint, objectType, object } = record;
	const said = Object.entries({ id, sandboxId, at, allowed, format, keyId, fingerprint, objectType, object });
	// A host's word, so each is only what a log line can hold.
	const kept = said.flatMap(([name, value]: [string, unknown]) =>
		typeof value === "string" ? [[name, clip(value, 128)]] : typeof value === "object" ? [] : [[name, value]],
	);
	return JSON.stringify(Object.fromEntries(kept));
}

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
	const variable = text(record.variable, 255);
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
		...(variable === undefined ? {} : { variable }),
		...(record.noRule === true ? { noRule: true } : {}),
		swapped: swapped.filter((name): name is string => typeof name === "string").map((name) => clip(name, 255)),
		inspected: record.inspected === true,
		...(status === 0 ? {} : { status }),
		bytesUp: whole(record.bytesUp),
		bytesDown: whole(record.bytesDown),
	};
}

export interface EgressReportsOptions {
	readonly store: ComputeStore;
	readonly backend: Pick<SandboxBackend, "policyUpdates" | "scheduler">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	readonly fence: Pick<AccountFence, "accountsOpen">;
	readonly emitEach: Events["emitEach"];
	readonly resolver: Pick<EgressResolver, "environmentsOf" | "resolved">;
}

export interface EgressReports {
	sandboxEgressView(sandbox: StoredSandbox, limit: number): Promise<computeSchema.SandboxEgress>;
	egressEntryView(entry: StoredEgressEntry): computeSchema.EgressEntry;
	sweepDeletedEgress(): void;

	// What a host reports over its link: each is `ComputeService`'s method of its name.
	recordEgress(hostId: string, records: readonly ReportedEgress[]): Promise<void>;
	recordSigning(hostId: string, records: readonly ReportedSigning[]): Promise<void>;
}

export function createEgressReports(options: EgressReportsOptions): EgressReports {
	const { store, backend, now, emitEach } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	const { accountsOpen } = options.fence;
	const { environmentsOf, resolved } = options.resolver;

	/** When the last full pass over deleted sandboxes' egress rows ended, as far as this gateway knows (`pruneDeletedEgress`). */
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
		...(entry.variable === undefined ? {} : { variable: entry.variable }),
		...(entry.noRule === undefined ? {} : { noRule: entry.noRule }),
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
			...(rulesPending(backend, sandbox) ? { pending: true } : {}),
		};
	}

	/**
	 * Goes on with the pass over every egress entry, a few batches by `seq`, from where any gateway left it: a pass takes
	 * many sweeps, and a Durable Object may not last as long. Where two go on at once, the first to say how far it got is
	 * the one followed.
	 */
	async function pruneDeletedEgress(): Promise<void> {
		const last = await store.settings.get("egressPrune");
		let after = Number(last?.value ?? 0);
		if (!Number.isSafeInteger(after) || after < 0) after = 0;
		if (after === 0 && last !== undefined && Math.abs(now() - last.updatedAt) < HOUR_MS) {
			egressPrunedAt = last.updatedAt;
			return;
		}
		const before = now() - DELETED_EGRESS_RETENTION_MS;
		// Closed by now, it has gone over nothing, which isn't a pass that ended.
		if (closed.aborted) return;
		for (let step = 0; step < EGRESS_PRUNE_BATCHES_PER_SWEEP && !closed.aborted; step += 1) {
			if (step > 0) await pauseUnlessClosed(EGRESS_PRUNE_PAUSE_MS);
			const result = await store.egressWrites.pruneDeleted(after, before, EGRESS_PRUNE_BATCH);
			after = result.done ? 0 : result.nextAfterSeq;
			if (result.done) break;
		}
		const reached: StoredSetting = { id: "egressPrune", value: String(after), updatedAt: now(), updatedBy: "gateway" };
		if (last === undefined) await store.settings.insert(reached);
		else {
			const unmoved = (latest: StoredSetting) => latest.value === last.value && latest.updatedAt === last.updatedAt;
			await store.settings.update(reached.id, (latest) => (unmoved(latest) ? reached : undefined), last);
		}
		if (after === 0) egressPrunedAt = reached.updatedAt;
	}

	/**
	 * Prunes egress entries belonging to deleted or missing sandboxes once past `DELETED_EGRESS_RETENTION_MS`, in bounded
	 * batches so historical backlogs drain smoothly without blocking the DO event loop: a full pass, then none for an hour.
	 */
	function sweepDeletedEgress(): void {
		if (pruningEgress || Math.abs(now() - egressPrunedAt) < HOUR_MS) return;
		pruningEgress = true;
		keepGoing(
			(async () => {
				try {
					await pruneDeletedEgress();
				} catch {
					// Retried on the next sweep.
				} finally {
					pruningEgress = false;
				}
			})(),
			"egress-cleanup",
		);
	}

	/**
	 * Those of `sandboxIds` that `hostId` serves, in one batch. Where a sandbox is placed is asked only of one that is
	 * starting or being lost (`isServedBy`).
	 */
	async function ownSandboxes(hostId: string, sandboxIds: readonly string[]): Promise<ReadSandbox[]> {
		if (sandboxIds.length === 0) return [];
		const sandboxes = await store.sandboxesRead(sandboxIds);
		// A host reports only the sandboxes it serves; anything else is dropped.
		const served = await Promise.all(sandboxes.map((sandbox) => isServedBy(backend, hostId, sandbox)));
		return sandboxes.filter((_, at) => served[at]);
	}

	/** How many decisions each host had written by `logUnplaced` in the hour since `since`. */
	const unplacedOf = new Map<string, { readonly since: number; written: number }>();
	/**
	 * Writes each decision no sandbox's record bears out to the gateway's log, for its operator: the host lets go of it once
	 * it is acknowledged, and it may be right (the sandbox moved on since, or the host's clock is out). It is no event, as
	 * the account would take it for a fact. A host has so many written an hour; past that it fails, so the host keeps them.
	 */
	function logUnplaced(hostId: string, records: readonly ReportedSigning[]): void {
		const last = unplacedOf.get(hostId);
		const lately = last !== undefined && Math.abs(now() - last.since) < HOUR_MS ? last : { since: now(), written: 0 };
		unplacedOf.set(hostId, lately);
		if (lately.written >= UNPLACED_AN_HOUR) {
			throw new Error(`Host ${hostId} reported more Git signing decisions to log than are written in an hour`);
		}
		for (const record of records) {
			console.warn(
				`kantel: host ${hostId} reported a Git signing decision its sandbox's record doesn't bear out: ${unplacedText(record)}`,
			);
		}
		lately.written += records.length;
		if (lately.written >= UNPLACED_AN_HOUR) {
			console.warn(
				`kantel: host ${hostId} has had ${lately.written} of those written this hour: it is asked to keep any more`,
			);
		}
	}

	return {
		sandboxEgressView,
		egressEntryView,
		sweepDeletedEgress,

		async recordEgress(hostId, records) {
			const bySandbox = new Map<string, ReportedEgress[]>();
			for (const record of records) {
				if (typeof record?.sandboxId !== "string") continue;
				const batch = bySandbox.get(record.sandboxId) ?? [];
				batch.push(record);
				bySandbox.set(record.sandboxId, batch);
			}
			const own = await ownSandboxes(hostId, [...bySandbox.keys()]);
			if (own.length === 0) return;
			const at = now();
			const byAccount = new Map<string, StoredEgressEntry[]>();
			for (const sandbox of own) {
				const batch = bySandbox.get(sandbox.id)?.slice(-MAX_EGRESS_ENTRIES) ?? [];
				const entries = batch.map((record) => egressEntryFrom(record, sandbox, at));
				const added = byAccount.get(sandbox.accountId);
				if (added === undefined) byAccount.set(sandbox.accountId, entries);
				else for (const entry of entries) added.push(entry);
			}
			// `egressWrites.append` checks that the account is open inside the write itself, avoiding separate account reads.
			const written = new Set<string>();
			try {
				for (const [accountId, entries] of byAccount) {
					// One that fails may have been written all the same.
					written.add(accountId);
					if (!(await store.egressWrites.append(entries))) written.delete(accountId);
				}
			} finally {
				for (const { id, accountId } of own) {
					if (written.has(accountId)) grown(id, bySandbox.get(id)?.length ?? 0);
				}
			}
		},

		async recordSigning(hostId, records) {
			const valid = records
				.slice(-100)
				.filter((record) => typeof record?.sandboxId === "string" && record.sandboxId !== "");
			if (valid.length === 0) return;
			const sandboxes = await store.sandboxesRead(unique(valid.map((record) => record.sandboxId)));
			const heard = await Promise.all(sandboxes.map((sandbox) => isHeardOfSigning(backend, hostId, sandbox)));
			const own = new Map(sandboxes.map((sandbox, at) => [sandbox.id, { sandbox, heard: heard[at] === true }]));
			const taken: { readonly record: ReportedSigning; readonly sandbox: ReadSandbox }[] = [];
			const unplaced: ReportedSigning[] = [];
			for (const record of valid) {
				const its = own.get(record.sandboxId);
				if (its !== undefined && (its.heard || signedBefore(hostId, its.sandbox, record.at))) {
					taken.push({ record, sandbox: its.sandbox });
				} else unplaced.push(record);
			}
			const accountIds = unique(taken.map(({ sandbox }) => sandbox.accountId));
			const open = accountIds.length === 0 ? new Set<string>() : await accountsOpen(accountIds);
			// Each account's events by their IDs: one reported twice in a batch is one.
			const byAccount = new Map<string, Map<string, EmittedEvent>>();
			for (const { record, sandbox } of taken) {
				if (!open.has(sandbox.accountId)) continue;
				const said = byAccount.get(sandbox.accountId) ?? new Map<string, EmittedEvent>();
				byAccount.set(sandbox.accountId, said);
				const event = await signingEventFrom(hostId, record, sandbox, now());
				if (!said.has(event.id)) said.set(event.id, event);
			}
			const failures: unknown[] = [];
			for (const [accountId, said] of byAccount) {
				// Another account's are stored all the same: only what failed is missing should the host never report it again.
				await emitEach(accountId, [...said.values()]).catch((error: unknown) => failures.push(error));
			}
			if (failures.length > 0) throw failures[0];
			// Last, as a batch that fails comes again whole.
			if (unplaced.length > 0) logUnplaced(hostId, unplaced);
		},
	};
}
