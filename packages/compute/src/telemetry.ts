/**
 * OpenTelemetry export over OTLP/HTTP with JSON bodies, with no dependencies: each account's lifecycle events become
 * log records (`POST <endpoint>/v1/logs`) and its sandboxes' usage becomes metrics (`POST <endpoint>/v1/metrics`:
 * gauges `kantel.sandbox.cpu` and `kantel.sandbox.memory_bytes`, the sum `kantel.sandbox.running_seconds`). Records
 * are batched per account and sent on `flush` (a timer's, or a test's), to the endpoint, headers and signals the account
 * set (`PutTelemetryBody`); the outcome is kept as the export's `lastExport`.
 */

import type { computeSchema } from "@kantel/api";
import { loggedAs } from "@kantel/contracts/failure-log";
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
	/** Queues an event as a log record for its account, sent if it exports logs. */
	record(entry: TelemetryLogEntry): void;
	/**
	 * Sends every account's queued records (and fresh usage, with `collect`) now. An account an earlier flush is still
	 * sending to is left for the next, so a collector slower than the interval holds up only its own.
	 */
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
							timeUnixNano: nanos(event.data.occurredAt ?? event.createdAt),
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

/** Records by account, oldest first, and which account has the most without looking at each. */
function createLane<T>() {
	const waiting = new Map<string, T[]>();
	/** The accounts by how many records they have; one with none is in neither map. */
	const byLength = new Map<number, Set<string>>();
	let longest = 0;
	let total = 0;
	const moved = (accountId: string, from: number, to: number): void => {
		const left = byLength.get(from);
		left?.delete(accountId);
		if (left?.size === 0) byLength.delete(from);
		if (to > 0) byLength.set(to, (byLength.get(to) ?? new Set()).add(accountId));
		longest = Math.max(longest, to);
		while (longest > 0 && !byLength.has(longest)) longest -= 1;
		total += to - from;
	};
	return {
		total: () => total,
		accounts: () => [...waiting.keys()],
		lengthOf: (accountId: string) => waiting.get(accountId)?.length ?? 0,
		/** The account with the most; of several, the one that has had that many longest. */
		most: (): string | undefined => byLength.get(longest)?.values().next().value,
		add(accountId: string, items: readonly T[]): void {
			if (items.length === 0) return;
			const queue = waiting.get(accountId) ?? [];
			waiting.set(accountId, queue);
			for (const item of items) queue.push(item);
			moved(accountId, queue.length - items.length, queue.length);
		},
		/** Takes an account's oldest `count`, or all it has. */
		take(accountId: string, count = Number.POSITIVE_INFINITY): T[] {
			const queue = waiting.get(accountId);
			if (queue === undefined) return [];
			const before = queue.length;
			const taken = queue.splice(0, Math.min(count, before));
			if (queue.length === 0) waiting.delete(accountId);
			moved(accountId, before, queue.length);
			return taken;
		},
	};
}

/**
 * Records of one signal waiting to be sent, by account: at most `each` of an account's and `all` together. Past that the
 * first of the lanes with any gives way: records of accounts not known to export (kept until the next flush, as another
 * gateway may have saved an export since the last), then those to be sent again, then new ones. In a lane it is the
 * account with the most that loses its oldest, so a busy one never pushes out another's.
 */
function createQueues<T>(each: number, all: number, at: (item: T) => number) {
	const unknown = createLane<T>();
	const again = createLane<T>();
	const fresh = createLane<T>();
	const lanes = [unknown, again, fresh];
	let exporting: ReadonlySet<string> = new Set();
	/** Drops what is too much once records of `accountId` were added. */
	const trim = (accountId: string): void => {
		let over = lanes.reduce((sum, lane) => sum + lane.lengthOf(accountId), 0) - each;
		for (const lane of lanes) if (over > 0) over -= lane.take(accountId, over).length;
		over = lanes.reduce((sum, lane) => sum + lane.total(), 0) - all;
		for (; over > 0; over -= 1) {
			const lane = lanes.find((lane) => lane.total() > 0);
			lane?.take(lane.most() ?? "", 1);
		}
	};
	return {
		push(accountId: string, item: T): void {
			(exporting.has(accountId) ? fresh : unknown).add(accountId, [item]);
			trim(accountId);
		},
		/** Who exports, as just read: what waits of anyone else is dropped. */
		keepOnly(accountIds: ReadonlySet<string>): void {
			exporting = accountIds;
			for (const accountId of unknown.accounts()) {
				const items = unknown.take(accountId);
				if (accountIds.has(accountId)) fresh.add(accountId, items);
			}
			for (const lane of [again, fresh]) {
				for (const accountId of lane.accounts()) if (!accountIds.has(accountId)) lane.take(accountId);
			}
		},
		take: (accountId: string): readonly T[] => lanes.flatMap((lane) => lane.take(accountId)),
		/** Queues again what couldn't be sent, among what waits to be sent again already by its time (`at`). */
		putBack(accountId: string, items: readonly T[]): void {
			again.add(
				accountId,
				[...again.take(accountId), ...items].sort((a, b) => at(a) - at(b)),
			);
			trim(accountId);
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
	/** Readings a collector couldn't take, or that their account's turn didn't come for before the next were read. */
	const unsent = createQueues<TelemetryUsageSample>(MAX_KEPT_READINGS, MAX_KEPT_READINGS_TOTAL, ({ at }) => at);
	/** The last readings collected, by account: all of them, as they are sent within the flush unless it is held up. */
	let readings = new Map<string, TelemetryUsageSample[]>();
	/** The accounts being sent to. One is sent to by one flush at a time, so its records arrive in order. */
	const sending = new Set<string>();
	let collecting: Promise<readonly StoredTelemetry[]> | undefined;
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
	 * Sends an account's records of one signal, some at a time, and answers what came of the last request (if any) so
	 * `sendWaiting` persists `lastExport` once per account flush rather than once per signal. The export is read before
	 * each batch so one removed or changed since the flush began gets nothing more, or gets it where it is now.
	 * `putBack` takes what is to be sent again at the next flush.
	 */
	async function send<T>(
		accountId: string,
		signal: TelemetrySignal,
		records: readonly T[],
		body: (accountId: string, records: readonly T[]) => unknown,
		putBack: (accountId: string, records: readonly T[]) => void,
	): Promise<{ readonly config: StoredTelemetry; readonly result: TelemetryResult } | undefined> {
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
			if (config === undefined || !config.signals.includes(signal)) return sent;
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
		return sent;
	}

	/** Reads who exports, and the readings since the last time, for those whose turns come next. */
	async function collect(): Promise<readonly StoredTelemetry[]> {
		const configs = await store.telemetry.list();
		const taking = (signal: TelemetrySignal) =>
			new Set(configs.filter(({ signals }) => signals.includes(signal)).map(({ accountId }) => accountId));
		const metrics = taking("metrics");
		logs.keepOnly(taking("logs"));
		unsent.keepOnly(metrics);
		// With no account taking metrics too: collecting is also what keeps the last means of sandboxes that stopped.
		const fresh = (await options.collect?.(metrics)) ?? [];
		for (const [accountId, left] of readings) if (metrics.has(accountId)) unsent.putBack(accountId, left);
		readings = new Map();
		for (const sample of fresh) {
			const of = readings.get(sample.accountId);
			if (of === undefined) readings.set(sample.accountId, [sample]);
			else of.push(sample);
		}
		return configs;
	}

	/** Sends an account what waits for it, unless an earlier flush still is: then it waits for the next. */
	async function sendWaiting({ accountId, signals }: StoredTelemetry): Promise<void> {
		if (sending.has(accountId)) return;
		sending.add(accountId);
		let sent: { readonly config: StoredTelemetry; readonly result: TelemetryResult } | undefined;
		try {
			if (signals.includes("logs")) {
				sent = (await send(accountId, "logs", logs.take(accountId), otlpLogs, logs.putBack)) ?? sent;
			}
			const waiting = [...unsent.take(accountId), ...(readings.get(accountId) ?? [])];
			readings.delete(accountId);
			sent = (await send(accountId, "metrics", waiting, otlpMetrics, unsent.putBack)) ?? sent;
		} catch (error) {
			loggedAs("a telemetry export", accountId)(error);
			// One that can't be sent, or whose account closed meanwhile, holds up no other.
		} finally {
			if (sent !== undefined) {
				const lastExport = { at: now(), ...sent.result };
				// Onto the export as it is now: a change made while the request was out stays, its headers above all. It is
				// only a note: what was sent was sent, whether or not it can be kept.
				await store.telemetry
					.update(accountId, (current) => ({ ...current, lastExport }), sent.config)
					.catch(() => undefined);
			}
			sending.delete(accountId);
		}
	}

	const exporter: TelemetryExporter = {
		record(entry) {
			logs.push(entry.event.accountId, entry);
		},

		async flush() {
			// One at a time: two at once would both take the same readings, as a claim to them is the process's.
			collecting ??= collect().finally(() => {
				collecting = undefined;
			});
			await inTurns(await collecting, EXPORTS_AT_ONCE, sendWaiting);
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
				exporter.flush().catch(loggedAs("the telemetry export"));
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
