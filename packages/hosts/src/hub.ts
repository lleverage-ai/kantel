/**
 * Hosts' connections held in this process: the self-hosted gateway's, and tests'. The server checks the host's
 * credential and accepts the WebSocket, then hands the socket here with the host it was checked against. The hub
 * waits for the host's hello, asks the service for the welcome (the service reconciles the sandboxes the host says it
 * holds), and from then on carries calls, events and port streams.
 *
 * A welcomed host may call Kantel for `secrets.fetch`, `env.fetch`, `bucket.fetch` and `disk.locate`: the hub answers
 * them through `secrets`, `env`, `bucketSource` and `diskLocate`, naming the host the connection was checked against,
 * never one the host names, so a host is given only its own sandboxes' values and bucket sources, and grants naming it.
 * Its egress proxy's `egress` events go to `onEgress`, and its `sandbox.mounts` events, checked, to `onMounts`.
 *
 * Put together here from its parts: the connections it holds (`hub-connections.ts`), calls to hosts (`hub-calls.ts`),
 * port and file streams (`hub-streams.ts`), what hosts ask (`hub-answers.ts`) and report (`hub-reports.ts`), and welcomes
 * sent again (`hub-welcomes.ts`). What is left here is a connection from its accept through its hello, and where each of
 * its frames goes.
 *
 * Nothing here is Node-only: a Cloudflare Durable Object holding the socket can host it the same way.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import { HostCallError, hostError } from "./host-call-error.ts";
import { createHubAnswers, type HubAnswersOptions } from "./hub-answers.ts";
import { type CallOptions, createHubCalls, type HubCallsOptions } from "./hub-calls.ts";
import {
	type Connection,
	createHubConnections,
	type HostSocket,
	type HubConnectionsOptions,
	send,
} from "./hub-connections.ts";
import { createHubReports, type HubReportsOptions } from "./hub-reports.ts";
import {
	CLOSED_BY_CLIENT,
	createHubStreams,
	type FileOpenParams,
	type OpenedFile,
	type OpenOptions,
	type PortSink,
	type PortStream,
} from "./hub-streams.ts";
import { createHubWelcomes, type HubWelcomesOptions } from "./hub-welcomes.ts";
import { isObject } from "./is-object.ts";
import {
	decodeStreamFrame,
	HOST_CLOSE_PROTOCOL,
	HOST_EVENT_MOUNTS,
	HOST_FEATURES,
	HOST_PROTOCOL_VERSION,
	type HostCapacity,
	type HostEvent,
	type HostHello,
	type HostWelcome,
	parseHostMessage,
} from "./protocol.ts";
import { createLinkWindow } from "./stream-window.ts";

export { HostCallError } from "./host-call-error.ts";
export { beforeSend, type CallOptions, DEFAULT_CALL_TIMEOUT_MS, UNKNOWN_OPERATION } from "./hub-calls.ts";
export { HOST_DISCONNECTED, type HostLinkClose, type HostSocket } from "./hub-connections.ts";
export {
	FILE_STREAM_BUFFER_BYTES,
	type FileOpenParams,
	type FileStreamHandle,
	OPEN_TIMEOUT_MS,
	type OpenedFile,
	type OpenOptions,
	type PortSink,
	type PortStream,
} from "./hub-streams.ts";
export { closeQuietly, closeReason } from "./socket-close.ts";

/** What the hub gives back: the server feeds it the socket's frames. */
export interface AcceptedHost {
	receive(frame: string | Uint8Array): void;
	closed(code: number, reason: string): void;
}

export interface HostHubOptions
	extends HubConnectionsOptions,
		HubCallsOptions,
		HubAnswersOptions,
		HubReportsOptions,
		HubWelcomesOptions {
	/**
	 * The host said hello: reconcile and answer with its welcome. Throwing refuses the connection (closed with 4002 and
	 * the error's message).
	 */
	onHello(hostId: string, hello: HostHello): Promise<HostWelcome>;
	onHeartbeat?(hostId: string, capacity: HostCapacity): void;
	/**
	 * A sandbox changed state (an event not tied to a call). `frame`: which of all the frames from hosts it came in, so of
	 * it and an answer (`CallOptions.onAnswer`) the host said the one with the higher number later. Absent from whoever
	 * holds the host's link, where that is from before it said so.
	 */
	onEvent?(hostId: string, event: HostEvent, frame?: number): void;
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
	/** A sandbox's port carried something past this process, by whoever holds its host's link (`held-hosts.ts`). */
	onUsed?(sandboxId: string): void;
	/** How long a host may take to say hello. Default 30 s. */
	readonly helloTimeoutMs?: number;
}

export interface HostHub {
	accept(hostId: string, socket: HostSocket): AcceptedHost;
	/** Whether the host has a welcomed connection now. */
	connected(hostId: string): boolean;
	connectedHosts(): string[];
	/**
	 * What the host said it can do (`HostFacts.features`) on the connection a call now would go over: nothing else is sent
	 * in between, as long as nothing is waited for. Undefined where that isn't here.
	 */
	features(hostId: string): readonly string[] | undefined;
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

/** What a hello says its host can do. */
export const featuresSaid = (hello: HostHello): readonly string[] =>
	Array.isArray(hello.facts?.features) ? hello.facts.features : [];

const DEFAULT_HELLO_TIMEOUT_MS = 30_000;
/**
 * The most of its signing decisions kept of a host not welcomed yet, in characters as they came: a host keeps 1,000 while
 * it is away, a few hundred characters each. Anyone's machine can be a host, so what it sends isn't trusted to be that.
 */
const EARLY_SIGNING_LENGTH = 1024 * 1024;

export function createHostHub(options: HostHubOptions): HostHub {
	const now = options.now ?? (() => Date.now());
	const connections = createHubConnections(options);
	const { hold, shut, teardown, watchSilence, current, connected, connectedHosts, disconnect, closeAll } = connections;
	const { callOn } = createHubCalls(options);
	const { drop, endStream, openPort, openFile } = createHubStreams(connections);
	const { answer } = createHubAnswers(options);
	const { egress, signing, signingDropped, mounts, takeUsage } = createHubReports(options);
	const { refresh, rewelcome, remesh } = createHubWelcomes(options, connections);

	/** How many frames have come from hosts here. Of all its connections, so that none is taken for earlier than the last's. */
	let frames = 0;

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
			connection.features = featuresSaid(message);
			if (
				typeof message.run === "string" &&
				message.run !== "" &&
				connection.features.includes(HOST_FEATURES.operations)
			) {
				connection.run = message.run;
			}
			connection.portAcks = connection.features.includes(HOST_FEATURES.portAcks);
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
			for (const said of connection.earlySigning.splice(0)) signing(connection, said);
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
				earlySigning: [],
				earlyLength: 0,
				signingDropped: 0,
				closed: false,
				pending: new Map(),
				streams: new Map(),
				window: createLinkWindow(),
				senders: new Map(),
				features: [],
				portAcks: false,
				usageAcks: false,
				usageAcked: 0,
				openedAt,
				heardAt: openedAt,
			};
			hold(connection);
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
					hello(connection, message.type === "hello" ? message.hello : undefined).catch((error: unknown) => {
						loggedAs("a host's hello", hostId)(error);
						teardown(connection, { code: HOST_CLOSE_PROTOCOL, side: "local", reason: "the hello failed" });
					});
					return;
				}
				// Anyone's machine can be a host (account hosts): a payload is read only once it is an object.
				switch (message.type) {
					case "call":
						// It settles on its own, answering the host even on a failure; this catch is the last line.
						answer(connection, message).catch(loggedAs("answering a host", hostId));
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
						pending.onAnswer?.(frames);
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
							const { signing: records, signingBatch: batch, signingDropped: dropped } = message.event;
							if (!Array.isArray(records)) return;
							signingDropped(connection, dropped);
							const said = { records, ...(Number.isSafeInteger(batch) ? { batch } : {}) };
							if (connection.welcomed) signing(connection, said);
							else if (connection.earlyLength + frame.length <= EARLY_SIGNING_LENGTH) {
								connection.earlyLength += frame.length;
								connection.earlySigning.push(said);
							}
							return;
						}
						if (message.event.kind === HOST_EVENT_MOUNTS) {
							if (connection.welcomed) mounts(hostId, message.event);
							return;
						}
						options.onEvent?.(hostId, message.event, frames);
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
					frames += 1;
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
		connected,
		connectedHosts,
		features: (hostId) => (connected(hostId) ? connections.held.get(hostId)?.features : undefined),
		call<T>(hostId: string, method: string, params: unknown, callOptions: CallOptions = {}) {
			let connection: Connection;
			try {
				connection = current(hostId);
			} catch (error) {
				return Promise.reject(error);
			}
			return callOn<T>(connection, method, params, callOptions);
		},
		openPort,
		openFile,
		rewelcome,
		remesh,
		disconnect,
		closeAll,
	};
}
