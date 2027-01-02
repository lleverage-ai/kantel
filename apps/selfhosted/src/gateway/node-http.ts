// Serves a Fetch-style handler on node:http, which Bun and Node both run. A client that disconnects aborts the
// request's signal, so the session API's event streams and result waits end with their connection.
//
// A request's body is read whole before the handler sees it (at most MAX_BODY_BYTES, within REQUEST_TIMEOUT_MS), except
// on the few routes whose bodies are files of any size (`streamsRequestBody`): those reach the handler at once with the
// body as a stream, which the handler reads as it can.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { type Duplex, Readable } from "node:stream";
import { bodyLimit } from "@kantel/compute";
import { refuseUpgrade } from "./upgrade-refusal.ts";

/** A WebSocket upgrade's handler: it takes the socket over, or refuses it. */
export type UpgradeHandler = (incoming: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** The handler also gets the client's socket address: what a per-client limit counts, as no header can forge it. */
export type FetchHandler = (request: Request, client: { readonly address?: string }) => Promise<Response>;

export interface Listening {
	readonly port: number;
	readonly url: string;
	close(): Promise<void>;
}

/** The largest request body read; the APIs refuse bodies over 1 MiB themselves, this only bounds memory. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
/** How long the rest of a body is read and dropped, once its request has been answered, before its connection is closed. */
const REFUSED_BODY_MS = 2_000;

/**
 * How long a client may take to send its request body. Only the request: a response, such as an
 * event stream, may stay open for as long as the client reads it. For a streamed body, how long it may go quiet
 * between chunks instead: a 500 MB upload may take as long as it needs while it keeps coming.
 */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * The requests whose bodies are streamed to the handler rather than read first: those the API sets no limit on, as they
 * are files (`bodyLimit`: a bundle's tar, an archive, a part of a file, a signed file URL's upload), whatever the query.
 * Each can be far larger than MAX_BODY_BYTES, and its route reads it as a stream, so holding it in memory would only
 * cap and slow it.
 */
export function streamsRequestBody(method: string | undefined, url: string | undefined): boolean {
	const path = (url ?? "/").split("?", 1)[0] ?? "/";
	return path.startsWith("/v1/") && bodyLimit(method ?? "GET", path.slice("/v1".length)) === Number.POSITIVE_INFINITY;
}

/**
 * How long a response waits for a client that has stopped reading before giving up on it. A session's event stream
 * is pushed, so a reader that never drains would otherwise hold its frames in memory.
 */
const DRAIN_TIMEOUT_MS = 30_000;

/**
 * How long `close` lets upgraded sockets finish a close handshake already under way (the 1001 a host is sent when the
 * gateway stops) before dropping them. A round trip, not a drain: well inside a container's stop grace period.
 */
const CLOSE_GRACE_MS = 1000;

/** Resolves true once `outgoing` drains, false if it closes or `timeoutMs` passes first. */
function drained(outgoing: ServerResponse, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		const done = (result: boolean) => {
			clearTimeout(timer);
			outgoing.off("drain", onDrain);
			outgoing.off("close", onClose);
			resolve(result);
		};
		const onDrain = () => done(true);
		const onClose = () => done(false);
		const timer = setTimeout(() => done(false), timeoutMs);
		outgoing.on("drain", onDrain);
		outgoing.on("close", onClose);
	});
}

/** What an answer is sent with: its headers by name, each cookie on its own. */
type AnswerHeaders = Record<string, string | string[]>;

/**
 * Answers a client that is still sending its body, and closes the connection: the rest is read and dropped for a moment
 * first, or until it ends. Closing on it at once resets the connection, and a client that reads only once it has sent
 * everything would see that and never its answer. The answer says its length, so a client that reads meanwhile has all of
 * it at once, and is ended only as the connection closes, which both Node and Bun do with its end.
 */
function answerWhileSending(
	incoming: IncomingMessage,
	socket: Socket,
	outgoing: ServerResponse,
	status: number,
	headers: AnswerHeaders,
	body: Uint8Array,
): void {
	outgoing.writeHead(status, { ...headers, "content-length": String(body.byteLength), connection: "close" });
	outgoing.flushHeaders();
	if (body.byteLength > 0) outgoing.write(body);
	const close = () => {
		clearTimeout(timer);
		outgoing.end();
		incoming.destroy();
	};
	const timer = setTimeout(() => {
		close();
		socket.destroy();
	}, REFUSED_BODY_MS);
	socket.once("close", () => clearTimeout(timer));
	if (!incoming.destroyed) {
		// Whoever read it until now would pause it again.
		incoming.removeAllListeners("data");
		incoming.on("end", close);
		incoming.resume();
		return;
	}
	// A body its handler let go of says nothing more, its end included, and its connection is read no further for it: so
	// what comes is read off the connection itself, in place of the HTTP parser.
	socket.removeAllListeners("data");
	socket.on("data", () => undefined);
	socket.on("end", close);
	socket.pause();
	socket.resume();
}

function toRequest(incoming: IncomingMessage, body: Buffer | undefined, signal: AbortSignal): Request {
	const headers = new Headers();
	for (const [name, value] of Object.entries(incoming.headers)) {
		if (typeof value === "string") headers.set(name, value);
		else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
	}
	const method = incoming.method ?? "GET";
	// View the buffer in place rather than copying it into a fresh Uint8Array: nothing writes to `body` after this.
	const view =
		body === undefined || method === "GET" || method === "HEAD"
			? undefined
			: body.buffer instanceof ArrayBuffer
				? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
				: new Uint8Array(body);
	return new Request(`http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`, {
		method,
		headers,
		signal,
		...(view === undefined ? {} : { body: view }),
	});
}

/**
 * A request whose body is `incoming` itself, read as the handler reads it. The body's queue counts bytes, up to the
 * request's own high-water mark: by default a web stream counts chunks, so a reader that stops (a signed upload waiting
 * on its host's window) would leave thousands of whole HTTP chunks queued before `incoming` paused.
 */
export function toStreamedRequest(incoming: Readable, url: string, signal: AbortSignal): Request {
	const headers = new Headers();
	const message = incoming as Partial<IncomingMessage>;
	for (const [name, value] of Object.entries(message.headers ?? {})) {
		if (typeof value === "string") headers.set(name, value);
		else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
	}
	return new Request(url, {
		method: message.method ?? "PUT",
		headers,
		signal,
		body: Readable.toWeb(incoming, {
			strategy: { highWaterMark: incoming.readableHighWaterMark, size: (chunk) => (chunk as Uint8Array).byteLength },
		}) as ReadableStream<Uint8Array>,
		// What fetch needs for a body that is a stream: sent (here, read) as it comes.
		duplex: "half",
	} as RequestInit & { duplex: "half" });
}

function incomingRequest(incoming: IncomingMessage, signal: AbortSignal): Request {
	return toStreamedRequest(incoming, `http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`, signal);
}

function headersOf(response: Response): AnswerHeaders {
	const headers: AnswerHeaders = {};
	response.headers.forEach((value, name) => {
		headers[name] = value;
	});
	const cookies = response.headers.getSetCookie();
	if (cookies.length > 0) headers["set-cookie"] = cookies;
	return headers;
}

async function write(
	response: Response,
	outgoing: ServerResponse,
	head: boolean,
	drainTimeoutMs: number,
): Promise<void> {
	outgoing.writeHead(response.status, headersOf(response));
	outgoing.flushHeaders();
	if (response.body === null || head) {
		outgoing.end();
		return;
	}
	const reader = response.body.getReader();
	outgoing.on("close", () => void reader.cancel().catch(() => {}));
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (outgoing.write(value)) continue;
			// The client is behind: read nothing more until it catches up, and drop it if it never does.
			if (!(await drained(outgoing, drainTimeoutMs))) {
				await reader.cancel().catch(() => {});
				outgoing.destroy();
				return;
			}
		}
	} catch {
		// The client went away, or the body failed part way: ended as if whole, one short of its declared length would leave
		// the client waiting for the rest.
		outgoing.destroy();
		return;
	}
	outgoing.end();
}

export interface ListenOptions {
	readonly host?: string;
	readonly requestTimeoutMs?: number;
	readonly drainTimeoutMs?: number;
	/** WebSocket upgrades (a browser's live view). Without it, every upgrade is refused. */
	readonly onUpgrade?: UpgradeHandler;
}

export async function listen(handler: FetchHandler, port: number, options: ListenOptions = {}): Promise<Listening> {
	const host = options.host ?? "0.0.0.0";
	const drainTimeoutMs = options.drainTimeoutMs ?? DRAIN_TIMEOUT_MS;
	const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
	const server: Server = createServer((incoming, outgoing) => {
		const controller = new AbortController();
		outgoing.on("close", () => {
			if (!outgoing.writableFinished) controller.abort();
		});
		const chunks: Buffer[] = [];
		const refuse = (status: number, message: string) => {
			if (outgoing.headersSent) return;
			outgoing.writeHead(status, { "content-type": "application/json", connection: "close" });
			outgoing.end(JSON.stringify({ error: { code: "invalid", message } }));
			incoming.destroy();
		};
		/** As `refuse`, to a client still sending. */
		const refuseWhileSending = (status: number, message: string) => {
			if (outgoing.headersSent) return;
			chunks.length = 0;
			const body = Buffer.from(JSON.stringify({ error: { code: "invalid", message } }));
			answerWhileSending(incoming, incoming.socket, outgoing, status, { "content-type": "application/json" }, body);
		};
		// Making the Request is in the try too: a Host header that makes no URL is a 500, never a throw out of the server.
		const answer = async (request: () => Request): Promise<Response> => {
			try {
				const address = incoming.socket.remoteAddress;
				return await handler(request(), address === undefined ? {} : { address });
			} catch (error) {
				console.error("[gateway]", error);
				return new Response(JSON.stringify({ error: { code: "unavailable", message: "Internal error" } }), {
					status: 500,
					headers: { "content-type": "application/json" },
				});
			}
		};
		if (streamsRequestBody(incoming.method, incoming.url)) {
			// Taken now: a body its handler lets go of no longer says which connection it came by.
			const { socket } = incoming;
			// No deadline for the whole body, only for a pause in it. A body the handler isn't reading yet (its queue full,
			// so `incoming` paused) is the handler's wait, not the client's, and doesn't count.
			let idle: ReturnType<typeof setTimeout> | undefined;
			const arm = () => {
				clearTimeout(idle);
				idle = setTimeout(() => {
					if (incoming.isPaused()) arm();
					else refuse(408, "The request body stopped arriving");
				}, requestTimeoutMs);
			};
			const disarm = () => clearTimeout(idle);
			incoming.on("end", disarm);
			incoming.on("close", disarm);
			void (async () => {
				const response = await answer(() => {
					const request = incomingRequest(incoming, controller.signal);
					arm();
					// After `Readable.toWeb` has started the flow, so this listener only watches it.
					incoming.on("data", arm);
					return request;
				});
				if (outgoing.headersSent || outgoing.writableEnded) {
					// Refused already: the body stopped arriving, and the handler then failed on it.
					await response.body?.cancel().catch(() => {});
					return;
				}
				disarm();
				if (incoming.complete || socket.destroyed) {
					await write(response, outgoing, false, drainTimeoutMs);
					return;
				}
				// Answered without reading all of the body: a refusal, or a sign-in that failed, so a few words of JSON.
				const body = await response.bytes();
				answerWhileSending(incoming, socket, outgoing, response.status, headersOf(response), body);
			})().catch(() => outgoing.destroy());
			return;
		}
		let size = 0;
		// The deadline covers receiving the request only; Node's own requestTimeout is checked only every 30 s, and
		// Bun's node:http may not check it at all.
		const deadline = setTimeout(() => refuse(408, "The request took too long to arrive"), requestTimeoutMs);
		incoming.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) {
				clearTimeout(deadline);
				refuseWhileSending(413, "Request body too large");
				return;
			}
			chunks.push(chunk);
		});
		incoming.on("close", () => clearTimeout(deadline));
		incoming.on("end", async () => {
			clearTimeout(deadline);
			if (outgoing.headersSent) return;
			const body = chunks.length === 0 ? undefined : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
			const response = await answer(() => toRequest(incoming, body, controller.signal));
			await write(response, outgoing, incoming.method === "HEAD", drainTimeoutMs);
		});
	});
	// Node's own limit on receiving a whole request (300 s by default) would cut a large streamed upload off; the
	// deadline above bounds every other request's body well within it, and headersTimeout still bounds the headers.
	server.requestTimeout = 0;
	const onUpgrade = options.onUpgrade;
	// Upgraded sockets, so `close` can let them finish the close frames already sent (a host's 1001) before dropping
	// them: on Bun, `closeAllConnections` destroys upgraded sockets too, where Node leaves them alone.
	const upgraded = new Set<Duplex>();
	server.on("upgrade", (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
		socket.on("error", () => socket.destroy());
		upgraded.add(socket);
		socket.on("close", () => upgraded.delete(socket));
		// No HTTP status on an upgrade: Bun drops it (upgrade-refusal.ts).
		if (onUpgrade === undefined) return refuseUpgrade(incoming, socket, head, 404, "Nothing upgrades here");
		onUpgrade(incoming, socket, head);
	});
	await new Promise<void>((resolve) => server.listen(port, host, resolve));
	const address = server.address() as AddressInfo;
	return {
		port: address.port,
		url: `http://127.0.0.1:${address.port}`,
		close: async () => {
			const open = [...upgraded].filter((socket) => !socket.destroyed);
			if (open.length > 0) {
				let timer: ReturnType<typeof setTimeout> | undefined;
				await Promise.race([
					Promise.all(open.map((socket) => new Promise((done) => socket.once("close", done)))),
					new Promise((done) => {
						timer = setTimeout(done, Math.min(drainTimeoutMs, CLOSE_GRACE_MS));
					}),
				]);
				clearTimeout(timer);
			}
			for (const socket of upgraded) socket.destroy();
			await new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			});
		},
	};
}
