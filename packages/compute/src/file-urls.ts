/** A sandbox's files as streams: signed URLs that read or write one, and archives extracted there. */
import type { computeSchema } from "@kantel/api";
import { DEFAULT_FILE_URL_TTL_SECONDS, KantelError, mountCovering, mountsTouching } from "@kantel/contracts";
import { encodeGrantee, type Principal } from "./auth.ts";
import { MAX_UNSTREAMED_WRITE_BYTES } from "./backend.ts";
import { FILE_URL_PATH } from "./mounts.ts";
import type { MountHandlers, MountsDeps } from "./mounts-service.ts";
import type { StoredSandbox } from "./store.ts";
import { gunzipIfGzipped, TarCheck } from "./tar.ts";
import { homeFor, randomSecret, randomSlug, resolvePath, sha256Hex } from "./util.ts";

/** The largest archive by default, in bytes of its files: 4 GiB. */
export const DEFAULT_MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;

/** A part of a file read at a time when a backend can't stream it (`readFileStream`). */
const READ_PART_BYTES = 1024 * 1024;

/** A backend's refusal of a stream it can't make, as opposed to a stream that failed. */
const unsupported = (error: unknown) => error instanceof KantelError && error.code === "not_supported";

/**
 * `body` behind a stream that reads it only when it is read, and says whether it was: a backend that refuses before
 * reading any of it leaves `body` whole for another try.
 */
function untouched(body: ReadableStream<Uint8Array>) {
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let touched = false;
	const stream = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				touched = true;
				reader ??= body.getReader();
				const next = await reader.read();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			cancel(reason) {
				touched = true;
				return (reader ?? body).cancel(reason);
			},
		},
		// Nothing read ahead: only a read pulls.
		{ highWaterMark: 0 },
	);
	return { stream, touched: () => touched };
}

/**
 * Where a file URL bound to its maker (`StoredFileUrl.grantee`) is kept: not the bare SHA-256 of its token, which a
 * gateway from before the binding looks up and would serve without checking its maker (a revoked personal token's URL
 * included). Such a gateway finds nothing there and refuses the URL.
 */
export const boundFileUrlId = (token: string): Promise<string> => sha256Hex(`bound:${token}`);

/** Collects a body for a backend that can't stream one in, up to `MAX_UNSTREAMED_WRITE_BYTES`. */
async function collect(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let length = 0;
	for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
		length += chunk.length;
		if (length > MAX_UNSTREAMED_WRITE_BYTES) {
			throw new KantelError("invalid", `This sandbox takes files of at most ${MAX_UNSTREAMED_WRITE_BYTES} bytes here`);
		}
		chunks.push(chunk);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.length;
	}
	return bytes;
}

function refuseUnderMount(sandbox: StoredSandbox, path: string): void {
	const mount = mountCovering(sandbox.mounts, path);
	if (mount !== undefined) {
		throw new KantelError("conflict", `${path} is in the read-only mount at ${mount.path}`);
	}
}

export function createFileUrls(
	deps: Pick<
		MountsDeps,
		| "store"
		| "backend"
		| "options"
		| "now"
		| "publicUrl"
		| "apiBasePath"
		| "sandboxFor"
		| "requireRunning"
		| "requireRunningByToken"
		| "granteePrincipal"
	>,
) {
	const { store, backend, options, now } = deps;
	const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;

	async function writeStream(sandboxId: string, path: string, body: ReadableStream<Uint8Array>): Promise<number> {
		if (backend.writeFileStream !== undefined) {
			const lazy = untouched(body);
			try {
				return (await backend.writeFileStream(sandboxId, path, lazy.stream)).size;
			} catch (error) {
				// Only a refusal before any of the body was read is tried again the other way; a failed write isn't.
				if (!unsupported(error) || lazy.touched()) throw error;
			}
		}
		const bytes = await collect(body);
		await backend.writeFile(sandboxId, path, bytes);
		return bytes.length;
	}

	async function readStream(
		sandboxId: string,
		path: string,
	): Promise<{ size?: number; body: ReadableStream<Uint8Array> }> {
		if (backend.readFileStream !== undefined) {
			try {
				return await backend.readFileStream(sandboxId, path);
			} catch (error) {
				if (!unsupported(error)) throw error;
			}
		}
		// A part at a time; the first part read now, so a missing file is refused before the answer starts.
		const first = await backend.readFile(sandboxId, path, { offset: 0, length: READ_PART_BYTES });
		let offset = first.bytes.length;
		return {
			size: first.size,
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					if (first.bytes.length > 0) controller.enqueue(first.bytes);
					if (offset >= first.size) controller.close();
				},
				async pull(controller) {
					const part = await backend.readFile(sandboxId, path, { offset, length: READ_PART_BYTES });
					if (part.bytes.length === 0) {
						controller.close();
						return;
					}
					controller.enqueue(part.bytes);
					offset += part.bytes.length;
					if (offset >= part.size) controller.close();
				},
			}),
		};
	}

	async function fileUrl(
		principal: Principal,
		sandboxId: string,
		body: { readonly path: string; readonly ttlSeconds?: number },
		method: "GET" | "PUT",
		request: Request,
	): Promise<computeSchema.FileUrl> {
		const { sandbox } = await deps.sandboxFor(principal, sandboxId, "files");
		const running = await deps.requireRunning(principal, sandbox);
		const path = resolvePath(body.path, homeFor(sandbox.type));
		if (path === "/") throw new KantelError("invalid", "A file URL is for a file, not /");
		if (method === "PUT") refuseUnderMount(running, path);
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
		});
		// Spent ones go as new ones are made, so the collection stays small.
		void sweepFileUrls().catch(() => undefined);
		return {
			url: `${deps.publicUrl(request)}${deps.apiBasePath}${FILE_URL_PATH}/${token}`,
			method,
			path,
			expiresAt,
		};
	}

	async function sweepFileUrls(): Promise<void> {
		// Prune a small indexed batch per mint so a burst of expired URLs never loads the collection into memory.
		await store.pruneExpiredFileUrls(now(), 100);
	}

	const handlers: Pick<MountHandlers, "createUploadUrl" | "createDownloadUrl" | "extractArchive"> = {
		createUploadUrl: (principal, { params, body }, request) =>
			fileUrl(principal, params.sandboxId, body, "PUT", request),

		createDownloadUrl: (principal, { params, body }, request) =>
			fileUrl(principal, params.sandboxId, body, "GET", request),

		extractArchive: async (principal, { params, query }, request) => {
			const { sandbox } = await deps.sandboxFor(principal, params.sandboxId, "files");
			const running = await deps.requireRunning(principal, sandbox);
			const target = resolvePath(query.path, homeFor(sandbox.type));
			const touching = mountsTouching(running.mounts, target);
			if (touching.length > 0) {
				throw new KantelError(
					"conflict",
					`${target} is in or over the read-only mount at ${touching.map((mount) => mount.path).join(", ")}`,
				);
			}
			if (request.body === null) throw new KantelError("invalid", "Send the archive as the request's body");
			if (backend.extractArchive === undefined) {
				throw new KantelError("not_supported", "This deployment's sandboxes can't extract archives");
			}
			// The tar goes to a file in the sandbox as it is checked; it is extracted only once all of it has passed.
			const check = new TarCheck({ maxBytes: maxArchiveBytes });
			const checked = (await gunzipIfGzipped(request.body)).pipeThrough(
				new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						check.push(chunk);
						controller.enqueue(chunk);
					},
				}),
			);
			const staged = `/tmp/.kantel-archive-${randomSlug(12)}.tar`;
			const cleanUp = () => backend.deleteFile(running.id, staged).catch(() => undefined);
			let summary: ReturnType<TarCheck["end"]>;
			try {
				await writeStream(running.id, staged, checked);
				summary = check.end();
			} catch (error) {
				await cleanUp();
				throw error;
			}
			// Not with the sandbox's tar: a command runs its shell's startup files and environment, which a caller with
			// `files` alone could have written. The backend extracts it with its own code.
			try {
				await backend.extractArchive(running.id, staged, target);
			} catch (error) {
				await cleanUp();
				if (error instanceof KantelError && error.code !== "invalid") throw error;
				const detail = (error instanceof Error ? error.message : String(error)).trim().slice(0, 1000);
				throw new KantelError(
					"invalid",
					`The archive couldn't be extracted into ${target}${detail === "" ? "" : `: ${detail}`}`,
				);
			}
			return { path: target, ...summary };
		},
	};

	return {
		handlers,

		async serveFileUrl(token: string, request: Request): Promise<Response> {
			// One bound to its maker first; else one made before they were, which lapses within its hour.
			const grant =
				(await store.fileUrls.get(await boundFileUrlId(token))) ?? (await store.fileUrls.get(await sha256Hex(token)));
			if (grant === undefined || grant.expiresAt <= now()) {
				throw new KantelError("not_found", "This file URL is unknown or has expired");
			}
			const wants = request.method === "HEAD" ? "GET" : request.method;
			if (wants !== grant.method) {
				throw new KantelError("invalid", `This file URL is for ${grant.method === "GET" ? "GET (or HEAD)" : "PUT"}`);
			}
			// Whoever made it must still be able to read and write the sandbox's files: a revoked key or personal token, an
			// ended sign-in, a member who left, or an organisation that blocked personal tokens ends the URL with it. One
			// made before this was kept has no maker to check, and lapses within its hour.
			if (grant.grantee !== undefined) {
				const maker = await deps.granteePrincipal(grant.grantee);
				const allowed =
					maker !== undefined &&
					(await deps.sandboxFor(maker, grant.sandboxId, "files").then(
						() => true,
						(error: unknown) => {
							if (error instanceof KantelError) return false;
							throw error;
						},
					));
				if (!allowed) throw new KantelError("not_found", "This file URL is unknown or has expired");
			}
			// One that is starting is waited for, as for any call that needs it running; a stopped one stays stopped.
			const sandbox = await deps.requireRunningByToken(grant.sandboxId);
			// The URL is the permission: no page it is opened from, or goes on to, is told it.
			const headers = {
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
			};
			if (grant.method === "PUT") {
				refuseUnderMount(sandbox, grant.path);
				if (request.body === null) throw new KantelError("invalid", "Send the file as the request's body");
				const size = await writeStream(sandbox.id, grant.path, request.body);
				return new Response(JSON.stringify({ path: grant.path, size }), {
					status: 200,
					headers: { ...headers, "content-type": "application/json; charset=utf-8" },
				});
			}
			const file = await readStream(sandbox.id, grant.path);
			const name = grant.path.slice(grant.path.lastIndexOf("/") + 1);
			const out: Record<string, string> = {
				...headers,
				"content-type": "application/octet-stream",
				"content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
				...(file.size === undefined ? {} : { "content-length": String(file.size) }),
			};
			if (request.method === "HEAD") {
				await file.body.cancel().catch(() => undefined);
				return new Response(null, { status: 200, headers: out });
			}
			return new Response(file.body, { status: 200, headers: out });
		},
	};
}
