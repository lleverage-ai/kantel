import { KantelError } from "@kantel/contracts";
import type { BackendFileStreams, SandboxBackend } from "../src/backend.ts";

/** `fileStreams` over `stub`'s own files, as hosts' microVMs' are streamed, but for what a test gives. */
export const streaming = (stub: SandboxBackend, given: Partial<BackendFileStreams> = {}): BackendFileStreams => ({
	available: async () => true,
	read: async (sandboxId, path) => {
		const { bytes, size } = await stub.readFile(sandboxId, path);
		return { size, body: new Response(bytes.slice()).body as ReadableStream<Uint8Array> };
	},
	size: async (sandboxId, path) => (await stub.readFile(sandboxId, path)).size,
	write: async (sandboxId, path, body, mode, _signal, ifAbsent = false) => {
		const { size } = await stub.writeFile(sandboxId, path, await new Response(body).bytes(), mode, { ifAbsent });
		return { size };
	},
	extractArchive: async () => {
		throw new KantelError("not_supported", "This sandbox's host can't extract archives");
	},
	...given,
});
