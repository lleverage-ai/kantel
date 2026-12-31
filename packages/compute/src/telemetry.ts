/**
 * OpenTelemetry export over OTLP/HTTP with JSON bodies, with no dependencies: each account's lifecycle events become
 * log records (`POST <endpoint>/v1/logs`) and its sandboxes' usage becomes metrics (`POST <endpoint>/v1/metrics`:
 * gauges `kantel.sandbox.cpu` and `kantel.sandbox.memory_bytes`, the sum `kantel.sandbox.running_seconds`). Records
 * are batched per account and sent on `flush` (a timer's, or a test's), to the endpoint, headers and signals the account
 * set (`PutTelemetryBody`); the outcome is kept as the export's `lastExport`.
 */
import type { computeSchema } from "@kantel/api";
import { createOutbound, type Outbound } from "./outbound.ts";
import type { ComputeStore, StoredTelemetry } from "./store.ts";
import { createStoredSecrets, type StoredSecrets } from "./stored-secrets.ts";
import { inTurns } from "./util.ts";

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
/** The most events queued for an account between flushes; its oldest go first. */
export const MAX_QUEUED_PER_ACCOUNT = 1_000;
/** The most queued for all of them; past it, the account with the most loses its oldest. */
export const MAX_QUEUED_TOTAL = 10_000;
/** The most readings kept of an account, and of all, to send again: some 10 minutes of 80 sandboxes. */
export const MAX_KEPT_READINGS = 10_000;
const MAX_KEPT_READINGS_TOTAL = 50_000;
/** The most records in one request. */
export const MAX_SENT_AT_ONCE = 1_000;
/** The answers OTLP has a sender try again after. */
const RETRIED_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);
/** How many accounts are sent side by side in one flush, so a slow collector holds up only its own. */
const EXPORTS_AT_ONCE = 16;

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

/** An account's records waiting for the next flush: those that couldn't be sent before, then the new ones. */
interface Queue<T> {
	again: T[];
	readonly fresh: T[];
}

/**
 * Records of one signal waiting for the next flush, by account, so a busy account never pushes out another's: at most
 * `each` of an account's and `all` together. Those of an account that exports nothing wait too, and go unsent. What is
 * to be sent again never takes the place of a new record.
 */
function createQueues<T>(each: number, all: number, at: (item: T) => number) {
	let queues = new Map<string, Queue<T>>();
	let total = 0;
	const lengthOf = ({ again, fresh }: Queue<T>) => again.length + fresh.length;
	const queueOf = (accountId: string): Queue<T> => {
		const queue = queues.get(accountId) ?? { again: [], fresh: [] };
		queues.set(accountId, queue);
		return queue;
	};
	return {
		push(accountId: string, item: T): void {
			const queue = queueOf(accountId);
			let from = lengthOf(queue) >= each ? queue : undefined;
			if (from === undefined && total >= all) {
				from = queue;
				for (const other of queues.values()) if (lengthOf(other) > lengthOf(from)) from = other;
			}
			if (from === undefined) total += 1;
			else if (from.again.length > 0) from.again.shift();
			else from.fresh.shift();
			queue.fresh.push(item);
		},
		take(): ReadonlyMap<string, readonly T[]> {
			const taken = new Map([...queues].map(([accountId, { again, fresh }]) => [accountId, [...again, ...fresh]]));
			queues = new Map();
			total = 0;
			return taken;
		},
		/**
		 * Queues again what couldn't be sent, its newest (`at`) in the room the new records leave. With too much for that,
		 * the accounts with the most of it lose their oldest until all fit, so when each is put back makes no difference.
		 */
		putBack(accountId: string, items: readonly T[]): void {
			const queue = queueOf(accountId);
			queue.again = [...queue.again, ...items].sort((a, b) => at(a) - at(b));
			let left = all;
			const roomIn = ({ again, fresh }: Queue<T>) => Math.min(again.length, each - fresh.length);
			for (const { fresh } of queues.values()) left -= fresh.length;
			let most = each;
			const lengths = [...queues.values()].map(roomIn).sort((a, b) => a - b);
			for (const [index, length] of lengths.entries()) {
				const share = Math.floor(left / (lengths.length - index));
				if (length > share) {
					most = share;
					break;
				}
				left -= length;
			}
			total = 0;
			for (const waiting of queues.values()) {
				waiting.again.splice(0, waiting.again.length - Math.min(roomIn(waiting), most));
				total += lengthOf(waiting);
			}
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
	const logs = createQueues<TelemetryLogEntry>(
		MAX_QUEUED_PER_ACCOUNT,
		MAX_QUEUED_TOTAL,
		({ event }) => event.createdAt,
	);
	/** Readings a collector couldn't take. Fresh ones don't queue: `collect` answers all there are at a flush. */
	const unsent = createQueues<TelemetryUsageSample>(MAX_KEPT_READINGS, MAX_KEPT_READINGS_TOTAL, ({ at }) => at);
	let timer: ReturnType<typeof setInterval> | undefined;

	/**
	 * Sends a body once; `retry` where it may be taken later, as OTLP has it: the collector was busy or didn't answer.
	 * What went wrong is said in words of ours, as it is kept and answered: a runtime's error may quote a header's value.
	 */
	async function post(
		target: TelemetryTarget,
		path: string,
		body: unknown,
	): Promise<TelemetryResult & { readonly retry?: boolean }> {
		try {
			new Headers(target.headers);
		} catch {
			return { ok: false, error: "Not sent: a header has a name or value HTTP doesn't allow, such as a line break" };
		}
		const { ok, status, error, refused } = await outbound.post(
			`${withoutTrailingSlashes(target.endpoint)}${path}`,
			"The collector",
			{
				headers: { ...target.headers, "content-type": "application/json" },
				body: JSON.stringify(body),
				timeoutMs,
			},
		);
		const retry = !ok && refused !== true && (status === undefined || RETRIED_STATUSES.has(status));
		return { ok, ...(status === undefined ? {} : { status }), ...(error === undefined ? {} : { error }), retry };
	}

	/**
	 * Sends an account's records of one signal, some at a time, and keeps what came of the last request on the export. The
	 * export is read before each: one removed or changed since the flush began gets nothing more, or gets it where it is
	 * now. `putBack` takes what is to be sent again at the next flush.
	 */
	async function send<T>(
		accountId: string,
		signal: TelemetrySignal,
		records: readonly T[],
		body: (accountId: string, records: readonly T[]) => unknown,
		putBack: (accountId: string, records: readonly T[]) => void,
	): Promise<void> {
		let sent: { readonly config: StoredTelemetry; readonly result: TelemetryResult } | undefined;
		for (let from = 0; from < records.length; from += MAX_SENT_AT_ONCE) {
			const read = await store.telemetry.get(accountId).then(
				(config) => ({ config }),
				() => undefined,
			);
			if (read === undefined) {
				putBack(accountId, records.slice(from));
				break;
			}
			const { config } = read;
			if (config === undefined || !config.signals.includes(signal)) return;
			const { retry, ...result } = await secrets.telemetry.open(config).then(
				(headers) =>
					post({ ...config, headers }, `/v1/${signal}`, body(accountId, records.slice(from, from + MAX_SENT_AT_ONCE))),
				(error: unknown) => ({
					ok: false,
					error: error instanceof Error ? error.message : "The export's header values can't be read",
					retry: false,
				}),
			);
			sent = { config, result };
			if (retry === true) putBack(accountId, records.slice(from));
			// Refused, the rest would be too.
			if (!result.ok) break;
		}
		if (sent === undefined) return;
		const lastExport = { at: now(), ...sent.result };
		// Onto the export as it is now: a change made while the request was out stays, its headers above all. It is only a
		// note: what was sent was sent, whether or not it can be kept.
		await store.telemetry
			.update(accountId, (current) => ({ ...current, lastExport }), sent.config)
			.catch(() => undefined);
	}

	const exporter: TelemetryExporter = {
		record(entry) {
			logs.push(entry.event.accountId, entry);
		},

		async flush() {
			const configs = await store.telemetry.list();
			const metrics = new Set(
				configs.filter(({ signals }) => signals.includes("metrics")).map(({ accountId }) => accountId),
			);
			// With no account taking metrics too: collecting is also what keeps the last means of sandboxes that stopped.
			const fresh = (await options.collect?.(metrics)) ?? [];
			const readings = new Map<string, TelemetryUsageSample[]>();
			for (const [accountId, kept] of unsent.take()) readings.set(accountId, [...kept]);
			for (const sample of fresh) {
				const of = readings.get(sample.accountId);
				if (of === undefined) readings.set(sample.accountId, [sample]);
				else of.push(sample);
			}
			const events = logs.take();
			await inTurns(configs, EXPORTS_AT_ONCE, async ({ accountId, signals }) => {
				// One that can't be sent, or whose account closed meanwhile, holds up no other.
				try {
					if (signals.includes("logs")) {
						await send(accountId, "logs", events.get(accountId) ?? [], otlpLogs, logs.putBack);
					}
					await send(accountId, "metrics", readings.get(accountId) ?? [], otlpMetrics, unsent.putBack);
				} catch {}
			});
		},

		async test(target) {
			const { retry: _, ...result } = target.signals.includes("logs")
				? await post(target, "/v1/logs", { resourceLogs: [] })
				: await post(target, "/v1/metrics", { resourceMetrics: [] });
			return result;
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
