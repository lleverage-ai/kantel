// Signed file URLs on the deployed Worker, in workerd: every byte passes through the stack object, which holds no more of
// a file than its window however slow either side is, and lets go of one whose client has gone.
import { createHash } from "node:crypto";
import { type IncomingMessage, request } from "node:http";
import { FILE_STREAM_WINDOW_BYTES } from "@kantel/hosts/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_BYTES, FILE_HELD } from "../src/file-streams.ts";
import { DialledHost, ORIGIN, startWorker } from "./worker.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const MiB = 1024 * 1024;
/** More streams than there is room for. */
const FILE_STREAMS = FILE_BYTES / FILE_HELD.stream;
/** What may wait outside the object besides: the runtime's pipes and both sockets' buffers. */
const BUFFERS = 12 * MiB;
const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const contents = (size: number) => new Uint8Array(size).map((_, at) => (at * 31 + (at >> 12)) % 251);

/** Resolves what `read` settles at: the same twice, half a second apart, and more than nothing. */
async function settled(read: () => number): Promise<number> {
	for (let last = 0; ; ) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		const now = read();
		if (now > 0 && now === last) return now;
		last = now;
	}
}

async function setup(objects: string) {
	const worker = await startWorker(objects);
	closers.push(() => worker.close());
	const { hostId, credential } = await worker.join();
	const host = new DialledHost(worker, hostId, credential);
	closers.push(() => host.stop());
	host.dial();
	await eventually(async () => {
		expect((await worker.api("GET", `/v1/hosts/${hostId}`)).body.state).toBe("online");
	});
	const made = await worker.api<{ id: string }>("POST", "/v1/sandboxes", { type: "microvm", wait: true });
	expect(made.status).toBe(201);
	const mint = async (way: "upload" | "download", path: string, secret?: string) => {
		const answer = await worker.miniflare.dispatchFetch(`${ORIGIN}/v1/sandboxes/${made.body.id}/files/${way}-url`, {
			method: "POST",
			headers: {
				...(secret === undefined ? worker.headers() : { authorization: `Bearer ${secret}` }),
				"content-type": "application/json",
			},
			body: JSON.stringify({ path }),
		});
		const body = (await answer.json()) as { url: string };
		expect(answer.status).toBe(200);
		expect(body.url).toMatch(new RegExp(`^${ORIGIN}/v1/file-urls/kfu_[A-Za-z0-9]{40}$`));
		return new URL(body.url).pathname;
	};
	/** A plain HTTP request of the Worker, with nothing read of its answer yet and no credential. */
	const send = (method: string, path: string, body?: (to: ReturnType<typeof request>) => void) =>
		new Promise<IncomingMessage>((resolve, reject) => {
			const to = { host: worker.url.hostname, port: worker.url.port, method, path, agent: false };
			const asked = request({ ...to, headers: { host: new URL(ORIGIN).host } }, resolve).on("error", reject);
			if (body === undefined) asked.end();
			else body(asked);
		});
	/** Parts of 16 MiB of a file, sent at once: what each is answered. */
	const parts = (count: number) =>
		Promise.all(
			Array.from({ length: count }, async (_, n) => {
				const query = new URLSearchParams({ path: "big", upload: "upload-0001", offset: String(n * 16 * MiB) });
				const answer = await worker.miniflare.dispatchFetch(
					`${ORIGIN}/v1/sandboxes/${made.body.id}/files/parts?${query}`,
					{ method: "PUT", headers: worker.headers(), body: new Uint8Array(16 * MiB) },
				);
				await answer.text();
				return answer.status;
			}),
		);
	/** A key of its own, and its end. */
	const makeKey = async () => {
		const asked = { name: "uploads", scopes: ["sandboxes:read", "files"] };
		const { status, body } = await worker.api<{ key: { id: string }; secret: string }>("POST", "/v1/api-keys", asked);
		expect(status).toBe(201);
		const revoke = async () => {
			expect((await worker.api("DELETE", `/v1/api-keys/${body.key.id}`)).status).toBe(200);
		};
		return { secret: body.secret, revoke };
	};
	return { host, mint, send, parts, makeKey };
}

const readAll = async (answer: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of answer) chunks.push(chunk as Buffer);
	return new Uint8Array(Buffer.concat(chunks));
};

// The stack object holding the host's link itself, and an object of the host's own holding it.
describe.each([
	["the stack's", ""],
	["an object's of its own", "on"],
])("a file by signed URL over a link that is %s", { timeout: 60_000 }, (_whose, objects) => {
	it("comes no faster than its client reads, whole, and as nothing a browser would run", async () => {
		const { host, mint, send } = await setup(objects);
		const file = contents(48 * MiB);
		host.files.set("/home/user/page.html", file);
		const path = await mint("download", "page.html");
		const answer = await send("GET", path);
		expect(answer.statusCode).toBe(200);
		expect(answer.headers).toMatchObject({
			"content-type": "application/octet-stream",
			"content-disposition": "attachment; filename*=UTF-8''page.html",
			"content-length": String(file.byteLength),
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
		});
		// Nothing is read: the host is held at its window past what the runtime's own buffers took.
		const sent = await settled(() => host.streams[0]?.moved ?? 0);
		expect(sent).toBeLessThanOrEqual(FILE_STREAM_WINDOW_BYTES + BUFFERS);
		expect(digest(await readAll(answer))).toBe(digest(file));

		const head = await send("HEAD", path);
		expect([head.statusCode, head.headers["content-length"]]).toEqual([200, String(file.byteLength)]);
		expect(host.streams).toHaveLength(1);
	});

	it("is let go once its client has gone, and its place with it", async () => {
		const { host, mint, send } = await setup(objects);
		host.files.set("/home/user/big", contents(24 * MiB));
		const path = await mint("download", "big");
		// More than there are places for, one after another.
		for (let round = 0; round <= FILE_STREAMS; round += 1) {
			const answer = await send("GET", path);
			expect(answer.statusCode).toBe(200);
			answer.destroy();
			await eventually(() => expect(host.streams[round]?.ended).toBe(true));
			expect(host.streams[round]?.moved).toBeLessThan(24 * MiB);
		}
		// At once, they are refused before there are that many, for the client to fetch the file another way.
		const statuses: (number | undefined)[] = [];
		for (let n = 0; n < FILE_STREAMS; n += 1) statuses.push((await send("GET", path)).statusCode);
		expect(new Set(statuses)).toEqual(new Set([200, 429]));
		// And said so of a HEAD, asked before a browser is sent to the file.
		expect((await send("HEAD", path)).statusCode).toBe(429);
	});

	it("goes up in parts held to the same room, however many are sent, each in its turn", async () => {
		const { host, parts } = await setup(objects);
		let take = () => {};
		host.holdParts = new Promise((resolve) => {
			take = resolve;
		});
		const sending = parts(8);
		expect(await settled(() => host.partBytes)).toBeLessThanOrEqual((FILE_BYTES * 3) / 4);
		take();
		expect(await sending).toEqual(Array(8).fill(200));
		expect(host.partBytes).toBe(8 * 16 * MiB);
	});

	it("goes up no faster than its sandbox takes it, whole", async () => {
		const { host, mint, send } = await setup(objects);
		const file = contents(48 * MiB);
		host.takes = false;
		let given = 0;
		const answer = send("PUT", await mint("upload", "up"), async (to) => {
			for (; given < file.byteLength; given += 64 * 1024) {
				if (!to.write(file.subarray(given, given + 64 * 1024)))
					await new Promise((resolve) => to.once("drain", resolve));
			}
			to.end();
		});
		// The sandbox takes nothing: its host is sent the window, and the client is held back.
		expect(await settled(() => given)).toBeLessThanOrEqual(FILE_STREAM_WINDOW_BYTES + BUFFERS);
		expect(host.streams[0]?.moved).toBeLessThanOrEqual(FILE_STREAM_WINDOW_BYTES + MiB);
		host.take();
		const said = JSON.parse(new TextDecoder().decode(await readAll(await answer)));
		expect(said).toEqual({ path: "/home/user/up", size: file.byteLength });
		expect(digest(host.files.get("/home/user/up") ?? new Uint8Array())).toBe(digest(file));
	});

	it("replaces nothing once its maker's key is revoked as it goes up", async () => {
		const { host, mint, send, makeKey } = await setup(objects);
		const kept = contents(MiB);
		host.files.set("/home/user/up", kept);
		const key = await makeKey();
		const answer = send("PUT", await mint("upload", "up", key.secret), async (to) => {
			to.write(contents(MiB).fill(1));
			await eventually(() => expect(host.streams[0]?.moved).toBeGreaterThan(0));
			await key.revoke();
			// Past how long what was asked as it began holds.
			await new Promise((resolve) => setTimeout(resolve, 1_100));
			to.end(contents(MiB).fill(2));
		});
		expect((await answer).statusCode).toBe(404);
		await eventually(() => expect(host.streams[0]?.ended).toBe(true));
		expect(digest(host.files.get("/home/user/up") ?? new Uint8Array())).toBe(digest(kept));
	});
});
