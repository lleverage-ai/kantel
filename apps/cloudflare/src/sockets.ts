/**
 * WebSockets accepted by a Durable Object, wired to what serves them: a host's connection, a relayed WebSocket and a raw
 * tunnel. The stack object's and a host's own (`src/host-object.ts`) alike.
 */
import type { AcceptedHost, HostSocket } from "@kantel/hosts/hub";
import { preOpenBuffer } from "@kantel/hosts/pre-open-buffer";
import { onMessages, type RelayedSocket, type SocketClient, type SocketRefusal, type TunnelClient } from "./relays.ts";

/**
 * A host's connection: the WebSocket is accepted first, so a refusal is a close with 4003, which kantel-host reads as
 * "stop, don't retry" (a plain 401 to an upgrade looks to it like a network fault, and it would retry for ever).
 */
export async function hostConnection(
	request: Request,
	connect: (socket: HostSocket) => Promise<AcceptedHost | undefined>,
): Promise<Response> {
	if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return Response.json({ error: { code: "invalid", message: "A host connects with a WebSocket" } }, { status: 426 });
	}
	const { 0: client, 1: server } = new WebSocketPair();
	server.accept();
	const held = await connect({
		sendText: (text) => server.send(text),
		sendBinary: (bytes) => server.send(bytes),
		close: (code, reason) => server.close(code, reason),
	});
	if (held !== undefined) {
		onMessages(server, (frame) => held.receive(frame));
		server.addEventListener("close", (event) => held.closed(event.code, event.reason));
		server.addEventListener("error", () => held.closed(1011, "The host's connection failed"));
	}
	return new Response(null, { status: 101, webSocket: client });
}

export const isWebSocket = (request: Request) =>
	request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket";

/**
 * A WebSocket passed through to a sandbox's port: a desktop's stream, a browser's CDP, an exposed port's. Accepted first,
 * so a refusal is a close with a code saying why (4003 for a wrong or expired ticket, 4000 plus the HTTP status for a
 * port's), as self-hosted does. The client's subprotocols are offered to the sandbox's server, and the 101 waits for its
 * answer so it carries the one it chose (a Vite dev server's `vite-hmr`, say).
 */
export async function relaySocket(
	request: Request,
	target: SocketRefusal | ((client: SocketClient, offered: readonly string[]) => RelayedSocket),
): Promise<Response> {
	const { 0: client, 1: server } = new WebSocketPair();
	server.accept();
	if ("refused" in target) {
		server.close(target.refused.code, target.refused.reason);
		return new Response(null, { status: 101, webSocket: client });
	}
	const offered = (request.headers.get("sec-websocket-protocol") ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name !== "");
	const relayed = target(
		{
			send: (data) => server.send(data),
			close: (code, reason) => server.close(code, reason),
		},
		offered,
	);
	onMessages(server, (frame) => relayed.send(frame));
	server.addEventListener("close", () => relayed.close());
	server.addEventListener("error", () => relayed.close());
	// Refused, failed or too slow: the client is already closed with why, which it hears once this 101 is taken.
	const answer = await relayed.ready;
	const protocol = answer?.protocol;
	return new Response(null, {
		status: 101,
		webSocket: client,
		...(protocol !== undefined && offered.includes(protocol)
			? { headers: { "sec-websocket-protocol": protocol } }
			: {}),
	});
}

/** A raw tunnel (SSH's ProxyCommand): the sandbox's port as binary frames, over the host's connection. */
export async function rawTunnel(
	request: Request,
	open: (client: TunnelClient) => Promise<{ write(bytes: Uint8Array): void; close(): void } | undefined>,
): Promise<Response> {
	if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return Response.json({ error: { code: "invalid", message: "A tunnel is a WebSocket" } }, { status: 426 });
	}
	const { 0: client, 1: server } = new WebSocketPair();
	server.accept();
	// What the client sends before the port is open waits here, bounded (preOpenBuffer): one object holds
	// many tunnels, so a client that floods a tunnel whose host never answers is closed rather than kept in memory. It
	// is let go of however the tunnel ends.
	const pending = preOpenBuffer();
	let stream: { write(bytes: Uint8Array): void; close(): void } | undefined;
	let done = false;
	const end = () => {
		done = true;
		pending.clear();
		stream?.close();
	};
	const shut = (code: number, reason: string) => {
		done = true;
		pending.clear();
		try {
			server.close(code, reason);
		} catch {
			// Already closed.
		}
	};
	onMessages(server, (frame) => {
		if (done) return;
		const bytes = typeof frame === "string" ? new TextEncoder().encode(frame) : frame;
		if (stream !== undefined) return stream.write(bytes);
		if (!pending.hold(bytes)) {
			end();
			shut(1009, "Too much sent before the tunnel opened");
		}
	});
	server.addEventListener("close", end);
	server.addEventListener("error", end);
	void open({
		// The host can send before its port.open reply (SSH's banner), even after the client has gone: dropped then.
		send: (bytes) => {
			if (done) return;
			try {
				server.send(bytes);
			} catch {
				end();
			}
		},
		close: (code, reason) => shut(code, reason),
	})
		.then((opened) => {
			// Refused (the ticket, its grant): closed already, with nothing to write.
			if (opened === undefined) return pending.clear();
			stream = opened;
			if (done) return opened.close();
			for (const chunk of pending.take()) opened.write(chunk);
		})
		.catch((error: unknown) => {
			console.error("kantel: a tunnel failed", error);
			shut(1011, "The gateway could not open the tunnel");
		});
	return new Response(null, { status: 101, webSocket: client });
}
