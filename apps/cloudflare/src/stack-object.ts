/**
 * `KantelStack`: the Durable Object that hosts the stack and its gateway. Its state is durable:
 *
 * - the identity directory and the audit store in D1 (`DB`);
 * - audit events queued in this object's own SQLite before they drain to D1 (`src/audit-outbox.ts`);
 * - what the bootstrap made, in this object's storage, so a restart finds the same organisation;
 * - the compute API's records (`src/compute.ts`), in this object's own SQLite, table `compute_api_records`;
 * - with email-code sign-in on (KANTEL_PUBLIC_URL), each UTC day's count of mail sent (`src/mail.ts`), in its storage,
 *   so the daily cap holds across restarts. Codes and sessions are in D1 with the directory.
 *
 * With account hosts on (KANTEL_ACCOUNT_HOSTS=experimental), it also holds each such host's WebSocket
 * (`GET /v1/hosts/connect`), accepted here and handed to the hub `src/account-hosts.ts` keeps, so the compute API's calls reach
 * the host over the connection the host opened. The socket isn't hibernated (the hub's calls in flight live in
 * memory), so the object stays in memory while any host is connected; with account hosts off no socket is ever taken.
 * With KANTEL_HOST_OBJECTS, objects of the hosts' own hold their links instead (`HOST-OBJECTS.md`), each attached here.
 *
 * Its SQLite still holds what the agent plane kept there (the session runtime's directory, profiles and each session's
 * Pi storage, the session homes table); nothing reads it now, and nothing deletes it. The alarm the runtime used to arm
 * is answered and not armed again.
 */
import { DurableObject } from "cloudflare:workers";
import { markSqlDriverInstrumented, recordStoreQuery } from "@kantel/compute";
import { withKantelEnv } from "@kantel/contracts/env";
import type { Attached, HeldLink } from "@kantel/hosts/held-link";
import { HOSTS_CONNECT_PATH } from "@kantel/hosts/http";
import type { HostHello } from "@kantel/hosts/protocol";
import type { SqlDriver } from "@kantel/sql";
import { d1Driver } from "@kantel/sql/sqlite";
import type { StackHosts } from "./account-hosts.ts";
import { createAlarmCoordinator } from "./alarms.ts";
import { objectSqlDriver } from "./audit-outbox.ts";
import type { GatewayVars } from "./config.ts";
import { gatewayConfig } from "./config.ts";
import { withDeclaredLength } from "./declared-length.ts";
import { createBootTrimmer } from "./deleted-boots.ts";
import { createGateway, type Gateway } from "./gateway.ts";
import { hostCredential, tunnelTicket } from "./host-grants.ts";
import type { HostObjects, HostWay, StillOpen } from "./host-ways.ts";
import { createIndexBuilder } from "./index-builds.ts";
import { createIndexCopier } from "./index-copy.ts";
import type { MailCounts, SendEmailBinding } from "./mail.ts";
import type { SocketRefusal } from "./relays.ts";
import { type PlacementVars, type RequestHead, STACK_HEALTH_PATH } from "./route.ts";
import type { SignUpRecord } from "./sign-up.ts";
import { hostConnection, isWebSocket, rawTunnel, relaySocket } from "./sockets.ts";
import { type BootstrapRecord, createStack, type Stack, type StackOptions, type StackStorage } from "./stack.ts";
import { startOnce } from "./start.ts";
import { createStorageReporter } from "./storage-report.ts";

export { STACK_NAME } from "./route.ts";

export interface Env extends GatewayVars, PlacementVars {
	readonly STACK: DurableObjectNamespace;
	/** Hosts' own objects (`src/host-object.ts`): bound once a deploy has had KANTEL_HOST_OBJECTS set. */
	readonly HOST_LINKS?: DurableObjectNamespace;
	readonly ASSETS: Fetcher;
	readonly DB: D1Database;
	/** The `send_email` binding sign-in codes and invites go through, limited to KANTEL_SIGN_IN_FROM. */
	readonly SIGN_IN_MAIL?: SendEmailBinding;
	readonly VERSION?: WorkerVersionMetadata;
	/** `off` stops a large store's copy to its new indexes (`src/index-copy.ts`), and begins none. */
	readonly KANTEL_INDEX_COPY?: string;
}

/** The key the bootstrap record is kept under in this object's storage. */
const BOOTSTRAP_KEY = "harbour.bootstrap";
/** How soon after it starts with no alarm armed the object checks what is due. */
const FIRST_ALARM_MS = 5_000;
/** Each UTC day's mail count is kept under this prefix and the day. */
const MAIL_COUNT_PREFIX = "kantel.mail.";
/** Each open sign-up's record is kept under this prefix and the user's ID. */
const SIGN_UP_PREFIX = "kantel.sign-up.";

export abstract class KantelStackBase extends DurableObject<Env> {
	readonly #startedAt = Date.now();
	readonly #alarms = createAlarmCoordinator(this.ctx.storage);

	// A deployment's HARBOUR_* vars and secrets from before the rename still count: every KANTEL_* left unset takes its
	// old name's value.
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, withKantelEnv(env));
	}

	/** Starts the stack once; see `startOnce` for what a failed configuration or start does. */
	readonly #ready = startOnce({
		configure: () => ({ config: gatewayConfig(this.env) }),
		start: async ({ config }) => {
			const started = performance.now();
			const stack = await createStack({ ...this.stackOptions(), config, storage: this.stackStorage() });
			console.log(
				`kantel: the stack object started in ${Math.round(performance.now() - started)} ms`,
				JSON.stringify(stack.startedIn),
			);
			// Nothing may be armed for what is owed: a version before this one may have done it on a timer. Without it, a host
			// connecting arms one. It makes the storage report too, and builds what indexes are missing.
			const armed = await this.ctx.storage.getAlarm().catch(() => null);
			if (armed === null) await this.wakeAt(Date.now() + FIRST_ALARM_MS).catch(() => undefined);
			return { stack, gateway: createGateway(stack) };
		},
		reset: (reason) => this.ctx.abort(reason),
		onStartError: (error) => console.error("kantel: the stack did not start; resetting the object", error),
	});

	/** Logs how full this object's storage is, once a day (`storage-report.ts`). */
	readonly #storageReporter = createStorageReporter(this.ctx.storage, (work) => this.ctx.waitUntil(work));

	/** Builds the compute store's missing indexes: one at a time (`index-builds.ts`), or in a copy of it (`index-copy.ts`). */
	readonly #indexBuilder = createIndexBuilder(
		this.ctx.storage,
		this.#ownSql(),
		createIndexCopier(this.ctx.storage, {
			background: (work) => this.ctx.waitUntil(work),
			off: this.env.KANTEL_INDEX_COPY === "off",
		}),
	);

	/** Trims the records of sandboxes deleted before a delete did so itself, once (`deleted-boots.ts`). */
	readonly #bootTrimmer = createBootTrimmer(this.ctx.storage);

	/** How the stack is built beyond its config and storage; the dev entry point adds a mock Access issuer. */
	protected stackOptions(): Omit<StackOptions, "config" | "storage"> {
		const binding = this.env.SIGN_IN_MAIL;
		const wakeAt = (at: number) => this.wakeAt(at);
		const startedAt = this.#startedAt;
		return binding === undefined
			? { wakeAt, startedAt }
			: { wakeAt, startedAt, mail: { binding, counts: this.mailCounts(), defer: (work) => this.ctx.waitUntil(work) } };
	}

	/** Arms the alarm for `at`, unless one is armed sooner already. */
	protected wakeAt(at: number): Promise<void> {
		return this.#alarms.wakeAt(at);
	}

	/** Each day's mail count, in this object's storage. */
	protected mailCounts(): MailCounts {
		const storage = this.ctx.storage;
		return {
			get: (day) => storage.get<number>(`${MAIL_COUNT_PREFIX}${day}`),
			put: (day, count) => storage.put(`${MAIL_COUNT_PREFIX}${day}`, count),
			async prune(day) {
				const kept = await storage.list<number>({ prefix: MAIL_COUNT_PREFIX });
				const old = [...kept.keys()].filter((key) => key < `${MAIL_COUNT_PREFIX}${day}`);
				if (old.length > 0) await storage.delete(old);
			},
		};
	}

	/** This object's own SQLite. */
	#ownSql(): SqlDriver {
		const storage = this.ctx.storage;
		// Both adapters report native rows read directly (`cursor.rowsRead` / `meta.rows_read`), so mark them
		// instrumented to prevent generic wrappers from double-counting.
		return markSqlDriverInstrumented(
			objectSqlDriver(storage.sql, (work) => storage.transactionSync(work), {
				sync: () => storage.sync(),
				onQuery: recordStoreQuery,
			}),
		);
	}

	/** The stack's storage over this object's bindings and its own SQLite. */
	protected stackStorage(): StackStorage {
		const storage = this.ctx.storage;
		const own = this.#ownSql();
		return {
			sql: markSqlDriverInstrumented(d1Driver(this.env.DB, recordStoreQuery)),
			// Audit events queue in this object's SQLite and drain to D1 after the answer (src/audit-outbox.ts).
			auditOutbox: {
				driver: own,
				background: (work) => this.ctx.waitUntil(work),
			},
			bootstrap: {
				load: async () => (await storage.get<BootstrapRecord>(BOOTSTRAP_KEY)) ?? {},
				save: (record) => storage.put(BOOTSTRAP_KEY, record),
			},
			compute: own,
			signUps: {
				load: (userId) => storage.get<SignUpRecord>(`${SIGN_UP_PREFIX}${userId}`),
				save: (userId, record) => storage.put(`${SIGN_UP_PREFIX}${userId}`, record),
				delete: async (userId) => {
					await storage.delete(`${SIGN_UP_PREFIX}${userId}`);
				},
			},
		};
	}

	protected ready(): Promise<{ stack: Stack; gateway: Gateway }> {
		return this.#ready();
	}

	/**
	 * Does what the compute API owes that is due (`ComputeService.runDuties`): the sweep, webhooks, account deletions and
	 * the GitHub runner broker's pass, trims deleted sandboxes' records, reports the storage and builds a missing index,
	 * then arms the alarm for whatever is next, a minute off at most while a host is connected (`STEADY_CHECK_MS`): they
	 * go on even across eviction or when no request comes.
	 */
	override async alarm(): Promise<void> {
		await this.#alarms.run(async () => {
			const { stack } = await this.ready();
			const owed = await stack.compute.alarm();
			const trimmer = this.#bootTrimmer;
			const trimming = trimmer.trim();
			if (trimming !== undefined) {
				const ended = trimming.then(() => (trimmer.retryAt === undefined ? undefined : this.wakeAt(trimmer.retryAt)));
				this.ctx.waitUntil(ended);
			}
			const reported = this.#storageReporter.report(stack.compute.waitingSummaries());
			const built = await this.#indexBuilder.pass();
			const next = [owed, trimmer.retryAt, reported, built].filter((at) => at !== undefined);
			return Math.min(...next);
		});
	}

	override async fetch(request: Request): Promise<Response> {
		let gateway: Gateway;
		let stack: Stack;
		try {
			({ gateway, stack } = await this.ready());
		} catch (error) {
			console.error("kantel: the stack did not start", error);
			return Response.json(
				{ error: { code: "unavailable", message: "Kantel is not configured correctly" } },
				{ status: 503 },
			);
		}
		const url = new URL(request.url);
		const hosts = stack.compute.hosts;
		// An exposed port's name (`src/route.ts` sends every one here): only the sandbox's page and its WebSockets answer.
		if (stack.compute.isPortName(url.hostname)) {
			if (hosts !== undefined && isWebSocket(request)) return (await relayed(hosts, request)) ?? notFound();
			return withDeclaredLength(await stack.compute.servePort(request));
		}
		if (url.pathname === STACK_HEALTH_PATH) {
			return Response.json({ ok: true, version: this.env.VERSION?.id }, { headers: { "cache-control": "no-store" } });
		}
		if (hosts !== undefined) {
			const path = url.pathname;
			if (path === HOSTS_CONNECT_PATH) {
				return hostConnection(request, (socket) => hosts.connect(hostCredential(request), socket));
			}
			const ticket = tunnelTicket(path);
			if (ticket !== undefined) return rawTunnel(request, (client) => hosts.tunnel(ticket, client));
			// A desktop's stream, a browser's CDP: passed through to the sandbox's port.
			if (isWebSocket(request)) {
				const passed = await relayed(hosts, request);
				if (passed !== undefined) return passed;
			}
		}
		return withDeclaredLength(await gateway.fetch(request));
	}

	/** What the Worker and the hosts' own objects ask, over RPC (`src/host-object.ts`): nothing with them off. */
	async #objects(): Promise<HostObjects | undefined> {
		return (await this.ready()).stack.compute.hosts?.objects;
	}

	async wayTo(
		head: RequestHead,
		body?: () => Promise<ReadableStream<Uint8Array>>,
	): Promise<HostWay | Response | SocketRefusal | undefined> {
		const init = body === undefined ? head : { ...head, body: onceRead(body), duplex: "half" };
		return (await this.#objects())?.wayTo(new Request(head.url, init));
	}

	async attachHost(hostId: string, hello: HostHello, link: HeldLink): Promise<Attached> {
		const objects = await this.#objects();
		return objects === undefined
			? { refused: "Hosts' links are the stack's to hold" }
			: objects.attach(hostId, hello, link);
	}

	async stillOpen(questions: readonly StillOpen[]): Promise<boolean[]> {
		return (await this.#objects())?.stillOpen(questions) ?? questions.map(() => false);
	}

	async portNotRunning(sandboxId: string): Promise<string | undefined> {
		return (await this.#objects())?.notRunning(sandboxId);
	}
}

/** The body the Worker holds, asked for only when it is read: one the stack doesn't serve is left for who does. */
function onceRead(body: () => Promise<ReadableStream<Uint8Array>>): ReadableStream<Uint8Array> {
	let source: Promise<ReadableStreamDefaultReader<Uint8Array>> | undefined;
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				source ??= body().then((stream) => stream.getReader());
				const { done, value } = await (await source).read();
				if (done) controller.close();
				else controller.enqueue(value);
			},
			cancel: async (reason) => (await source)?.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
}

/** A WebSocket to a sandbox's port (`StackHosts.socketTarget`); undefined for an upgrade that is none of these. */
async function relayed(hosts: StackHosts, request: Request): Promise<Response | undefined> {
	let target: Awaited<ReturnType<StackHosts["socketTarget"]>>;
	try {
		target = await hosts.socketTarget(request);
	} catch (error) {
		console.error("kantel: a WebSocket's target could not be checked", error);
		target = { refused: { code: 4502, reason: "The gateway could not check the URL" } };
	}
	if (target === undefined) return undefined;
	const to = target;
	return relaySocket(request, "refused" in to ? to : (client, offered) => hosts.relay(to, client, offered));
}

const notFound = () => Response.json({ error: { code: "not_found", message: "No such route" } }, { status: 404 });
