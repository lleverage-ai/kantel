/** A file's permissions, read the same way however it is written. */
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

/** A gateway whose backend notes the permissions each write reaches it with. */
function noting() {
	const given: (number | undefined)[] = [];
	const stub = createStubBackend();
	const backend: SandboxBackend = {
		...stub,
		writeFile: async (sandboxId, path, content, mode, options) => {
			given.push(mode);
			return stub.writeFile(sandboxId, path, content, mode, options);
		},
		fileParts: {
			write: async () => ({ size: 0 }),
			complete: async (_sandboxId, path, _upload, size, _sha256, mode) => {
				given.push(mode);
				return { name: "f", path, kind: "file", size, modifiedAt: 1 };
			},
			abort: async () => undefined,
		},
		fileStreams: {
			available: async () => true,
			size: async () => 0,
			read: async () => ({ body: new ReadableStream(), size: 0 }),
			write: async (_sandboxId, _path, _body, mode) => {
				given.push(mode);
				return { size: 0 };
			},
			extractArchive: async () => undefined,
		},
	};
	return { ...setup(backend), given };
}

describe.each(["microvm", "isolate"] as const)("a file's permissions in a %s", (type) => {
	/** Each way of writing a file there: an isolate's aren't written in parts. */
	async function writes() {
		const { tom, api, given } = noting();
		const { id } = await tom.createSandbox({ type, wait: true });
		const parts = { path: "f", upload: "upload-one", size: 0, sha256: "ab".repeat(32) };
		const ways: Record<string, (mode: string) => Promise<unknown>> = {
			writeFile: (mode) => tom.writeFile(id, { path: "f", content: "", mode }),
			createFile: (mode) => tom.createFile(id, { path: `new-${mode}`, content: "", mode }),
			createUploadUrl: async (mode) => {
				const { url } = await tom.createUploadUrl(id, { path: "f", mode });
				return api.fetch(new Request(url, { method: "PUT", body: "x" }));
			},
			...(type === "microvm" ? { completeFileParts: (mode) => tom.completeFileParts(id, { ...parts, mode }) } : {}),
		};
		return { ways: Object.values(ways), given };
	}

	it.each(["0000", "000", "1000", "0758", "rwx", ""])("refuses %o, however it is written", async (mode) => {
		const { ways, given } = await writes();
		for (const write of ways) expect((await failure(write(mode))).code).toBe("invalid");
		expect(given).toEqual([]);
	});

	it.each([
		["0755", 0o755],
		["640", 0o640],
		// A file write always took one of these, whose first digit no microVM gave the file.
		["4755", 0o755],
		["01755", 0o755],
	])("gives %s as its permissions alone, however it is written", async (mode, permissions) => {
		const { ways, given } = await writes();
		for (const write of ways) await write(mode);
		expect(given).toEqual(ways.map(() => permissions));
	});
});
