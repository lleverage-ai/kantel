// Gateway replicas reaching each other (`@kantel/hosts/cluster`): a call or a port stream for a host connected to
// another replica goes to that replica, which runs it on the host's connection.
//
//   POST /v1/hosts/cluster/call         a host call; the answer is NDJSON: {"event"} lines, then {"result"} or {"error"},
//                                       with "recorded" where what it says of its sandbox is recorded already. Asked with
//                                       `sentFor`, it may be {"refused"}: the sandbox isn't placed as it was any more
//   POST /v1/hosts/cluster/rewelcome    sends a host its welcome again
//   POST /v1/hosts/cluster/remesh       sends a host its mesh peers as they are now
//   POST /v1/hosts/cluster/disconnect   closes a host's connection (its credential was revoked)
//   POST /v1/hosts/cluster/usage        a usage tick from a host connected to the sender, kept here too
//   GET  /v1/hosts/cluster/port         a WebSocket: "open" once the sandbox's port is, then its bytes both ways. Asked
//                                       with `acks=1` it says "open acks", and takes how much its asker's reader has
//                                       taken in all as text, for the host to keep within a window of that. Its
//                                       `sentFor` is as a call's, and refused with close code 4011
//
// Each request is signed with the sending replica's Ed25519 key (`x-kantel-replica`, `-at`, `-nonce`, `-signature`);
// the receiver checks it against the key the sender registered in the database, and serves it only for a host
// connected to itself. The routes are on the gateway's port, so a load balancer reaches them too: unsigned, they are
// 404s.
import type { IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";
import {
	type ClusterStore,
	createHostCluster,
	createPeerVerifier,
	createReplicaKey,
	type HostCluster,
	PEER_SKEW_MS,
	type PeerTransport,
	type ReplicaKey,
	type ReplicaRecord,
	refusedWith,
	type SaidRefusal,
	saidRefusal,
	sentForIn,
	signPeerRequest,
} from "@kantel/hosts/cluster";
import { beforeSend, closeQuietly, HostCallError, type PortStream } from "@kantel/hosts/hub";
import { HOST_MAX_MESSAGE_BYTES, type HostEvent, type HostWelcome } from "@kantel/hosts/protocol";
import WebSocket, { type WebSocketServer } from "ws";
import { refusalCode, refuseUpgrade } from "./upgrade-refusal.ts";

export const CLUSTER_PATH = "/v1/hosts/cluster";

export interface GatewayCluster {
	readonly cluster: HostCluster;
	/** A replica's request to this one; undefined for any other path. */
	peerRoutes(request: Request): Promise<Response | undefined>;
	/** A replica's port stream through this one: true when the upgrade was its to take. */
	peerUpgrade(incoming: IncomingMessage, socket: Duplex, head: Buffer, sockets: WebSocketServer): boolean;
	/** Where a usage tick a peer passed on goes (`HostsService.recordSharedUsage`). Before: it is dropped. */
	useUsage(record: (hostId: string, usage: unknown) => Promise<void>): void;
}

/**
 * Where other replicas reach this one: `KANTEL_REPLICA_URL`, or this machine's first non-loopback IPv4 address on the
 * gateway's port (a container's or a pod's own address).
 */
export function replicaUrl(env: NodeJS.ProcessEnv, port: number): string {
	const configured = env.KANTEL_REPLICA_URL?.trim() ?? "";
	if (configured !== "") {
		if (!/^https?:\/\/[^/]+\/?$/.test(configured))
			throw new Error("KANTEL_REPLICA_URL is a URL such as http://10.0.3.7:8080");
		return new URL(configured).origin;
	}
	for (const addresses of Object.values(networkInterfaces())) {
		for (const address of addresses ?? []) {
			if (address.family === "IPv4" && !address.internal) return `http://${address.address}:${port}`;
		}
	}
	return `http://127.0.0.1:${port}`;
}

/** What a replica asks another (`POST /…/{operation}`). */
const PEER_OPERATIONS = new Set(["call", "call-again", "rewelcome", "remesh", "disconnect", "usage", "wake"]);

/** A relayed port that didn't open because its host's link was down or dropped: it may be opened again. */
const PEER_HOST_GONE = 4010;
/** A relayed port that wasn't opened by what it was asked for (`CallOptions.sentFor`): the reason is the refusal, as JSON. */
const PEER_REFUSED = 4011;

/** What a relayed port says once it is open, and once it is open and takes acks: a replica from before those writes all it is sent to the port. */
const PORT_OPEN = "open";
const PORT_OPEN_ACKS = "open acks";

const SIGNATURE_HEADERS = ["x-kantel-replica", "x-kantel-at", "x-kantel-nonce", "x-kantel-signature"] as const;

const signedHeaders = (signed: { replica: string; at: string; nonce: string; signature: string }) => ({
	"x-kantel-replica": signed.replica,
	"x-kantel-at": signed.at,
	"x-kantel-nonce": signed.nonce,
	"x-kantel-signature": signed.signature,
});

const unavailable = (message: string, unanswered = false) =>
	new HostCallError({ code: "unavailable", message, ...(unanswered ? { unanswered } : {}) });

/** How long passing a usage tick on may take: the next comes in 5 seconds. */
const USAGE_TIMEOUT_MS = 5_000;

/** The client half: this replica's requests to others, signed with its key. */
export function createPeerTransport(options: {
	readonly replicaId: string;
	readonly key: ReplicaKey;
	readonly fetch?: typeof fetch;
}): PeerTransport {
	const send = options.fetch ?? fetch;
	const post = async (peer: ReplicaRecord, operation: string, payload: object, signal?: AbortSignal) => {
		const body = JSON.stringify(payload);
		const signed = await beforeSend(
			signPeerRequest(options.key, { from: options.replicaId, to: peer.id }, operation, body),
			signal,
		);
		try {
			return await send(`${peer.url}${CLUSTER_PATH}/${operation}`, {
				method: "POST",
				headers: { "content-type": "application/json", ...signedHeaders(signed) },
				body,
				...(signal === undefined ? {} : { signal }),
			});
		} catch (error) {
			// The request may have reached the peer, and the call the host, before the answer was lost.
			if (signal?.aborted) {
				throw new HostCallError({ code: "timeout", message: "The call was aborted", unanswered: true });
			}
			throw unavailable(
				`Gateway replica ${peer.id} is unreachable: ${error instanceof Error ? error.message : error}`,
				true,
			);
		}
	};
	/** A request whose answer says only that it was taken. By default it ends once the peer would no longer take it. */
	const tell = async (peer: ReplicaRecord, operation: string, payload: object, timeoutMs = PEER_SKEW_MS) => {
		const response = await post(peer, operation, payload, AbortSignal.timeout(timeoutMs));
		await response.body?.cancel().catch(() => undefined);
		return response;
	};
	return {
		async call(peer, hostId, method, params, callOptions) {
			const response = await post(
				peer,
				// An operation asked again goes to a route of its own: a replica from before operations would drop its ID and
				// have the host do it again, where it answers that route 404.
				callOptions.run === undefined ? "call" : "call-again",
				{
					hostId,
					method,
					params,
					...(callOptions.operationId === undefined ? {} : { operationId: callOptions.operationId }),
					...(callOptions.run === undefined ? {} : { run: callOptions.run }),
					...(callOptions.timeoutMs === undefined ? {} : { timeoutMs: callOptions.timeoutMs }),
					...(callOptions.sentFor === undefined ? {} : { sentFor: callOptions.sentFor }),
				},
				callOptions.signal,
			);
			if (!response.ok || response.body === null) {
				// The peer refuses a call it won't send on (4xx: unsigned, not its host) before it reaches the host. A 5xx may be
				// a proxy's on the way, and an empty answer carries none, after the peer sent it on: neither says it wasn't done.
				throw unavailable(
					`Gateway replica ${peer.id} refused the call (${response.status})`,
					response.ok || response.status >= 500,
				);
			}
			const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
			let buffered = "";
			for (;;) {
				const { value, done } = await reader.read().catch((error: unknown) => {
					// The answer's stream broke, or its wait ended: the call was on its way, or done, on the host.
					if (callOptions.signal?.aborted) {
						throw new HostCallError({ code: "timeout", message: "The call was aborted", unanswered: true });
					}
					throw unavailable(
						`Gateway replica ${peer.id} lost the call: ${error instanceof Error ? error.message : error}`,
						true,
					);
				});
				if (value !== undefined) buffered += value;
				let newline = buffered.indexOf("\n");
				while (newline >= 0) {
					const line = buffered.slice(0, newline);
					buffered = buffered.slice(newline + 1);
					newline = buffered.indexOf("\n");
					if (line.trim() === "") continue;
					const message = JSON.parse(line) as {
						event?: HostEvent;
						result?: unknown;
						/** With a result or an error: what it says of its sandbox is recorded. */
						recorded?: boolean;
						refused?: SaidRefusal;
						error?: {
							code: string;
							message: string;
							unanswered?: boolean;
							disconnected?: boolean;
							memoryDropped?: boolean;
							left?: "stopped" | "paused";
							noSnapshot?: boolean;
							run?: string;
						};
					};
					if (message.recorded === true) callOptions.onRecorded?.();
					if (message.event !== undefined) callOptions.onEvent?.(message.event);
					else if (message.refused !== undefined) {
						await reader.cancel().catch(() => undefined);
						throw refusedWith(message.refused);
					} else if (message.error !== undefined) {
						await reader.cancel().catch(() => undefined);
						const { disconnected, run, ...error } = message.error;
						throw new HostCallError(error, {
							disconnected: disconnected === true,
							...(typeof run === "string" ? { run } : {}),
						});
					} else if ("result" in message) {
						await reader.cancel().catch(() => undefined);
						return message.result;
					}
				}
				if (done) throw unavailable(`Gateway replica ${peer.id} ended the call without an answer`, true);
			}
		},
		async rewelcome(peer, hostId, welcome) {
			await tell(peer, "rewelcome", { hostId, welcome });
		},
		async remesh(peer, hostId) {
			await tell(peer, "remesh", { hostId });
		},
		async disconnect(peer, hostId, code, reason) {
			await tell(peer, "disconnect", { hostId, code, reason });
		},
		async usage(peer, hostId, usage) {
			const response = await tell(peer, "usage", { hostId, usage }, USAGE_TIMEOUT_MS);
			if (!response.ok) throw unavailable(`Gateway replica ${peer.id} refused the usage tick (${response.status})`);
		},
		async wake(peer) {
			await tell(peer, "wake", {}, USAGE_TIMEOUT_MS);
		},
		async openPort(peer, hostId, sandboxId, port, sink, { timeoutMs, signal, sentFor } = {}) {
			const query = new URLSearchParams({
				host: hostId,
				sandbox: sandboxId,
				port: String(port),
				...(timeoutMs === undefined ? {} : { timeout: String(timeoutMs) }),
				...(sink.acks === true ? { acks: "1" } : {}),
				...(sentFor === undefined ? {} : { sentFor: JSON.stringify(sentFor) }),
			}).toString();
			const signed = await beforeSend(
				signPeerRequest(options.key, { from: options.replicaId, to: peer.id }, "port", query),
				signal,
			);
			const url = `${peer.url.replace(/^http/, "ws")}${CLUSTER_PATH}/port?${query}`;
			const socket = new WebSocket(url, { headers: signedHeaders(signed), maxPayload: HOST_MAX_MESSAGE_BYTES });
			return new Promise((resolve, reject) => {
				let opened = false;
				/** The sink failed (its client is gone): this stream ends, and nothing more reaches it. */
				let sinkFailed = false;
				// Never throws: it is called from the socket's events, where it would end the gateway, not the stream.
				const deliver = (to: () => void) => {
					if (sinkFailed) return;
					try {
						to();
					} catch (error) {
						sinkFailed = true;
						reject(error);
						socket.terminate();
					}
				};
				const fail = (reason: string) => {
					settled();
					if (opened) deliver(() => sink.end(reason));
					else reject(unavailable(reason));
				};
				const stop = () => {
					settled();
					if (opened) return;
					reject(new HostCallError({ code: "timeout", message: "The port took too long to open", unanswered: true }));
					socket.terminate();
				};
				const timer = timeoutMs === undefined ? undefined : setTimeout(stop, timeoutMs);
				signal?.addEventListener("abort", stop, { once: true });
				const settled = () => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", stop);
				};
				socket.on("message", (data, binary) => {
					if (!binary) {
						const said = data.toString();
						if (!opened && (said === PORT_OPEN || said === PORT_OPEN_ACKS)) {
							opened = true;
							settled();
							resolve({
								stream: 0,
								write(bytes) {
									if (socket.readyState === WebSocket.OPEN) socket.send(bytes, { binary: true });
								},
								close() {
									if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
										socket.close(1000, "closed by the client");
									}
								},
								...(said === PORT_OPEN
									? {}
									: {
											ack(taken: number) {
												if (socket.readyState === WebSocket.OPEN) socket.send(String(taken));
											},
										}),
							});
						}
						return;
					}
					const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
					deliver(() => sink.data(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
				});
				socket.on("close", (code, reason) => {
					settled();
					const text = reason.toString();
					const refused = !opened && code === PEER_REFUSED ? refusalIn(text) : undefined;
					if (refused !== undefined) reject(refusedWith(refused));
					else if (!opened && code === 4004) reject(new HostCallError({ code: "not_found", message: text }));
					else if (!opened && code === PEER_HOST_GONE)
						reject(new HostCallError({ code: "unavailable", message: text }, { disconnected: true }));
					else if (!opened && code === refusalCode(404))
						fail(`Gateway replica ${peer.id} refused the port stream (${text || "not signed"})`);
					else fail(text || `closed by gateway replica ${peer.id}`);
				});
				socket.on("unexpected-response", (_request, response) => {
					fail(`Gateway replica ${peer.id} refused the port stream (${response.statusCode})`);
					socket.terminate();
				});
				socket.on("error", (error) => fail(error.message));
			});
		},
	};
}

/** The refusal a relayed port was closed with. */
function refusalIn(reason: string): SaidRefusal | undefined {
	try {
		return JSON.parse(reason) as SaidRefusal;
	} catch {
		return undefined;
	}
}

/** A usage tick's request, read before it is known who signed it, to check that with whether they hold its host. */
function usageIn(body: string): { readonly hostId: string; readonly usage: unknown } | undefined {
	try {
		const { hostId, usage } = JSON.parse(body) as { hostId?: unknown; usage?: unknown };
		return typeof hostId === "string" ? { hostId, usage } : undefined;
	} catch {
		return undefined;
	}
}

/** This replica in the cluster over `store`, with its key, its transport and the routes other replicas call. */
export async function createGatewayCluster(options: {
	readonly store: ClusterStore;
	readonly url: string;
	readonly log?: (message: string) => void;
	readonly heartbeatMs?: number;
	readonly staleMs?: number;
}): Promise<GatewayCluster> {
	const key = await createReplicaKey();
	const replicaId = `rep_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
	const staleMs = options.staleMs ?? 10_000;
	const cluster = createHostCluster({
		store: options.store,
		transport: createPeerTransport({ replicaId, key }),
		replicaId,
		url: options.url,
		key,
		staleMs,
		...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
		...(options.log === undefined ? {} : { log: options.log }),
	});
	const verify = createPeerVerifier({ replicaId, store: options.store, staleMs });
	const signedBy = async (
		headers: Headers | IncomingMessage["headers"],
		operation: string,
		body: string,
		hostId?: string,
	) => {
		const read = (name: string) => {
			const value = headers instanceof Headers ? headers.get(name) : headers[name];
			return typeof value === "string" ? value : undefined;
		};
		const [replicaId, at, nonce, signature] = SIGNATURE_HEADERS.map(read);
		if (replicaId === undefined || at === undefined || nonce === undefined || signature === undefined) return false;
		return verify({
			replicaId,
			operation,
			at: Number(at),
			nonce,
			body,
			signature,
			...(hostId === undefined ? {} : { hostId }),
		});
	};
	/**
	 * What is left of the time a peer gave a request, counted from when it came: checking who signed it takes some, and one
	 * whose time is up by then isn't sent to the host. Its asker has gone.
	 */
	const timeLeft = (cameAt: number, timeoutMs: number | undefined) =>
		timeoutMs === undefined ? undefined : timeoutMs - (Date.now() - cameAt);
	let recordUsage: ((hostId: string, usage: unknown) => Promise<void>) | undefined;
	const notFound = () => new Response("Not found", { status: 404 });

	return {
		cluster,
		async peerRoutes(request) {
			const path = new URL(request.url).pathname;
			if (!path.startsWith(`${CLUSTER_PATH}/`)) return undefined;
			const operation = path.slice(CLUSTER_PATH.length + 1);
			if (request.method !== "POST" || !PEER_OPERATIONS.has(operation)) {
				return notFound();
			}
			const cameAt = Date.now();
			const body = await request.text();
			// Only from the replica holding the host: a peer can't speak for a host connected elsewhere.
			const usage = operation === "usage" ? usageIn(body) : undefined;
			const signed = await signedBy(request.headers, operation, body, usage?.hostId);
			if (signed === false) return notFound();
			if (operation === "wake") {
				void cluster.tick().catch(() => undefined);
				return new Response(null, { status: 204 });
			}
			if (operation === "usage") {
				if (usage === undefined) return new Response(null, { status: 400 });
				if (signed === "elsewhere") return new Response(null, { status: 409 });
				try {
					await recordUsage?.(usage.hostId, usage.usage);
				} catch {
					return new Response(null, { status: 400 });
				}
				return new Response(null, { status: 204 });
			}
			const local = cluster.local();
			const input = JSON.parse(body) as {
				hostId: string;
				method?: string;
				params?: unknown;
				timeoutMs?: number;
				operationId?: string;
				run?: string;
				sentFor?: unknown;
				welcome?: HostWelcome;
				code?: number;
				reason?: string;
			};
			if (operation === "rewelcome") {
				if (input.welcome !== undefined) local.rewelcome(input.hostId, input.welcome);
				return new Response(null, { status: 204 });
			}
			if (operation === "remesh") {
				local.remesh(input.hostId);
				return new Response(null, { status: 204 });
			}
			if (operation === "disconnect") {
				local.disconnect(input.hostId, input.code ?? 4003, input.reason ?? "");
				return new Response(null, { status: 204 });
			}
			const encoder = new TextEncoder();
			const aborted = new AbortController();
			const signal = AbortSignal.any([request.signal, aborted.signal]);
			const left = timeLeft(cameAt, input.timeoutMs);
			let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
			const line = (value: object) => {
				try {
					controller?.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
				} catch {
					// The caller went away.
				}
			};
			const sentFor = sentForIn(input.sentFor);
			let recorded = false;
			const answered = (answer: object) => line({ ...answer, ...(recorded ? { recorded } : {}) });
			const send = async () => {
				if (signal.aborted || (left !== undefined && left <= 0)) {
					throw new HostCallError({ code: "timeout", message: "The call ended before it was sent" });
				}
				// Only a host connected here: a call is never sent on to a third replica.
				return local.call(input.hostId, String(input.method), input.params, {
					...(left === undefined ? {} : { timeoutMs: left }),
					...(input.operationId === undefined ? {} : { operationId: input.operationId }),
					...(input.run === undefined ? {} : { run: input.run }),
					...(sentFor === undefined ? {} : { sentFor }),
					onEvent: (event) => line({ event }),
					onRecorded: () => {
						recorded = true;
					},
					signal,
				});
			};
			const stream = new ReadableStream<Uint8Array>({
				start(started) {
					controller = started;
					send()
						.then(
							(result) => answered({ result: result ?? null }),
							(error: unknown) => {
								// Said only to one that asked by it: one from before this would take it for no answer at all.
								const refused = sentFor === undefined ? undefined : saidRefusal(error);
								if (refused !== undefined) return line({ refused });
								answered({
									error:
										error instanceof HostCallError
											? {
													code: error.code,
													message: error.message,
													// Whether the host may have carried it out, for the caller to keep what it placed.
													...(error.unanswered ? { unanswered: true } : {}),
													// Whether the host wasn't there (gone while it waited), for a stop to wait for it.
													...(error.disconnected ? { disconnected: true } : {}),
													// Whether a failed start let go of the sandbox's memory, for its commands to end with it.
													...(error.memoryDropped ? { memoryDropped: true } : {}),
													// What a failed stop left, for the sandbox to be recorded as it is.
													...(error.left === undefined ? {} : { left: error.left }),
													// Whether the host hasn't the snapshot, for its files to be read from another's copy.
													...(error.noSnapshot ? { noSnapshot: true } : {}),
													// The run of the host an operation was sent to, for the caller to ask it again.
													...(error.run === undefined ? {} : { run: error.run }),
												}
											: { code: "internal", message: "The call failed on the replica holding the host" },
								});
							},
						)
						.finally(() => {
							try {
								controller?.close();
							} catch {
								// Already closed.
							}
						});
				},
				cancel() {
					aborted.abort();
				},
			});
			return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
		},
		peerUpgrade(incoming, socket, head, sockets) {
			const url = new URL(incoming.url ?? "/", "http://gateway");
			if (url.pathname !== `${CLUSTER_PATH}/port`) return false;
			const cameAt = Date.now();
			const query = url.search.slice(1);
			void (async () => {
				if (incoming.method !== "GET" || !(await signedBy(incoming.headers, "port", query))) {
					return refuseUpgrade(incoming, socket, head, 404, "No such replica stream", sockets);
				}
				const hostId = url.searchParams.get("host") ?? "";
				const sandboxId = url.searchParams.get("sandbox") ?? "";
				const port = Number(url.searchParams.get("port"));
				const timeout = Number(url.searchParams.get("timeout"));
				const left = timeLeft(cameAt, Number.isFinite(timeout) && timeout > 0 ? timeout : undefined);
				const sentFor = sentForIn(JSON.parse(url.searchParams.get("sentFor") ?? "null"));
				if (left !== undefined && left <= 0) {
					return refuseUpgrade(incoming, socket, head, 504, "The stream took too long to open", sockets);
				}
				sockets.handleUpgrade(incoming, socket, head, (accepted) => {
					let stream: PortStream | undefined;
					const acks = url.searchParams.get("acks") === "1";
					const gone = new AbortController();
					/** How the host ended it, before it was known to be open: a refusal says more, so it isn't closed by this. */
					let ended: string | undefined;
					accepted.on("message", (data, binary) => {
						if (acks && !binary) {
							const taken = Number(data.toString());
							if (Number.isSafeInteger(taken)) stream?.ack?.(taken);
							return;
						}
						const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
						stream?.write(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
					});
					accepted.on("close", () => {
						gone.abort();
						stream?.close();
					});
					accepted.on("error", () => accepted.terminate());
					cluster
						.local()
						.openPort(
							hostId,
							sandboxId,
							port,
							{
								...(acks ? { acks } : {}),
								data: (bytes) => accepted.send(bytes, { binary: true }),
								// The host's reason: cut to fit and never thrown (`closeQuietly`).
								end: (reason) => {
									if (stream === undefined) ended = reason;
									else closeQuietly(accepted, 1000, reason);
								},
							},
							{
								...(left === undefined ? {} : { timeoutMs: left }),
								...(sentFor === undefined ? {} : { sentFor }),
								signal: gone.signal,
							},
						)
						.then(
							(opened) => {
								stream = opened;
								if (gone.signal.aborted) return opened.close();
								accepted.send(acks ? PORT_OPEN_ACKS : PORT_OPEN);
								if (ended !== undefined) closeQuietly(accepted, 1000, ended);
							},
							(error: unknown) => {
								const refused = sentFor === undefined ? undefined : saidRefusal(error);
								if (refused !== undefined) return closeQuietly(accepted, PEER_REFUSED, JSON.stringify(refused));
								const notFound = error instanceof HostCallError && error.code === "not_found";
								const hostGone = error instanceof HostCallError && error.disconnected;
								closeQuietly(
									accepted,
									notFound ? 4004 : hostGone ? PEER_HOST_GONE : 1011,
									error instanceof Error ? error.message : "",
								);
							},
						)
						.catch(() => closeQuietly(accepted, 1011, "The stream failed"));
				});
			})().catch(() => refuseUpgrade(incoming, socket, head, 502, "The replica could not check the stream", sockets));
			return true;
		},
		useUsage(record) {
			recordUsage = record;
		},
	};
}
