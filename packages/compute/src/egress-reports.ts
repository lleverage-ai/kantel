/**
 * What hosts report of their sandboxes: the requests and connections their egress proxies saw, kept as each sandbox's
 * log, trimmed to its newest, answered to the API and pruned once the sandbox is deleted; and the Git signings they
 * did or refused, which become events. Several logs read as one are `egress-log.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import type { AccountFence } from "./account-fence.ts";
import type { ReportedSigning, SandboxBackend } from "./backend.ts";
import { egressBehind } from "./egress-delivery.ts";
import { egressPage, encodeArrivals } from "./egress-log.ts";
import type { EgressResolver } from "./egress-resolution.ts";
import { copyBinding, copyGrant } from "./environment-forms.ts";
import { protectedWinners } from "./environment-resolution.ts";
import type { Events } from "./events.ts";
import type { ComputeStore, StoredEgressEntry, StoredSandbox, StoredSetting } from "./store.ts";
import { clip, HOUR_MS, randomId, unique } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type EventType = computeSchema.EventType;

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
/** Setting IDs keeping egress cleanup state across restarts and unannounced Durable Object evictions. */
const EGRESS_PRUNE_SETTING = "egressPrune";
const EGRESS_TRIM_SETTING = "egressTrimOwed";
/** How many of a placeholder's characters the API shows: `kph_` and 4 more, to tell it apart, never to use it. */
export const PLACEHOLDER_PREFIX_CHARS = 8;

interface PruneCursorState {
	readonly afterSeq: number;
	readonly completedAt: number;
}

function parsePruneState(raw: string | undefined): PruneCursorState {
	if (raw === undefined || raw === "") return { afterSeq: 0, completedAt: Number.NEGATIVE_INFINITY };
	try {
		const parsed = JSON.parse(raw) as { afterSeq?: unknown; completedAt?: unknown };
		const afterSeq =
			typeof parsed.afterSeq === "number" && Number.isSafeInteger(parsed.afterSeq) && parsed.afterSeq > 0
				? parsed.afterSeq
				: 0;
		const completedAt =
			typeof parsed.completedAt === "number" && Number.isFinite(parsed.completedAt)
				? parsed.completedAt
				: Number.NEGATIVE_INFINITY;
		return { afterSeq, completedAt };
	} catch {
		return { afterSeq: 0, completedAt: Number.NEGATIVE_INFINITY };
	}
}

function parseTrimOwed(raw: string | undefined): Record<string, number> {
	if (raw === undefined || raw === "") return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const out: Record<string, number> = {};
		for (const [id, dueAt] of Object.entries(parsed)) {
			if (typeof dueAt === "number" && Number.isFinite(dueAt)) out[id] = dueAt;
		}
		return out;
	} catch {
		return {};
	}
}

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

export interface EgressReportsOptions {
	readonly store: ComputeStore;
	readonly backend: Pick<SandboxBackend, "policyUpdates">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pauseUnlessClosed">;
	readonly fence: Pick<AccountFence, "accountOpen" | "accountsOpen">;
	readonly emit: Events["emit"];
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
	const { store, backend, now, emit } = options;
	const { closed, keepGoing, pauseUnlessClosed } = options.work;
	const { accountOpen, accountsOpen } = options.fence;
	const { environmentsOf, resolved } = options.resolver;

	/** Cursor and last completed full-pass time for background pruning of deleted sandboxes' egress rows. */
	let egressPruneLoaded = false;
	let egressPruneSeq = 0;
	let egressPrunedAt = Number.NEGATIVE_INFINITY;
	let pruningEgress = false;

	/** How many entries each sandbox's log was given here since it was last trimmed. */
	const untrimmed = new Map<string, number>();
	/** Sandboxes already recorded in `EGRESS_TRIM_SETTING` in the current trim cycle, so repeated reports don't rewrite it. */
	const notedOwed = new Set<string>();
	let trimming: ReturnType<typeof setTimeout> | undefined;

	/** Updates a `settings` entry atomically without throwing on transient contention. */
	async function updateSetting(
		id: StoredSetting["id"],
		change: (current: string | undefined) => string | undefined,
	): Promise<void> {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const existing = await store.settings.get(id);
			const nextValue = change(existing?.value);
			if (nextValue === undefined) return;
			const record: StoredSetting = { id, value: nextValue, updatedAt: now(), updatedBy: "gateway" };
			if (existing === undefined) {
				if (await store.settings.insert(record)) return;
				continue;
			}
			const written = await store.settings.update(
				id,
				(latest) => {
					const updated = change(latest.value);
					return updated === undefined ? undefined : { ...record, value: updated };
				},
				existing,
			);
			if (written !== undefined) return;
		}
	}

	/** Records deferred trim deadlines once per sandbox per cycle so unannounced DO evictions never forget owed trims. */
	async function recordOwedTrims(sandboxIds: readonly string[], dueAt: number): Promise<void> {
		if (sandboxIds.length === 0) return;
		await updateSetting(EGRESS_TRIM_SETTING, (raw) => {
			const owed = parseTrimOwed(raw);
			let changed = false;
			for (const id of sandboxIds) {
				if (owed[id] === undefined) {
					owed[id] = dueAt;
					changed = true;
				}
			}
			return changed ? JSON.stringify(owed) : undefined;
		});
		for (const id of sandboxIds) notedOwed.add(id);
	}

	/** Clears sandbox IDs whose trims have landed from `EGRESS_TRIM_SETTING` (zero writes when none were recorded). */
	async function clearOwedTrims(sandboxIds: readonly string[]): Promise<void> {
		if (sandboxIds.length === 0) return;
		await updateSetting(EGRESS_TRIM_SETTING, (raw) => {
			if (raw === undefined || raw === "") return undefined;
			const owed = parseTrimOwed(raw);
			let changed = false;
			for (const id of sandboxIds) {
				if (id in owed) {
					delete owed[id];
					changed = true;
				}
			}
			if (!changed) return undefined;
			return Object.keys(owed).length === 0 ? "" : JSON.stringify(owed);
		});
	}

	/** Trims these logs, one after another. One that fails is tried again with the next. */
	async function trimLogs(sandboxIds: readonly string[]): Promise<void> {
		let failed: { readonly error: unknown } | undefined;
		const succeeded: string[] = [];
		for (const sandboxId of sandboxIds) {
			untrimmed.delete(sandboxId);
			try {
				await store.egressWrites.trim(sandboxId, MAX_EGRESS_ENTRIES);
				notedOwed.delete(sandboxId);
				succeeded.push(sandboxId);
			} catch (error) {
				failed = { error };
				if (!closed.aborted) grown(sandboxId, 0);
			}
		}
		if (succeeded.length > 0) await clearOwedTrims(succeeded).catch(() => undefined);
		if (failed !== undefined) throw failed.error;
	}
	/**
	 * Marks a log as having `count` more entries: trims immediately once `EGRESS_TRIM_ENTRIES` accumulate (or while
	 * closing), otherwise schedules the deferred trim timer and returns whether the sandbox needs persisting as owed.
	 */
	function grown(sandboxId: string, count: number): boolean {
		const total = (untrimmed.get(sandboxId) ?? 0) + count;
		untrimmed.set(sandboxId, total);
		if (closed.aborted || total >= EGRESS_TRIM_ENTRIES) {
			keepGoing(trimLogs([sandboxId]), "egress-trim");
			return false;
		}
		trimming ??= setTimeout(trimGrown, EGRESS_TRIM_MS);
		return !notedOwed.has(sandboxId);
	}
	function trimGrown(): void {
		if (trimming !== undefined) clearTimeout(trimming);
		trimming = undefined;
		if (untrimmed.size === 0) return;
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
			...(sandbox.state === "running" && backend.policyUpdates !== undefined && egressBehind(sandbox)
				? { pending: true }
				: {}),
		};
	}

	/**
	 * Flushes local and persisted overdue egress trims, and prunes egress entries belonging to deleted or missing
	 * sandboxes once past `DELETED_EGRESS_RETENTION_MS`. Persists the pruning cursor in `store.settings` once per sweep
	 * (not per row) so restarts and unannounced Durable Object evictions resume where the last pass stopped.
	 */
	function sweepDeletedEgress(): void {
		// Flush any local deferred trims during the sweep so a Durable Object alarm settles them before going idle.
		if (untrimmed.size > 0) trimGrown();
		if (pruningEgress) return;
		pruningEgress = true;
		keepGoing(
			(async () => {
				try {
					const at = now();
					// Trim any sandboxes whose deferred trim deadline elapsed across an unannounced eviction or crash.
					const owedSetting = await store.settings.get(EGRESS_TRIM_SETTING);
					if (owedSetting !== undefined && owedSetting.value !== "") {
						const overdue = Object.entries(parseTrimOwed(owedSetting.value))
							.filter(([, dueAt]) => dueAt <= at)
							.map(([sandboxId]) => sandboxId);
						if (overdue.length > 0 && !closed.aborted) {
							await trimLogs(overdue).catch(() => undefined);
						}
					}

					if (egressPruneLoaded && egressPruneSeq === 0 && at - egressPrunedAt < HOUR_MS) return;
					const stored = parsePruneState((await store.settings.get(EGRESS_PRUNE_SETTING))?.value);
					egressPruneLoaded = true;
					egressPruneSeq = stored.afterSeq;
					egressPrunedAt = stored.completedAt;
					if (egressPruneSeq === 0 && at - egressPrunedAt < HOUR_MS) return;

					const startedCompletedAt = stored.completedAt;
					let cursor = stored.afterSeq;
					let completedAt = stored.completedAt;
					let progressed = false;
					let finished = false;
					const before = now() - DELETED_EGRESS_RETENTION_MS;
					try {
						for (let step = 0; step < EGRESS_PRUNE_BATCHES_PER_SWEEP && !closed.aborted; step += 1) {
							const result = await store.egressWrites.pruneDeleted(cursor, before, EGRESS_PRUNE_BATCH);
							progressed = true;
							if (result.done) {
								cursor = 0;
								completedAt = now();
								finished = true;
								break;
							}
							cursor = result.nextAfterSeq;
							if (step + 1 < EGRESS_PRUNE_BATCHES_PER_SWEEP) {
								await pauseUnlessClosed(EGRESS_PRUNE_PAUSE_MS);
							}
						}
					} finally {
						if (progressed) {
							egressPruneSeq = cursor;
							egressPrunedAt = completedAt;
							await updateSetting(EGRESS_PRUNE_SETTING, (raw) => {
								const latest = parsePruneState(raw);
								// Never overwrite a newer completed pass written by another replica.
								if (latest.completedAt > startedCompletedAt) return undefined;
								const nextState: PruneCursorState = finished
									? { afterSeq: 0, completedAt: Math.max(latest.completedAt, completedAt) }
									: { afterSeq: Math.max(latest.afterSeq, cursor), completedAt: latest.completedAt };
								const serialised = JSON.stringify({
									afterSeq: nextState.afterSeq,
									...(Number.isFinite(nextState.completedAt) ? { completedAt: nextState.completedAt } : {}),
								});
								return raw === serialised ? undefined : serialised;
							}).catch(() => undefined);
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
			// Checked again once written (`accountOpen`): a report that lands as its account closes goes, and so does what one
			// that failed partway wrote, its error kept.
			const closingIds = new Set<string>();
			try {
				const still = await accountsOpen([...byAccount.keys()]);
				const closing = own.filter(({ accountId }) => byAccount.has(accountId) && !still.has(accountId));
				for (const { id } of closing) {
					closingIds.add(id);
					await store.egressWrites.deleteForSandbox(id);
				}
			} catch (error) {
				failed ??= { error };
			}
			const newlyOwed: string[] = [];
			for (const { id, accountId } of own) {
				if (byAccount.has(accountId) && !closingIds.has(id)) {
					if (grown(id, bySandbox.get(id)?.length ?? 0)) newlyOwed.push(id);
				}
			}
			if (newlyOwed.length > 0) {
				await recordOwedTrims(newlyOwed, at + EGRESS_TRIM_MS).catch(() => undefined);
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
