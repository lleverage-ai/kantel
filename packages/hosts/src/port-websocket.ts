/**
 * A WebSocket client over a sandbox's port stream (`HostsService.sandboxes.openPort`): the handshake and RFC 6455
 * framing written out, because the gateway runs on Bun, whose `node:http` ignores `createConnection`, so `ws`'s client
 * can't be handed a stream that isn't a socket. The gateway uses it to pass a WebSocket through to a server in the
 * sandbox (Chromium's DevTools) message by message.
 */
import type { BudgetShare } from "./fair-budget.ts";
import type { PortSink, PortStream } from "./hub-streams.ts";
import { preOpenBuffer } from "./pre-open-buffer.ts";

export interface PortWebSocketHandlers {
	message(data: Uint8Array, binary: boolean): void;
	/** The server closed, the stream ended or the handshake failed. */
	close(code: number, reason: string): void;
	/**
	 * The server accepted the handshake, choosing `protocol` of those offered (or none): what `send` writes now goes
	 * straight to it rather than waiting here.
	 */
	open?(protocol: string | undefined): void;
}

/** What else the handshake carries, and how much of the server's messages may be held while they arrive. */
export interface PortWebSocketOptions {
	/**
	 * Headers for the server (an exposed port's application cookies, its `Authorization`), CR and LF taken out. The
	 * handshake's own (Host, Upgrade, Connection, `Sec-WebSocket-*`) can't be set here.
	 */
	readonly headers?: Readonly<Record<string, string>>;
	/** Subprotocols the client offered, passed on; `open` says which the server chose. Any that isn't a token is left out. */
	readonly protocols?: readonly string[];
	/** The largest message, as frames declare it, held while it arrives (default `MAX_MESSAGE_BYTES`). */
	readonly maxMessageBytes?: number;
	/** The most frames one message may come in (default `MAX_FRAGMENTS`). */
	readonly maxFragments?: number;
	/**
	 * What the socket holds of frames and messages still arriving, in bytes, is counted against this. One that can't take
	 * more is closed (1009) before holding it.
	 */
	readonly budget?: BudgetShare;
	/** How long the port may take to open and its server to answer the handshake (default `PORT_WEBSOCKET_OPEN_MS`). */
	readonly openMs?: number;
}

export interface PortWebSocket {
	send(data: Uint8Array | string, binary: boolean): void;
	close(): void;
}

/**
 * Raised by `open` when the WebSocket should close with a specific code and reason rather than 1011 (such as 4503 when
 * an exposed port's sandbox isn't running).
 */
export class PortWebSocketCloseError extends Error {
	readonly code: number;
	readonly reason: string;
	constructor(code: number, reason: string) {
		super(reason);
		this.code = code;
		this.reason = reason;
	}
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** A message this big ends the connection: more than any DevTools answer (a full-page screenshot) needs. */
export const MAX_MESSAGE_BYTES = 256 * 1024 * 1024;
/** How long a port has to open (`OPEN_TIMEOUT_MS` of it, at most) and its server to answer the handshake. */
export const PORT_WEBSOCKET_OPEN_MS = 30_000;
/** The most frames one message may come in: far more than any server splits one into. */
export const MAX_FRAGMENTS = 4096;
/** What a fragment held costs beyond its bytes, counted against a shared budget so empty ones aren't free. */
const FRAGMENT_OVERHEAD = 64;
/** RFC 7230's token: what a subprotocol's name may be. */
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Headers only the handshake itself sets. */
const HANDSHAKE_HEADERS = new Set(["host", "upgrade", "connection", "content-length", "transfer-encoding"]);
/** Why a socket is closed whose budget has no room: nothing is wrong with what it was sent. */
const NO_ROOM = "Too much is on its way to clients at once: try again shortly";
const clean = (value: string) => value.replace(/[\r\n]+/g, " ");

/** How much room an empty `Unread` keeps for the next message, in bytes: little, as a gateway holds many quiet sockets. */
const KEPT_ROOM = 4096;

/**
 * What a server sent and nobody has read yet, in one piece. Each byte is copied about once however small the pieces it
 * came in and however large the message: room is doubled as it runs out, and what is read is only stepped over. The room
 * is what it costs, so that is what is counted (`held`), and room more than half empty is let go.
 */
class Unread {
	#bytes = new Uint8Array(0);
	#from = 0;
	#to = 0;
	/** How long the frame it begins with says it is, once known: room for it needn't be more. */
	expected = 0;

	get length(): number {
		return this.#to - this.#from;
	}

	/** What it takes, in bytes, with `more` added: its room, or while that is little, what is in it. */
	held(more = 0): number {
		const room = this.#roomWith(more);
		return room > KEPT_ROOM ? room : this.length + more;
	}

	/** The room it has, or would have with `more` bytes added. */
	#roomWith(more: number): number {
		const needed = this.length + more;
		// What was read is written over where it is as long as what is unread, so moving that was paid for by reading it.
		const fits = this.#to + more <= this.#bytes.length || (this.#from >= this.length && needed <= this.#bytes.length);
		if (fits) return this.#bytes.length;
		const doubled = Math.max(needed, this.length * 2);
		return this.expected === 0 ? doubled : Math.max(needed, Math.min(doubled, this.expected));
	}

	/** What is unread: a view that the next `add` may move. */
	view(): Uint8Array {
		return this.#bytes.subarray(this.#from, this.#to);
	}

	add(more: Uint8Array): void {
		if (this.#to + more.length > this.#bytes.length) {
			const unread = this.view();
			const room = this.#roomWith(more.length);
			if (room !== this.#bytes.length) this.#bytes = new Uint8Array(room);
			this.#bytes.set(unread);
			this.#from = 0;
			this.#to = unread.length;
		}
		this.#bytes.set(more, this.#to);
		this.#to += more.length;
	}

	/** Steps over the first `count` bytes. What is left is copied out of room twice its size, which reading that paid for. */
	skip(count: number): void {
		this.expected = 0;
		this.#from += count;
		if (this.#bytes.length > KEPT_ROOM && this.length * 2 < this.#bytes.length) {
			this.#bytes = this.#bytes.slice(this.#from, this.#to);
			this.#to = this.#bytes.length;
			this.#from = 0;
		} else if (this.#from === this.#to) {
			this.#from = 0;
			this.#to = 0;
		}
	}

	clear(): void {
		this.expected = 0;
		this.#from = 0;
		this.#to = 0;
		this.#bytes = new Uint8Array(0);
	}
}

/** What a server answers `key` with. */
async function acceptOf(key: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-1", encoder.encode(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`));
	return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

/** One client frame: FIN set, masked as RFC 6455 requires of a client. */
export function encodeClientFrame(opcode: number, payload: Uint8Array): Uint8Array {
	const length = payload.length;
	const extra = length < 126 ? 0 : length < 65_536 ? 2 : 8;
	const frame = new Uint8Array(2 + extra + 4 + length);
	frame[0] = 0x80 | opcode;
	const view = new DataView(frame.buffer);
	if (extra === 0) frame[1] = 0x80 | length;
	else if (extra === 2) {
		frame[1] = 0x80 | 126;
		view.setUint16(2, length);
	} else {
		frame[1] = 0x80 | 127;
		view.setBigUint64(2, BigInt(length));
	}
	const mask = crypto.getRandomValues(new Uint8Array(4));
	frame.set(mask, 2 + extra);
	const start = 2 + extra + 4;
	for (let i = 0; i < length; i++) frame[start + i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
	return frame;
}

/**
 * Opens a WebSocket to `path` on the port `open` connects to, as a client on `127.0.0.1:{port}`, or with `host` as its
 * Host (an exposed port's public name). What is sent before the server has answered waits here, bounded
 * (`preOpenBuffer`): past that, or past `openMs`, the socket is closed.
 */
export function openPortWebSocket(
	open: (sink: PortSink) => Promise<PortStream>,
	port: number,
	path: string,
	handlers: PortWebSocketHandlers,
	host = `127.0.0.1:${port}`,
	options: PortWebSocketOptions = {},
): PortWebSocket {
	const maxMessage = options.maxMessageBytes ?? MAX_MESSAGE_BYTES;
	const maxFragments = options.maxFragments ?? MAX_FRAGMENTS;
	const budget = options.budget;
	const offered = (options.protocols ?? []).map((name) => name.trim()).filter((name) => TOKEN.test(name));
	let stream: PortStream | undefined;
	let closed = false;
	let handshaken = false;
	const unread = new Unread();
	const pending = preOpenBuffer();
	let fragments: Uint8Array[] = [];
	let fragmentBinary = false;
	let fragmentBytes = 0;
	/** What this socket has counted against `budget`: what is unread and its fragments, as last counted. */
	let counted = 0;
	/** What it holds: what is unread, its fragments' bytes, and each fragment's own keep however few bytes it has. */
	const holding = (more = 0) => unread.held(more) + fragmentBytes + fragments.length * FRAGMENT_OVERHEAD;
	/** Counts `now` as what it holds; false, with nothing changed, when that is more than the budget lets it. */
	const recount = (now: number): boolean => {
		if (now > counted && budget?.take(now - counted) === false) return false;
		if (now < counted) budget?.give(counted - now);
		counted = now;
		return true;
	};

	const write = (bytes: Uint8Array) => {
		if (closed) return;
		if (stream !== undefined && handshaken) stream.write(bytes);
		else if (!pending.hold(bytes)) finish(1009, "Too much sent before the sandbox answered");
	};
	const finish = (code: number, reason: string) => {
		if (closed) return;
		closed = true;
		clearTimeout(opening);
		pending.clear();
		unread.clear();
		fragments = [];
		fragmentBytes = 0;
		recount(0);
		stream?.close();
		handlers.close(code, reason);
	};
	const opening = setTimeout(
		() => finish(1011, "The sandbox's server didn't answer in time"),
		options.openMs ?? PORT_WEBSOCKET_OPEN_MS,
	);

	const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
	/** What the server is to answer it with, known before it is asked. */
	let accept: string | undefined;
	const extra = Object.entries(options.headers ?? {})
		.filter(([name]) => {
			const lower = name.toLowerCase();
			return TOKEN.test(name) && !HANDSHAKE_HEADERS.has(lower) && !lower.startsWith("sec-websocket-");
		})
		.map(([name, value]) => `${name}: ${clean(value)}\r\n`)
		.join("");
	const request =
		`GET ${path} HTTP/1.1\r\nHost: ${host.replace(/[\r\n]/g, "")}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
		`Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
		(offered.length === 0 ? "" : `Sec-WebSocket-Protocol: ${offered.join(", ")}\r\n`) +
		`${extra}\r\n`;

	const frames = () => {
		for (;;) {
			const buffer = unread.view();
			if (buffer.length < 2) return;
			const first = buffer[0] ?? 0;
			const second = buffer[1] ?? 0;
			const fin = (first & 0x80) !== 0;
			const opcode = first & 0x0f;
			const masked = (second & 0x80) !== 0;
			let length = second & 0x7f;
			let offset = 2;
			const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
			if (length === 126) {
				if (buffer.length < 4) return;
				length = view.getUint16(2);
				offset = 4;
			} else if (length === 127) {
				if (buffer.length < 10) return;
				const big = view.getBigUint64(2);
				if (big > BigInt(maxMessage)) return finish(1009, "The message is too big");
				length = Number(big);
				offset = 10;
			}
			// Refused on what the frame says it is, before waiting for (and holding) its payload.
			if (opcode < 0x8 && (opcode === 0x0 ? fragmentBytes : 0) + length > maxMessage) {
				return finish(1009, "The message is too big");
			}
			// A control frame (close, ping, pong) is never more than 125 bytes (RFC 6455, 5.5).
			if (opcode >= 0x8 && length > 125) return finish(1002, "A control frame is too big");
			const maskKey = masked ? buffer.subarray(offset, offset + 4) : undefined;
			if (masked) offset += 4;
			if (buffer.length < offset + length) {
				unread.expected = offset + length;
				return;
			}
			const payload = buffer.slice(offset, offset + length);
			if (maskKey !== undefined)
				for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
			unread.skip(offset + length);
			if (opcode === 0x8) {
				const code = payload.length >= 2 ? ((payload[0] ?? 0) << 8) | (payload[1] ?? 0) : 1005;
				write(encodeClientFrame(0x8, payload.subarray(0, 2)));
				return finish(code === 1005 ? 1000 : code, decoder.decode(payload.subarray(2)));
			}
			if (opcode === 0x9) {
				write(encodeClientFrame(0xa, payload));
				continue;
			}
			if (opcode === 0xa) continue;
			if (opcode === 0x1 || opcode === 0x2) {
				fragments = [];
				fragmentBytes = 0;
				fragmentBinary = opcode === 0x2;
			} else if (opcode !== 0x0) {
				return finish(1002, `Unknown opcode ${opcode}`);
			}
			// However small (or empty) its pieces, a message is kept in at most `maxFragments` of them.
			if (fragments.length >= maxFragments) return finish(1009, "The message is in too many pieces");
			fragments.push(payload);
			fragmentBytes += payload.length;
			if (fragmentBytes > maxMessage) return finish(1009, "The message is too big");
			if (!recount(holding())) return finish(1009, NO_ROOM);
			if (!fin) continue;
			const message = fragments.length === 1 ? (fragments[0] ?? new Uint8Array(0)) : new Uint8Array(fragmentBytes);
			if (fragments.length > 1) {
				let at = 0;
				for (const part of fragments) {
					message.set(part, at);
					at += part.length;
				}
			}
			fragments = [];
			fragmentBytes = 0;
			handlers.message(message, fragmentBinary);
		}
	};

	const receive = (bytes: Uint8Array) => {
		if (closed) return;
		// Counted before it is held: with no room for it, the socket is closed instead.
		if (!recount(holding(bytes.length))) return finish(1009, NO_ROOM);
		unread.add(bytes);
		if (!handshaken) {
			const buffer = unread.view();
			let end = -1;
			for (let i = 3; i < buffer.length; i++) {
				if (buffer[i - 3] === 13 && buffer[i - 2] === 10 && buffer[i - 1] === 13 && buffer[i] === 10) {
					end = i + 1;
					break;
				}
			}
			if (end < 0) {
				if (buffer.length > 16_384) finish(1002, "The server's handshake is too long");
				return;
			}
			const head = decoder.decode(buffer.subarray(0, end));
			if (!/^HTTP\/1\.1 101 /.test(head)) return finish(1011, `The server refused: ${head.split("\r\n")[0] ?? ""}`);
			// What only a server that read this request as a WebSocket's would answer (RFC 6455, 4.1), as browsers ask of it.
			if (/\r\nsec-websocket-accept:[ \t]*([^\r\n]*)/i.exec(head)?.[1]?.trim() !== accept) {
				return finish(1002, "The server's handshake isn't an answer to this one");
			}
			// The server may choose only one of those offered, as RFC 6455 says; none offered, none chosen.
			const chosen = /\r\nsec-websocket-protocol:[ \t]*([^\r\n]*)/i.exec(head)?.[1]?.trim();
			if (chosen !== undefined && chosen !== "" && !offered.includes(chosen)) {
				return finish(1002, "The server chose a subprotocol nobody offered");
			}
			unread.skip(end);
			handshaken = true;
			clearTimeout(opening);
			for (const bytes of pending.take()) stream?.write(bytes);
			handlers.open?.(chosen === "" ? undefined : chosen);
		}
		frames();
		if (!closed) recount(holding());
	};

	Promise.all([open({ data: receive, end: (reason) => finish(1006, reason) }), acceptOf(key)]).then(
		([opened, expected]) => {
			if (closed) return opened.close();
			accept = expected;
			stream = opened;
			opened.write(encoder.encode(request));
		},
		(error: unknown) =>
			error instanceof PortWebSocketCloseError
				? finish(error.code, error.reason)
				: finish(1011, error instanceof Error ? error.message : String(error)),
	);

	return {
		send(data, binary) {
			write(encodeClientFrame(binary ? 0x2 : 0x1, typeof data === "string" ? encoder.encode(data) : data));
		},
		close() {
			if (closed) return;
			if (stream !== undefined && handshaken) stream.write(encodeClientFrame(0x8, new Uint8Array([0x03, 0xe8])));
			finish(1000, "");
		},
	};
}
