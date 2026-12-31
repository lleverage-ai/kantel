/**
 * OpenTelemetry export over OTLP/HTTP with JSON bodies, with no dependencies: each account's lifecycle events become
 * log records (`POST <endpoint>/v1/logs`) and its sandboxes' usage becomes metrics (`POST <endpoint>/v1/metrics`:
 * gauges `kantel.sandbox.cpu` and `kantel.sandbox.memory_bytes`, the sum `kantel.sandbox.running_seconds`). Records
 * are batched per account and sent on `flush` (a timer's, or a test's), to the endpoint, headers and signals the account
 * set (`PutTelemetryBody`); the outcome is kept as the export's `lastExport`.
 */
import type { computeSchema } from "@kantel/api";
import { createOutbound, type Outbound } from "./outbound.ts";
import type { Collection, ComputeStore, StoredTelemetry } from "./store.ts";
import { createStoredSecrets, type StoredSecrets } from "./stored-secrets.ts";

export type TelemetrySignal = "metrics" | "logs";

/** A reading of one running sandbox, for the metrics export. */
export interface TelemetryUsageSample {
	readonly accountId: string;
	readonly sandboxId: string;
	readonly sandboxType: computeSchema.SandboxType;
	/** CPU utilisation, 0 to 1. */
	readonly cpu: number;
	readonly memoryBytes: number;
	/** Its running time so far, cumulative. */
	readonly runningSeconds: number;
	/** When it was read, epoch milliseconds. */
	readonly at: number;
	/** When it started running, for the sum's start time. */
	readonly startedAt?: number;
}

/** A lifecycle event and its sandbox's type, for the logs export. */
export interface TelemetryLogEntry {
	readonly event: computeSchema.Event;
	readonly sandboxType?: computeSchema.SandboxType;
}

/** Where to send an export. */
export interface TelemetryTarget {
	readonly endpoint: string;
	readonly headers: { readonly [name: string]: string };
	readonly signals: readonly TelemetrySignal[];
}

/** What a collector answered. */
export interface TelemetryResult {
	readonly ok: boolean;
	readonly status?: number;
	readonly error?: string;
}

export interface TelemetryExporterOptions {
	readonly store: ComputeStore;
	/** The guard exports are sent through. Default one over `fetch`. */
	readonly outbound?: Outbound;
	/** Opens exports' header values. Default one that reads only those in the clear. */
	readonly secrets?: Pick<StoredSecrets, "telemetry">;
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	/** Default `Date.now`. */
	readonly now?: () => number;
	/** Default 10 000. */
	readonly timeoutMs?: number;
	/** Reads the running sandboxes' usage at each flush, and answers that of the accounts whose metrics are exported. */
	readonly collect?: (accountIds: ReadonlySet<string>) => Promise<readonly TelemetryUsageSample[]>;
}

export interface TelemetryExporter {
	/** Queues an event as a log record for its account, if it exports logs. */
	record(entry: TelemetryLogEntry): void;
	/** Queues a usage reading for its account's metrics, if it exports metrics. */
	recordUsage(sample: TelemetryUsageSample): void;
	/** Notes a change to an account's telemetry settings made on this gateway (`undefined` when deleted), so it counts at once. */
	note(accountId: string, signals: readonly TelemetrySignal[] | undefined): void;
	/** Sends every account's queued records (and fresh usage, with `collect`) now. */
	flush(): Promise<void>;
	/** Sends an empty export to a target, as saving it does, and answers what the collector said. */
	test(target: TelemetryTarget): Promise<TelemetryResult>;
	/** Flushes every `intervalMs` (default 60 000) until `stop`. */
	start(intervalMs?: number): void;
	stop(): void;
}

type AnyValue = { readonly stringValue: string } | { readonly doubleValue: number } | { readonly intValue: string };
interface KeyValue {
	readonly key: string;
	readonly value: AnyValue;
}

const text = (key: string, value: string): KeyValue => ({ key, value: { stringValue: value } });
/** Epoch milliseconds as OTLP's nanoseconds, a decimal string. */
const nanos = (ms: number): string => `${Math.round(ms)}000000`;
const SCOPE = { name: "kantel.compute", version: "0" };
/** The most records queued for one account per signal between flushes; older ones of that account are dropped. */
export const MAX_QUEUED_PER_ACCOUNT = 1_000;
/** The most records queued across all accounts per signal; when full, the largest queue drops its oldest. */
export const MAX_QUEUED_TOTAL = 10_000;
/** How often the exporting-accounts list is refreshed in the background so another gateway's changes count within a minute. */
export const TELEMETRY_REFRESH_MS = 60_000;
/** Wait before retrying a failed background refresh on `record`. */
const RETRY_LOAD_MS = 5_000;
/** How many accounts are sent side by side in one flush. */
const MAX_CONCURRENT_EXPORTS = 16;

const resource = (accountId: string) => ({
	attributes: [text("service.name", "kantel"), text("kantel.account.id", accountId)],
});

function severityOf(type: computeSchema.EventType): { readonly severityNumber: number; readonly severityText: string } {
	if (type === "sandbox.error") return { severityNumber: 17, severityText: "ERROR" };
	if (type === "sandbox.degraded" || type === "sandbox.oom_kill" || type === "sandbox.git_sign_refused") {
		return { severityNumber: 13, severityText: "WARN" };
	}
	return { severityNumber: 9, severityText: "INFO" };
}

/** The OTLP/JSON logs body for one account's events. */
export function otlpLogs(accountId: string, entries: readonly TelemetryLogEntry[]) {
	return {
		resourceLogs: [
			{
				resource: resource(accountId),
				scopeLogs: [
					{
						scope: SCOPE,
						logRecords: entries.map(({ event, sandboxType }) => ({
							timeUnixNano: nanos(event.createdAt),
							observedTimeUnixNano: nanos(event.createdAt),
							...severityOf(event.type),
							body: { stringValue: event.type },
							attributes: [
								text("event.name", event.type),
								text("kantel.event.id", event.id),
								...(event.sandboxId === undefined ? [] : [text("kantel.sandbox.id", event.sandboxId)]),
								...(sandboxType === undefined ? [] : [text("kantel.sandbox.type", sandboxType)]),
								...(event.snapshotId === undefined ? [] : [text("kantel.snapshot.id", event.snapshotId)]),
								...(event.data.state === undefined ? [] : [text("kantel.sandbox.state", event.data.state)]),
								...(event.data.reason === undefined ? [] : [text("kantel.reason", event.data.reason)]),
							],
						})),
					},
				],
			},
		],
	};
}

/** The OTLP/JSON metrics body for one account's usage readings. */
export function otlpMetrics(accountId: string, samples: readonly TelemetryUsageSample[]) {
	const attributes = (sample: TelemetryUsageSample) => [
		text("kantel.sandbox.id", sample.sandboxId),
		text("kantel.sandbox.type", sample.sandboxType),
	];
	return {
		resourceMetrics: [
			{
				resource: resource(accountId),
				scopeMetrics: [
					{
						scope: SCOPE,
						metrics: [
							{
								name: "kantel.sandbox.cpu",
								unit: "1",
								description: "CPU utilisation, 0 to 1.",
								gauge: {
									dataPoints: samples.map((sample) => ({
										timeUnixNano: nanos(sample.at),
										asDouble: sample.cpu,
										attributes: attributes(sample),
									})),
								},
							},
							{
								name: "kantel.sandbox.memory_bytes",
								unit: "By",
								description: "Memory in use.",
								gauge: {
									dataPoints: samples.map((sample) => ({
										timeUnixNano: nanos(sample.at),
										asInt: String(Math.round(sample.memoryBytes)),
										attributes: attributes(sample),
									})),
								},
							},
							{
								name: "kantel.sandbox.running_seconds",
								unit: "s",
								description: "Running time, cumulative.",
								sum: {
									aggregationTemporality: 2,
									isMonotonic: true,
									dataPoints: samples.map((sample) => ({
										startTimeUnixNano: nanos(sample.startedAt ?? sample.at),
										timeUnixNano: nanos(sample.at),
										asDouble: sample.runningSeconds,
										attributes: attributes(sample),
									})),
								},
							},
						],
					},
				],
			},
		],
	};
}

interface AccountQueue<T> {
	items: (T | undefined)[];
	head: number;
}

/**
 * Per-account FIFO queues with both a per-account cap and a total cap across all accounts. A busy account drops its
 * own oldest records first; when total memory hits the cap, the largest queue drops its oldest so a noisy account
 * never pushes out a quiet one.
 */
function createBoundedQueues<T>(perAccount: number, maxTotal: number) {
	const queues = new Map<string, AccountQueue<T>>();
	let total = 0;

	const sizeOf = (queue: AccountQueue<T>): number => queue.items.length - queue.head;

	function dropOldest(accountId: string, queue: AccountQueue<T>): void {
		queue.items[queue.head] = undefined;
		queue.head += 1;
		total -= 1;
		if (queue.head >= queue.items.length) {
			queues.delete(accountId);
			return;
		}
		if (queue.head >= 64 && queue.head * 2 >= queue.items.length) {
			queue.items = queue.items.slice(queue.head);
			queue.head = 0;
		}
	}

	function evictLargest(): void {
		let victimId: string | undefined;
		let victimQueue: AccountQueue<T> | undefined;
		let largest = 0;
		for (const [accountId, queue] of queues) {
			const size = sizeOf(queue);
			if (size > largest) {
				largest = size;
				victimId = accountId;
				victimQueue = queue;
			}
		}
		if (victimId !== undefined && victimQueue !== undefined) dropOldest(victimId, victimQueue);
	}

	return {
		push(accountId: string, item: T): void {
			const existing = queues.get(accountId);
			if (existing !== undefined) {
				if (sizeOf(existing) >= perAccount) dropOldest(accountId, existing);
				else if (total >= maxTotal) evictLargest();
				const target = queues.get(accountId);
				if (target !== undefined) {
					target.items.push(item);
					total += 1;
					return;
				}
			} else if (total >= maxTotal) {
				evictLargest();
			}
			queues.set(accountId, { items: [item], head: 0 });
			total += 1;
		},
		delete(accountId: string): void {
			const queue = queues.get(accountId);
			if (queue === undefined) return;
			total -= sizeOf(queue);
			queues.delete(accountId);
		},
		retain(keep: (accountId: string) => boolean): void {
			for (const [accountId, queue] of queues) {
				if (keep(accountId)) continue;
				total -= sizeOf(queue);
				queues.delete(accountId);
			}
		},
		take(): Map<string, T[]> {
			const taken = new Map<string, T[]>();
			for (const [accountId, queue] of queues) {
				taken.set(accountId, queue.items.slice(queue.head) as T[]);
			}
			queues.clear();
			total = 0;
			return taken;
		},
	};
}

function sameSignals(
	a: ReadonlySet<TelemetrySignal> | undefined,
	b: ReadonlySet<TelemetrySignal> | undefined,
): boolean {
	if (a === undefined || b === undefined) return a === b;
	if (a.size !== b.size) return false;
	for (const signal of a) if (!b.has(signal)) return false;
	return true;
}

async function runBounded<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const item = items[next++]!;
			try {
				await run(item);
			} catch {
				// One account's failure (such as a closed account's store conflict) must not hold up another's export.
			}
		}
	});
	await Promise.all(workers);
}

/** Watches writes to `telemetry` so every change made through this gateway is told to `onChange` at once. */
export function watchTelemetry(
	telemetry: Collection<StoredTelemetry>,
	onChange: (accountId: string, signals: readonly TelemetrySignal[] | undefined) => void,
): Collection<StoredTelemetry> {
	return {
		get: (id) => telemetry.get(id),
		list: (where, anyOf) => telemetry.list(where, anyOf),
		listNewest: (where, options) => telemetry.listNewest(where, options),
		async put(record) {
			await telemetry.put(record);
			onChange(record.accountId, record.signals);
		},
		async insert(record) {
			const inserted = await telemetry.insert(record);
			if (inserted) onChange(record.accountId, record.signals);
			return inserted;
		},
		async update(id, change, expected) {
			const updated = await telemetry.update(id, change, expected);
			if (updated !== undefined) onChange(updated.accountId, updated.signals);
			return updated;
		},
		async delete(id) {
			const deleted = await telemetry.delete(id);
			onChange(id, undefined);
			return deleted;
		},
		async deleteIf(id, should) {
			const deleted = await telemetry.deleteIf(id, should);
			if (deleted) onChange(id, undefined);
			return deleted;
		},
	};
}

function withoutTrailingSlashes(url: string): string {
	let end = url.length;
	while (end > 0 && url[end - 1] === "/") end -= 1;
	return url.slice(0, end);
}

/** The exporter of every account's telemetry to its OTLP endpoint. */
export function createTelemetryExporter(options: TelemetryExporterOptions): TelemetryExporter {
	const { store } = options;
	const secrets = options.secrets ?? createStoredSecrets({ store });
	const now = options.now ?? (() => Date.now());
	const outbound = options.outbound ?? createOutbound(options.fetch === undefined ? {} : { fetch: options.fetch });
	const timeoutMs = options.timeoutMs ?? 10_000;
	const logQueues = createBoundedQueues<TelemetryLogEntry>(MAX_QUEUED_PER_ACCOUNT, MAX_QUEUED_TOTAL);
	const usageQueues = createBoundedQueues<TelemetryUsageSample>(MAX_QUEUED_PER_ACCOUNT, MAX_QUEUED_TOTAL);
	let known: Map<string, ReadonlySet<TelemetrySignal>> | undefined;
	let nextLoadAt = Number.NEGATIVE_INFINITY;
	let generation = 0;
	let appliedFrom = -1;
	let inFlightLoads = 0;
	let inFlight: { readonly started: number; readonly promise: Promise<Map<string, StoredTelemetry>> } | undefined;
	const overlay = new Map<
		string,
		{ readonly generation: number; readonly signals: ReadonlySet<TelemetrySignal> | undefined }
	>();
	let timer: ReturnType<typeof setInterval> | undefined;

	function prune(): void {
		if (known === undefined) return;
		const current = known;
		logQueues.retain((accountId) => current.get(accountId)?.has("logs") === true);
		usageQueues.retain((accountId) => current.get(accountId)?.has("metrics") === true);
	}

	function note(accountId: string, signals: readonly TelemetrySignal[] | undefined): void {
		const next = signals === undefined || signals.length === 0 ? undefined : new Set(signals);
		if (known !== undefined && inFlightLoads === 0 && sameSignals(known.get(accountId), next)) return;
		generation += 1;
		if (inFlightLoads > 0) overlay.set(accountId, { generation, signals: next });
		if (known !== undefined) {
			if (next === undefined) known.delete(accountId);
			else known.set(accountId, next);
		}
		if (next === undefined || !next.has("logs")) logQueues.delete(accountId);
		if (next === undefined || !next.has("metrics")) usageQueues.delete(accountId);
	}

	function startLoad(): { readonly started: number; readonly promise: Promise<Map<string, StoredTelemetry>> } {
		const started = generation;
		inFlightLoads += 1;
		const entry: { readonly started: number; readonly promise: Promise<Map<string, StoredTelemetry>> } = {
			started,
			promise: store.telemetry
				.list()
				.then((configs) => {
					const byAccount = new Map<string, StoredTelemetry>();
					const nextKnown = new Map<string, ReadonlySet<TelemetrySignal>>();
					for (const config of configs) {
						byAccount.set(config.accountId, config);
						if (config.signals.length > 0) nextKnown.set(config.accountId, new Set(config.signals));
					}
					if (started >= appliedFrom) {
						// A change made on this gateway while the list was out wins over what the list read.
						for (const [accountId, change] of overlay) {
							if (change.generation <= started) continue;
							if (change.signals === undefined || change.signals.size === 0) nextKnown.delete(accountId);
							else nextKnown.set(accountId, change.signals);
						}
						appliedFrom = started;
						known = nextKnown;
						nextLoadAt = now() + TELEMETRY_REFRESH_MS;
						prune();
					}
					return byAccount;
				})
				.catch((error: unknown) => {
					nextLoadAt = now() + RETRY_LOAD_MS;
					throw error;
				})
				.finally(() => {
					if (inFlight === entry) inFlight = undefined;
					inFlightLoads -= 1;
					if (inFlightLoads === 0) overlay.clear();
				}),
		};
		inFlight = entry;
		return entry;
	}

	async function loadForFlush(): Promise<Map<string, StoredTelemetry>> {
		if (inFlight !== undefined && inFlight.started === generation) {
			const { started, promise } = inFlight;
			const configs = await promise;
			if (generation === started) return configs;
		}
		return startLoad().promise;
	}

	function shouldQueue(accountId: string, signal: TelemetrySignal): boolean {
		if (now() >= nextLoadAt && inFlight === undefined) void startLoad().promise.catch(() => undefined);
		// Before the first list returns, keep records so an exporting account loses none on a cold start.
		if (known === undefined) return true;
		return known.get(accountId)?.has(signal) === true;
	}

	/** What went wrong is said in words of ours, as it is kept and answered: a runtime's error may quote a header's value. */
	async function post(target: TelemetryTarget, path: string, body: unknown): Promise<TelemetryResult> {
		try {
			new Headers(target.headers);
		} catch {
			return { ok: false, error: "Not sent: a header has a name or value HTTP doesn't allow, such as a line break" };
		}
		const { ok, status, error } = await outbound.post(
			`${withoutTrailingSlashes(target.endpoint)}${path}`,
			"The collector",
			{
				headers: { ...target.headers, "content-type": "application/json" },
				body: JSON.stringify(body),
				timeoutMs,
			},
		);
		return { ok, ...(status === undefined ? {} : { status }), ...(error === undefined ? {} : { error }) };
	}

	async function send(
		config: StoredTelemetry,
		signal: TelemetrySignal,
		body: unknown,
	): Promise<StoredTelemetry | undefined> {
		const result = await secrets.telemetry.open(config).then(
			(headers) => post({ ...config, headers }, signal === "logs" ? "/v1/logs" : "/v1/metrics", body),
			(error: unknown): TelemetryResult => ({
				ok: false,
				error: error instanceof Error ? error.message : "The export's header values can't be read",
			}),
		);
		const lastExport = {
			at: now(),
			ok: result.ok,
			...(result.status === undefined ? {} : { status: result.status }),
			...(result.error === undefined ? {} : { error: result.error }),
		};
		// Onto the export as it is now: a change made while the request was out stays, its headers above all.
		const updated = await store.telemetry.update(config.accountId, (current) => ({ ...current, lastExport }), config);
		if (updated === undefined) note(config.accountId, undefined);
		return updated;
	}

	async function flushAccount(
		initial: StoredTelemetry,
		entries: readonly TelemetryLogEntry[] | undefined,
		samples: readonly TelemetryUsageSample[] | undefined,
	): Promise<void> {
		let current: StoredTelemetry | undefined = initial;
		if (entries !== undefined && entries.length > 0 && current.signals.includes("logs")) {
			current = await send(current, "logs", otlpLogs(current.accountId, entries));
		}
		if (current !== undefined && samples !== undefined && samples.length > 0 && current.signals.includes("metrics")) {
			await send(current, "metrics", otlpMetrics(current.accountId, samples));
		}
	}

	const exporter: TelemetryExporter = {
		record(entry) {
			const { accountId } = entry.event;
			if (!shouldQueue(accountId, "logs")) return;
			logQueues.push(accountId, entry);
		},

		recordUsage(sample) {
			if (!shouldQueue(sample.accountId, "metrics")) return;
			usageQueues.push(sample.accountId, sample);
		},

		note,

		async flush() {
			const configs = await loadForFlush();
			let collected: readonly TelemetryUsageSample[] = [];
			if (options.collect !== undefined) {
				// With no account taking metrics too: collecting is also what keeps the last means of sandboxes that stopped.
				const metricsIds = new Set<string>();
				for (const config of configs.values()) {
					if (config.signals.includes("metrics")) metricsIds.add(config.accountId);
				}
				collected = await options.collect(metricsIds);
			}
			const takenLogs = logQueues.take();
			const takenUsage = usageQueues.take();
			for (const sample of collected) {
				const config = configs.get(sample.accountId);
				if (config === undefined || !config.signals.includes("metrics")) continue;
				const group = takenUsage.get(sample.accountId) ?? [];
				group.push(sample);
				takenUsage.set(sample.accountId, group);
			}
			const toFlush: {
				readonly config: StoredTelemetry;
				readonly entries: readonly TelemetryLogEntry[] | undefined;
				readonly samples: readonly TelemetryUsageSample[] | undefined;
			}[] = [];
			for (const [accountId, config] of configs) {
				const entries = config.signals.includes("logs") ? takenLogs.get(accountId) : undefined;
				const samples = config.signals.includes("metrics") ? takenUsage.get(accountId) : undefined;
				if ((entries?.length ?? 0) === 0 && (samples?.length ?? 0) === 0) continue;
				toFlush.push({ config, entries, samples });
			}
			await runBounded(toFlush, MAX_CONCURRENT_EXPORTS, ({ config, entries, samples }) =>
				flushAccount(config, entries, samples),
			);
		},

		async test(target) {
			return target.signals.includes("logs")
				? post(target, "/v1/logs", { resourceLogs: [] })
				: post(target, "/v1/metrics", { resourceMetrics: [] });
		},

		start(intervalMs = 60_000) {
			if (timer !== undefined) return;
			timer = setInterval(() => {
				exporter.flush().catch(() => undefined);
			}, intervalMs);
			(timer as { unref?: () => void }).unref?.();
		},

		stop() {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
		},
	};
	return exporter;
}
