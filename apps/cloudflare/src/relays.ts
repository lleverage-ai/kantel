/**
 * Clients' connections passed through to a sandbox's port: relayed WebSockets (a desktop's stream, a browser's CDP, an
 * exposed port's) and raw tunnels (SSH). The stack object runs these for hosts connected to it, and a host's own object
 * (`src/host-object.ts`) for the host whose link it holds. Whoever opens one has been let in already.
 *
 * Portable (no `cloudflare:workers`), so the tests run it in Node.
 */
import { viewerMessage } from "@kantel/hosts/desktop";
import { createFairBudget } from "@kantel/hosts/fair-budget";
import { closeQuietly, type PortSink, type PortStream } from "@kantel/hosts/hub";
import { openPortWebSocket, type PortWebSocket } from "@kantel/hosts/port-websocket";
import { LEGACY_PORT_COOKIE, PORT_COOKIE, PORT_COOKIE_BASE } from "@kantel/hosts/ports";
import { type PortExposure, RELAY_CLOSE_REVOKED, type RelayAccess } from "@kantel/hosts/relay-access";

/** The most of one message from a sandbox a relay holds while it arrives. */
export const RELAY_MESSAGE_LIMIT = 16 * 1024 * 1024;
/** The most every relay together holds of messages from sandboxes still arriving, shared fairly between accounts. */
export const RELAY_BUDGET = 32 * 1024 * 1024;
/** How long a sandbox's server has to answer a relayed WebSocket's handshake. */
export const RELAY_HANDSHAKE_MS = 15_000;

/**
 * Bounds on relayed WebSockets in one object, which holds more than them: a message from a sandbox past `messageBytes`, or one
 * there is no room for in `budgetBytes`, which every relay shares, or in its account's part of them, closes its socket
 * (1009) before more of it is held.
 */
export interface RelayLimits {
	readonly messageBytes?: number;
	readonly budgetBytes?: number;
	readonly handshakeMs?: number;
}

/** A WebSocket to pass through to a sandbox's port. */
export interface SocketTarget {
	readonly sandboxId: string;
	/** The sandbox's account, for its part of `RELAY_BUDGET`. */
	readonly accountId: string;
	readonly port: number;
	/** Path and query on the port. */
	readonly path: string;
	/** The Host it is opened with: an exposed port's public name; absent, `127.0.0.1:{port}` (DevTools wants that). */
	readonly host?: string;
	/** A view-only desktop's: only what a viewer needs to watch passes (`viewerMessage`). */
	readonly viewOnly?: boolean;
	/** What the relay's access log calls it: `desktop`, `cdp`, `port 3000`. */
	readonly kind: string;
	readonly grantee?: string;
	/** An exposed port's: the relay ends with that exposure. */
	readonly exposure?: PortExposure;
	/**
	 * Headers for the sandbox's server: an exposed port's application cookies (Kantel's gate cookie taken out) and
	 * `Authorization`, as its pages get them. None for a desktop or CDP, which never get the console's credentials.
	 */
	readonly headers?: Readonly<Record<string, string>>;
}

/** A WebSocket upgrade refused: accepted, then closed with this, as self-hosted does. */
export interface SocketRefusal {
	readonly refused: { readonly code: number; readonly reason: string };
}

/** The client's side of a relayed WebSocket. */
export interface SocketClient {
	send(data: string | Uint8Array): void;
	close(code: number, reason: string): void;
}

/** What the client sends, to the sandbox. */
export interface RelayedSocket {
	/**
	 * Settles once the sandbox's server has answered the handshake, with the subprotocol it chose of those offered (the
	 * client's 101 must carry it), or undefined when it refused, failed or took too long (the client is closed then).
	 */
	readonly ready: Promise<{ readonly protocol?: string } | undefined>;
	send(data: string | Uint8Array): void;
	close(): void;
}

/** A sandbox's port to tunnel to, as its ticket granted it. */
export interface TunnelTarget {
	readonly sandboxId: string;
	readonly port: number;
	readonly grantee?: string;
}

/** The client's side of a raw tunnel. */
export interface TunnelClient {
	send(bytes: Uint8Array): void;
	close(code: number, reason: string): void;
}

/** What `onMessages` needs of an accepted WebSocket. */
export interface MessageSocket {
	binaryType?: string;
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
}

/**
 * Hands an accepted socket's messages to `handle` in order, binary ones as bytes. Workers deliver binary messages as a
 * `Blob` unless asked for an `ArrayBuffer` (and the hub drops anything else), so the socket is asked; a `Blob` that
 * comes anyway is read without letting a later message overtake it. When nothing is queued ahead of a string or
 * `ArrayBuffer` frame it is handled synchronously without allocating a promise chain. A frame whose handling fails is
 * logged and skipped, so one bad frame never leaves a host's connection open but deaf.
 */
export function onMessages(
	socket: MessageSocket,
	handle: (frame: string | Uint8Array) => void,
	log: (message: string, error: unknown) => void = (message, error) => console.error(message, error),
): void {
	try {
		socket.binaryType = "arraybuffer";
	} catch {
		// A runtime that won't: Blobs, read below.
	}
	let queue: Promise<void> | undefined;
	const failed = (error: unknown) => log("kantel: a WebSocket frame could not be handled", error);
	const deliver = (frame: string | Uint8Array) => {
		try {
			handle(frame);
		} catch (error) {
			failed(error);
		}
	};
	const enqueue = (step: () => Promise<void> | void) => {
		const prev = queue ?? Promise.resolve();
		const next = prev.then(async () => {
			try {
				await step();
			} catch (error) {
				failed(error);
			}
			if (queue === next) queue = undefined;
		});
		queue = next;
	};
	socket.addEventListener("message", (event) => {
		const data = event.data;
		if (typeof data === "string" || data instanceof ArrayBuffer) {
			const frame = typeof data === "string" ? data : new Uint8Array(data);
			if (queue === undefined) deliver(frame);
			else enqueue(() => handle(frame));
		} else if (data instanceof Blob) {
			const read = data.arrayBuffer();
			// Read now, handled in turn; a read that fails is caught there, not left unhandled meanwhile.
			read.catch(() => undefined);
			enqueue(async () => handle(new Uint8Array(await read)));
		}
	});
}

export interface RelaysOptions {
	/** Opens a byte stream to a sandbox's port, over its host's connection. */
	readonly openPort: (sandboxId: string, port: number, sink: PortSink) => Promise<PortStream>;
	/** What each is held in while it is open, and ended by. */
	readonly access: Pick<RelayAccess, "track" | "start" | "stop" | "size">;
	readonly limits?: RelayLimits;
}

export interface Relays {
	/**
	 * Opens `target`'s WebSocket on the sandbox's port, offering the client's `protocols`, and passes messages both ways;
	 * closed with 4003 once its holder loses access to the sandbox. What the sandbox sends is held only within
	 * `RelayLimits` while it arrives.
	 */
	relay(target: SocketTarget, client: SocketClient, protocols?: readonly string[]): RelayedSocket;
	/** Opens a raw tunnel, closed with 4003 once its holder loses access. Undefined, the client closed, if it fails. */
	tunnel(
		target: TunnelTarget,
		client: TunnelClient,
	): Promise<{ write(bytes: Uint8Array): void; close(): void } | undefined>;
}

export function createRelays({ openPort, access, limits = {} }: RelaysOptions): Relays {
	/** What every relay holds together of messages from sandboxes still arriving (`openPortWebSocket`'s budget). */
	const relayBudget = createFairBudget(limits.budgetBytes ?? RELAY_BUDGET);
	/** Holds a session in the relay's access while it is open; the answer lets go of it. */
	const held = (
		session: Pick<SocketTarget, "sandboxId" | "kind" | "grantee" | "exposure">,
		end: (reason: string) => void,
	) => {
		const release = access.track({
			sandboxId: session.sandboxId,
			kind: session.kind,
			...(session.grantee === undefined ? {} : { grantee: session.grantee }),
			...(session.exposure === undefined ? {} : { exposure: session.exposure }),
			end,
		});
		access.start();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			release();
			if (access.size === 0) access.stop();
		};
	};
	return {
		relay(target, client, protocols = []) {
			let ended = false;
			const decoder = new TextDecoder();
			let inner: PortWebSocket | undefined;
			let settle: (answer: { protocol?: string } | undefined) => void = () => undefined;
			const ready = new Promise<{ protocol?: string } | undefined>((resolve) => {
				settle = resolve;
			});
			const release = held(target, (reason) => {
				// The client hears why first; closing the port's side then ends it there too.
				ended = true;
				closeQuietly(client, RELAY_CLOSE_REVOKED, reason);
				inner?.close();
			});
			const finish = () => {
				ended = true;
				settle(undefined);
				release();
			};
			inner = openPortWebSocket(
				(sink) => openPort(target.sandboxId, target.port, sink),
				target.port,
				target.path,
				{
					open: (protocol) => settle(protocol === undefined ? {} : { protocol }),
					// Never throws into the host's connection: a client that can't take a message is closed instead.
					message: (data, binary) => {
						if (ended) return;
						try {
							client.send(binary ? data : decoder.decode(data));
						} catch {
							finish();
							closeQuietly(client, 1011, "The client is gone");
							inner?.close();
						}
					},
					close: (code, reason) => {
						finish();
						closeQuietly(client, sendableCode(code), reason);
					},
				},
				target.host,
				{
					protocols,
					...(target.headers === undefined ? {} : { headers: target.headers }),
					maxMessageBytes: limits.messageBytes ?? RELAY_MESSAGE_LIMIT,
					budget: relayBudget.share(target.accountId),
					openMs: limits.handshakeMs ?? RELAY_HANDSHAKE_MS,
				},
			);
			const opened = inner;
			return {
				ready,
				send(data) {
					if (ended) return;
					const binary = typeof data !== "string";
					if (target.viewOnly === true && !viewerMessage(data, binary)) return;
					opened.send(data, binary);
				},
				close() {
					finish();
					opened.close();
				},
			};
		},
		async tunnel(target, client) {
			let stream: PortStream | undefined;
			const kind = target.port === 22 ? "ssh" : `tunnel ${target.port}`;
			const release = held({ ...target, kind }, (reason) => {
				client.close(RELAY_CLOSE_REVOKED, reason);
				stream?.close();
			});
			try {
				stream = await openPort(target.sandboxId, target.port, {
					// Never throws into the host's connection: a client that can't take bytes is closed instead.
					data: (bytes) => {
						try {
							client.send(bytes);
						} catch {
							closeQuietly(client, 1011, "The tunnel's client is gone");
							stream?.close();
						}
					},
					// The host's reason, ended or refused with: cut to fit and never thrown (`closeQuietly`).
					end: (reason) => {
						release();
						closeQuietly(client, 1000, reason);
					},
				});
			} catch (error) {
				release();
				closeQuietly(client, 1011, error instanceof Error ? error.message : String(error));
				return undefined;
			}
			const opened = stream;
			return {
				write: (bytes) => opened.write(bytes),
				close() {
					release();
					opened.close();
				},
			};
		},
	};
}

/**
 * An exposed port's WebSocket handshake headers for the sandbox, as its pages get them (`@kantel/hosts/ports`): the
 * application's cookies, less every name Kantel's gate cookie has had, its `Authorization`, and where it came from.
 */
export function portSocketHeaders(headers: Headers, url: URL): Record<string, string> {
	const out: Record<string, string> = { "x-forwarded-proto": "https", "x-forwarded-host": url.host };
	const gate = new Set([PORT_COOKIE, PORT_COOKIE_BASE, LEGACY_PORT_COOKIE]);
	const cookie = (headers.get("cookie") ?? "")
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part !== "" && !gate.has(part.split("=")[0]?.trim() ?? ""))
		.join("; ");
	if (cookie !== "") out.cookie = cookie;
	for (const name of ["authorization", "origin", "user-agent"]) {
		const value = headers.get(name);
		if (value !== null) out[name] = value;
	}
	const address = headers.get("cf-connecting-ip");
	if (address !== null) out["x-forwarded-for"] = address;
	return out;
}

/** A close code a client may be sent: the port's own, or 1011 for one only a runtime may use. */
const sendableCode = (code: number) => (code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011);
