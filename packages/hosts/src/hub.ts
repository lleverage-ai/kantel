/**
 * Hosts' connections held in this process: the self-hosted gateway's, and tests'. The server checks the host's
 * credential and accepts the WebSocket, then hands the socket here with the host it was checked against. The hub
 * waits for the host's hello, asks the service for the welcome (the service reconciles the sandboxes the host says it
 * holds), and from then on carries calls, events and port streams.
 *
 * One connection per host: a newer one takes over, and the older is closed with 4008. Only the current connection's
 * close marks the host gone, so a takeover never reads as a disconnect.
 *
 * A welcomed connection that carries nothing from the host for longer than the heartbeat deadline (three heartbeats by
 * default) is closed with 4009, so a host cut off without a close (a silent partition) is marked gone within it, rather
 * than whenever the runtime's socket or TCP notices (about two minutes under Bun, longer elsewhere).
 *
 * A welcomed host may call Kantel for `secrets.fetch`, `env.fetch`, `bucket.fetch` and `disk.locate`: the hub answers
 * them through `secrets`, `env`, `bucketSource` and `diskLocate`, naming the host the connection was checked against,
 * never one the host names, so a host is given only its own sandboxes' values and bucket sources, and grants naming it. Its egress proxy's `egress` events go to
 * `onEgress`, and its `sandbox.mounts` events, checked, to `onMounts`.
 *
 * A file stream (`openFile`) is a port stream carrying a file of a sandbox's: the host sends a read's bytes and ends it
 * with a `stream.close` whose reason says how it went; a write's bytes go the other way, then an empty frame for the
 * end of them. Either way the receiver's `stream.ack`s say how much it has taken, and the sender keeps only
 * `FILE_STREAM_WINDOW_BYTES` ahead of them: the host's of a write, Kantel's reader's of a read (`ack`). A port's client
 * is kept to a window too (`HOST_FEATURES.portAcks`), and all of a link's streams to one together (stream-window.ts).
 *
 * Nothing here is Node-only: a Cloudflare Durable Object holding the socket can host it the same way.
 */
import { isKantelError } from "@kantel/contracts";
import { parseMountStatuses, parseMountsAt } from "./facts.ts";
import {
	decodeStreamFrame,
	encodeStreamFrame,
	FILE_STREAM_WINDOW_BYTES,
	HOST_CLOSE_PROTOCOL,
	HOST_CLOSE_REPLACED,
	HOST_CLOSE_SILENT,
	HOST_EVENT_MOUNTS,
	HOST_FEATURES,
	HOST_PROTOCOL_VERSION,
	type HostBucketSource,
	type HostCapacity,
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostEgressRecord,
	type HostEnvAnswer,
	type HostError,
	type HostEvent,
	type HostFileOpen,
	type HostHello,
	type HostMeshPeer,
	type HostMessage,
	HostMethods,
	type HostMountStatus,
	type HostSecrets,
	type HostSigningKey,
	type HostSigningRecord,
	type HostWelcome,
	parseHostMessage,
} from "./protocol.ts";
import { createLinkWindow, createPortWriter, FILE_LEAST_BYTES, type LinkWindow } from "./stream-window.ts";

/** What the server gives the hub of a socket it accepted. */
export interface HostSocket {
	sendText(text: string): void;
	sendBinary(bytes: Uint8Array): void;
	close(code: number, reason: string): void;
	/**
	 * The bytes sent but not yet written out (a WebSocket's `bufferedAmount`), so a file stream's writer can wait for
	 * the host to keep up. Absent, a writer can't tell and doesn't wait.
	 */
	bufferedAmount?(): number;
}

/** What the hub gives back: the server feeds it the socket's frames. */
export interface AcceptedHost {
	receive(frame: string | Uint8Array): void;
	closed(code: number, reason: string): void;
}

/** A call the host answered with an error, or that never got an answer. */
export class HostCallError extends Error {
	readonly code: string;
	/**
	 * The host wasn't there to answer: not connected, or gone while the call waited. A host's own refusal or failure,
	 * and a timeout, isn't this.
	 */
	readonly disconnected: boolean;
	/**
	 * Sent, and never answered: whether the host carried it out is unknown (`HostError.unanswered`). A call that never
	 * left (not connected) is `disconnected` only; one whose host went while it waited is both.
	 */
	readonly unanswered: boolean;
	/** The host said its failed start let go of the sandbox's memory (`HostError.memoryDropped`). */
	readonly memoryDropped: boolean;
	/**
	 * For an operation (`CallOptions.operationId`) whose link dropped: the run of the host it was sent to, which can be
	 * asked again what came of it. Absent from a host that keeps no operations.
	 */
	readonly run?: string;
	constructor(error: HostError, how: { readonly disconnected?: boolean; readonly run?: string } = {}) {
		super(error.message);
		this.name = "HostCallError";
		this.code = error.code;
		this.disconnected = how.disconnected === true;
		this.unanswered = error.unanswered === true;
		this.memoryDropped = error.memoryDropped === true;
		if (how.run !== undefined) this.run = how.run;
	}
}

/**
 * What `work` answers, unless `signal` aborts first: for a wait before a call is sent (finding the replica that holds its
 * host, signing it), so one whose caller has gone or whose time is up by then never is.
 */
export function beforeSend<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return work;
	return new Promise((resolve, reject) => {
		const stop = () => reject(new HostCallError({ code: "timeout", message: "The call ended before it was sent" }));
		if (signal.aborted) return stop();
		signal.addEventListener("abort", stop, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
	});
}

/** How long a stream may take to open. */
export interface OpenOptions {
	/** Default `OPEN_TIMEOUT_MS`. */
	readonly timeoutMs?: number;
	/** Ends the wait for it, as `CallOptions.signal` does. */
	readonly signal?: AbortSignal;
}

export interface CallOptions {
	/** Default `HostHubOptions.callTimeoutMs`. */
	readonly timeoutMs?: number;
	/** Progress the host sends on the call (a streamed command's output). */
	readonly onEvent?: (event: HostEvent) => void;
	/**
	 * Ends the wait for the answer, which is then dropped; the host is told nothing. What stops a command is its own call,
	 * `sandbox.exec.kill` (`HOST_FEATURES.execControl`).
	 */
	readonly signal?: AbortSignal;
	/** Names a call that changes something, so its host carries it out once (`HOST_FEATURES.operations`). */
	readonly operationId?: string;
	/**
	 * With `operationId`, for a call asked again: the run of the host it was first sent to (`HostCallError.run`). It is
	 * sent only to that run, and is `unknown_operation` on any other, which can't say what came of it.
	 */
	readonly run?: string;
}

/** One end of a port stream: bytes from the sandbox's port arrive at `data`. */
export interface PortSink {
	data(bytes: Uint8Array): void;
	/** The sandbox's side ended. */
	end(reason: string): void;
	/**
	 * Whoever takes the bytes says how much it has taken (`PortStream.ack`), so the host stays within
	 * `FILE_STREAM_WINDOW_BYTES` of that rather than sending all the port has: for a reader that may be slower than the
	 * port, whose bytes would otherwise pile up here. A host from before it could sends as fast as it can.
	 */
	readonly acks?: boolean;
}

/** The other end: bytes written go to the sandbox's port. */
export interface PortStream {
	readonly stream: number;
	/**
	 * Sent as the sandbox takes what was sent before (`HOST_FEATURES.portAcks`; at once to a host from before it). A
	 * client too far ahead of its sandbox has the stream ended, its sink told, rather than fill the memory here.
	 */
	write(bytes: Uint8Array): void;
	/** Closes the stream both ways, once what was written has been sent. */
	close(): void;
	/** With the sink's `acks`: its reader has taken `taken` bytes of the port's in all. Absent where it can't be told. */
	ack?(taken: number): void;
}

/** `sandbox.files.open`'s params but the stream, which the hub picks. */
export interface FileOpenParams {
	readonly sandboxId: string;
	readonly path: string;
	readonly op: "read" | "write";
	/** For a write: the file's permissions, such as 0o644. */
	readonly mode?: number;
}

/** Kantel's end of a file stream: a port stream, and what a write needs on top. */
export interface FileStreamHandle extends PortStream {
	/** The end of a write's bytes: an empty frame, which the host reads as the end of input. */
	finish(): void;
	/**
	 * Resolves once the sandbox has taken all but `FILE_STREAM_WINDOW_BYTES` of what was written (the host's
	 * `stream.ack`), and the host's socket has less than `FILE_STREAM_BUFFER_BYTES` waiting to go out, so a writer
	 * doesn't pile a whole file into memory; at once when the stream has ended.
	 */
	drained(): Promise<void>;
	/**
	 * A read's reader has taken `taken` bytes of it in all: a `stream.ack` to the host, which sends no more than
	 * `FILE_STREAM_WINDOW_BYTES` past what it was last told.
	 */
	ack(taken: number): void;
}

/** A file stream once the host has opened it: the size it answered for a read. */
export interface OpenedFile {
	readonly stream: FileStreamHandle;
	readonly size?: number;
}

/** How a stream ends whose host's link dropped (`PortSink.end`). */
export const HOST_DISCONNECTED = "the host disconnected";

/** How much a file stream's writer lets wait in the host's socket before it waits too. */
export const FILE_STREAM_BUFFER_BYTES = 8 * 1024 * 1024;
// How far a file stream's writer may get ahead of what the sandbox has taken (the host's `stream.ack`) is
// `FILE_STREAM_WINDOW_BYTES`. The socket's own count isn't enough: under Bun, ws's `bufferedAmount` never comes down
// again, and a send past its backpressure limit is queued and may be sent twice. Kept well under that limit (16 MiB),
// so a write never reaches it.
const DRAIN_POLL_MS = 10;
/** How long opening a stream may take. */
export const OPEN_TIMEOUT_MS = 20_000;

/** Structured record emitted once when a host's WebSocket link closes. */
export interface HostLinkClose {
	readonly event: "host.link_close";
	readonly hostId: string;
	readonly code: number;
	/** `"local"` when the control plane closed the link; `"peer"` when the host or transport closed it first. */
	readonly side: "local" | "peer";
	/** Milliseconds since the last frame arrived from the host on this link. */
	readonly sinceLastFrameMs: number;
	/** Milliseconds this link was open before closing. */
	readonly linkAgeMs: number;
	/** Milliseconds the hosting hub/object has been up. */
	readonly uptimeMs: number;
	/** Host RPC calls in flight on this link when it closed. */
	readonly callsInFlight: number;
	/** Whether the link had finished its hello/welcome handshake before closing. */
	readonly welcomed: boolean;
	readonly reason?: string;
}

export interface HostHubOptions {
	/**
	 * The host said hello: reconcile and answer with its welcome. Throwing refuses the connection (closed with 4002 and
	 * the error's message).
	 */
	onHello(hostId: string, hello: HostHello): Promise<HostWelcome>;
	onHeartbeat?(hostId: string, capacity: HostCapacity): void;
	/**
	 * A welcomed host's usage tick (a `usage` message), as it came: the service checks it. A promise answered is the tick
	 * being taken: once it resolves, on a connection whose welcome had `usageAcks`, the hub acknowledges the tick's `seq`
	 * (`usage.ack`). Nothing answered, or a promise that rejects, acknowledges nothing. An ack covers every earlier tick
	 * too, so the promise must resolve only once this tick and every one the host sent before it are taken (the compute
	 * plane holds a tick it couldn't take, and every one after it, until they can be: `ComputeService.recordUsage`).
	 */
	onUsage?(hostId: string, usage: unknown): Promise<unknown> | undefined;
	/** A sandbox changed state (an event not tied to a call). */
	onEvent?(hostId: string, event: HostEvent): void;
	/** The host's current connection ended. */
	onDisconnected?(hostId: string): void;
	/** A connection's hello was welcomed: the host is connected (`connected`) from now on. */
	onWelcomed?(hostId: string): void;
	/**
	 * The host has its welcome, and isn't connected (`connected`) yet: nothing else reaches it, and nothing is placed on
	 * it, until this resolves. `call` reaches this connection alone, as `call` would once it is connected: the fence of a
	 * lost host (`HostsService.sandboxes.fence`) deletes its sandboxes with it, before it is used again. Throwing refuses
	 * the connection, as a hello's refusal does, so the host connects again later and is fenced then.
	 */
	onFence?(
		hostId: string,
		call: <T = unknown>(method: string, params: unknown, options?: CallOptions) => Promise<T>,
	): Promise<void>;
	/**
	 * A host's `secrets.fetch`: the sandbox's protected values, or `undefined` unless the sandbox is on `hostId` (answered
	 * `not_found`). Absent, every fetch is answered `unavailable`.
	 */
	secrets?(hostId: string, sandboxId: string): Promise<HostSecrets | undefined>;
	/**
	 * A host's `env.fetch`: the sandbox's env as Kantel has it now, or `undefined` unless the sandbox is on `hostId`
	 * (answered `not_found`). Absent, every fetch is answered `unsupported`, and the host applies the env it was sent.
	 */
	env?(hostId: string, sandboxId: string): Promise<HostEnvAnswer | undefined>;
	/**
	 * A host's `signing.fetch`: the sandbox's Git signing key (for host memory only), or `undefined` unless the sandbox
	 * is on `hostId` (answered `not_found`). Absent, every fetch is answered `unavailable`.
	 */
	signing?(hostId: string, sandboxId: string): Promise<HostSigningKey | undefined>;
	/** A batch of what a host's egress proxy handled (an `egress` event). */
	onEgress?(hostId: string, records: readonly HostEgressRecord[]): void | Promise<void>;
	/** A batch of host-side Git signing decisions (a `signing` event). */
	onSigning?(hostId: string, records: readonly HostSigningRecord[]): void | Promise<void>;
	/**
	 * A host's `bucket.fetch`: the bucket source with its credentials, or `undefined` unless the sandbox is on `hostId`
	 * and mounts it (answered `not_found`). Absent, every fetch is answered `unavailable`.
	 */
	bucketSource?(hostId: string, sandboxId: string, bucketSourceId: string): Promise<HostBucketSource | undefined>;
	/**
	 * A host's `disk.locate`: where the version is, and a grant to fetch it naming `hostId`. A `KantelError` it throws
	 * (`not_found`, `not_supported`, `invalid`) is answered with its code and message, anything else `unavailable`.
	 * Absent, every call is answered `unsupported`.
	 */
	diskLocate?(hostId: string, params: HostDiskLocateParams): Promise<HostDiskLocateResult>;
	/**
	 * A sandbox's mounts changed status (a `sandbox.mounts` event), checked and clipped, with when the host set them
	 * (`HostSandbox.mountsAt`; absent from a host too old to say).
	 */
	onMounts?(
		hostId: string,
		sandboxId: string,
		mounts: readonly HostMountStatus[],
		mountsAt?: number,
	): void | Promise<void>;
	/** A sandbox's port carried something past this process, by whoever holds its host's link (`held-hosts.ts`). */
	onUsed?(sandboxId: string): void;
	/**
	 * The host's welcome as its record says now. Given, `rewelcome` sends this, read afresh (one read at a time per
	 * connection, each after the last was sent), not the welcome it was handed, which may be older; and settings changed
	 * while a hello is being answered are read again once it is welcomed.
	 */
	welcomeNow?(hostId: string): Promise<HostWelcome>;
	/**
	 * The host's mesh peers as its pool has them now (`HOST_FEATURES.mesh`): what `remesh` sends as `mesh.peers`, read
	 * afresh in turn with the welcomes, so an older list never lands after a newer one. Undefined sends nothing (a host
	 * without the mesh); an empty list is no peers (its pool's sync is off).
	 */
	meshPeersNow?(hostId: string): Promise<readonly HostMeshPeer[] | undefined>;
	/** Default 120 s: a cold boot and a template build are slow. */
	readonly callTimeoutMs?: number;
	/** How long a host may take to say hello. Default 30 s. */
	readonly helloTimeoutMs?: number;
	/**
	 * How long a welcomed connection may carry nothing from the host (no heartbeat, nor any other message or frame)
	 * before it is closed as lost (4009, `HOST_CLOSE_SILENT`). Default three heartbeats: 3 × the welcome's
	 * `heartbeatSeconds`, 45 s at the default 15 s. `0` turns it off.
	 */
	readonly heartbeatDeadlineMs?: number;
	/** Called when a host RPC settles (answer, error, timeout or disconnect), with its duration in ms and method name. */
	readonly onCallDone?: (durationMs: number, method: string) => void;
	/** Called once each time a host WebSocket link closes, with its diagnostics. */
	readonly onLinkClose?: (event: HostLinkClose) => void;
	/** Structured log sink for host link closes. Default `console.log`. */
	readonly log?: (message: string) => void;
	/** Clock in ms for link age, uptime and silence timing. Default `Date.now`. */
	readonly now?: () => number;
	/** When the hosting process or Durable Object started, for link-close `uptimeMs`. Default `now()` when the hub is created. */
	readonly startedAt?: number;
}

export interface HostHub {
	accept(hostId: string, socket: HostSocket): AcceptedHost;
	/** Whether the host has a welcomed connection now. */
	connected(hostId: string): boolean;
	connectedHosts(): string[];
	call<T = unknown>(hostId: string, method: string, params: unknown, options?: CallOptions): Promise<T>;
	/** Connects a stream to a port of a sandbox on the host. */
	openPort(hostId: string, sandboxId: string, port: number, sink: PortSink, opening?: OpenOptions): Promise<PortStream>;
	/**
	 * Opens a file of a sandbox on the host as a stream (`sandbox.files.open`): a read's bytes arrive at `sink.data`, and
	 * either way the host's `stream.close` reason (`ok <size>` or `error <code>: <message>`) at `sink.end`.
	 */
	openFile(hostId: string, params: FileOpenParams, sink: PortSink, opening?: OpenOptions): Promise<OpenedFile>;
	/** Sends a welcome again, such as with a drain or a desired version. */
	rewelcome(hostId: string, welcome: HostWelcome): void;
	/**
	 * Sends the host its mesh peers as they are now (`mesh.peers`, read with `meshPeersNow`). Mid-hello it waits for the
	 * welcome, which is read again once sent (with `welcomeNow`) and carries the peers.
	 */
	remesh(hostId: string): void;
	disconnect(hostId: string, code: number, reason: string): void;
	closeAll(code: number, reason: string): void;
}

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	/** It is an operation, sent to a host that keeps them. */
	readonly operation: boolean;
	onEvent?: (event: HostEvent) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface StreamSender {
	taken(bytes: number): void;
	/** A port's: Kantel ends it, its host goes on with what it has (`PortWriter.abandon`). */
	abandon?(): void;
	end(): void;
}

interface Connection {
	readonly hostId: string;
	readonly socket: HostSocket;
	/** The run of the host it is of, from a host that keeps operations (`HOST_FEATURES.operations`). */
	run?: string;
	welcomed: boolean;
	closed: boolean;
	/**
	 * Settings changed while its hello was still being answered, which that answer may have read before: with
	 * `welcomeNow`, `true` (read again once welcomed); without, the newest welcome handed over, sent after.
	 */
	later?: HostWelcome | true;
	/** The rewelcomes read and sent in turn. */
	rewelcoming?: Promise<void>;
	readonly pending: Map<string, Pending>;
	readonly streams: Map<number, PortSink>;
	/** What its streams may send (stream-window.ts), and those that do: told of each `stream.ack`, and once they are over. */
	readonly window: LinkWindow;
	readonly senders: Map<number, StreamSender>;
	/** Its host acks what a port has taken (`HOST_FEATURES.portAcks`). */
	portAcks: boolean;
	/** Its first welcome had `usageAcks`: usage ticks taken are acknowledged (`usage.ack`). */
	usageAcks: boolean;
	/** The newest `seq` acknowledged on it, so acks only go forward. */
	usageAcked: number;
	/** When this connection was accepted (`now()`). */
	readonly openedAt: number;
	/** When the last frame from the host arrived (`now()`). */
	heardAt: number;
	/** Closes it once it has been silent for longer than the heartbeat deadline; set once it is welcomed. */
	silence?: ReturnType<typeof setTimeout>;
}

const CLOSED_BY_CLIENT = "closed by the client";

/** What an operation its host can't speak for is answered with (`HostErrorCode`). */
export const UNKNOWN_OPERATION = "unknown_operation";

const offers = (facts: HostHello["facts"], feature: string): boolean =>
	Array.isArray(facts?.features) && facts.features.includes(feature);

export const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const DEFAULT_HELLO_TIMEOUT_MS = 30_000;
/** What kantel-host beats at when its welcome names no interval (apps/host/internal/agent/conn.go). */
const DEFAULT_HEARTBEAT_SECONDS = 15;
/** Heartbeats a welcomed connection may miss in a row before it is taken as lost: the default deadline. */
const HEARTBEATS_MISSED = 3;

/** A payload a host sent that is an object, which is all its type claims until it's checked further. */
const isObject = <T>(value: T): value is NonNullable<T> & object => typeof value === "object" && value !== null;

/** The errors of `diskLocate` a host is answered with as they are; any other is `unavailable`. */
const LOCATE_ERRORS: ReadonlySet<string> = new Set(["not_found", "not_supported", "invalid"]);
/** The longest kind, object ID or version a `disk.locate` may name. */
const LOCATE_NAME_LIMIT = 200;

/** A WebSocket close reason is at most 123 bytes of UTF-8 (RFC 6455); a longer one makes `close` throw. */
const CLOSE_REASON_BYTES = 123;

/** `reason`, cut at a character boundary to fit a close frame. */
export function closeReason(reason: string): string {
	const encoder = new TextEncoder();
	if (encoder.encode(reason).byteLength <= CLOSE_REASON_BYTES) return reason;
	let out = "";
	let bytes = 0;
	for (const character of reason) {
		const size = encoder.encode(character).byteLength;
		if (bytes + size > CLOSE_REASON_BYTES) break;
		out += character;
		bytes += size;
	}
	return out;
}

/**
 * Closes `socket` with `reason` cut to fit (`closeReason`), and never throws: a socket that is already gone, or a code
 * or reason it won't take, is the same as closed. For a client's socket closed with what a host said (a port's end,
 * a refused open), which an untrusted host can make anything.
 */
export function closeQuietly(
	socket: { close(code?: number, reason?: string): void },
	code: number,
	reason: string,
): void {
	try {
		socket.close(code, closeReason(reason));
	} catch {
		try {
			socket.close(1011);
		} catch {
			// Already closed.
		}
	}
}

/** A host error as it came, made safe to throw: its code and message strings, or plain ones in their place. */
function hostError(error: unknown): HostError {
	if (!isObject(error)) return { code: "internal", message: `The host's call failed: ${typeof error}` };
	const { code, message, memoryDropped } = error as { code?: unknown; message?: unknown; memoryDropped?: unknown };
	return {
		code: typeof code === "string" ? code : "internal",
		message: typeof message === "string" ? message : "The host's call failed",
		...(memoryDropped === true ? { memoryDropped: true } : {}),
	};
}

export function createHostHub(options: HostHubOptions): HostHub {
	const held = new Map<string, Connection>();
	let nextCall = 0;
	let nextStream = 0;
	const callTimeout = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
	const now = options.now ?? (() => Date.now());
	const hubStartedAt = options.startedAt ?? now();
	const log = options.log ?? ((message: string) => console.log(message));

	const send = (connection: Connection, message: object) => {
		if (!connection.closed) connection.socket.sendText(JSON.stringify(message));
	};

	/**
	 * Sends the host its welcome as its record says now (`welcomeNow`), one read at a time per connection, each after
	 * the last was sent: the last sent was read after the last change that asked for it.
	 */
	const refresh = (connection: Connection) => {
		const read = options.welcomeNow;
		if (read === undefined) return;
		connection.rewelcoming = (connection.rewelcoming ?? Promise.resolve()).then(async () => {
			if (connection.closed) return;
			try {
				const welcome = await read(connection.hostId);
				send(connection, { type: "welcome", welcome });
			} catch {
				// A host revoked meanwhile is disconnected by its revoke.
			}
		});
	};

	/**
	 * Sends the host its mesh peers as they are now (`meshPeersNow`), in turn with its welcomes: the list sent last was
	 * read after the last change that asked for one.
	 */
	const sendPeers = (connection: Connection) => {
		const read = options.meshPeersNow;
		if (read === undefined) return;
		connection.rewelcoming = (connection.rewelcoming ?? Promise.resolve()).then(async () => {
			if (connection.closed) return;
			try {
				const peers = await read(connection.hostId);
				if (peers !== undefined) send(connection, { type: "mesh.peers", peers });
			} catch {
				// A host revoked meanwhile is disconnected by its revoke.
			}
		});
	};

	/** Closes the socket and forgets the connection; a socket that is already gone (`close` throws) is the same. */
	const shut = (connection: Connection, code: number, reason: string) => {
		teardown(connection, { code, side: "local", reason }, () => {
			try {
				connection.socket.close(code, closeReason(reason));
			} catch {
				// Already closed.
			}
		});
	};

	const teardown = (
		connection: Connection,
		close: { readonly code: number; readonly side: "local" | "peer"; readonly reason: string },
		closeSocket?: () => void,
	) => {
		if (connection.closed) return;
		connection.closed = true;
		closeSocket?.();
		if (connection.silence !== undefined) clearTimeout(connection.silence);
		const at = now();
		const callsInFlight = connection.pending.size;
		const event: HostLinkClose = {
			event: "host.link_close",
			hostId: connection.hostId,
			code: Number.isFinite(close.code) ? close.code : 1006,
			side: close.side,
			sinceLastFrameMs: Math.max(0, Math.round(at - connection.heardAt)),
			linkAgeMs: Math.max(0, Math.round(at - connection.openedAt)),
			uptimeMs: Math.max(0, Math.round(at - hubStartedAt)),
			callsInFlight,
			welcomed: connection.welcomed,
			...(close.reason === "" ? {} : { reason: closeReason(close.reason) }),
		};
		try {
			options.onLinkClose?.(event);
			log(JSON.stringify(event));
		} catch {
			// Diagnostics must never stop connection teardown.
		}
		for (const [id, pending] of connection.pending) {
			clearTimeout(pending.timer);
			pending.reject(
				new HostCallError(
					{ code: "unavailable", message: `The host disconnected: ${close.reason}`, unanswered: true },
					{
						disconnected: true,
						...(pending.operation && connection.run !== undefined ? { run: connection.run } : {}),
					},
				),
			);
			connection.pending.delete(id);
		}
		for (const sender of [...connection.senders.values()]) sender.end();
		connection.senders.clear();
		for (const [id, sink] of connection.streams) {
			connection.streams.delete(id);
			// One that fails keeps none of the others, nor the host's going, from being told.
			try {
				sink.end(HOST_DISCONNECTED);
			} catch {
				// Its client is gone.
			}
		}
		if (held.get(connection.hostId) === connection) {
			held.delete(connection.hostId);
			options.onDisconnected?.(connection.hostId);
		}
	};

	/**
	 * Closes a welcomed connection that carries nothing from the host for longer than the heartbeat deadline: by default
	 * three of the heartbeats its welcome asked for, which the host beats at for as long as the connection lasts.
	 */
	const watchSilence = (connection: Connection, welcome: HostWelcome) => {
		const beat = welcome.heartbeatSeconds > 0 ? welcome.heartbeatSeconds : DEFAULT_HEARTBEAT_SECONDS;
		const deadline = options.heartbeatDeadlineMs ?? HEARTBEATS_MISSED * beat * 1000;
		if (!(deadline > 0) || !Number.isFinite(deadline)) return;
		connection.heardAt = now();
		const check = () => {
			connection.silence = undefined;
			if (connection.closed) return;
			const quiet = now() - connection.heardAt;
			if (quiet < deadline) {
				connection.silence = setTimeout(check, deadline - quiet);
				return;
			}
			shut(connection, HOST_CLOSE_SILENT, `Nothing from the host for ${Math.round(quiet / 1000)} s`);
		};
		connection.silence = setTimeout(check, deadline);
	};

	/** Sends a call on `connection`, whether or not it is connected yet (`onFence`'s calls are, before it is). */
	const callOn = <T>(connection: Connection, method: string, params: unknown, callOptions: CallOptions = {}) => {
		const onCallDone = options.onCallDone;
		const started = onCallDone === undefined ? 0 : performance.now();
		const pendingCall = new Promise<T>((resolve, reject) => {
			if (connection.closed) {
				reject(
					new HostCallError(
						{ code: "unavailable", message: `Host ${connection.hostId} is not connected` },
						{ disconnected: true },
					),
				);
				return;
			}
			// Aborted before it was sent: never sent (its abort event has been and gone).
			if (callOptions.signal?.aborted === true) {
				reject(new HostCallError({ code: "timeout", message: `${method} was aborted` }));
				return;
			}
			const { operationId, run } = callOptions;
			if (run !== undefined && run !== connection.run) {
				const message = `Host ${connection.hostId} restarted before it answered ${method}`;
				reject(new HostCallError({ code: UNKNOWN_OPERATION, message, unanswered: true }));
				return;
			}
			nextCall += 1;
			const id = `c${nextCall}`;
			const timeoutMs = callOptions.timeoutMs ?? callTimeout;
			const signal = callOptions.signal;
			const onAbort = () => {
				if (!connection.pending.delete(id)) return;
				clearTimeout(timer);
				reject(new HostCallError({ code: "timeout", message: `${method} was aborted`, unanswered: true }));
			};
			// However it settles, its listener goes: a signal shared by many calls (a detached command's every poll)
			// would otherwise keep one per call, and the connection each closes over.
			const settled =
				<A>(settle: (value: A) => void) =>
				(value: A) => {
					signal?.removeEventListener("abort", onAbort);
					settle(value);
				};
			const timer = setTimeout(() => {
				connection.pending.delete(id);
				settled(reject)(
					new HostCallError({
						code: "timeout",
						message: `${method} took longer than ${timeoutMs} ms`,
						unanswered: true,
					}),
				);
			}, timeoutMs);
			connection.pending.set(id, {
				resolve: settled(resolve as (value: unknown) => void),
				reject: settled(reject),
				timer,
				operation: operationId !== undefined,
				...(callOptions.onEvent === undefined ? {} : { onEvent: callOptions.onEvent }),
			});
			signal?.addEventListener("abort", onAbort, { once: true });
			send(connection, {
				type: "call",
				id,
				method,
				params,
				...(operationId === undefined ? {} : { operationId, ...(run === undefined ? {} : { run }) }),
			});
		});
		if (onCallDone === undefined) return pendingCall;
		return pendingCall.finally(() => {
			try {
				onCallDone(performance.now() - started, method);
			} catch {
				// Timing hook errors must never alter a host call's outcome.
			}
		});
	};

	const current = (hostId: string): Connection => {
		const connection = held.get(hostId);
		if (connection === undefined || !connection.welcomed || connection.closed) {
			throw new HostCallError(
				{ code: "unavailable", message: `Host ${hostId} is not connected` },
				{ disconnected: true },
			);
		}
		return connection;
	};

	/** A new stream on `connection`, its frames from the host going to `sink`. */
	const register = (connection: Connection, sink: PortSink): number => {
		nextStream = (nextStream % 0x7fff_ffff) + 1;
		connection.streams.set(nextStream, sink);
		return nextStream;
	};

	/** A stream is over, or its sender is: nothing more goes either way. Its sink, if it was still open. */
	const drop = (connection: Connection, stream: number): PortSink | undefined => {
		const sink = connection.streams.get(stream);
		connection.streams.delete(stream);
		connection.senders.get(stream)?.end();
		connection.senders.delete(stream);
		return sink;
	};

	/** Ends a stream from here, its host told why. */
	const endStream = (connection: Connection, stream: number, reason: string) => {
		const abandon = connection.senders.get(stream)?.abandon;
		if (abandon === undefined) {
			if (drop(connection, stream) === undefined) return;
		} else {
			if (!connection.streams.delete(stream)) return;
			abandon();
		}
		send(connection, { type: "stream.close", stream, reason });
	};

	/** Kantel's end of a port's stream the host opened. */
	const portStream = (connection: Connection, stream: number, sink: PortSink): PortStream => {
		const open = () => !connection.closed && connection.streams.has(stream);
		const sendFrame = (bytes: Uint8Array) => {
			// One stream's end as the link goes leaves room for the next to send.
			if (!connection.closed) connection.socket.sendBinary(encodeStreamFrame(stream, bytes));
		};
		const tooSlow = () => {
			const why = "The sandbox takes what it is sent too slowly";
			endStream(connection, stream, why);
			sink.end(why);
		};
		// Its host may have ended it as it opened.
		const writer =
			connection.portAcks && open()
				? createPortWriter(connection.window, sendFrame, () => connection.senders.delete(stream), tooSlow)
				: undefined;
		if (writer !== undefined) connection.senders.set(stream, writer);
		return {
			stream,
			write(bytes) {
				if (bytes.byteLength === 0 || !open()) return;
				if (writer === undefined) return sendFrame(bytes);
				if (!writer.write(bytes)) tooSlow();
			},
			close() {
				if (writer === undefined) return endStream(connection, stream, CLOSED_BY_CLIENT);
				if (!connection.streams.delete(stream)) return;
				writer.close(() => send(connection, { type: "stream.close", stream, reason: CLOSED_BY_CLIENT }));
			},
			ack(bytes) {
				if (sink.acks === true && open()) send(connection, { type: "stream.ack", stream, acked: bytes });
			},
		};
	};

	/** Answers a host's `bucket.fetch`, for the host the connection was checked against, as `secrets.fetch` is. */
	const answerBucket = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const named: { readonly sandboxId?: unknown; readonly bucketSourceId?: unknown } = isObject(params) ? params : {};
		const { sandboxId, bucketSourceId } = named;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "bucket.fetch names no sandbox" } });
			return;
		}
		if (typeof bucketSourceId !== "string" || bucketSourceId === "") {
			reply({ error: { code: "not_found", message: "bucket.fetch names no bucket source" } });
			return;
		}
		if (!connection.welcomed || options.bucketSource === undefined) {
			reply({ error: { code: "unavailable", message: "Kantel has no bucket sources to give now" } });
			return;
		}
		try {
			const source = await options.bucketSource(connection.hostId, sandboxId, bucketSourceId);
			if (source === undefined) {
				const message = `No bucket source ${bucketSourceId} for sandbox ${sandboxId} on this host`;
				reply({ error: { code: "not_found", message } });
			} else {
				reply({ result: source });
			}
		} catch {
			// Not the error's own text, as for secrets: the host needs only to retry later.
			reply({ error: { code: "unavailable", message: "The bucket source is unavailable now" } });
		}
	};

	/** Answers a host's `env.fetch`, for the host the connection was checked against, as `secrets.fetch` is. */
	const answerEnv = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const sandboxId = (params as { readonly sandboxId?: unknown } | null | undefined)?.sandboxId;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "env.fetch names no sandbox" } });
			return;
		}
		if (options.env === undefined) {
			reply({ error: { code: "unsupported", message: "Kantel answers no env.fetch call" } });
			return;
		}
		if (!connection.welcomed) {
			reply({ error: { code: "unavailable", message: "Kantel has no env to give now" } });
			return;
		}
		try {
			const answer = await options.env(connection.hostId, sandboxId);
			if (answer === undefined)
				reply({ error: { code: "not_found", message: `No sandbox ${sandboxId} on this host` } });
			else reply({ result: answer });
		} catch {
			reply({ error: { code: "unavailable", message: "The sandbox's env is unavailable now" } });
		}
	};

	/** Answers a host's `disk.locate`, for the host the connection was checked against. */
	const answerDiskLocate = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const named: { readonly kind?: unknown; readonly objectId?: unknown; readonly version?: unknown } = isObject(params)
			? params
			: {};
		const name = (value: unknown) =>
			typeof value === "string" && value !== "" && value.length <= LOCATE_NAME_LIMIT ? value : undefined;
		const kind = name(named.kind);
		const objectId = name(named.objectId);
		const version = name(named.version);
		if (kind === undefined || objectId === undefined || version === undefined) {
			reply({ error: { code: "invalid", message: "disk.locate names a kind, an object and a version" } });
			return;
		}
		if (options.diskLocate === undefined) {
			reply({ error: { code: "unsupported", message: "Kantel answers no disk.locate call" } });
			return;
		}
		if (!connection.welcomed) {
			reply({ error: { code: "unavailable", message: "Kantel can't locate disks now" } });
			return;
		}
		try {
			reply({
				result: await options.diskLocate(connection.hostId, { kind, objectId, version }),
			});
		} catch (error) {
			if (isKantelError(error) && LOCATE_ERRORS.has(error.code)) {
				reply({ error: { code: error.code, message: error.message } });
			} else {
				reply({ error: { code: "unavailable", message: "Kantel can't locate disks now" } });
			}
		}
	};

	/** Answers a host's `signing.fetch`, for the host the connection was checked against. */
	const answerSigning = async (
		connection: Connection,
		params: unknown,
		reply: (body: { readonly result: unknown } | { readonly error: HostError }) => void,
	) => {
		const sandboxId = (params as { readonly sandboxId?: unknown } | null | undefined)?.sandboxId;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "signing.fetch names no sandbox" } });
			return;
		}
		if (!connection.welcomed || options.signing === undefined) {
			reply({ error: { code: "unavailable", message: "Kantel has no Git signing key to give now" } });
			return;
		}
		try {
			const key = await options.signing(connection.hostId, sandboxId);
			if (key === undefined) {
				reply({ error: { code: "not_found", message: `No sandbox ${sandboxId} on this host` } });
			} else {
				reply({ result: key });
			}
		} catch {
			reply({ error: { code: "unavailable", message: "The sandbox's Git signing key is unavailable now" } });
		}
	};

	/** Answers a host's call (`secrets.fetch`, `env.fetch`, `signing.fetch`, `bucket.fetch` or `disk.locate`) for the host its connection was checked against. */
	const answer = async (connection: Connection, message: HostMessage) => {
		const id = message.id;
		if (typeof id !== "string" || id === "") return;
		const reply = (body: { readonly result: unknown } | { readonly error: HostError }) =>
			send(connection, { type: "result", id, ...body });
		if (message.method === HostMethods.bucketFetch) {
			await answerBucket(connection, message.params, reply);
			return;
		}
		if (message.method === HostMethods.envFetch) {
			await answerEnv(connection, message.params, reply);
			return;
		}
		if (message.method === HostMethods.signingFetch) {
			await answerSigning(connection, message.params, reply);
			return;
		}
		if (message.method === HostMethods.diskLocate) {
			await answerDiskLocate(connection, message.params, reply);
			return;
		}
		if (message.method !== HostMethods.secretsFetch) {
			reply({ error: { code: "unsupported", message: `Kantel answers no ${String(message.method)} call` } });
			return;
		}
		const sandboxId = (message.params as { readonly sandboxId?: unknown } | null | undefined)?.sandboxId;
		if (typeof sandboxId !== "string" || sandboxId === "") {
			reply({ error: { code: "not_found", message: "secrets.fetch names no sandbox" } });
			return;
		}
		if (!connection.welcomed || options.secrets === undefined) {
			reply({ error: { code: "unavailable", message: "Kantel has no protected values to give now" } });
			return;
		}
		try {
			const secrets = await options.secrets(connection.hostId, sandboxId);
			if (secrets === undefined) {
				reply({ error: { code: "not_found", message: `No sandbox ${sandboxId} on this host` } });
			} else {
				reply({ result: secrets });
			}
		} catch {
			// Not the error's own text: it is the control plane's business, and the host needs only to retry later.
			reply({ error: { code: "unavailable", message: "The sandbox's protected values are unavailable now" } });
		}
	};

	const egress = (hostId: string, records: readonly HostEgressRecord[]) => {
		try {
			const kept = options.onEgress?.(hostId, records);
			if (kept instanceof Promise) kept.catch(() => undefined);
		} catch {
			// A log that fails to keep is no reason to drop the host.
		}
	};

	const signing = (hostId: string, records: readonly HostSigningRecord[]) => {
		try {
			const kept = options.onSigning?.(hostId, records);
			if (kept instanceof Promise) kept.catch(() => undefined);
		} catch {
			// An audit report that fails to keep is no reason to drop the host.
		}
	};

	/**
	 * A `sandbox.mounts` event: `{ sandboxId, mounts }`, or the sandbox with its `mounts` as a create answers it. One
	 * that isn't shaped so is dropped; a report that fails to keep is no reason to drop the host.
	 */
	const mounts = (hostId: string, event: HostEvent) => {
		if (options.onMounts === undefined) return;
		const fields: { readonly sandboxId?: unknown; readonly mounts?: unknown; readonly mountsAt?: unknown } = event;
		const sandbox: { readonly id?: unknown; readonly mounts?: unknown; readonly mountsAt?: unknown } = isObject(
			event.sandbox,
		)
			? event.sandbox
			: {};
		const sandboxId = typeof fields.sandboxId === "string" ? fields.sandboxId : sandbox.id;
		if (typeof sandboxId !== "string" || sandboxId === "") return;
		const statuses = parseMountStatuses(fields.mounts !== undefined ? fields.mounts : sandbox.mounts);
		if (statuses === undefined) return;
		const at = parseMountsAt(fields.mounts !== undefined ? fields.mountsAt : sandbox.mountsAt);
		try {
			const kept = options.onMounts(hostId, sandboxId, statuses, at);
			if (kept instanceof Promise) kept.catch(() => undefined);
		} catch {
			// As for egress.
		}
	};

	/**
	 * A usage tick, to the service; with acks on, its `seq` acknowledged once the service has taken it. The service takes
	 * a host's ticks in the order they came, so acks go out in order too; one that would go back is left out.
	 */
	const takeUsage = (connection: Connection, report: object) => {
		const taken = options.onUsage?.(connection.hostId, report);
		const seq = (report as { readonly seq?: unknown }).seq;
		if (!connection.usageAcks || !(taken instanceof Promise)) return;
		if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
			taken.catch(() => undefined);
			return;
		}
		taken.then(
			() => {
				if (connection.closed || seq <= connection.usageAcked) return;
				connection.usageAcked = seq;
				try {
					send(connection, { type: "usage.ack", acked: seq });
				} catch {
					// A socket gone meanwhile: the host sends the tick again on its next connection.
				}
			},
			() => undefined,
		);
	};

	const hello = async (connection: Connection, message: HostHello | undefined) => {
		try {
			if (message === undefined) throw new Error("The first message must be a hello");
			if (message.facts?.protocol !== HOST_PROTOCOL_VERSION) {
				throw new Error(
					`This control plane speaks host protocol ${HOST_PROTOCOL_VERSION}, not ${String(message.facts?.protocol)}`,
				);
			}
			if (message.hostId !== "" && message.hostId !== connection.hostId) {
				throw new Error("The hello names another host than the credential");
			}
			if (typeof message.run === "string" && message.run !== "" && offers(message.facts, HOST_FEATURES.operations)) {
				connection.run = message.run;
			}
			connection.portAcks = offers(message.facts, HOST_FEATURES.portAcks);
			const welcome = await options.onHello(connection.hostId, message);
			if (connection.closed) return;
			// The first welcome decides it for the connection, as it does on the host: a rewelcome forwarded by an older
			// replica, without it, changes nothing.
			connection.usageAcks = welcome.usageAcks === true;
			send(connection, { type: "welcome", welcome });
			// The host beats at its first welcome's interval for as long as the connection lasts: a host that goes silent
			// during its fence is closed as any is.
			watchSilence(connection, welcome);
			// The host takes calls only once it has its welcome: a lost host's fence goes first, on this connection alone,
			// while it isn't connected to anything else.
			if (options.onFence !== undefined) {
				await options.onFence(connection.hostId, (method, params, callOptions) =>
					callOn(connection, method, params, callOptions),
				);
				if (connection.closed) return;
			}
			connection.welcomed = true;
			options.onWelcomed?.(connection.hostId);
			const later = connection.later;
			connection.later = undefined;
			if (later === true) refresh(connection);
			else if (later !== undefined) send(connection, { type: "welcome", welcome: later });
		} catch (error) {
			shut(connection, HOST_CLOSE_PROTOCOL, error instanceof Error ? error.message : "The hello was refused");
		}
	};

	return {
		accept(hostId, socket) {
			const openedAt = now();
			const connection: Connection = {
				hostId,
				socket,
				welcomed: false,
				closed: false,
				pending: new Map(),
				streams: new Map(),
				window: createLinkWindow(),
				senders: new Map(),
				portAcks: false,
				usageAcks: false,
				usageAcked: 0,
				openedAt,
				heardAt: openedAt,
			};
			const older = held.get(hostId);
			held.set(hostId, connection);
			if (older !== undefined) {
				shut(older, HOST_CLOSE_REPLACED, "A newer connection for the host took over");
			}
			let greeted = false;
			const helloTimer = setTimeout(() => {
				if (greeted || connection.closed) return;
				shut(connection, HOST_CLOSE_PROTOCOL, "No hello");
			}, options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS);
			/** One port stream's sink failing (its client went away) ends that stream, not the host's connection. */
			const toSink = (stream: number, sink: PortSink, deliver: (sink: PortSink) => void) => {
				try {
					deliver(sink);
				} catch {
					if (connection.streams.get(stream) === sink) endStream(connection, stream, CLOSED_BY_CLIENT);
				}
			};
			const handle = (frame: string | Uint8Array) => {
				if (typeof frame !== "string") {
					const decoded = decodeStreamFrame(frame);
					if (decoded === undefined) return;
					const sink = connection.streams.get(decoded.stream);
					if (sink === undefined) return;
					if (decoded.payload.byteLength === 0) {
						drop(connection, decoded.stream);
						toSink(decoded.stream, sink, (s) => s.end("closed by the sandbox"));
					} else {
						toSink(decoded.stream, sink, (s) => s.data(decoded.payload));
					}
					return;
				}
				const message = parseHostMessage(frame);
				if (message === undefined) return;
				if (!greeted) {
					greeted = true;
					clearTimeout(helloTimer);
					// It settles on its own (refusals close the connection); this catch is the last line.
					hello(connection, message.type === "hello" ? message.hello : undefined).catch(() =>
						teardown(connection, { code: HOST_CLOSE_PROTOCOL, side: "local", reason: "the hello failed" }),
					);
					return;
				}
				// Anyone's machine can be a host (account hosts): a payload is read only once it is an object.
				switch (message.type) {
					case "call":
						// It settles on its own, answering the host even on a failure; this catch is the last line.
						answer(connection, message).catch(() => undefined);
						return;
					case "heartbeat":
						if (isObject(message.heartbeat)) options.onHeartbeat?.(hostId, message.heartbeat.capacity);
						return;
					case "usage":
						if (connection.welcomed && isObject(message.usage)) takeUsage(connection, message.usage);
						return;
					case "result": {
						const id = typeof message.id === "string" ? message.id : undefined;
						const pending = id === undefined ? undefined : connection.pending.get(id);
						if (pending === undefined || id === undefined) return;
						// What settles it is made first: only then is the call forgotten, so it can't be left unsettled.
						const failed =
							message.error === undefined || message.error === null
								? undefined
								: new HostCallError(hostError(message.error));
						connection.pending.delete(id);
						clearTimeout(pending.timer);
						if (failed !== undefined) pending.reject(failed);
						else pending.resolve(message.result);
						return;
					}
					case "event": {
						if (!isObject(message.event)) return;
						if (typeof message.call === "string" && message.call !== "") {
							connection.pending.get(message.call)?.onEvent?.(message.event);
							return;
						}
						if (message.event.kind === "egress") {
							if (connection.welcomed && Array.isArray(message.event.egress)) egress(hostId, message.event.egress);
							return;
						}
						if (message.event.kind === "signing") {
							if (connection.welcomed && Array.isArray(message.event.signing)) signing(hostId, message.event.signing);
							return;
						}
						if (message.event.kind === HOST_EVENT_MOUNTS) {
							if (connection.welcomed) mounts(hostId, message.event);
							return;
						}
						options.onEvent?.(hostId, message.event);
						return;
					}
					case "stream.ack": {
						const stream = message.stream ?? 0;
						const { acked } = message;
						if (typeof acked === "number" && Number.isSafeInteger(acked)) connection.senders.get(stream)?.taken(acked);
						return;
					}
					case "stream.close": {
						const stream = message.stream ?? 0;
						const sink = drop(connection, stream);
						if (sink === undefined) return;
						toSink(stream, sink, (s) => s.end(typeof message.reason === "string" ? message.reason : "closed"));
						return;
					}
					default:
						return;
				}
			};
			return {
				/**
				 * Never throws: a frame that can't be handled closes this host's connection (4002), so nothing a host sends
				 * escapes into the gateway's socket callback, and the host reconnects.
				 */
				receive(frame) {
					if (connection.closed) return;
					connection.heardAt = now();
					try {
						handle(frame);
					} catch (error) {
						const why = error instanceof Error ? error.message : typeof error;
						shut(connection, HOST_CLOSE_PROTOCOL, `A message from the host couldn't be handled: ${why}`);
					}
				},
				closed(code, reason) {
					clearTimeout(helloTimer);
					teardown(connection, { code, side: "peer", reason: reason || "closed" });
				},
			};
		},
		connected(hostId) {
			const connection = held.get(hostId);
			return connection?.welcomed === true && !connection.closed;
		},
		connectedHosts() {
			return [...held.values()].filter((c) => c.welcomed && !c.closed).map((c) => c.hostId);
		},
		call<T>(hostId: string, method: string, params: unknown, callOptions: CallOptions = {}) {
			let connection: Connection;
			try {
				connection = current(hostId);
			} catch (error) {
				return Promise.reject(error);
			}
			return callOn<T>(connection, method, params, callOptions);
		},
		async openPort(hostId, sandboxId, port, sink, opening) {
			const connection = current(hostId);
			const stream = register(connection, sink);
			try {
				const params = { sandboxId, port, stream, ...(sink.acks === true ? { acks: true } : {}) };
				await this.call(hostId, HostMethods.portOpen, params, { timeoutMs: OPEN_TIMEOUT_MS, ...opening });
			} catch (error) {
				connection.streams.delete(stream);
				throw error;
			}
			return portStream(connection, stream, sink);
		},
		async openFile(hostId, params, sink, opening) {
			const connection = current(hostId);
			// Registered before the call: a read's bytes may follow its answer before the caller has the stream.
			const stream = register(connection, sink);
			let opened: unknown;
			try {
				// A read says its reader acks (`handle.ack`), so the host keeps within its window; one from an older Kantel,
				// which doesn't, is sent as fast as the host can.
				const call: HostFileOpen = { ...params, stream, ...(params.op === "read" ? { acks: true } : {}) };
				opened = await this.call(hostId, HostMethods.fileOpen, call, { timeoutMs: OPEN_TIMEOUT_MS, ...opening });
			} catch (error) {
				connection.streams.delete(stream);
				throw error;
			}
			const size = isObject(opened) ? (opened as { readonly size?: unknown }).size : undefined;
			const open = () => !connection.closed && connection.streams.has(stream);
			// A write's part of the link's window: its bytes sent, less those the host says the sandbox has taken.
			const window = connection.window.open(FILE_LEAST_BYTES, FILE_STREAM_WINDOW_BYTES);
			let wake: (() => void) | undefined;
			if (params.op === "write" && open()) {
				connection.senders.set(stream, {
					taken(bytes) {
						window.taken(bytes);
						wake?.();
					},
					end: () => window.end(),
				});
			}
			const handle: FileStreamHandle = {
				stream,
				write(bytes) {
					if (bytes.byteLength === 0 || !open()) return;
					window.sent(bytes.byteLength);
					connection.socket.sendBinary(encodeStreamFrame(stream, bytes));
				},
				finish() {
					// Its own send: `write` drops an empty chunk, which would otherwise read as the end.
					if (open()) connection.socket.sendBinary(encodeStreamFrame(stream, new Uint8Array(0)));
				},
				// Aborted: what the host still has of it goes with it.
				close: () => endStream(connection, stream, CLOSED_BY_CLIENT),
				ack(bytes) {
					if (params.op === "read" && open()) send(connection, { type: "stream.ack", stream, acked: bytes });
				},
				drained() {
					const waiting = () => {
						if (!open()) return false;
						if (window.room() <= 0) return true;
						const buffered = connection.socket.bufferedAmount?.();
						return buffered !== undefined && buffered >= FILE_STREAM_BUFFER_BYTES;
					};
					if (!waiting()) return Promise.resolve();
					// Checked again on each ack, and every DRAIN_POLL_MS for the socket (and for a stream that ended).
					return new Promise<void>((resolve) => {
						let timer: ReturnType<typeof setTimeout> | undefined;
						const check = () => {
							if (waiting()) return;
							if (timer !== undefined) clearTimeout(timer);
							wake = undefined;
							resolve();
						};
						const poll = () => {
							check();
							if (wake === check) timer = setTimeout(poll, DRAIN_POLL_MS);
						};
						wake = check;
						timer = setTimeout(poll, DRAIN_POLL_MS);
					});
				},
			};
			return {
				stream: handle,
				...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
			};
		},
		rewelcome(hostId, welcome) {
			const connection = held.get(hostId);
			if (connection === undefined || connection.closed) return;
			// Mid-hello it waits for the welcome, not dropped: the hello's own may be older.
			const read = options.welcomeNow !== undefined;
			if (!connection.welcomed) connection.later = read ? true : welcome;
			else if (read) refresh(connection);
			else send(connection, { type: "welcome", welcome });
		},
		remesh(hostId) {
			const connection = held.get(hostId);
			if (connection === undefined || connection.closed) return;
			// Mid-hello, the welcome read again once it is sent carries the peers as they are then.
			if (!connection.welcomed) {
				if (options.welcomeNow !== undefined) connection.later = true;
				return;
			}
			sendPeers(connection);
		},
		disconnect(hostId, code, reason) {
			const connection = held.get(hostId);
			if (connection === undefined) return;
			shut(connection, code, reason);
		},
		closeAll(code, reason) {
			for (const connection of [...held.values()]) shut(connection, code, reason);
		},
	};
}
