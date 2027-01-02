/** Archives extracted into a sandbox (mounts). */
import { KantelError, mountsTouching } from "@kantel/contracts";
import { offered } from "./capabilities.ts";
import type { MountHandlers, MountsDeps } from "./mounts/mounts-service.ts";
import { gunzipIfGzipped, TarCheck } from "./tar.ts";
import { homeFor, randomSlug, resolvePath } from "./util.ts";

/** The largest archive by default, in bytes of its files: 4 GiB. */
const DEFAULT_MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;

export function createArchives(
	deps: Pick<MountsDeps, "backend" | "options" | "sandboxFor" | "sandboxStillFor" | "requireRunning">,
): Pick<MountHandlers, "extractArchive"> {
	const { backend, options } = deps;
	const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
	return {
		extractArchive: async (principal, { params, query }, request) => {
			const { sandbox } = await deps.sandboxFor(principal, params.sandboxId, "files");
			const running = await deps.requireRunning(principal, sandbox, "files");
			const target = resolvePath(query.path, homeFor(sandbox.type));
			const touching = mountsTouching(running.mounts, target);
			if (touching.length > 0) {
				throw new KantelError(
					"conflict",
					`${target} is in or over the read-only mount at ${touching.map((mount) => mount.path).join(", ")}`,
				);
			}
			if (request.body === null) throw new KantelError("invalid", "Send the archive as the request's body");
			const streams = offered(backend.fileStreams, "This deployment's sandboxes can't extract archives");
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
				await streams.write(running.id, staged, checked, undefined, request.signal);
				summary = check.end();
				// However long it took to arrive, nothing of it is in place yet: whoever sent it may have lost their access since.
				await deps.sandboxStillFor(principal, running, "files");
			} catch (error) {
				await cleanUp();
				throw error;
			}
			// Not with the sandbox's tar: a command runs its shell's startup files and environment, which a caller with
			// `files` alone could have written. The backend extracts it with its own code.
			try {
				await streams.extractArchive(running.id, staged, target);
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
}
