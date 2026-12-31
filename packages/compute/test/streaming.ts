import type { SandboxBackend } from "../src/backend.ts";

/** What makes `stub` a backend that streams files, as hosts' microVMs' are; the stub itself streams none. */
export const streaming = (
	stub: SandboxBackend,
): Pick<SandboxBackend, "streamsFiles" | "readFileStream" | "fileStreamSize" | "writeFileStream"> => ({
	streamsFiles: async () => true,
	readFileStream: async (sandboxId, path) => {
		const { bytes, size } = await stub.readFile(sandboxId, path);
		return { size, body: new Response(bytes.slice()).body as ReadableStream<Uint8Array> };
	},
	fileStreamSize: async (sandboxId, path) => (await stub.readFile(sandboxId, path)).size,
	writeFileStream: async (sandboxId, path, body, mode) => {
		const { size } = await stub.writeFile(sandboxId, path, await new Response(body).bytes(), mode);
		return { size };
	},
});
