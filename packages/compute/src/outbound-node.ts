/**
 * The outbound guard's dialer for Node and Bun (`outbound.ts`), over `node:http` and `node:https`. Each request goes on a
 * connection of its own to the address it is given, never to the name: the name is only the `Host` header and what the
 * server's certificate is checked against. `fetch` can't do this on both (Bun ignores an undici dispatcher, so a check
 * hung on one never runs there), and these modules follow no redirect.
 *
 * Kept apart from the package's index, which the Cloudflare Worker bundles.
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { createOutbound, type Outbound, type OutboundAllow, type OutboundDialer, portOf } from "./outbound.ts";

/** The most of an answer's status line and headers taken; its body is never read. */
const MAX_ANSWER_HEADER_BYTES = 16 * 1024;

export const nodeDialer: OutboundDialer = {
	async resolve(host) {
		return (await lookup(host, { all: true })).map((each) => each.address);
	},

	reach(url, address, signal) {
		return new Promise<void>((resolve, reject) => {
			const socket = connect({ host: address, port: portOf(url) });
			const stop = () => socket.destroy(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
			socket.once("connect", () => {
				resolve();
				socket.destroy();
			});
			socket.on("error", reject);
			socket.once("close", () => {
				signal.removeEventListener("abort", stop);
				reject(Object.assign(new Error("Closed"), { code: "ECONNRESET" }));
			});
			if (signal.aborted) stop();
			else signal.addEventListener("abort", stop, { once: true });
		});
	},

	post(url, address, headers, body, signal) {
		return new Promise<number>((resolve, reject) => {
			const secure = url.protocol === "https:";
			const name = url.hostname.replace(/\.$/, "");
			const request = (secure ? httpsRequest : httpRequest)({
				host: address,
				port: portOf(url),
				method: "POST",
				path: `${url.pathname}${url.search}`,
				// No pool: a kept connection would be found by its options, not by the check made for this request.
				agent: false,
				maxHeaderSize: MAX_ANSWER_HEADER_BYTES,
				signal,
				headers: {
					...Object.fromEntries(headers),
					host: url.host,
					"content-length": Buffer.byteLength(body),
				},
				// An address in the URL is checked against the certificate as itself, and is never sent as a server name.
				...(secure && !name.startsWith("[") && name !== address ? { servername: name } : {}),
			});
			// Stays on once the status is in, when closing the connection may still raise an error.
			request.on("error", reject);
			request.on("response", (response) => {
				response.on("error", () => undefined);
				resolve(response.statusCode ?? 0);
				request.destroy();
			});
			// Closed with neither an answer nor an error (a switch of protocols, say).
			request.on("close", () => reject(Object.assign(new Error("Closed"), { code: "ECONNRESET" })));
			request.end(body);
		});
	},
};

/** The guard on Node and Bun: public HTTPS destinations, and those `allow` names. */
export const createNodeOutbound = (allow: OutboundAllow = [], dialer: OutboundDialer = nodeDialer): Outbound =>
	createOutbound({ allow, dialer });
