/**
 * The outbound guard's dialer for Node and Bun (`outbound.ts`), over `node:net` and `node:tls`. Each request connects
 * directly to the permitted IP address it is given and writes one HTTP/1.1 POST over that very socket (wrapped in TLS
 * for `https:`, checking the certificate against the URL's name or address). Neither `fetch` nor `node:http` lets both
 * runtimes reuse a pre-connected socket (Bun ignores `createConnection` and undici dispatchers), and speaking HTTP/1.1
 * directly on the socket follows no redirect, pools nothing, and reads nothing past the status line and headers.
 *
 * Kept apart from the package's index, which the Cloudflare Worker bundles.
 */
import { lookup } from "node:dns/promises";
import { connect, type Socket } from "node:net";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import {
	createOutbound,
	type Outbound,
	type OutboundAllow,
	type OutboundConnection,
	type OutboundDialer,
	portOf,
} from "./outbound.ts";

/** The most of an answer's status line and headers taken; its body is never read. */
const MAX_ANSWER_HEADER_BYTES = 16 * 1024;
const HEADER_END = Buffer.from("\r\n\r\n");
const STATUS_LINE = /^HTTP\/1\.[01] (\d{3})(?: [^\r\n]*)?\r\n/;

/** Formats one HTTP/1.1 POST request with `Connection: close` and exact byte `Content-Length`. */
function formatPost(url: URL, headers: Headers, body: string): Buffer {
	const payload = Buffer.from(body, "utf8");
	const lines = [
		`POST ${url.pathname}${url.search} HTTP/1.1`,
		`host: ${url.host}`,
		`content-length: ${payload.byteLength}`,
		"connection: close",
	];
	for (const [name, value] of headers) {
		if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) {
			throw new Error("Invalid header");
		}
		lines.push(`${name}: ${value}`);
	}
	return Buffer.concat([Buffer.from(`${lines.join("\r\n")}\r\n\r\n`, "latin1"), payload]);
}

/** Sends one POST over an already-connected TCP `socket` to `address`, wrapping it in TLS for HTTPS. */
function socketConnection(socket: Socket, address: string): OutboundConnection {
	// Catch a reset arriving between `connect` resolving and `post` attaching listeners.
	let earlyError: Error | undefined;
	const onEarlyError = (error: Error) => {
		earlyError = error;
	};
	socket.on("error", onEarlyError);
	let active: Socket | TLSSocket = socket;
	const close = () => {
		socket.off("error", onEarlyError);
		if (!active.destroyed) active.destroy();
		if (!socket.destroyed) socket.destroy();
	};
	return {
		close,
		post(url, headers, body, signal) {
			return new Promise<number>((resolve, reject) => {
				if (signal.aborted) {
					close();
					reject(signal.reason);
					return;
				}
				if (earlyError !== undefined) {
					close();
					reject(earlyError);
					return;
				}
				if (socket.destroyed) {
					close();
					reject(Object.assign(new Error("Closed"), { code: "ECONNRESET" }));
					return;
				}
				let requestBytes: Buffer;
				try {
					requestBytes = formatPost(url, headers, body);
				} catch (error) {
					close();
					reject(error);
					return;
				}
				const secure = url.protocol === "https:";
				const name = url.hostname.replace(/\.$/, "");
				// An address in the URL is checked against the certificate as itself, and is never sent as a server name.
				const servername = !name.startsWith("[") && name !== address ? name : undefined;
				socket.off("error", onEarlyError);
				const stream: Socket | TLSSocket = secure
					? tlsConnect({
							socket,
							host: servername ?? address,
							...(servername === undefined ? {} : { servername }),
						})
					: socket;
				active = stream;

				let settled = false;
				let received: Buffer = Buffer.alloc(0);
				const finish = (outcome: { readonly status: number } | { readonly error: unknown }) => {
					if (settled) return;
					settled = true;
					signal.removeEventListener("abort", onAbort);
					stream.off("data", onData);
					stream.off("end", onEnd);
					stream.off("close", onEnd);
					// Keep swallowing errors while tearing the socket down.
					stream.on("error", () => undefined);
					close();
					if ("status" in outcome) resolve(outcome.status);
					else reject(outcome.error);
				};
				const onAbort = () => finish({ error: signal.reason });
				const onError = (error: Error) => finish({ error });
				const onEnd = () => finish({ error: Object.assign(new Error("Closed"), { code: "ECONNRESET" }) });
				const onData = (chunk: Buffer) => {
					received = received.byteLength === 0 ? chunk : Buffer.concat([received, chunk]);
					for (;;) {
						const end = received.indexOf(HEADER_END);
						if (end < 0) {
							if (received.byteLength > MAX_ANSWER_HEADER_BYTES) {
								finish({ error: Object.assign(new Error("Header overflow"), { code: "HPE_HEADER_OVERFLOW" }) });
							}
							return;
						}
						if (end + HEADER_END.byteLength > MAX_ANSWER_HEADER_BYTES) {
							finish({ error: Object.assign(new Error("Header overflow"), { code: "HPE_HEADER_OVERFLOW" }) });
							return;
						}
						const head = received.subarray(0, end + 2).toString("latin1");
						const match = STATUS_LINE.exec(head);
						if (match === null) {
							finish({ error: Object.assign(new Error("Invalid HTTP response"), { code: "ECONNRESET" }) });
							return;
						}
						const status = Number(match[1]);
						// Skip interim 1xx headers (other than 101 Switching Protocols) to read the final status.
						if (status >= 100 && status < 200 && status !== 101) {
							received = received.subarray(end + HEADER_END.byteLength);
							continue;
						}
						finish({ status });
						return;
					}
				};

				stream.on("error", onError);
				stream.on("data", onData);
				stream.once("end", onEnd);
				stream.once("close", onEnd);
				signal.addEventListener("abort", onAbort, { once: true });
				const send = () => {
					if (!settled) stream.write(requestBytes);
				};
				if (secure) (stream as TLSSocket).once("secureConnect", send);
				else send();
			});
		},
	};
}

export const nodeDialer: OutboundDialer = {
	async resolve(host) {
		return (await lookup(host, { all: true })).map((each) => each.address);
	},

	connect(url, address, signal) {
		return new Promise<OutboundConnection>((resolve, reject) => {
			const socket = connect({ host: address, port: portOf(url) });
			let settled = false;
			const stop = () => socket.destroy(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
			const cleanup = () => {
				signal.removeEventListener("abort", stop);
				socket.off("error", onError);
				socket.off("close", onClose);
			};
			const onError = (error: Error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			};
			const onClose = () => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(Object.assign(new Error("Closed"), { code: "ECONNRESET" }));
			};
			socket.once("connect", () => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(socketConnection(socket, address));
			});
			socket.on("error", onError);
			socket.once("close", onClose);
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
		});
	},
};

/** The guard on Node and Bun: public HTTPS destinations, and those `allow` names. */
export const createNodeOutbound = (allow: OutboundAllow = [], dialer: OutboundDialer = nodeDialer): Outbound =>
	createOutbound({ allow, dialer });
