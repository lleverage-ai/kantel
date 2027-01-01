// Base64 passthrough on file reads/writes, command output reads and follow: skips decode/re-encode when nothing looks
// at the bytes while preserving every size limit and validation check.
import { describe, expect, it } from "vitest";
import type { CommandOutputPart, FileRead, SandboxBackend } from "../src/backend.ts";
import { createComputeApi } from "../src/http.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { bytesToBase64 } from "../src/util.ts";
import { keptCommands } from "./whole.ts";

describe("base64 passthrough on hot paths", () => {
	const auth = async () => ({ userId: "usr_1", name: "Tom", superAdmin: true });

	async function setup(overrides: Partial<SandboxBackend>) {
		const stub = createStubBackend();
		const backend: SandboxBackend = { ...stub, ...overrides };
		const api = createComputeApi({ backend, authenticatePerson: auth });
		const call = async (method: string, path: string, body?: unknown) => {
			const response = await api.fetch(
				new Request(`https://kantel.test${path}`, {
					method,
					headers: {
						authorization: "Bearer test",
						...(body === undefined ? {} : { "content-type": "application/json" }),
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				}),
			);
			const text = await response!.text();
			return { status: response!.status, body: JSON.parse(text) as Record<string, unknown> };
		};
		const created = await call("POST", "/v1/sandboxes", { type: "microvm", wait: true });
		expect(created.status).toBe(201);
		return { api, call, sandboxId: String(created.body.id) };
	}

	it("passes backend base64 straight through on readFile encoding=base64 without touching .bytes, keeping the 1 MiB limit", async () => {
		let bytesAccessed = 0;
		const payload = bytesToBase64(new TextEncoder().encode("hello world"));
		let reportedSize = 11;
		const { api, call, sandboxId } = await setup({
			async readFile(): Promise<FileRead> {
				return {
					get bytes() {
						bytesAccessed++;
						return new TextEncoder().encode("hello world");
					},
					base64: payload,
					size: reportedSize,
				};
			},
		});
		try {
			const b64 = await call("GET", `/v1/sandboxes/${sandboxId}/files?path=/home/user/a.txt&encoding=base64`);
			expect(b64.status).toBe(200);
			expect(b64.body.content).toBe(payload);
			expect(bytesAccessed).toBe(0);

			// UTF-8 still decodes through .bytes.
			const utf8 = await call("GET", `/v1/sandboxes/${sandboxId}/files?path=/home/user/a.txt&encoding=utf8`);
			expect(utf8.status).toBe(200);
			expect(utf8.body.content).toBe("hello world");
			expect(bytesAccessed).toBe(1);

			// Unranged reads over 1 MiB are still refused without decoding.
			reportedSize = 1024 * 1024 + 1;
			const tooBig = await call("GET", `/v1/sandboxes/${sandboxId}/files?path=/home/user/a.txt&encoding=base64`);
			expect(tooBig.status).toBe(400);
			expect(bytesAccessed).toBe(1);
		} finally {
			await api.close();
		}
	});

	it("passes validated canonical base64 through on writeFile, refuses bad base64 and > 1 MiB, and normalises unpadded input", async () => {
		const seen: { bytes: Uint8Array; base64?: string }[] = [];
		const { api, call, sandboxId } = await setup({
			async writeFile(_id, path, content, _mode, options) {
				seen.push({ bytes: content, ...(options?.base64 === undefined ? {} : { base64: options.base64 }) });
				return { name: "a.txt", path, kind: "file", size: content.byteLength };
			},
		});
		try {
			// Canonical base64 is passed through.
			const ok = await call("PUT", `/v1/sandboxes/${sandboxId}/files`, {
				path: "/home/user/a.txt",
				encoding: "base64",
				content: "aGVsbG8=",
			});
			expect(ok.status).toBe(200);
			expect(seen.at(-1)?.base64).toBe("aGVsbG8=");

			// Unpadded / whitespace base64 is accepted and decoded, but not passed through raw.
			const unpadded = await call("PUT", `/v1/sandboxes/${sandboxId}/files`, {
				path: "/home/user/b.txt",
				encoding: "base64",
				content: "YQ",
			});
			expect(unpadded.status).toBe(200);
			expect(seen.at(-1)?.base64).toBeUndefined();
			expect(seen.at(-1)?.bytes).toEqual(new Uint8Array([97]));

			// Invalid base64 is refused before calling the backend.
			const bad = await call("PUT", `/v1/sandboxes/${sandboxId}/files`, {
				path: "/home/user/c.txt",
				encoding: "base64",
				content: "not-valid-base64!",
			});
			expect(bad.status).toBe(400);

			// Over 1 MiB is still refused.
			const huge = await call("PUT", `/v1/sandboxes/${sandboxId}/files`, {
				path: "/home/user/d.txt",
				encoding: "base64",
				content: bytesToBase64(new Uint8Array(1024 * 1024 + 1)),
			});
			expect(huge.status).toBe(400);
		} finally {
			await api.close();
		}
	});

	it("passes backend base64 straight through on readCommandOutput and followCommand without touching .bytes", async () => {
		let bytesAccessed = 0;
		const payload = bytesToBase64(new TextEncoder().encode("out\n"));
		const { api, call, sandboxId } = await setup({
			keptCommands: keptCommands({
				async output(_id, _cmd, _stream, range): Promise<CommandOutputPart> {
					const empty = range.offset >= 4;
					return {
						get bytes() {
							bytesAccessed++;
							return empty ? new Uint8Array(0) : new TextEncoder().encode("out\n");
						},
						base64: empty ? "" : payload,
						offset: range.offset,
						size: 4,
						ended: true,
						truncated: false,
						limit: 1024 * 1024,
					};
				},
			}),
		});
		try {
			const ran = await call("POST", `/v1/sandboxes/${sandboxId}/commands`, { command: "echo out" });
			expect(ran.status).toBe(200);
			const commandId = String(ran.body.id);

			const out = await call("GET", `/v1/sandboxes/${sandboxId}/commands/${commandId}/output?encoding=base64`);
			expect(out.status).toBe(200);
			expect(out.body.content).toBe(payload);
			expect(bytesAccessed).toBe(0);

			// UTF-8 still decodes via .bytes.
			const utf8 = await call("GET", `/v1/sandboxes/${sandboxId}/commands/${commandId}/output?encoding=utf8`);
			expect(utf8.status).toBe(200);
			expect(utf8.body.content).toBe("out\n");
			expect(bytesAccessed).toBe(1);

			// followCommand on a running command with truncated output reads its output by range and passes base64 through without decoding.
			let releaseExec!: () => void;
			const execGate = new Promise<void>((resolve) => {
				releaseExec = resolve;
			});
			const {
				api: followApi,
				call: followCall,
				sandboxId: followSbx,
			} = await setup({
				async exec() {
					await execGate;
					return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
				},
				keptCommands: keptCommands({
					async result() {
						return { running: true, stdout: "x".repeat(40), stderr: "", truncated: true };
					},
					async output(_id, _cmd, stream, range): Promise<CommandOutputPart> {
						const empty = stream === "stderr" || range.offset >= 4;
						return {
							get bytes() {
								bytesAccessed++;
								return empty ? new Uint8Array(0) : new TextEncoder().encode("out\n");
							},
							base64: empty ? "" : payload,
							offset: range.offset,
							size: stream === "stdout" ? 4 : 0,
							ended: false,
							truncated: false,
							limit: 1024 * 1024,
						};
					},
				}),
			});
			try {
				const started = await followCall("POST", `/v1/sandboxes/${followSbx}/commands`, {
					command: "long",
					detached: true,
				});
				expect(started.status).toBe(200);
				expect(started.body.state).toBe("running");
				const runningId = String(started.body.id);
				bytesAccessed = 0;
				const followed = await followCall(
					"GET",
					`/v1/sandboxes/${followSbx}/commands/${runningId}/follow?stdoutOffset=0&stderrOffset=0&waitMs=0`,
				);
				expect(followed.status).toBe(200);
				expect((followed.body.stdout as { content?: string })?.content).toBe(payload);
				expect(followed.body.stderr).toMatchObject({ content: "", size: 0 });
				expect(bytesAccessed).toBe(0);
			} finally {
				releaseExec();
				await followApi.close();
			}
		} finally {
			await api.close();
		}
	});
});
