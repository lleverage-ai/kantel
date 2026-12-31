/**
 * Cloudflare Access's token as the compute API takes it: a bearer.
 */

/** Where Cloudflare Access puts the signed-in person's token on each request it lets through. */
const ACCESS_ASSERTION = "cf-access-jwt-assertion";

/**
 * The request with Access's token as its bearer too, when it has an Access token and no `Authorization`. The console
 * sends no credential of its own behind Access (the edge signs the browser in with its cookie), and the compute API
 * asks every call for a bearer before it signs a person in. Nothing else changes: the stack's authenticator still reads
 * the person from `Cf-Access-Jwt-Assertion` (a bearer that is neither an API key nor a Kantel session never outranks
 * it), so the identity and audit routes answer as before.
 */
export function withAccessBearer(request: Request): Request {
	if (request.headers.has("authorization")) return request;
	const token = request.headers.get(ACCESS_ASSERTION)?.trim() ?? "";
	if (token === "" || /\s/.test(token)) return request;
	const headers = new Headers(request.headers);
	headers.set("authorization", `Bearer ${token}`);
	return new Request(request, { headers });
}
