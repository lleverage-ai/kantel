/**
 * The hosts' connections the hub holds: which is each host's current one, and how one ends, its calls and streams told.
 *
 * One connection per host: a newer one takes over, and the older is closed with 4008. Only the current connection's
 * close marks the host gone, so a takeover never reads as a disconnect.
 *
 * A welcomed connection that carries nothing from the host for longer than the heartbeat deadline (three heartbeats by
 * default) is closed with 4009, so a host cut off without a close (a silent partition) is marked gone within it, rather
 * than whenever the runtime's socket or TCP notices (about two minutes under Bun, longer elsewhere).
 */
import { HostCallError } from "./host-call-error.ts";
import type { PortSink } from "./hub-streams.ts";
import {
	HOST_CLOSE_REPLACED,
	HOST_CLOSE_SILENT,
	type HostEvent,
	type HostSigningRecord,
	type HostWelcome,
} from "./protocol.ts";
import { closeReason } from "./socket-close.ts";
import type { LinkWindow } from "./stream-window.ts";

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

/** How a stream ends whose host's link dropped (`PortSink.end`). */
export const HOST_DISCONNECTED = "the host disconnected";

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

interface Pending {
	resolve(value: unknown): void;
	reject(error: Error): void;
	/** It is an operation, sent to a host that keeps them. */
	readonly operation: boolean;
	onAnswer?: (frame: number) => void;
	onEvent?: (event: HostEvent) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface StreamSender {
	taken(bytes: number): void;
	/** A port's: Kantel ends it, its host goes on with what it has (`PortWriter.abandon`). */
	abandon?(): void;
	end(): void;
}

/** A batch of a host's Git signing decisions, as its `signing` event has it: `batch` where it asks for its ack. */
export interface SigningBatch {
	readonly records: readonly HostSigningRecord[];
	readonly batch?: number;
}

export interface Connection {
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
	/**
	 * Batches of its Git signing decisions that came before it was welcomed here, kept from while it was away
	 * (`signingBatcher`, apps/host/internal/agent/signing.go): it sends them as its welcome arrives, which a lost host's
	 * fence may still hold up.
	 */
	readonly earlySigning: SigningBatch[];
	/** How long those were as they came, which is bounded. */
	earlyLength: number;
	/** How many signing decisions the host has said it dropped on it. */
	signingDropped: number;
	/** The rewelcomes read and sent in turn. */
	rewelcoming?: Promise<void>;
	readonly pending: Map<string, Pending>;
	readonly streams: Map<number, PortSink>;
	/** What its streams may send (stream-window.ts), and those that do: told of each `stream.ack`, and once they are over. */
	readonly window: LinkWindow;
	readonly senders: Map<number, StreamSender>;
	/** What its hello said its host can do. */
	features: readonly string[];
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

/** What kantel-host beats at when its welcome names no interval (apps/host/internal/agent/conn.go). */
const DEFAULT_HEARTBEAT_SECONDS = 15;
/** Heartbeats a welcomed connection may miss in a row before it is taken as lost: the default deadline. */
const HEARTBEATS_MISSED = 3;

/** Sends a message on a connection, unless it is closed. */
export const send = (connection: Connection, message: object) => {
	if (!connection.closed) connection.socket.sendText(JSON.stringify(message));
};

/** Its options are the hub's (`HostHubOptions`). */
export interface HubConnectionsOptions {
	/** The host's current connection ended. */
	onDisconnected?(hostId: string): void;
	/**
	 * How long a welcomed connection may carry nothing from the host (no heartbeat, nor any other message or frame)
	 * before it is closed as lost (4009, `HOST_CLOSE_SILENT`). Default three heartbeats: 3 × the welcome's
	 * `heartbeatSeconds`, 45 s at the default 15 s. `0` turns it off.
	 */
	readonly heartbeatDeadlineMs?: number;
	/** Called once each time a host WebSocket link closes, with its diagnostics. */
	readonly onLinkClose?: (event: HostLinkClose) => void;
	/** Structured log sink for host link closes. Default `console.log`. */
	readonly log?: (message: string) => void;
	/** Clock in ms for link age, uptime and silence timing. Default `Date.now`. */
	readonly now?: () => number;
	/** When the hosting process or Durable Object started, for link-close `uptimeMs`. Default `now()` when the hub is created. */
	readonly startedAt?: number;
}

export interface HubConnections {
	/** Each host's current connection, welcomed or not. */
	readonly held: ReadonlyMap<string, Connection>;
	/** Makes `connection` its host's current one, closing the one it takes over from. */
	hold(connection: Connection): void;
	/** Closes the socket and forgets the connection; a socket that is already gone (`close` throws) is the same. */
	shut(connection: Connection, code: number, reason: string): void;
	/** Ends a connection, once: its calls fail, its streams end, and its host is gone if it was the current one. */
	teardown(
		connection: Connection,
		close: { readonly code: number; readonly side: "local" | "peer"; readonly reason: string },
		closeSocket?: () => void,
	): void;
	/**
	 * Closes a welcomed connection that carries nothing from the host for longer than the heartbeat deadline: by default
	 * three of the heartbeats its welcome asked for, which the host beats at for as long as the connection lasts.
	 */
	watchSilence(connection: Connection, welcome: HostWelcome): void;
	/** The host's welcomed connection; throws `HostCallError` when there is none. */
	current(hostId: string): Connection;
	/** Whether the host has a welcomed connection now. */
	connected(hostId: string): boolean;
	connectedHosts(): string[];
	disconnect(hostId: string, code: number, reason: string): void;
	closeAll(code: number, reason: string): void;
}

export function createHubConnections(options: HubConnectionsOptions): HubConnections {
	const held = new Map<string, Connection>();
	const now = options.now ?? (() => Date.now());
	const hubStartedAt = options.startedAt ?? now();
	const log = options.log ?? ((message: string) => console.log(message));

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

	return {
		held,
		hold(connection) {
			const older = held.get(connection.hostId);
			held.set(connection.hostId, connection);
			if (older !== undefined) {
				shut(older, HOST_CLOSE_REPLACED, "A newer connection for the host took over");
			}
		},
		shut,
		teardown,
		watchSilence,
		current,
		connected(hostId) {
			const connection = held.get(hostId);
			return connection?.welcomed === true && !connection.closed;
		},
		connectedHosts() {
			return [...held.values()].filter((c) => c.welcomed && !c.closed).map((c) => c.hostId);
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
