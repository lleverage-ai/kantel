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
	/** Queues a usage reading for its account's metrics, if it exports metrics. */
	recordUsage(sample: TelemetryUsageSample): void;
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
/** The most records of one signal queued for an account between flushes; its oldest go first. */
export const MAX_QUEUED_PER_ACCOUNT = 1_000;
/** The most queued for all of them; past it, the account with the most loses its oldest. */
export const MAX_QUEUED_TOTAL = 10_000;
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

/**
 * Records of one signal waiting for the next flush, by account, so a busy account never pushes out another's. Those of an
 * account that exports nothing wait too, and go unsent: who exports is read once, as they are flushed.
 */
function createQueues<T>() {
	let queues = new Map<string, T[]>();
	let total = 0;
	return {
		push(accountId: string, item: T): void {
			let from = (queues.get(accountId)?.length ?? 0) >= MAX_QUEUED_PER_ACCOUNT ? accountId : undefined;
			if (from === undefined && total >= MAX_QUEUED_TOTAL) {
				let most = 0;
				for (const [id, { length }] of queues) if (length > most) [from, most] = [id, length];
			}
			const full = from === undefined ? undefined : queues.get(from);
			if (from === undefined || full === undefined) total += 1;
			else if (full.length === 1) queues.delete(from);
			else full.shift();
			const queue = queues.get(accountId);
			if (queue === undefined) queues.set(accountId, [item]);
			else queue.push(item);
		},
		take(): ReadonlyMap<string, readonly T[]> {
			const taken = queues;
			queues = new Map();
			total = 0;
			return taken;
		},
		/** What couldn't be sent, ahead of what came since: the newest of it that there is room for. */
		putBack(accountId: string, items: readonly T[]): void {
			const since = queues.get(accountId) ?? [];
			const room = Math.min(MAX_QUEUED_PER_ACCOUNT - since.length, MAX_QUEUED_TOTAL - total);
			if (room <= 0) return;
			const kept = items.slice(-room);
			queues.set(accountId, [...kept, ...since]);
			total += kept.length;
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
	const logs = createQueues<TelemetryLogEntry>();
	const usage = createQueues<TelemetryUsageSample>();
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
	 * Sends one signal of an account's to its collector, and keeps what came of it on the export: that as it is then.
	 * `putBack` has it sent again at the next flush.
	 */
	async function send(
		config: StoredTelemetry,
		path: string,
		body: unknown,
		putBack: () => void,
	): Promise<StoredTelemetry | undefined> {
		const result = await secrets.telemetry.open(config).then(
			(headers) => post({ ...config, headers }, path, body),
			(error: unknown) => ({
				ok: false,
				status: undefined,
				error: error instanceof Error ? error.message : "The export's header values can't be read",
				retry: false,
			}),
		);
		if (result.retry === true) putBack();
		const lastExport = {
			at: now(),
			ok: result.ok,
			...(result.status === undefined ? {} : { status: result.status }),
			...(result.error === undefined ? {} : { error: result.error }),
		};
		// Onto the export as it is now: a change made while the request was out stays, its headers above all.
		return store.telemetry.update(config.accountId, (current) => ({ ...current, lastExport }), config);
	}

	const exporter: TelemetryExporter = {
		record(entry) {
			logs.push(entry.event.accountId, entry);
		},

		recordUsage(sample) {
			usage.push(sample.accountId, sample);
		},

		async flush() {
			const configs = await store.telemetry.list();
			if (options.collect !== undefined) {
				// With no account taking metrics too: collecting is also what keeps the last means of sandboxes that stopped.
				const metrics = configs.filter((config) => config.signals.includes("metrics"));
				for (const sample of await options.collect(new Set(metrics.map((config) => config.accountId)))) {
					usage.push(sample.accountId, sample);
				}
			}
			const [entries, samples] = [logs.take(), usage.take()];
			await inTurns(configs, EXPORTS_AT_ONCE, async (config) => {
				const { accountId, signals } = config;
				const events = signals.includes("logs") ? entries.get(accountId) : undefined;
				const readings = signals.includes("metrics") ? samples.get(accountId) : undefined;
				// One that can't be sent, or whose account closed meanwhile, holds up no other.
				try {
					const latest =
						events === undefined
							? config
							: await send(config, "/v1/logs", otlpLogs(accountId, events), () => logs.putBack(accountId, events));
					if (readings !== undefined && latest?.signals.includes("metrics") === true) {
						await send(latest, "/v1/metrics", otlpMetrics(accountId, readings), () =>
							usage.putBack(accountId, readings),
						);
					}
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
