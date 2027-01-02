// Putting a file in a running sandbox: whole or not at all, and never in another's place unless told to.

import { KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { FileThereError, FileTooLargeError, type FileUpload } from "@kantel/ui";
import { absolute } from "./files.ts";
import { after, isCode, LIST_PAGE } from "./shared.ts";

/** The API takes a file up to this in one call; a larger one goes as it is, to a signed URL. */
export const WRITE_MAX_BYTES = 1024 * 1024;

/** A name's bytes, a character for each: compared, they are in the order a folder is listed in. */
const bytesOf = (name: string): string => String.fromCharCode(...new TextEncoder().encode(name));

/**
 * Whether a folder's listing has gone past where `name` would be, once it has come to `last`. Not known by one whose bytes
 * aren't text: it was listed by those, and is told with others in their place (U+FFFD), so the next page is read.
 */
const isPast = (last: string, name: string): boolean => !last.includes("\uFFFD") && bytesOf(last) >= bytesOf(name);

/**
 * The API has no write that leaves what is there, so whether something is is asked just before: another's file made since
 * is replaced, as by any write. Its folder says, and not a read of it, which goes through a link and finds nothing where
 * that leads nowhere. Read only as far as its name would be.
 */
async function nothingThere(api: KantelClient, id: string, path: string, signal: AbortSignal): Promise<void> {
	const at = path.lastIndexOf("/");
	const name = path.slice(at + 1);
	const query = { path: path.slice(0, at) || "/", limit: LIST_PAGE };
	let cursor: string | undefined;
	do {
		const page = await api.listFiles(id, { ...query, ...after(cursor) }, { signal }).catch((error: unknown) => {
			// No folder yet, which the write makes.
			if (isCode(error, "not_found")) return undefined;
			throw error;
		});
		const there = page?.items.find((entry) => entry.name === name);
		if (there?.kind === "directory") throw new Error(`There's a folder called ${name} there.`);
		if (there !== undefined) throw new FileThereError();
		const last = page?.items.at(-1)?.name;
		cursor = last !== undefined && isPast(last, name) ? undefined : page?.nextCursor;
	} while (cursor !== undefined);
}

/** Bytes as standard base64, a piece at a time: a call takes only so many arguments. */
function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
}

/**
 * Sends `file` to a signed URL, saying how much has gone: `fetch` can't. Only the URL's path, as a download's is, so it
 * goes to the gateway this page is on. The sandbox's host puts it in place once all of it has come.
 */
function sendTo(link: string, file: Blob, { onSent, signal }: Pick<FileUpload, "onSent" | "signal">): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const request = new XMLHttpRequest();
		const letGo = () => request.abort();
		const end = (settle: () => void) => {
			signal.removeEventListener("abort", letGo);
			settle();
		};
		signal.addEventListener("abort", letGo);
		request.upload.onprogress = ({ loaded }) => onSent(Math.min(loaded, file.size));
		request.onabort = () => end(() => reject(signal.reason));
		// No answer at all, as `fetch` has it.
		request.onerror = () => end(() => reject(new TypeError("The upload got no answer")));
		request.onload = () =>
			end(() => {
				const { status } = request;
				const said = bodyOf(request.responseText);
				if (status === 200 && said.size === file.size) return resolve();
				// A proxy on the way may carry less than Kantel does.
				if (status === 413) return reject(new FileTooLargeError(file.size));
				const { code = "internal", message = "Kantel couldn't upload it. Try again." } = said.error ?? {};
				reject(new KantelApiError(status, code, message));
			});
		request.open("PUT", link);
		request.setRequestHeader("content-type", "application/octet-stream");
		request.send(file);
	});
}

interface Said {
	readonly size?: number;
	readonly error?: { readonly code?: KantelApiError["code"]; readonly message?: string };
}

/** An answer's JSON; nothing of one that is a proxy's page. */
function bodyOf(text: string): Said {
	try {
		return (JSON.parse(text) ?? {}) as Said;
	} catch {
		return {};
	}
}

export async function uploadFile(
	api: KantelClient,
	id: string,
	to: string,
	file: Blob,
	{ replace, onSent, signal }: FileUpload,
): Promise<void> {
	const path = absolute(to);
	if (!replace) await nothingThere(api, id, path, signal);
	if (file.size <= WRITE_MAX_BYTES) {
		const content = toBase64(new Uint8Array(await file.arrayBuffer()));
		await api.writeFile(id, { path, content, encoding: "base64" }, { signal });
		return;
	}
	try {
		const { url } = await api.createUploadUrl(id, { path, ttlSeconds: 60 }, { signal });
		await sendTo(new URL(url).pathname, file, { onSent, signal });
	} catch (error) {
		// Its host takes no file as it is (an isolate's, an older one), or not through the gateway this reached.
		if (isCode(error, "not_supported")) throw new FileTooLargeError(file.size);
		throw error;
	}
}
