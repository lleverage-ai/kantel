/** Signed file URLs: each reads or writes one file of a sandbox as a stream, on every deployment whose hosts stream files. */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { DEFAULT_FILE_URL_TTL_SECONDS, KantelError } from "@kantel/contracts";
import { encodeGrantee, type Principal } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import { FILE_URL_PATH } from "./body-limits.ts";
import { refuseInMount } from "./guest-calls.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { ComputeStore, StoredFileUrl, StoredSandbox } from "./store.ts";
import { fileMode, homeFor, randomSecret, resolvePath, sha256Hex } from "./util.ts";

const cantStream = () =>
	new KantelError(
		"not_supported",
		"This sandbox's files can't be streamed: use the file routes, which take parts of one",
	);

/** The permissions an upload was asked for with, as its URL's answer and its own say them: absent, they weren't heeded. */
const modeSaid = (mode: number | undefined) => (mode === undefined ? {} : { mode: mode.toString(8).padStart(4, "0") });

const gone = () => new KantelError("not_found", "This file URL is unknown or has expired");

/** How long what was asked of a URL's maker holds: a wait shorter than this is no wait. */
const ASKED_FOR_MS = 1_000;

/**
 * Where a file URL bound to its maker (`StoredFileUrl.grantee`) is kept: not the bare SHA-256 of its token, which a
 * gateway from before the binding looks up and would serve without checking its maker (a revoked personal token's URL
 * included). Such a gateway finds nothing there and refuses the URL.
 */
export const boundFileUrlId = (token: string): Promise<string> => sha256Hex(`bound:${token}`);

/** What file URLs need of the service. */
export interface FileUrlsDeps {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** The control plane's public URL, with no trailing slash, for a request. */
	readonly publicUrl: (request: Request) => string;
	/** The API's base path, such as `/v1`, with no trailing slash: where the file URL route is served. */
	readonly apiBasePath: string;
	readonly access: Pick<SandboxAccess, "sandboxFor" | "requireRunning" | "requireRunningByToken" | "granteePrincipal">;
}

export function createFileUrls(deps: FileUrlsDeps) {
	const { store, backend, now, access } = deps;

	async function fileUrl(
		principal: Principal,
		sandboxId: string,
		body: { readonly path: string; readonly ttlSeconds?: number; readonly mode?: string },
		method: "GET" | "PUT",
		request: Request,
	): Promise<computeSchema.FileUrl> {
		const { sandbox } = await access.sandboxFor(principal, sandboxId, "files");
		const running = await access.requireRunning(principal, sandbox);
		const path = resolvePath(body.path, homeFor(sandbox.type));
		const mode = fileMode(body.mode);
		if (path === "/") throw new KantelError("invalid", "A file URL is for a file, not /");
		if (method === "PUT") refuseInMount(running, path);
		if (!(await backend.streamsFiles?.(running.id))) throw cantStream();
		const token = randomSecret("kfu_", 40);
		const at = now();
		// Never past the personal token it was made with, which stops working then.
		const expiresAt = Math.min(
			at + (body.ttlSeconds ?? DEFAULT_FILE_URL_TTL_SECONDS) * 1000,
			principal.kind === "person" && principal.token !== undefined
				? principal.token.expiresAt
				: Number.POSITIVE_INFINITY,
		);
		await store.fileUrls.put({
			id: await boundFileUrlId(token),
			sandboxId: running.id,
			accountId: running.accountId,
			path,
			method,
			expiresAt,
			createdAt: at,
			grantee: encodeGrantee(principal),
			...(mode === undefined ? {} : { mode }),
		});
		// Spent ones go as new ones are made, so the collection stays small.
		void sweepFileUrls().catch(() => undefined);
		return {
			url: `${deps.publicUrl(request)}${deps.apiBasePath}${FILE_URL_PATH}/${token}`,
			method,
			path,
			...modeSaid(mode),
			expiresAt,
		};
	}

	async function sweepFileUrls(): Promise<void> {
		// Prune a small indexed batch per mint so a burst of expired URLs never loads the collection into memory.
		await store.pruneExpiredFileUrls(now(), 100);
	}

	/**
	 * Refuses a URL past its time, or whose maker may no longer read and write the sandbox's files: a revoked key or
	 * personal token, an ended sign-in, a member who left, or an organisation that blocked personal tokens ends the URL
	 * with it. Answers the sandbox as read for that: none for a URL made before its maker was kept, which has nobody to
	 * check, and lapses within its hour.
	 */
	async function stillGood(grant: StoredFileUrl): Promise<StoredSandbox | undefined> {
		if (grant.expiresAt <= now()) throw gone();
		if (grant.grantee === undefined) return undefined;
		const maker = await access.granteePrincipal(grant.grantee);
		if (maker === undefined) throw gone();
		try {
			return (await access.sandboxFor(maker, grant.sandboxId, "files")).sandbox;
		} catch (error) {
			throw error instanceof KantelError ? gone() : error;
		}
	}

	const handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "createUploadUrl" | "createDownloadUrl"> = {
		createUploadUrl: (principal, { params, body }, request) =>
			fileUrl(principal, params.sandboxId, body, "PUT", request),

		createDownloadUrl: (principal, { params, body }, request) =>
			fileUrl(principal, params.sandboxId, body, "GET", request),
	};

	return {
		handlers,

		async serveFileUrl(token: string, request: Request): Promise<Response> {
			// One bound to its maker first; else one made before they were, which lapses within its hour.
			const grant =
				(await store.fileUrls.get(await boundFileUrlId(token))) ?? (await store.fileUrls.get(await sha256Hex(token)));
			if (grant === undefined) throw gone();
			const read = await stillGood(grant);
			const wants = request.method === "HEAD" ? "GET" : request.method;
			if (wants !== grant.method) {
				throw new KantelError("invalid", `This file URL is for ${grant.method === "GET" ? "GET (or HEAD)" : "PUT"}`);
			}
			// One that is starting is waited for, as for any call that needs it running; a stopped one stays stopped. The URL
			// may have ended during that wait, or one for the host's link: asked again only after either.
			const asked = now();
			const sandbox = await access.requireRunningByToken(grant.sandboxId, read);
			if (sandbox !== read || now() - asked >= ASKED_FOR_MS) await stillGood(grant);
			// The URL is the permission: no page it is opened from, or goes on to, is told it.
			const headers = {
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			};
			if (grant.method === "PUT") {
				refuseInMount(sandbox, grant.path);
				if (request.body === null) throw new KantelError("invalid", "Send the file as the request's body");
				if (backend.writeFileStream === undefined) throw cantStream();
				const { size } = await backend.writeFileStream(
					sandbox.id,
					grant.path,
					request.body,
					grant.mode,
					request.signal,
				);
				return new Response(JSON.stringify({ path: grant.path, size, ...modeSaid(grant.mode) }), {
					status: 200,
					headers: { ...headers, "content-type": "application/json; charset=utf-8" },
				});
			}
			const name = grant.path.slice(grant.path.lastIndexOf("/") + 1);
			const answer = (body: ReadableStream<Uint8Array> | null, size: number | undefined) =>
				new Response(body, {
					status: 200,
					headers: {
						...headers,
						"content-type": "application/octet-stream",
						"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
						...(size === undefined ? {} : { "content-length": String(size) }),
					},
				});
			if (request.method === "HEAD") {
				if (backend.fileStreamSize === undefined) throw cantStream();
				return answer(null, await backend.fileStreamSize(sandbox.id, grant.path));
			}
			if (backend.readFileStream === undefined) throw cantStream();
			const file = await backend.readFileStream(sandbox.id, grant.path);
			return answer(file.body, file.size);
		},
	};
}
