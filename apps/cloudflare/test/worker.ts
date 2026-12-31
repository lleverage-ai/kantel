// The deployed Worker in workerd (Miniflare), for tests: its own entry with the dev one's mock Access issuer, both Durable
// Objects with a way to reset them, as a deploy or a fault does, and hosts that dial it over real WebSockets.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
	decodeStreamFrame,
	encodeStreamFrame,
	type HostHello,
	type HostMessage,
	type HostSandbox,
} from "@kantel/hosts/protocol";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const ENTRY = `
	import { AsyncLocalStorage } from "node:async_hooks";
	import dev, { KantelStack as Stack, KantelHostLink as Link } from "./src/dev.ts";
	export default dev;
	// Each WebSocket the stack object accepts counts what it carries, either way.
	const counting = new AsyncLocalStorage();
	const Pair = globalThis.WebSocketPair;
	const size = (data) => (typeof data === "string" ? data.length : data.byteLength);
	globalThis.WebSocketPair = function () {
		const pair = new Pair();
		const count = counting.getStore();
		if (count === undefined) return pair;
		const { 1: server } = pair;
		const send = server.send.bind(server);
		server.send = (data) => { count(size(data)); send(data); };
		server.addEventListener("message", ({ data }) => count(size(data)));
		return pair;
	};
	export class KantelStack extends Stack {
		counted = { frames: 0, bytes: 0 };
		reset() { this.ctx.abort("reset by the test"); }
		frames() { return this.counted; }
		/** Sends a port that echoes chunks of 64 KiB, as the stack's own readers reach one: whether all came back, in order. */
		async echo(sandboxId, chunks) {
			const { stack } = await this.ready();
			const { sandboxes } = stack.compute.hosts.service;
			let came = 0;
			let inOrder = true;
			let all = () => {};
			const done = new Promise((resolve) => { all = resolve; });
			const port = await sandboxes.openPort(sandboxId, 22, {
				data(bytes) {
					inOrder &&= bytes.byteLength === 65536 && bytes[0] === came % 251 && bytes[65535] === came % 251;
					came += 1;
					if (came === chunks) all();
				},
				end: all,
			});
			for (let n = 0; n < chunks; n += 1) port.write(new Uint8Array(65536).fill(n % 251));
			await done;
			port.close();
			return { came, inOrder };
		}
		/** The Worker's calls of it for a request, and whether it is one of a version from before it is asked over RPC. */
		calls = 0;
		older = false;
		called() { const { calls } = this; this.calls = 0; return calls; }
		beOlder() { this.older = true; }
		wayTo(...asked) {
			if (this.older) throw new TypeError('The RPC receiver does not implement the method "wayTo".');
			this.calls += 1;
			return super.wayTo(...asked);
		}
		fetch(request) {
			this.calls += 1;
			const count = (bytes) => { this.counted.frames += 1; this.counted.bytes += bytes; };
			return counting.run(count, () => super.fetch(request));
		}
	}
	export class KantelHostLink extends Link {
		added = 0;
		reset() { this.ctx.abort("reset by the test"); }
		/** The most the Worker has added to the headers of a request it passed on. */
		mostAdded() { return this.added; }
		fetch(request) {
			this.added = Math.max(this.added, (request.headers.get("x-kantel-way") ?? "").length);
			return super.fetch(request);
		}
	}
`;

export const ORIGIN = "https://app.kantel.test";

export interface TestWorker {
	readonly miniflare: Miniflare;
	/** Where hosts and tunnels dial it on this machine. */
	readonly url: URL;
	/** The API, as the deployment's admin. */
	api<T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }>;
	resetStack(): Promise<void>;
	/** What came back of `chunks` of 64 KiB the stack itself sent a sandbox's port. */
	stackEcho(sandboxId: string, chunks: number): Promise<{ readonly came: number; readonly inOrder: boolean }>;
	/** What the stack object's WebSockets have carried, either way: hosts' links and clients' alike. */
	stackFrames(): Promise<{ readonly frames: number; readonly bytes: number }>;
	resetHost(hostId: string): Promise<void>;
	/** How many times the Worker has called the stack object since this was last asked. */
	stackCalls(): Promise<number>;
	/** The stack object is from now on one the Worker can't ask over RPC, as during a deploy. */
	olderStack(): Promise<void>;
	/** The most the Worker has added to the headers of a request it passed to the host's object. */
	mostAdded(hostId: string): Promise<number>;
	/** A host joined to the admin's account, not connected yet. */
	join(): Promise<{ readonly hostId: string; readonly credential: string }>;
	close(): Promise<void>;
}

/** The Worker with KANTEL_HOST_OBJECTS as `objects`, its state new. */
export async function startWorker(objects: string): Promise<TestWorker> {
	const bundle = await build({
		stdin: { contents: ENTRY, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "js" },
		bundle: true,
		write: false,
		format: "esm",
		target: "es2024",
		conditions: ["workerd", "worker"],
		external: ["cloudflare:*", "node:*"],
		logLevel: "silent",
	});
	const miniflare = new Miniflare(
		convertV4MiniflareOptions({
			modules: true,
			script: bundle.outputFiles[0]?.text ?? "",
			compatibilityDate: "2026-10-01",
			compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
			durableObjects: {
				STACK: { className: "KantelStack", useSQLite: true },
				HOST_LINKS: { className: "KantelHostLink", useSQLite: true },
			},
			d1Databases: ["DB"],
			serviceBindings: { ASSETS: () => new Response("Not found", { status: 404 }) as never },
			bindings: {
				KANTEL_ACCESS_TEAM_DOMAIN: "kantel-dev.cloudflareaccess.com",
				KANTEL_ACCESS_AUD: "kantel-dev-aud",
				KANTEL_ADMIN_EMAIL: "dev@kantel.test",
				KANTEL_ACCOUNT_HOSTS: "experimental",
				KANTEL_PUBLIC_URL: ORIGIN,
				KANTEL_HOST_RELEASES: "off",
				...(objects === "" ? {} : { KANTEL_HOST_OBJECTS: objects }),
			},
		}),
	);
	const url = await miniflare.ready;
	/** Every call is by a key of the admin's, which outlives the stack object's reset: the mock issuer doesn't. */
	let headers: Record<string, string> = {};
	const api: TestWorker["api"] = async (method, path, body) => {
		const response = await miniflare.dispatchFetch(`${ORIGIN}${path}`, {
			method,
			headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
		const text = await response.text();
		return { status: response.status, body: (text.startsWith("{") ? JSON.parse(text) : { text }) as never };
	};
	const signedIn = await api<{ header: string; token: string }>("GET", "/__dev/access-token");
	headers = { [signedIn.body.header]: signedIn.body.token };
	const scopes = ["sandboxes:read", "sandboxes:write", "exec", "files", "access", "account:read", "account:admin"];
	const key = await api<{ secret: string }>("POST", "/v1/api-keys", { name: "test", scopes });
	if (key.status !== 201) throw new Error(`No API key: ${JSON.stringify(key.body)}`);
	headers = { authorization: `Bearer ${key.body.secret}` };
	const object = async (binding: string, name: string) => {
		const namespace = await miniflare.getDurableObjectNamespace(binding);
		return namespace.get(namespace.idFromName(name)) as unknown as {
			reset(): Promise<void>;
			frames(): Promise<{ frames: number; bytes: number }>;
			echo(sandboxId: string, chunks: number): Promise<{ came: number; inOrder: boolean }>;
			called(): Promise<number>;
			beOlder(): Promise<void>;
			mostAdded(): Promise<number>;
		};
	};
	// The call fails as the object goes.
	const reset = async (binding: string, name: string) => (await object(binding, name)).reset().catch(() => undefined);
	return {
		miniflare,
		url,
		api,
		resetStack: () => reset("STACK", "m1"),
		stackEcho: async (sandboxId, chunks) => {
			const { came, inOrder } = await (await object("STACK", "m1")).echo(sandboxId, chunks);
			return { came, inOrder };
		},
		stackFrames: async () => {
			const { frames, bytes } = await (await object("STACK", "m1")).frames();
			return { frames, bytes };
		},
		resetHost: (hostId) => reset("HOST_LINKS", hostId),
		stackCalls: async () => (await object("STACK", "m1")).called(),
		olderStack: async () => (await object("STACK", "m1")).beOlder(),
		mostAdded: async (hostId) => (await object("HOST_LINKS", hostId)).mostAdded(),
		async join() {
			const { body } = await api<{ token: string }>("POST", "/v1/hosts/join-tokens", { name: "box" });
			const registered = await api<{ hostId: string; credential: string }>("POST", "/v1/hosts/register", {
				token: body.token,
			});
			if (registered.status !== 201) throw new Error(`Registration answered ${registered.status}`);
			return registered.body;
		},
		close: () => miniflare.dispose(),
	};
}

/** Node's WebSocket, which takes headers. */
const HeaderSocket = WebSocket as unknown as new (
	url: string,
	options: { readonly headers: Record<string, string> },
) => WebSocket;

/**
 * A host over a real WebSocket, which it dials again a moment after it drops, as kantel-host does. Its sandboxes are a
 * table, a command answers its own text, and a port echoes, answers one HTTP request, or a WebSocket's messages.
 */
export class DialledHost {
	readonly sandboxes = new Map<string, HostSandbox>();
	/** Each operation's answer, by ID: carried out once. */
	readonly #operations = new Map<string, unknown>();
	readonly commands: string[] = [];
	/** How each connection ended, and how many there were. */
	readonly closes: number[] = [];
	connections = 0;
	welcomes = 0;
	/** What each stream to a port has been asked so far, and the WebSocket handshakes among them, whole. */
	readonly #heads = new Map<number, string>();
	readonly handshakes: string[] = [];
	#socket: WebSocket | undefined;
	#stopped = false;
	/** What a command waits for before it answers. */
	hold: Promise<void> | undefined;
	readonly worker: TestWorker;
	readonly hostId: string;
	readonly credential: string;
	constructor(worker: TestWorker, hostId: string, credential: string) {
		this.worker = worker;
		this.hostId = hostId;
		this.credential = credential;
	}

	dial() {
		const url = new URL("/v1/hosts/connect", this.worker.url);
		url.protocol = "ws:";
		const socket = new HeaderSocket(url.href, { headers: { authorization: `Bearer ${this.credential}` } });
		socket.binaryType = "arraybuffer";
		this.#socket = socket;
		socket.addEventListener("open", () => {
			this.connections += 1;
			this.#send({ type: "hello", hello: this.#hello() });
		});
		socket.addEventListener("message", ({ data }) => {
			if (this.#socket !== socket) return;
			if (typeof data === "string") void this.#text(JSON.parse(data) as HostMessage);
			else this.#binary(new Uint8Array(data as ArrayBuffer));
		});
		socket.addEventListener("error", () => undefined);
		socket.addEventListener("close", ({ code }) => {
			this.closes.push(code);
			// 4003: never again.
			if (this.#stopped || this.#socket !== socket || code === 4003) return;
			setTimeout(() => this.dial(), 50 + Math.random() * 100);
		});
	}

	stop() {
		this.#stopped = true;
		this.#socket?.close();
	}

	#hello(): HostHello {
		return {
			hostId: this.hostId,
			facts: {
				version: "0.4.0",
				protocol: 1,
				os: "linux",
				arch: "amd64",
				kernel: "6.8",
				hostname: "box",
				cpus: 64,
				memoryMiB: 262_144,
				diskGiB: 4_000,
				kvm: true,
				nested: false,
				tiers: ["microvm"],
				sizes: [{ name: "default", vcpus: 1, memoryMiB: 512, diskGiB: 5 }],
				egress: "open",
				labels: {},
				features: ["operations"],
			},
			run: "run_1",
			sandboxes: [...this.sandboxes.values()],
			capacity: { freeMemoryMiB: 250_000, freeDiskGiB: 3_900, running: 0, stopped: 0, load1: 0 },
		};
	}

	#send(message: object) {
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
	}

	async #text(message: HostMessage) {
		if (message.type === "welcome") this.welcomes += 1;
		if (message.type !== "call") return;
		const { id, operationId } = message;
		const known = operationId === undefined ? undefined : this.#operations.get(operationId);
		const answer = known ?? this.#carryOut(message);
		if (operationId !== undefined) this.#operations.set(operationId, answer);
		this.#send({ type: "result", id, ...((await answer) as object) });
	}

	async #carryOut({ method, params }: HostMessage): Promise<object> {
		const given = params as { sandboxId: string; command?: string };
		switch (method) {
			case "sandbox.create": {
				const made = { id: given.sandboxId, tier: "microvm", size: "default", state: "running", createdAt: 1 };
				this.sandboxes.set(given.sandboxId, made as HostSandbox);
				return { result: made };
			}
			case "sandbox.delete":
				this.sandboxes.delete(given.sandboxId);
				return { result: {} };
			case "sandbox.list":
				return { result: [...this.sandboxes.values()] };
			case "sandbox.get":
				return { result: this.sandboxes.get(given.sandboxId) };
			case "sandbox.exec":
				this.commands.push(given.command ?? "");
				await this.hold;
				return { result: { exitCode: 0, stdout: `${given.command}\n`, stderr: "" } };
			case "port.open":
				return { result: {} };
			default:
				return { error: { code: "unsupported", message: `no ${method}` } };
		}
	}

	#binary(bytes: Uint8Array) {
		const frame = decodeStreamFrame(bytes);
		if (frame === undefined || frame.payload.byteLength === 0) return;
		const { stream } = frame;
		const say = (data: Uint8Array) => this.#socket?.send(encodeStreamFrame(stream, data) as Uint8Array<ArrayBuffer>);
		const text = (data: string) => say(new TextEncoder().encode(data));
		const head = this.#heads.get(stream);
		if (head === "socket") {
			// One short masked frame a message, back unmasked: its kind and its bytes.
			const mask = frame.payload.subarray(2, 6);
			const data = frame.payload.subarray(6).map((byte, at) => byte ^ (mask[at & 3] ?? 0));
			return say(Uint8Array.of(frame.payload[0] ?? 0x81, data.byteLength, ...data));
		}
		const asked = (head ?? "") + new TextDecoder().decode(frame.payload);
		if (!asked.startsWith("GET ") && !asked.startsWith("POST ")) return say(frame.payload);
		if (!asked.includes("\r\n\r\n")) return void this.#heads.set(stream, asked);
		if (/\r\nupgrade: websocket\r\n/i.test(asked)) {
			this.#heads.set(stream, "socket");
			this.handshakes.push(asked);
			const key = /\r\nsec-websocket-key: ([^\r\n]+)/i.exec(asked)?.[1];
			const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
			return text(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
		}
		text(`HTTP/1.1 200 OK\r\ncontent-length: ${asked.length}\r\n\r\n${asked}`);
		this.#send({ type: "stream.close", stream, reason: "done" });
	}
}
