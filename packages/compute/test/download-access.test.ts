/** A download under way ends once whoever made its URL may no longer read the sandbox's files. */
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import type { SandboxBackend } from "../src/backend.ts";
import { DOWNLOAD_ASK_MS, DOWNLOAD_UNTOLD } from "../src/file-urls.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { setup } from "./service-fixture.ts";

/** A key's URL of a file that never ends, read a byte at a time, on a clock the test moves. */
async function fileUrl() {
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
	/** What the file's next byte waits for, and what its host does before it answers an opening or a size. */
	const source = {
		slow: undefined as Promise<void> | undefined,
		opening: async (): Promise<void> => undefined,
	};
	const backend: SandboxBackend = {
		...createStubBackend(),
		fileStreams: {
			available: async () => true,
			size: async () => {
				await source.opening();
				return 1_000;
			},
			read: async () => {
				await source.opening();
				return {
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
				};
			},
			write: async (_sandboxId, _path, body) => {
				await source.opening();
				return { size: (await new Response(body).bytes()).length };
			},
			extractArchive: async () => undefined,
		},
	};
	const { api, client, tom } = setup(backend, { store: counted, now: () => clock.at });
	const { key, secret } = await tom.createApiKey({ name: "k", scopes: ["sandboxes:write", "files"] });
	const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
	const { url } = await client(secret).createDownloadUrl(sandbox.id, { path: "big" });
	const upload = await client(secret).createUploadUrl(sandbox.id, { path: "big" });
	return {
		clock,
		asked,
		source,
		revoke: () => store.apiKeys.update(key.id, (latest) => ({ ...latest, revokedAt: clock.at })),
		letGo: () => freed,
		async ask(method: "GET" | "HEAD" | "PUT") {
			const response = await api.fetch(
				method === "PUT" ? new Request(upload.url, { method, body: "new" }) : new Request(url, { method }),
			);
			if (response === undefined) throw new Error("No answer");
			return response;
		},
	};
}

/** A download by it, under way. */
async function download() {
	const { ask, ...file } = await fileUrl();
	const { clock, asked } = file;
	const reader = (await ask("GET")).body?.getReader();
	if (reader === undefined) throw new Error("No body");
	asked.times = 0;
	return {
		...file,
		/** Takes the next byte `ms` later, and lets what it asked be answered. */
		async take(ms: number) {
			clock.at += ms;
			const { value } = await reader.read();
			await new Promise((resolve) => setTimeout(resolve, 5));
			return value?.length;
		},
	};
}

describe.each(["GET", "HEAD"] as const)("the %s of a file whose host is slow to answer", (method) => {
	it("is refused once its URL's maker has lost their access meanwhile, and lets go of the file", async () => {
		const { ask, source, clock, revoke, letGo } = await fileUrl();
		source.opening = async () => {
			clock.at += 1_000;
			await revoke();
		};
		const answer = await ask(method);
		expect(answer.status).toBe(404);
		expect(answer.headers.get("content-length")).not.toBe("1000");
		expect(letGo()).toBe(method === "GET");
	});

	it("is told nothing of what the host said then, a failure included", async () => {
		const { ask, source, clock, revoke } = await fileUrl();
		source.opening = async () => {
			clock.at += 1_000;
			await revoke();
			throw new KantelError("not_found", "No file big");
		};
		const answer = await ask(method);
		expect(answer.status).toBe(404);
		if (method === "GET") expect(await answer.text()).toContain("unknown or has expired");
	});

	it("asks no second time of an answer that came at once", async () => {
		const { ask, asked } = await fileUrl();
		asked.times = 0;
		expect((await ask(method)).status).toBe(200);
		expect(asked.times).toBe(1);
	});
});

it("an upload that fails after a while tells a maker who has lost their access nothing of why", async () => {
	const { ask, source, clock, revoke } = await fileUrl();
	source.opening = async () => {
		clock.at += 1_000;
		await revoke();
		throw new KantelError("conflict", "There is a file big");
	};
	const answer = await ask("PUT");
	expect(answer.status).toBe(404);
	expect(await answer.text()).toContain("unknown or has expired");
});

describe("a download under way", () => {
	it("ends once its URL's maker has lost their access, and lets go of the file", async () => {
		const { take, revoke, letGo } = await download();
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		// While it flows it is asked beside the bytes, which wait for no answer.
		for (let took = 0; took < DOWNLOAD_ASK_MS - 500; took += 500) expect(await take(500)).toBe(1);
		await revoke();
		expect(await take(500)).toBe(1);
		// With nobody taking more, either.
		expect(letGo()).toBe(true);
		await expect(take(0)).rejects.toThrow("unknown or has expired");
	});

	it("sends nothing that came after a long wait for the host until its URL's maker is known to be let in still", async () => {
		const { take, revoke, letGo, source, clock, asked } = await download();
		const blocked = (then: () => Promise<unknown>) => {
			source.slow = (async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				clock.at += 10 * 60_000;
				await then();
			})();
		};
		blocked(async () => undefined);
		expect(await take(0)).toBe(1);
		expect(asked.times).toBe(1);
		blocked(revoke);
		await expect(take(0)).rejects.toThrow("unknown or has expired");
		expect(letGo()).toBe(true);
	});

	it("sends nothing after its reader's own long pause until that is known, either", async () => {
		const { take, revoke, letGo } = await download();
		expect(await take(0)).toBe(1);
		await revoke();
		await expect(take(10 * 60_000)).rejects.toThrow("unknown or has expired");
		expect(letGo()).toBe(true);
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

	it.each([500, 1_000, 2_500])(
		"asks no more often than every few seconds, however many bytes are taken, each after %s ms",
		async (gap) => {
			const { take, asked } = await download();
			for (let byte = 0; byte < 50; byte++) await take(gap);
			expect(asked.times).toBe((50 * gap) / DOWNLOAD_ASK_MS);
		},
	);

	it("is cut off after a wait longer than that minute where it can't be told then, and goes on after a shorter", async () => {
		const { take, asked } = await download();
		asked.failing = true;
		expect(await take(DOWNLOAD_UNTOLD * DOWNLOAD_ASK_MS)).toBe(1);
		await expect(take(1)).rejects.toThrow("couldn't be checked");
	});

	it("goes on while that can't be told, for a minute from the last yes, and is then cut off", async () => {
		const { take, asked } = await download();
		asked.failing = true;
		for (let times = 1; times < DOWNLOAD_UNTOLD; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		asked.failing = false;
		// A yes in time, and it has its whole minute again.
		expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		asked.failing = true;
		for (let times = 0; times < DOWNLOAD_UNTOLD; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
		await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("couldn't be checked");
	});

	it("isn't held up by an answer that doesn't come, nor cut off for a pause of its reader's own", async () => {
		const { take, asked } = await download();
		// Nobody took a byte for ten minutes: nothing was asked meanwhile, so nothing went unanswered.
		expect(await take(10 * DOWNLOAD_UNTOLD * DOWNLOAD_ASK_MS)).toBe(1);
		asked.answer = new Promise(() => undefined);
		// What comes after a wait is held for the answer for a few seconds, once: they pass at once here.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const passing = setInterval(() => vi.advanceTimersByTime(1_000), 1);
		try {
			for (let times = 0; times < DOWNLOAD_UNTOLD; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
			await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("couldn't be checked");
		} finally {
			clearInterval(passing);
			vi.useRealTimers();
		}
		expect(asked.times).toBe(2);
	});

	it.each([0.2, 1, 20])(
		"isn't cut off by a pause of %s minutes that the database came back in, however near its end",
		async (minutes) => {
			const { take, asked } = await download();
			asked.failing = true;
			for (let times = 1; times < DOWNLOAD_UNTOLD; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
			asked.failing = false;
			expect(await take(minutes * 60_000)).toBe(1);
			asked.failing = true;
			for (let times = 0; times < DOWNLOAD_UNTOLD; times++) expect(await take(DOWNLOAD_ASK_MS)).toBe(1);
			await expect(take(DOWNLOAD_ASK_MS)).rejects.toThrow("couldn't be checked");
		},
	);
});
