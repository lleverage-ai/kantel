/** Signed file URLs: each reads or writes one file of a sandbox as a stream, on every deployment whose hosts stream files. */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { DEFAULT_FILE_URL_TTL_SECONDS, KantelError } from "@kantel/contracts";
import { encodeGrantee, type Principal } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import { FILE_URL_PATH } from "./body-limits.ts";
import { offered } from "./capabilities.ts";
import { refuseInMount } from "./guest-calls.ts";
import { delay } from "./not-running.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { ComputeStore, StoredFileUrl, StoredSandbox } from "./store.ts";
import { fileMode, homeFor, randomSecret, resolvePath, sha256Hex } from "./util.ts";

const CANT_STREAM = "This sandbox's files can't be streamed: use the file routes, which take parts of one";

/** The permissions an upload was asked for with, as its URL's answer and its own say them: absent, they weren't heeded. */
const modeSaid = (mode: number | undefined) => (mode === undefined ? {} : { mode: mode.toString(8).padStart(4, "0") });

const CANT_KEEP =
	"This sandbox's host can't stream a file only where there is none: create it with a file write (createFile), or look first";

/** That an upload replaces nothing, as its URL's answer and its own say it: absent, it wasn't heeded. */
const ifAbsentSaid = (ifAbsent: boolean) => (ifAbsent ? { ifAbsent: true as const } : {});

const gone = () => new KantelError("not_found", "This file URL is unknown or has expired");

/** How long what was asked of a URL's maker holds: a wait shorter than this is no wait. */
const ASKED_FOR_MS = 1_000;

/**
 * Where a file URL bound to its maker (`StoredFileUrl.grantee`) is kept: not the bare SHA-256 of its token, which a
 * gateway from before the binding looks up and would serve without checking its maker (a revoked personal token's URL
 * included). Such a gateway finds nothing there and refuses the URL.
 */
export const boundFileUrlId = (token: string): Promise<string> => sha256Hex(`bound:${token}`);

/** How the token of an upload that replaces nothing starts. The rest of any token has no underscore. */
const IF_ABSENT_TOKEN = "kfu_new_";

/**
 * Where a file URL is kept, by what its token says it is. An upload's that replaces nothing has an ID of its own, so a
 * gateway from before those, which would replace the file, finds nothing there and refuses the URL.
 */
export const fileUrlId = (token: string): Promise<string> =>
	token.startsWith(IF_ABSENT_TOKEN) ? sha256Hex(`if-absent:${token}`) : boundFileUrlId(token);

/**
 * `body`, whose end comes only once `mayEnd` has let it: a write puts its file in place at its body's end
 * (`BackendFileStreams.write`), so one refused there leaves what was there. Nothing is taken ahead of its reader.
 */
function endingOnce(body: ReadableStream<Uint8Array>, mayEnd: () => Promise<void>): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				const { done, value } = await reader.read();
				if (!done) return controller.enqueue(value);
				await mayEnd();
				controller.close();
			},
			cancel: (reason) => reader.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
}

/** How often whoever made a download's URL is asked about again while it is sent. */
export const DOWNLOAD_ASK_MS = 5_000;
/**
 * How many times in a row that may go untold before the download ends: a minute's, as long as an open connection to a
 * port goes on (`RELAY_RENEW_WITHIN_MS`), so a database's restart cuts nobody off.
 */
export const DOWNLOAD_UNTOLD = 12;
const DOWNLOAD_UNTOLD_MS = DOWNLOAD_UNTOLD * DOWNLOAD_ASK_MS;

/**
 * `body`, which fails as soon as `may` refuses it (a `KantelError`), whatever is being read or waited for then. `may`
 * was last asked at `allowedAt`, and said yes.
 *
 * While bytes flow, that is asked every `DOWNLOAD_ASK_MS` beside them, and they wait for no answer. What comes after a
 * wait (a read its host was slow to answer, or a pause of the reader's own) is sent only once the answer is in, if the
 * last yes is that old by then: whoever lost their access during the wait is sent nothing that came of it. Where that
 * can't be told, the download goes on for a minute from the last yes, and is then cut off.
 */
function whileAllowed(
	body: ReadableStream<Uint8Array>,
	may: () => Promise<unknown>,
	now: () => number,
	allowedAt: number,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	/** When the last question that was answered yes was asked. */
	let yesAt = allowedAt;
	let askedAt = allowedAt;
	/** The question that has had no answer yet, and whether bytes have waited for one already: they do so once. */
	let open: { readonly at: number; readonly answered: Promise<void>; waitedFor: boolean } | undefined;
	let sentAt = allowedAt;
	let ended = false;
	const fail = (controller: ReadableStreamDefaultController, why: KantelError) => {
		if (ended) return;
		ended = true;
		controller.error(why);
		void reader.cancel(why).catch(() => undefined);
	};
	const askWhenDue = (controller: ReadableStreamDefaultController) => {
		const at = now();
		if (at - askedAt < DOWNLOAD_ASK_MS) return;
		// No second question is asked beside one still open, unless that one is taken to have been lost.
		if (open !== undefined && at - open.at <= DOWNLOAD_UNTOLD_MS) return;
		askedAt = at;
		const answered = may().then(
			() => {
				yesAt = Math.max(yesAt, at);
			},
			(error: unknown) => {
				if (error instanceof KantelError) fail(controller, error);
			},
		);
		const question = { at, answered, waitedFor: false };
		open = question;
		void answered.then(() => {
			if (open === question) open = undefined;
		});
	};
	/** Before what was just read is sent: waits for the answer where there was a wait, and ends a download long untold. */
	const beforeSending = async (controller: ReadableStreamDefaultController) => {
		askWhenDue(controller);
		const waited = now() - sentAt >= ASKED_FOR_MS;
		if (waited && now() - yesAt >= DOWNLOAD_ASK_MS && open !== undefined && !open.waitedFor) {
			open.waitedFor = true;
			const longEnough = delay(DOWNLOAD_ASK_MS);
			await Promise.race([open.answered, longEnough.done]);
			longEnough.cancel();
		}
		if (now() - yesAt <= DOWNLOAD_UNTOLD_MS) return;
		fail(controller, new KantelError("unavailable", "Access to this file couldn't be checked: download it again"));
	};
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				askWhenDue(controller);
				const { done, value } = await reader.read();
				if (!ended) await beforeSending(controller);
				// Refused meanwhile: what came since isn't sent, nor is the end of it taken for the file's.
				if (ended) return;
				sentAt = now();
				ended = done;
				if (done) controller.close();
				else controller.enqueue(value);
			},
			cancel(reason) {
				ended = true;
				return reader.cancel(reason);
			},
		},
		{ highWaterMark: 0 },
	);
}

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
		body: { readonly path: string; readonly ttlSeconds?: number; readonly mode?: string; readonly ifAbsent?: boolean },
		method: "GET" | "PUT",
		request: Request,
	): Promise<computeSchema.FileUrl> {
		const { sandbox } = await access.sandboxFor(principal, sandboxId, "files");
		const running = await access.requireRunning(principal, sandbox, "files");
		const path = resolvePath(body.path, homeFor(sandbox.type));
		const mode = fileMode(body.mode);
		if (path === "/") throw new KantelError("invalid", "A file URL is for a file, not /");
		if (method === "PUT") refuseInMount(running, path);
		const ifAbsent = body.ifAbsent === true;
		if (!(await backend.fileStreams?.available(running.id, ifAbsent))) {
			throw new KantelError("not_supported", ifAbsent ? CANT_KEEP : CANT_STREAM);
		}
		const token = randomSecret(ifAbsent ? IF_ABSENT_TOKEN : "kfu_", 40);
		const at = now();
		// Never past the personal token it was made with, which stops working then.
		const expiresAt = Math.min(
			at + (body.ttlSeconds ?? DEFAULT_FILE_URL_TTL_SECONDS) * 1000,
			principal.kind === "person" && principal.token !== undefined
				? principal.token.expiresAt
				: Number.POSITIVE_INFINITY,
		);
		await store.fileUrls.put({
			id: await fileUrlId(token),
			sandboxId: running.id,
			accountId: running.accountId,
			path,
			method,
			expiresAt,
			createdAt: at,
			grantee: encodeGrantee(principal),
			...(mode === undefined ? {} : { mode }),
			...ifAbsentSaid(ifAbsent),
		});
		return {
			url: `${deps.publicUrl(request)}${deps.apiBasePath}${FILE_URL_PATH}/${token}`,
			method,
			path,
			...modeSaid(mode),
			...ifAbsentSaid(ifAbsent),
			expiresAt,
		};
	}

	/** Refuses a URL past its time, or whose maker may no longer use it (`makerMay`, whose sandbox it answers). */
	async function stillGood(grant: StoredFileUrl): Promise<StoredSandbox | undefined> {
		if (grant.expiresAt <= now()) throw gone();
		return makerMay(grant);
	}

	/**
	 * Refuses a URL whose maker may no longer read and write the sandbox's files: a revoked key or personal token, an
	 * ended sign-in, a member who left, or an organisation that blocked personal tokens ends the URL with it. Answers the
	 * sandbox as read for that: none for a URL made before its maker was kept, which has nobody to check, and lapses
	 * within its hour.
	 */
	async function makerMay(grant: StoredFileUrl): Promise<StoredSandbox | undefined> {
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
				(await store.fileUrls.get(await fileUrlId(token))) ?? (await store.fileUrls.get(await sha256Hex(token)));
			if (grant === undefined) throw gone();
			const read = await stillGood(grant);
			const wants = request.method === "HEAD" ? "GET" : request.method;
			if (wants !== grant.method) {
				throw new KantelError("invalid", `This file URL is for ${grant.method === "GET" ? "GET (or HEAD)" : "PUT"}`);
			}
			// One that is starting is waited for, as for any call that needs it running; a stopped one stays stopped. The URL
			// may have ended during that wait, or one for the host's link: asked again only after either.
			let asked = now();
			const askAgain = async (waited: boolean) => {
				if (!waited && now() - asked < ASKED_FOR_MS) return;
				asked = now();
				await stillGood(grant);
			};
			const sandbox = await access.requireRunningByToken(grant.sandboxId, read).catch(async (error: unknown) => {
				await askAgain(false);
				throw error;
			});
			await askAgain(sandbox !== read);
			/**
			 * Before anything is told of the file, a failure included: refuses a maker who may have lost their access while the
			 * sandbox's host was slow to answer. Not the URL's time, which is for beginning with it.
			 */
			const makerMayStill = async () => {
				if (now() - asked < ASKED_FOR_MS) return;
				asked = now();
				await makerMay(grant);
			};
			const failed = async (error: unknown): Promise<never> => {
				await makerMayStill();
				throw error;
			};
			// The URL is the permission: no page it is opened from, or goes on to, is told it.
			const headers = {
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			};
			if (grant.method === "PUT") {
				refuseInMount(sandbox, grant.path);
				if (request.body === null) throw new KantelError("invalid", "Send the file as the request's body");
				// An upload goes on for as long as it keeps moving, so its maker is asked about again before it replaces
				// anything, however soon that is. Not its URL's time, which is for beginning one.
				const body = endingOnce(request.body, async () => void (await makerMay(grant)));
				const ifAbsent = grant.ifAbsent === true;
				const { size } = await offered(backend.fileStreams, CANT_STREAM)
					.write(sandbox.id, grant.path, body, grant.mode, request.signal, ifAbsent)
					.catch(failed);
				const written = { path: grant.path, size, ...modeSaid(grant.mode), ...ifAbsentSaid(ifAbsent) };
				return new Response(JSON.stringify(written), {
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
			const streams = offered(backend.fileStreams, CANT_STREAM);
			if (request.method === "HEAD") {
				const size = await streams.size(sandbox.id, grant.path).catch(failed);
				await makerMayStill();
				return answer(null, size);
			}
			const file = await streams.read(sandbox.id, grant.path).catch(failed);
			try {
				await makerMayStill();
			} catch (error) {
				void file.body.cancel().catch(() => undefined);
				throw error;
			}
			// A large file takes a while to send, so its URL's maker is asked about again as it goes. Not its URL's time, as
			// for an upload.
			return answer(
				whileAllowed(file.body, () => makerMay(grant), now, asked),
				file.size,
			);
		},
	};
}
