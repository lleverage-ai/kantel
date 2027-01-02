/**
 * Calls into a running sandbox's machine, other than commands (`commands/commands.ts`): its files, processes and
 * exposed ports, and access to its SSH, desktop and browser.
 */
import { computeSchema, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError, mountCovering, mountsTouching } from "@kantel/contracts";
import { encodeGrantee, type Principal } from "./auth.ts";
import type { BackendFileEntry, SandboxBackend } from "./backend.ts";
import { offered } from "./capabilities.ts";
import { filesPage } from "./file-pages.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import { withSources } from "./next-step.ts";
import { sandboxNotRunning } from "./not-running.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { base64ToBytes, bytesToBase64, fileMode, homeFor, notFound, resolvePath } from "./util.ts";

/** Why a microVM's files aren't written in parts. */
const NO_PARTS = "This deployment's sandboxes can't take files in parts";

/** Passes at most `limit` bytes on, failing the stream (`invalid`) past them. */
function atMost(limit: number): TransformStream<Uint8Array, Uint8Array> {
	let seen = 0;
	return new TransformStream({
		transform(chunk, controller) {
			seen += chunk.byteLength;
			if (seen > limit) {
				controller.error(
					new KantelError(
						"invalid",
						`A part is at most ${computeSchema.MAX_FILE_PART_BYTES} bytes, and a file written in parts at most ${computeSchema.MAX_FILE_PARTS_BYTES}`,
					),
				);
				return;
			}
			controller.enqueue(chunk);
		},
	});
}

/** Refuses a write into one of the sandbox's mounts, which are read-only. */
export function refuseInMount(sandbox: StoredSandbox, path: string): void {
	const mount = mountCovering(sandbox.mounts, path);
	if (mount !== undefined) throw new KantelError("conflict", `${path} is in the read-only mount at ${mount.path}`);
}

/** A port's URL as a sandbox's record keeps it: without its token, which only the answer to exposing it shows. */
function withoutPortToken(url: string): string {
	const parsed = new URL(url);
	if (!parsed.searchParams.has("_token")) return url;
	parsed.searchParams.delete("_token");
	return parsed.toString();
}

/** How many times an expose asks the relay again where other calls change the same port meanwhile, before it gives up. */
const EXPOSE_ATTEMPTS = 5;

const samePort = (a: computeSchema.ExposedPort | undefined, b: computeSchema.ExposedPort | undefined): boolean =>
	a?.url === b?.url && a?.public === b?.public && a?.createdAt === b?.createdAt;

/** The largest file the files routes read or write. */
export const MAX_FILE_BYTES = 1024 * 1024;

/** The refusal of a file past `MAX_FILE_BYTES`, told from others by its `reason`. */
export const fileTooLarge = (message: string) => new KantelError("invalid", message, { reason: "file_too_large" });
/**
 * How long SSH, desktop and browser access can be opened for, unless the call says: a bearer URL that leaks is good for
 * minutes, as boat.dev's are. A connection opened in time stays open; the schema caps a request at an hour.
 */
const ACCESS_TTL_MINUTES = 10;

export function decodeUtf8(bytes: Uint8Array, path: string): string {
	try {
		// `ignoreBOM` is the default, given because workers-types requires it (apps/cloudflare serves this API).
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		throw new KantelError("invalid", `${path} is not UTF-8 text; read it with encoding base64`);
	}
}

type GuestRoutes =
	| "readFile"
	| "writeFile"
	| "createFile"
	| "writeFilePart"
	| "completeFileParts"
	| "abortFileParts"
	| "deleteFile"
	| "listFiles"
	| "listSandboxProcesses"
	| "listPorts"
	| "exposePort"
	| "hidePort"
	| "openSsh"
	| "openDesktop"
	| "openBrowser";

export type GuestHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, GuestRoutes>;

export interface GuestCallsOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** Where the API's routes are served, for the calls a refusal names. */
	readonly apiBasePath: string;
	readonly records: Pick<SandboxRecords, "patchSandbox">;
	readonly access: Pick<SandboxAccess, "requireRunning" | "sandboxFor" | "sandboxStillFor" | "settledFor">;
	readonly hosts: Pick<HostRegistry, "requireHostReachable">;
	readonly once: Idempotency["once"];
}

export interface GuestCalls {
	readonly handlers: GuestHandlers;
	copyPorts(fork: StoredSandbox, ports: readonly computeSchema.ExposedPort[], grantee: string): Promise<void>;
	fileEntry(entry: BackendFileEntry): computeSchema.FileEntry;
}

export function createGuestCalls(options: GuestCallsOptions): GuestCalls {
	const { store, backend, now, apiBasePath, once } = options;
	const { patchSandbox } = options.records;
	const { requireRunning, sandboxFor, sandboxStillFor, settledFor } = options.access;
	const { requireHostReachable } = options.hosts;

	const fileEntry = (entry: BackendFileEntry): computeSchema.FileEntry => ({
		name: entry.name,
		path: entry.path,
		kind: entry.kind,
		size: entry.size,
		modifiedAt: entry.modifiedAt,
	});

	/** A file written in parts' sandbox, running, and its absolute path: a microVM's, not in a read-only mount. */
	const filePartsTarget = async (principal: Principal, sandboxId: string, rawPath: string) => {
		const { sandbox } = await sandboxFor(principal, sandboxId, "files");
		if (sandbox.type !== "microvm") {
			throw new KantelError(
				"not_supported",
				"An isolate's files aren't written in parts: write each with a file write, or upgrade it to a microVM",
			);
		}
		const running = await requireRunning(principal, sandbox);
		const path = resolvePath(rawPath, homeFor(sandbox.type));
		refuseInMount(sandbox, path);
		return { running, path };
	};

	/**
	 * Exposes a fork's source's ports (`ports`, as the source had them when it was forked) on the fork once it runs, each
	 * as it was there: the same port, public or behind a token. Each gets its own URL under the fork's subdomain, exposed
	 * as `grantee` (whoever forked it), so it ends when their access does, as a port they exposed would. A gated port's
	 * token is shown to no one, as nobody asked for it: exposing the port again gives a new one, as it always does. A port
	 * that can't be exposed is left off (the fork runs all the same).
	 *
	 * A port exposed on the fork by hand meanwhile wins, whichever lands first: each copy is made only where the port
	 * isn't exposed at all (`ifAbsent`, one step in the relay's store, shared by every replica), so it never replaces an
	 * exposure (its access, token and grantee), and its record is added only where the fork's record has none for it.
	 */
	async function copyPorts(
		fork: StoredSandbox,
		ports: readonly computeSchema.ExposedPort[],
		grantee: string,
	): Promise<void> {
		if (!fork.capabilities.ports) return;
		for (const port of ports) {
			const latest = await store.sandboxes.get(fork.id);
			if (latest?.state !== "running") return;
			if (latest.ports.some((entry) => entry.port === port.port)) continue;
			let url: string;
			try {
				({ url } = await backend.exposePort(fork.id, port.port, {
					public: port.public,
					subdomain: fork.subdomain,
					grantee,
					ifAbsent: true,
				}));
			} catch {
				// Exposed by hand meanwhile (`conflict`), or it couldn't be: left as it is.
				continue;
			}
			const exposed: computeSchema.ExposedPort = {
				port: port.port,
				url: withoutPortToken(url),
				public: port.public,
				createdAt: now(),
			};
			await patchSandbox(fork.id, (latest) =>
				// Stopped or gone meanwhile (its ports went with it), or the port exposed on it by hand already: as it is.
				latest.state !== "running" || latest.ports.some((entry) => entry.port === port.port)
					? undefined
					: { ...latest, ports: [...latest.ports, exposed] },
			);
		}
	}

	/** Refuses a desktop or browser the sandbox doesn't have, with its image's reason where it reported one. */
	function requireScreen(sandbox: StoredSandbox, screen: "desktop" | "browser"): void {
		if (sandbox.capabilities[screen]) return;
		throw new KantelError(
			"not_supported",
			sandbox.type === "microvm"
				? (sandbox.capabilities.guest?.[screen].reason ?? `No ${screen} in this image`)
				: `The ${screen} needs a microVM; this is an isolate`,
		);
	}

	/** Writes a file whole: with `ifAbsent`, only where nothing is. */
	const putFile = async (
		principal: Principal,
		sandboxId: string,
		body: computeSchema.WriteFileBody,
		ifAbsent: boolean,
	): Promise<computeSchema.FileEntry> => {
		const { sandbox } = await sandboxFor(principal, sandboxId, "files");
		await requireRunning(principal, sandbox);
		const path = resolvePath(body.path, homeFor(sandbox.type));
		refuseInMount(sandbox, path);
		const bytes = body.encoding === "base64" ? base64ToBytes(body.content) : new TextEncoder().encode(body.content);
		if (bytes.byteLength > MAX_FILE_BYTES) throw new KantelError("invalid", "A file written here is at most 1 MiB");
		let mode: number | undefined;
		if (body.mode !== undefined) {
			if (!/^0?[0-7]{3,4}$/.test(body.mode)) throw new KantelError("invalid", "mode must be octal, such as 0755");
			mode = Number.parseInt(body.mode, 8);
		}
		// Already strictly validated above; pass canonical padded base64 through so host backends skip re-encoding.
		const passthrough =
			body.encoding === "base64" && (body.content.length & 3) === 0 && !/[\t\n\f\r ]/.test(body.content)
				? { base64: body.content }
				: undefined;
		const how = ifAbsent ? { ...passthrough, ifAbsent } : passthrough;
		return fileEntry(await backend.writeFile(sandbox.id, path, bytes, mode, how));
	};

	const handlers: GuestHandlers = {
		readFile: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox);
			const path = resolvePath(query.path, homeFor(sandbox.type));
			const ranged = query.offset !== undefined || query.length !== undefined;
			const offset = query.offset ?? 0;
			// Without a range, a file over 1 MiB is refused: one more byte is enough to tell, and the host sends no more.
			const length = ranged ? Math.min(query.length ?? MAX_FILE_BYTES, MAX_FILE_BYTES) : MAX_FILE_BYTES + 1;
			const read = await backend.readFile(sandbox.id, path, { offset, length });
			if (!ranged && read.size > MAX_FILE_BYTES) {
				throw fileTooLarge(`${path} is larger than 1 MiB; read it in parts with offset and length`);
			}
			const encoding = query.encoding ?? "utf8";
			return {
				path,
				encoding,
				content: encoding === "base64" ? (read.base64 ?? bytesToBase64(read.bytes)) : decodeUtf8(read.bytes, path),
				size: read.size,
				...(ranged ? { offset: Math.min(offset, read.size) } : {}),
			};
		},

		writeFile: (principal, { params, body }) => putFile(principal, params.sandboxId, body, false),

		createFile: (principal, { params, body }) => putFile(principal, params.sandboxId, body, true),

		writeFilePart: async (principal, { params, query }, request) => {
			const { running, path } = await filePartsTarget(principal, params.sandboxId, query.path);
			if (request.body === null) throw new KantelError("invalid", "Send the part as the request's body");
			const parts = offered(backend.fileParts, NO_PARTS);
			const limit = Math.min(computeSchema.MAX_FILE_PART_BYTES, computeSchema.MAX_FILE_PARTS_BYTES - query.offset);
			const { size } = await parts.write(
				running.id,
				path,
				query.upload,
				query.offset,
				request.body.pipeThrough(atMost(limit)),
				request.signal,
			);
			return { path, upload: query.upload, offset: query.offset, size };
		},

		completeFileParts: async (principal, { params, body }) => {
			const { running, path } = await filePartsTarget(principal, params.sandboxId, body.path);
			const parts = offered(backend.fileParts, NO_PARTS);
			const mode = fileMode(body.mode);
			// This is what puts the file in place, and its body, or a start waited for, may have taken a while to come.
			await sandboxStillFor(principal, running, "files");
			return fileEntry(await parts.complete(running.id, path, body.upload, body.size, body.sha256.toLowerCase(), mode));
		},

		abortFileParts: async (principal, { params, query }) => {
			const { running, path } = await filePartsTarget(principal, params.sandboxId, query.path);
			await offered(backend.fileParts, NO_PARTS).abort(running.id, path, query.upload);
			return undefined;
		},

		deleteFile: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox);
			const path = resolvePath(query.path, homeFor(sandbox.type));
			const touching = mountsTouching(sandbox.mounts, path);
			if (touching.length > 0) {
				throw new KantelError("conflict", `${path} is in or over the read-only mount at ${touching[0]?.path}`);
			}
			await backend.deleteFile(sandbox.id, path);
			return undefined;
		},

		listFiles: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox);
			const path = resolvePath(query.path ?? homeFor(sandbox.type), homeFor(sandbox.type));
			const { entries, nextCursor } = await filesPage(query, (page) => backend.listFiles(sandbox.id, path, page));
			return { path, items: entries.map(fileEntry), nextCursor };
		},

		// Read from the sandbox's machine when asked (its guest agent samples its CPU for half a second) and kept nowhere. A
		// metrics dialog asks every few seconds while it's open, so it isn't a use of the sandbox: unlike `requireRunning`,
		// it neither waits for a start nor notes activity, which would hold off the sandbox's idle stop.
		listSandboxProcesses: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			if (sandbox.type === "isolate") {
				throw new KantelError(
					"not_supported",
					"An isolate's processes aren't listed: it shares its runtime with the account's other isolates",
				);
			}
			const busiest = offered(backend.processes, "This deployment's sandboxes can't list their processes");
			if (sandbox.state !== "running") {
				const [told = sandbox] = await withSources(store.snapshots, [sandbox]);
				throw sandboxNotRunning(told, apiBasePath);
			}
			await requireHostReachable(sandbox);
			const { processes, total } = await busiest(sandbox.id, query.limit ?? 10);
			return {
				items: processes.map(({ pid, command, cpuPercent, memoryBytes }) => ({
					pid,
					command,
					cpuPercent,
					memoryBytes,
				})),
				total,
			};
		},

		// Ports, desktop, browser and SSH.

		listPorts: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			return { items: [...sandbox.ports] };
		},

		exposePort: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			if (!sandbox.capabilities.ports) throw new KantelError("not_supported", "This sandbox can't expose ports");
			// A gated port's URL holds its token, which each expose replaces: its answer is kept sealed.
			const secret = body.public === true ? {} : { secret: true as const };
			return once(
				principal,
				"exposePort",
				{ params, body, idempotencyKey },
				async () => {
					const current = await requireRunning(principal, sandbox);
					const isPublic = body.public === true;
					const listedAs = ({ ports }: StoredSandbox) => ports.find((entry) => entry.port === body.port);
					let existing = listedAs(current);
					for (let attempt = 1; attempt <= EXPOSE_ATTEMPTS; attempt++) {
						// A public port's URL holds no secret, so exposing it again answers it as it is. A gated port's token is
						// shown once and kept only as a hash, so exposing it again gives it a new one, ending the old. The relay is
						// asked either way: an earlier call may have changed what it keeps and failed before the record was told.
						const { url, createdAt } = await backend.exposePort(current.id, body.port, {
							public: isPublic,
							subdomain: current.subdomain,
							grantee: encodeGrantee(principal),
						});
						const exposed: computeSchema.ExposedPort = {
							port: body.port,
							url,
							public: isPublic,
							createdAt: createdAt ?? existing?.createdAt ?? now(),
						};
						const listed = { ...exposed, url: withoutPortToken(url) };
						// Only over what was listed before the relay was asked. Where another call has changed that since, the relay's
						// answer may be older than that call's, so it is asked again: the two must not be left saying different things.
						const was = existing;
						let changed = false;
						await patchSandbox(current.id, (latest) => {
							existing = listedAs(latest);
							changed = !samePort(existing, was);
							if (changed || samePort(existing, listed)) return undefined;
							return { ...latest, ports: [...latest.ports.filter((entry) => entry.port !== listed.port), listed] };
						});
						if (!changed) return exposed;
					}
					throw new KantelError("conflict", `Port ${body.port} is being changed by another call. Try again.`);
				},
				secret,
			);
		},

		hidePort: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			const current = await settledFor(principal, sandbox.id);
			const port = Number(params.port);
			if (!current.ports.some((entry) => entry.port === port)) throw notFound("exposed port");
			await backend.hidePort(current.id, port);
			await patchSandbox(current.id, (latest) => ({
				...latest,
				ports: latest.ports.filter((entry) => entry.port !== port),
			}));
			return undefined;
		},

		openSsh: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			if (!sandbox.capabilities.ssh) throw new KantelError("not_supported", "SSH needs a microVM; this is an isolate");
			const current = await requireRunning(principal, sandbox);
			const ttlMinutes = body.ttlMinutes ?? ACCESS_TTL_MINUTES;
			const grant = await backend.openSsh(current.id, {
				ttlMinutes,
				grantee: encodeGrantee(principal),
				...(body.publicKey === undefined ? {} : { publicKey: body.publicKey }),
			});
			return {
				host: grant.host,
				port: grant.port,
				user: grant.user,
				command: grant.command ?? `ssh -p ${grant.port} ${grant.user}@${grant.host}`,
				...(grant.proxyUrl === undefined ? {} : { proxyUrl: grant.proxyUrl }),
				privateKey: grant.privateKey,
				hostKeyFingerprint: grant.hostKeyFingerprint,
				expiresAt: now() + ttlMinutes * 60_000,
			};
		},

		openDesktop: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			requireScreen(sandbox, "desktop");
			const current = await requireRunning(principal, sandbox);
			// Again once it's placed: a new sandbox's image reports what it has only then.
			requireScreen(current, "desktop");
			const ttlMinutes = body.ttlMinutes ?? ACCESS_TTL_MINUTES;
			const viewOnly = body.viewOnly === true;
			const access = await backend.openDesktop(current.id, { viewOnly, ttlMinutes, grantee: encodeGrantee(principal) });
			return { url: access.url, embedUrl: access.embedUrl, viewOnly, expiresAt: now() + ttlMinutes * 60_000 };
		},

		openBrowser: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			requireScreen(sandbox, "browser");
			const current = await requireRunning(principal, sandbox);
			requireScreen(current, "browser");
			const ttlMinutes = body.ttlMinutes ?? ACCESS_TTL_MINUTES;
			const viewOnly = body.viewOnly === true;
			// The browser alone where the machine runs it on its own surface, as the backend finds it there (not the image's
			// report, which another boot of it made); else the desktop it runs on.
			const access = await backend.openBrowser(current.id, { viewOnly, ttlMinutes, grantee: encodeGrantee(principal) });
			return {
				url: access.url,
				embedUrl: access.url,
				cdpUrl: access.cdpUrl,
				surface: access.surface ?? "desktop",
				viewOnly,
				expiresAt: now() + ttlMinutes * 60_000,
			};
		},
	};

	return { handlers, copyPorts, fileEntry };
}
