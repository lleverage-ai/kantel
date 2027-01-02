// The SDK's runtime, copied into `generated/sdk.ts` as it is, so the SDK is one file with no imports. Keep it free of
// imports and of anything but `fetch`.

export interface KantelClientOptions {
	/** The API's base URL with its version, such as `https://kantel.example/v1`, or `/v1` on the same origin. */
	readonly baseUrl: string;
	/**
	 * The bearer for every call: a host app's API key (`ktk_…`), or a function that gives one per call. Absent when the
	 * browser is signed in another way, such as Cloudflare Access's cookie.
	 */
	readonly token?: string | (() => string | undefined | Promise<string | undefined>);
	/** More headers for every call. */
	readonly headers?: () => { readonly [name: string]: string } | Promise<{ readonly [name: string]: string }>;
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	/**
	 * Opens a stream's WebSocket. Default the global `WebSocket`; with a bearer it passes `{ headers }`, which Node's
	 * (undici's) takes. A browser can't put a header on a socket, so in a browser the page must be signed in by cookie.
	 */
	readonly webSocket?: (url: string, headers: { readonly [name: string]: string }) => WebSocketLike;
	/**
	 * Makes the `Idempotency-Key` for each call to a route that takes one and wasn't given one (`options.idempotencyKey`),
	 * such as `() => crypto.randomUUID()`. It is made once per call, so a `fetch` that retries the request sends the
	 * same key and the call is done once.
	 */
	readonly idempotencyKey?: () => string;
}

/** The parts of a WHATWG WebSocket a stream uses. */
export interface WebSocketLike {
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { readonly data: unknown }) => void) | null;
	onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	close(code?: number, reason?: string): void;
}

/** What a stream calls as frames arrive. */
export interface StreamHandlers<Frame> {
	/** The frames of one message, in order: `hello`, then a snapshot or the deltas after `after`, then live deltas. */
	onFrames(frames: readonly Frame[]): void;
	onOpen?(): void;
	/**
	 * Something came over a server-sent events stream, a keep-alive between frames too. One silent for longer than its
	 * keep-alives take is dead, though nothing closed it.
	 */
	onHeard?(): void;
	/**
	 * The socket closed, by either side. Reconnect with `{ after: handle.cursor }` to resume. A server-sent events stream
	 * that Kantel refused closes with 4000 and the HTTP status (4401 for a sign-in that ended), one that ended with 1000,
	 * and one that failed with 1006.
	 */
	onClose?(event: { readonly code: number; readonly reason: string }): void;
}

/** An open stream. */
export interface StreamHandle {
	/** The latest cursor the stream has sent (a hello's, a snapshot's or a delta's), to resume from. */
	readonly cursor: string | undefined;
	close(): void;
}

/** Per call. */
export interface CallOptions {
	readonly signal?: AbortSignal;
	/** Sent as `kantel-request-id`, which correlates the call in Kantel's audit trail. */
	readonly requestId?: string;
	/**
	 * Sent as `Idempotency-Key` on the calls that take one (their docs say so): a retry with the same key gets the first
	 * call's answer and does nothing again. A `conflict` with `details.idempotencyKey` `"in_progress"` means the first call is
	 * still working (retry with the same key); `"held"` means it didn't finish and is never done again under the key (check,
	 * then use a new key). The same key with a different request is `refused`. Use a new key, such as a UUID, for each new
	 * call.
	 */
	readonly idempotencyKey?: string;
	readonly headers?: { readonly [name: string]: string };
}

/**
 * An error Kantel answered with: its KantelError code (or `unauthenticated`), message and HTTP status, and its details.
 * A sandbox that can't be placed has `reason` (`details.reason`), such as `insufficient_capacity`: retry later.
 */
export class KantelApiError extends Error {
	readonly status: number;
	readonly code: string;
	readonly details?: { readonly [key: string]: unknown };
	/**
	 * Why, where a program may want to know: a sandbox that couldn't be placed has a `PlacementReason` such as
	 * `no_host_for_type`, and a write with `ifAbsent` that found a file there `file_exists`. Absent for most errors.
	 */
	readonly reason?: string;
	constructor(status: number, code: string, message: string, details?: { readonly [key: string]: unknown }) {
		super(message);
		this.name = "KantelApiError";
		this.status = status;
		this.code = code;
		if (details !== undefined) this.details = details;
		if (typeof details?.reason === "string") this.reason = details.reason;
	}
}

/** A raw request body: bytes, a `Blob` (such as a `File`), or a stream of bytes. */
export type RawBody = Blob | ArrayBuffer | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;

/** One call, as the generated methods describe it. */
export interface ApiCall {
	readonly method: string;
	/** Relative to the base URL, with path parameters already encoded. */
	readonly path: string;
	/** Query parameters; a record value, such as `label`, is sent as `label.<key>=<value>`. */
	readonly query?: object;
	readonly body?: unknown;
	/** A raw body, such as a tar, sent as it is with this media type rather than as JSON. */
	readonly raw?: { readonly body: RawBody; readonly type: string };
	readonly headers?: { readonly [name: string]: string | undefined };
	/** The answer is bytes, such as an image, not JSON: the call resolves with a `Blob`. */
	readonly binary?: boolean;
	/** A stream served as server-sent events only: read over `fetch`, never a WebSocket. */
	readonly events?: boolean;
	/** The route takes an `Idempotency-Key`. */
	readonly idempotent?: boolean;
}

const queryString = (query: object | undefined): string => {
	if (query === undefined) return "";
	const params = new URLSearchParams();
	for (const [name, value] of Object.entries(query)) {
		if (value === undefined || value === null) continue;
		if (typeof value === "object") {
			// A record, such as `label`: `label.<key>=<value>`.
			for (const [key, item] of Object.entries(value as { [key: string]: unknown })) {
				if (item !== undefined) params.append(`${name}.${key}`, String(item));
			}
		} else params.append(name, String(value));
	}
	const text = params.toString();
	return text === "" ? "" : `?${text}`;
};

async function errorOf(response: Response): Promise<KantelApiError> {
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}
	const error = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
	const code =
		typeof error?.code === "string" ? error.code : response.status === 401 ? "unauthenticated" : "unavailable";
	const message = typeof error?.message === "string" ? error.message : `Kantel answered ${response.status}`;
	const details =
		typeof error?.details === "object" && error.details !== null
			? (error.details as { [key: string]: unknown })
			: undefined;
	return new KantelApiError(response.status, code, message, details);
}

/**
 * How many times a call is sent again to a Kantel that answers it is restarting or busy (a 503 with `Retry-After`), and
 * the longest wait it may ask for, in seconds. A restart is over in a second or two; one overloaded is given no more.
 */
const BUSY_RETRIES = 2;
const LONGEST_RETRY_AFTER = 30;

/**
 * How long to wait for a Kantel that asked for `ms`: never less, and at random up to half as much again (a second at
 * least), so the clients a restart turned away together don't all come back in the same second.
 */
const spread = (ms: number): number => ms + Math.random() * Math.max(ms / 2, 1000);

/** Waits, or rejects with the signal's reason once it aborts, as `fetch` does. */
const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
	new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		if (signal?.aborted === true) abort();
		else signal?.addEventListener("abort", abort, { once: true });
	});

/**
 * Sends one call and reads its JSON answer, or its bytes as a `Blob` for a `binary` call; a 204 resolves undefined.
 * Rejects with a `KantelApiError`. A read, or a call with an `Idempotency-Key`, that Kantel answers it is too busy for is
 * sent again when it says to, or a little after, at most twice.
 */
export async function send<T>(options: KantelClientOptions, call: ApiCall, callOptions: CallOptions = {}): Promise<T> {
	const headers: { [name: string]: string } = { accept: call.binary === true ? "*/*" : "application/json" };
	Object.assign(headers, (await options.headers?.()) ?? {});
	const token = typeof options.token === "function" ? await options.token() : options.token;
	if (token !== undefined) headers.authorization = `Bearer ${token}`;
	if (call.body !== undefined) headers["content-type"] = "application/json";
	if (call.raw !== undefined) headers["content-type"] = call.raw.type;
	if (callOptions.requestId !== undefined) headers["kantel-request-id"] = callOptions.requestId;
	const idempotencyKey =
		callOptions.idempotencyKey ?? (call.idempotent === true ? options.idempotencyKey?.() : undefined);
	if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
	for (const [name, value] of Object.entries(call.headers ?? {})) if (value !== undefined) headers[name] = value;
	Object.assign(headers, callOptions.headers ?? {});
	const doFetch = options.fetch ?? fetch;
	const url = `${options.baseUrl.replace(/\/+$/, "")}${call.path}${queryString(call.query)}`;
	const init: RequestInit = {
		method: call.method,
		headers,
		...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
		// A stream is sent as it comes (`duplex: "half"`, which fetch needs for one).
		...(call.raw === undefined
			? {}
			: call.raw.body instanceof ReadableStream
				? { body: call.raw.body, duplex: "half" }
				: { body: call.raw.body }),
		...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
	};
	// A key only makes a call safe to send again on a route that takes one, and a stream's body is spent once sent.
	const repeatable =
		(call.method === "GET" || (call.idempotent === true && idempotencyKey !== undefined)) &&
		!(call.raw?.body instanceof ReadableStream);
	let response = await doFetch(url, init);
	for (let retries = 0; !response.ok; retries++) {
		const error = await errorOf(response);
		const wait = Number(response.headers.get("retry-after") ?? Number.NaN);
		const busy = response.status === 503 && error.code === "unavailable" && wait > 0 && wait <= LONGEST_RETRY_AFTER;
		if (!repeatable || !busy || retries === BUSY_RETRIES) throw error;
		await pause(spread(wait * 1000), callOptions.signal);
		response = await doFetch(url, init);
	}
	if (response.status === 204) return undefined as T;
	if (call.binary === true) return (await response.blob()) as T;
	return (await response.json()) as T;
}

const cursorOf = (frame: unknown): string | undefined => {
	const value = frame as {
		type?: string;
		cursor?: string;
		snapshot?: { cursor?: string };
		delta?: { cursor?: string };
	};
	if (value.type === "snapshot") return value.snapshot?.cursor;
	if (value.type === "delta") return value.delta?.cursor;
	if (value.type === "hello") return value.cursor;
	return undefined;
};

function defaultWebSocket(url: string, headers: { readonly [name: string]: string }): WebSocketLike {
	const Socket = (globalThis as { WebSocket?: unknown }).WebSocket as
		| (new (
				url: string,
				init?: { headers: { readonly [name: string]: string } },
		  ) => WebSocketLike)
		| undefined;
	if (Socket === undefined) throw new KantelApiError(0, "not_supported", "This platform has no WebSocket");
	return Object.keys(headers).length === 0 ? new Socket(url) : new Socket(url, { headers });
}

/**
 * The frame of one server-sent event (`data:` lines, joined), or undefined for a comment, a keep-alive or anything
 * that isn't JSON.
 */
function eventFrame(block: string): unknown {
	const data = block
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(line.startsWith("data: ") ? 6 : 5));
	if (data.length === 0) return undefined;
	try {
		return JSON.parse(data.join("\n"));
	} catch {
		return undefined;
	}
}

/**
 * Reads a stream route's server-sent events over `fetch`, with the client's headers as any call has them, and hands each
 * event's frame to `handlers`.
 */
function openEvents<Frame>(
	options: KantelClientOptions,
	call: ApiCall,
	handlers: StreamHandlers<Frame>,
	callOptions: CallOptions,
): StreamHandle {
	const aborter = new AbortController();
	let closed = false;
	const finish = (code: number, reason: string) => {
		if (closed) return;
		closed = true;
		aborter.abort();
		handlers.onClose?.({ code, reason });
	};
	const handle: StreamHandle = {
		cursor: undefined,
		close() {
			if (closed) return;
			closed = true;
			aborter.abort();
		},
	};
	callOptions.signal?.addEventListener("abort", () => handle.close(), { once: true });
	void (async () => {
		const headers: { [name: string]: string } = { accept: "text/event-stream" };
		Object.assign(headers, (await options.headers?.()) ?? {});
		const token = typeof options.token === "function" ? await options.token() : options.token;
		if (token !== undefined) headers.authorization = `Bearer ${token}`;
		if (callOptions.requestId !== undefined) headers["kantel-request-id"] = callOptions.requestId;
		Object.assign(headers, callOptions.headers ?? {});
		if (closed) return;
		const doFetch = options.fetch ?? fetch;
		const response = await doFetch(`${options.baseUrl.replace(/\/+$/, "")}${call.path}${queryString(call.query)}`, {
			method: call.method,
			headers,
			signal: aborter.signal,
		});
		if (!response.ok) {
			const error = await errorOf(response);
			return finish(4000 + response.status, error.message);
		}
		if (response.body === null) return finish(1006, "The stream had no body");
		handlers.onOpen?.();
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!closed) handlers.onHeard?.();
			buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
			for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
				const frame = eventFrame(buffer.slice(0, end));
				buffer = buffer.slice(end + 2);
				if (frame !== undefined && !closed) handlers.onFrames([frame as Frame]);
			}
		}
		finish(1000, "The server ended the stream");
	})().catch((error: unknown) => {
		finish(1006, error instanceof Error ? error.message : "The stream failed");
	});
	return handle;
}

/**
 * Opens a stream route and hands each message's frames to `handlers`: over a WebSocket, or a route served as
 * server-sent events only (`events`) over `fetch`.
 */
export function openStream<Frame>(
	options: KantelClientOptions,
	call: ApiCall,
	handlers: StreamHandlers<Frame>,
	callOptions: CallOptions = {},
): StreamHandle {
	if (call.events === true) return openEvents(options, call, handlers, callOptions);
	const base = options.baseUrl.replace(/\/+$/, "");
	const origin = (globalThis as { location?: { href?: string } }).location?.href;
	const url = new URL(`${base}${call.path}${queryString(call.query)}`, origin);
	url.protocol = url.protocol === "https:" ? "wss:" : url.protocol === "http:" ? "ws:" : url.protocol;
	let cursor: string | undefined;
	let socket: WebSocketLike | undefined;
	let closed = false;
	const handle: StreamHandle = {
		get cursor() {
			return cursor;
		},
		close() {
			closed = true;
			socket?.close(1000, "The client closed the stream");
		},
	};
	void (async () => {
		const headers: { [name: string]: string } = {};
		Object.assign(headers, (await options.headers?.()) ?? {});
		const token = typeof options.token === "function" ? await options.token() : options.token;
		if (token !== undefined) headers.authorization = `Bearer ${token}`;
		if (callOptions.requestId !== undefined) headers["kantel-request-id"] = callOptions.requestId;
		Object.assign(headers, callOptions.headers ?? {});
		if (closed) return;
		socket = (options.webSocket ?? defaultWebSocket)(url.href, headers);
		socket.onopen = () => handlers.onOpen?.();
		socket.onmessage = (event) => {
			if (typeof event.data !== "string") return;
			let frames: unknown;
			try {
				frames = JSON.parse(event.data);
			} catch {
				return;
			}
			if (!Array.isArray(frames) || frames.length === 0) return;
			for (const frame of frames) cursor = cursorOf(frame) ?? cursor;
			handlers.onFrames(frames as Frame[]);
		};
		socket.onerror = () => undefined;
		socket.onclose = (event) => {
			closed = true;
			handlers.onClose?.({ code: event.code, reason: event.reason });
		};
		callOptions.signal?.addEventListener("abort", () => handle.close(), { once: true });
	})().catch((error: unknown) => {
		closed = true;
		handlers.onClose?.({ code: 1006, reason: error instanceof Error ? error.message : "The stream failed to open" });
	});
	return handle;
}
