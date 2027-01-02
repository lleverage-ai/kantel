// Putting a file in a running sandbox: whole or not at all, and never in another's place unless told to.

import { KantelApiError, type KantelClient } from "@kantel/api/sdk";
import { FileThereError, FileTooLargeError, type FileUpload } from "@kantel/ui";
import { absolute } from "./files.ts";
import { isCode } from "./shared.ts";

/** The API takes a file up to this in one call; a larger one goes as it is, to a signed URL. */
export const WRITE_MAX_BYTES = 1024 * 1024;

/**
 * The API has no write that leaves what is there, so whether something is is asked just before. Another's file made since
 * is replaced, as by any write. A folder there, or a path that can't be read, is the API's refusal.
 */
async function nothingThere(api: KantelClient, id: string, path: string, signal: AbortSignal): Promise<void> {
	try {
		await api.readFile(id, { path, encoding: "base64", offset: 0, length: 1 }, { signal });
	} catch (error) {
		if (isCode(error, "not_found")) return;
		throw error;
	}
	throw new FileThereError();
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
	const url = await api.createUploadUrl(id, { path, ttlSeconds: 60 }, { signal }).catch((error: unknown) => {
		// Its host takes no file as it is: an isolate's, or an older one.
		if (isCode(error, "not_supported")) throw new FileTooLargeError(file.size);
		throw error;
	});
	await sendTo(new URL(url.url).pathname, file, { onSent, signal });
}
