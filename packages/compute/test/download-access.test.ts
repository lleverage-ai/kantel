/** A download under way ends once whoever made its URL may no longer read the sandbox's files. */
import { describe, expect, it } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { DOWNLOAD_ASK_MS, DOWNLOAD_UNTOLD_MS } from "../src/file-urls.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

/** A download by a key's URL of a file that never ends, a byte at a time, on a clock the test moves. */
async function download() {
	const clock = { at: Date.now() };
	const store = createMemoryStore();
	const asked = { times: 0, failing: false, answer: undefined as Promise<void> | undefined };
	const counted = {
		...store,
		async loadApiKey(...args: Parameters<typeof store.loadApiKey>) {
			asked.times++;
			await asked.answer;
			if (asked.failing) throw new Error("The database is away");
			return store.loadApiKey(...args);
		},
	};
	let sent = 0;
	let freed = false;
	/** What the file's next byte waits for. */
	const source = { slow: undefined as Promise<void> | undefined };
	const backend: SandboxBackend = {
		...createStubBackend(),
		fileStreams: {
			available: async () => true,
			size: async () => 1_000,
			read: async () => ({
				size: 1_000,
				body: new ReadableStream<Uint8Array>(
					{
						async pull(controller) {
							await source.slow;
							if (!freed) controller.enqueue(new Uint8Array([sent++ % 256]));
						},
						cancel: () => {
							freed = true;
						},
					},
					{ highWaterMark: 0 },
				),
			}),
			write: async () => ({ size: 0 }),
			extractArchive: async () => undefined,
		},
	};
	const { api, client, tom } = setup(backend, { store: counted, now: () => clock.at });
	const { key, secret } = await tom.createApiKey({ name: "k", scopes: ["sandboxes:write", "files"] });
	const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
	const { url } = await client(secret).createDownloadUrl(sandbox.id, { path: "big" });
	const response = await api.fetch(new Request(url));
	const reader = response?.body?.getReader();
	if (reader === undefined) throw new Error("No body");
	asked.times = 0;
	return {
		asked,
		source,
		revoke: () => store.apiKeys.update(key.id, (latest) => ({ ...latest, revokedAt: clock.at })),
		letGo: () => freed,
		/** Takes the next byte `ms` later, and lets what it asked be answered. */
		async take(ms: number) {
			clock.at += ms;
			const { value } = await reader.read();
			await new Promise((resolve) => setTimeout(resolve, 5));
			return value?.length;
		},
	};
}

describe("a download under way", () => {
	it("ends once its URL's maker has lost their access, and lets go of the file", async () => {
		const { take, revoke, letGo } = await download();
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		await revoke();
		// Asked beside this one, which waits for no answer.
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		// With nobody taking more, either.
		expect(letGo()).toBe(true);
		await expect(take(0)).rejects.toThrow("unknown or has expired");
	});

	it("ends at a refusal that comes while the file is being read, with nothing of it sent after", async () => {
		const { take, revoke, letGo, source } = await download();
		expect(await take(0)).toBe(1);
		await revoke();
		let arrive = () => {};
		source.slow = new Promise((resolve) => {
			arrive = resolve;
		});
		await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("unknown or has expired");
		expect(letGo()).toBe(true);
		arrive();
		await expect(take(0)).rejects.toThrow("unknown or has expired");
	});

	it("asks no more often than every few seconds, however many bytes are taken", async () => {
		const { take, asked } = await download();
		for (let byte = 0; byte < 50; byte++) await take(DOWNLOAD_ASK_MS / 10);
		expect(asked.times).toBe(5);
	});

	it("goes on while that can't be told, for a minute from the last yes, and is then cut off", async () => {
		const { take, asked } = await download();
		const nearly = DOWNLOAD_UNTOLD_MS / DOWNLOAD_ASK_MS;
		asked.failing = true;
		for (let times = 1; times < nearly; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		asked.failing = false;
		// A yes in time, and it has its whole minute again.
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		asked.failing = true;
		for (let times = 0; times < nearly; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("couldn't be checked");
	});

	it("isn't held up by an answer that doesn't come, nor cut off for a pause of its reader's own", async () => {
		const { take, asked } = await download();
		// Nobody took a byte for ten minutes: nothing was asked meanwhile, so nothing went unanswered.
		expect(await take(10 * DOWNLOAD_UNTOLD_MS)).toBe(1);
		asked.answer = new Promise(() => undefined);
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		const times = DOWNLOAD_UNTOLD_MS / DOWNLOAD_ASK_MS;
		for (let more = 2; more < times; more++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("couldn't be checked");
	});

	it("takes up its minute where it was after a pause of its reader's, the database back meanwhile", async () => {
		const { take, asked } = await download();
		asked.failing = true;
		for (let times = 0; times < 5; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		asked.failing = false;
		expect(await take(DOWNLOAD_UNTOLD_MS)).toBe(1);
		asked.failing = true;
		const nearly = DOWNLOAD_UNTOLD_MS / DOWNLOAD_ASK_MS;
		for (let times = 0; times < nearly; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("couldn't be checked");
	});
});
