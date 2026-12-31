/**
 * How long a request's body may be, by where it goes, and what holds one to it: at the Worker (`src/route.ts`), before
 * the stack object, which answers every account, hears of a longer one.
 */
import { bodyLimit } from "@kantel/compute";
import { HOSTS_REGISTER_PATH, HOSTS_RELEASE_CHECK_PATH } from "@kantel/hosts/http";
import { API_KEY_BODY_LIMIT, isIdentityPath } from "@kantel/identity/http";

/** Sign-in's routes (`/auth/otp/…`, `/auth/session/end`, `/auth/oauth/…`), served by the stack. */
export const SIGN_IN_PREFIX = "/auth/";
/** Their bodies are an email and a code. */
const SIGN_IN_BODY_LIMIT = 4096;
/** A registration is a token, a name, labels and facts: a few kilobytes. */
export const HOST_REGISTER_BODY_LIMIT = 64 * 1024;
/** The most of a release check's body read: it carries nothing the control plane uses. */
export const HOST_RELEASE_CHECK_BODY_LIMIT = 4 * 1024;
/** Up to this a body is read whole at the Worker, so the stack never waits for one that comes slowly. */
const READ_WHOLE_BYTES = 64 * 1024;

/** The longest body a request to `path` may have, sign-in's and every `/v1` route's. */
function limitOf(method: string, path: string): number {
	if (path.startsWith(SIGN_IN_PREFIX)) return SIGN_IN_BODY_LIMIT;
	if (path === HOSTS_REGISTER_PATH) return HOST_REGISTER_BODY_LIMIT;
	if (path === HOSTS_RELEASE_CHECK_PATH) return HOST_RELEASE_CHECK_BODY_LIMIT;
	if (isIdentityPath(path)) return API_KEY_BODY_LIMIT;
	return bodyLimit(method, path.slice("/v1".length));
}

/**
 * The answer of `next` to the request, or a 413 to one whose body is longer than its route takes: at once where it says
 * so, and otherwise as soon as that much has come. A body that isn't small is passed on as it comes, not held here.
 */
export async function withinLimit(request: Request, next: (request: Request) => Promise<Response>): Promise<Response> {
	const limit = limitOf(request.method, new URL(request.url).pathname);
	if (limit === Number.POSITIVE_INFINITY || !hasBody(request)) return next(request);
	if (limit <= READ_WHOLE_BYTES) {
		const whole = await buffered(request, limit);
		return whole instanceof Response ? whole : next(whole);
	}
	const declared = request.headers.get("content-length");
	if (declared !== null && /^\d+$/.test(declared)) {
		// HTTP holds a body to the length it declares; one that isn't a length declares none.
		if (Number(declared) <= limit) return next(request);
		await request.body?.cancel().catch(() => undefined);
		return tooLarge(limit);
	}
	let size = 0;
	const counted = request.body?.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size <= limit) return controller.enqueue(chunk);
				// One byte past the limit, so the route refuses it too: a body cut at the limit might read as a whole one.
				controller.enqueue(chunk.subarray(0, chunk.byteLength - (size - limit - 1)));
				controller.terminate();
			},
		}),
	);
	const answer = await next(new Request(request, { body: counted, duplex: "half" } as RequestInit));
	if (size <= limit) return answer;
	await answer.body?.cancel().catch(() => undefined);
	return tooLarge(limit);
}

/** A GET or HEAD has no body to bound, and a Request can't be made with one. */
const hasBody = ({ method, body }: Request) => body !== null && method !== "GET" && method !== "HEAD";

const tooLarge = (limit: number) =>
	Response.json(
		{ error: { code: "invalid", message: `The body is larger than ${limit} bytes` } },
		{ status: 413, headers: { "cache-control": "no-store" } },
	);

/** The request with its body read here, up to `limit`, or a 413. */
export async function buffered(request: Request, limit: number): Promise<Request | Response> {
	// A GET or HEAD has no body to bound, and a Request can't be made with one (sign-in with GitHub and Google's
	// start and callback are GETs).
	if (request.method === "GET" || request.method === "HEAD") return request;
	const body = await readLimited(request, limit);
	if (body === undefined) return tooLarge(limit);
	return new Request(request.url, { method: request.method, headers: request.headers, body });
}

/** The whole body, or `undefined` once it passes `limit` bytes. Counts what arrives, not what Content-Length claims. */
export async function readLimited(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer> | undefined> {
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (declared > limit) return undefined;
	if (request.body === null) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			await reader.cancel();
			return undefined;
		}
		chunks.push(value);
	}
	const body = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}
