// Hosts' links in objects of their own (HOST-OBJECTS.md), in workerd: the Worker as it is deployed, both kinds of object
// reset under it, and hosts and clients over real WebSockets. packages/hosts/test/held-hosts.test.ts has the two halves'
// own rules.
import { type IncomingMessage, request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DialledHost, ORIGIN, startWorker, type TestWorker } from "./worker.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const eventually = (check: () => void | Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

async function online(worker: TestWorker, hostId: string) {
	await eventually(async () => {
		const { body } = await worker.api("GET", `/v1/hosts/${hostId}`);
		expect(body.state).toBe("online");
	});
}

async function setup(objects = "on") {
	const worker = await startWorker(objects);
	closers.push(() => worker.close());
	const { hostId, credential } = await worker.join();
	const host = new DialledHost(worker, hostId, credential);
	closers.push(() => host.stop());
	host.dial();
	await online(worker, hostId);
	const made = await worker.api<{ id: string }>("POST", "/v1/sandboxes", { type: "microvm", wait: true });
	expect(made.status).toBe(201);
	const id = made.body.id;
	const run = (command: string) => worker.api("POST", `/v1/sandboxes/${id}/commands`, { command });
	return { worker, host, hostId, id, run };
}

/** A client's WebSocket to `url` through the Worker, by its public name. */
async function client(worker: TestWorker, url: string, headers: Record<string, string> = {}) {
	const response = await worker.miniflare.dispatchFetch(url.replace(/^ws/, "http"), {
		// Miniflare names itself as the Host otherwise.
		headers: { upgrade: "websocket", host: new URL(url).host, ...headers },
	});
	const socket = response.webSocket;
	if (socket === null || socket === undefined) throw new Error(`No WebSocket: ${response.status}`);
	const got: string[] = [];
	const closed: number[] = [];
	socket.addEventListener("message", ({ data }) => {
		got.push(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
	});
	socket.addEventListener("close", ({ code }) => void closed.push(code));
	socket.accept();
	return { socket, got, closed };
}

const ssh = async (worker: TestWorker, id: string) => {
	const { body } = await worker.api<{ proxyUrl: string }>("POST", `/v1/sandboxes/${id}/ssh`, {});
	return client(worker, body.proxyUrl);
};

describe("a host's link in an object of its own", { timeout: 60_000 }, () => {
	it("carries commands, tunnels and ports, which outlast the stack's reset, and commands go on after either's", async () => {
		const { worker, host, hostId, id, run } = await setup();
		expect((await run("echo one")).body).toMatchObject({ exitCode: 0, stdout: "echo one\n" });

		const tunnel = await ssh(worker, id);
		tunnel.socket.send(new TextEncoder().encode("ssh"));
		await eventually(() => expect(tunnel.got).toEqual(["ssh"]));
		const { body: port } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port: 3000 });
		const cookies = { cookie: "app=1; kantel_port=theirs", "x-kantel-way": "forged" };
		const page = await worker.miniflare.dispatchFetch(port.url, {
			method: "POST",
			body: "hello",
			headers: { ...cookies, "sec-fetch-site": "cross-site" },
		});
		const seen = await page.text();
		expect(page.status).toBe(200);
		expect(page.headers.get("cache-control")).toBe("private, no-cache");
		expect(seen).toMatch(/^POST \/ HTTP\/1\.1\r\n/);
		expect(seen).toMatch(/\r\n\r\n[\s\S]*hello/);
		expect(seen).toContain("app=1");
		// Neither the gate's cookie and token nor what the Worker says to the object reaches the sandbox.
		expect(seen).not.toMatch(/kantel_port|_token|x-kantel-way/i);
		const live = await client(worker, port.url);
		live.socket.send("hot");
		await eventually(() => expect(live.got).toEqual(["hot"]));

		await worker.resetStack();
		tunnel.socket.send(new TextEncoder().encode("still"));
		live.socket.send("reload");
		await eventually(() =>
			expect([tunnel.got, live.got]).toEqual([
				["ssh", "still"],
				["hot", "reload"],
			]),
		);
		expect((await run("echo two")).body).toMatchObject({ exitCode: 0, stdout: "echo two\n" });
		expect([host.connections, host.closes, tunnel.closed, live.closed]).toEqual([1, [], [], []]);

		// Its own object's reset drops them, as any host's link that goes does: the host dials again, and commands go on.
		await worker.resetHost(hostId);
		expect((await run("echo three")).body).toMatchObject({ exitCode: 0, stdout: "echo three\n" });
		expect(host.connections).toBe(2);
		await eventually(() => expect([tunnel.closed.length, live.closed.length]).toEqual([1, 1]));
		const again = await ssh(worker, id);
		again.socket.send(new TextEncoder().encode("again"));
		await eventually(() => expect(again.got).toEqual(["again"]));
	});

	it("tells a caller to try again when it can't read what for, as from a Worker of another version", async () => {
		const { worker, hostId } = await setup();
		const links = await worker.miniflare.getDurableObjectNamespace("HOST_LINKS");
		const link = links.get(links.idFromName(hostId));
		const unknown = btoa(JSON.stringify({ hostId, to: "elsewhere" }));
		for (const way of [undefined, "%", btoa("{}"), unknown]) {
			const headers: Record<string, string> = way === undefined ? {} : { "x-kantel-way": way };
			const answer = await link.fetch(`${ORIGIN}/v1/hosts/connect`, { headers });
			expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, "1"]);
			expect(await answer.json()).toMatchObject({ error: { code: "unavailable" } });
		}
	});

	it("refuses a body longer than its route takes as it comes, in workerd too", async () => {
		const worker = await startWorker("");
		closers.push(() => worker.close());
		const send = async (path: string, megabytes: number) => {
			let left = megabytes;
			const body = new ReadableStream<Uint8Array>({
				pull(controller) {
					if (left-- > 0) controller.enqueue(new Uint8Array(1024 * 1024).fill(32));
					else controller.close();
				},
			});
			const init = { method: "POST", body, duplex: "half" } as never;
			const answer = await worker.miniflare.dispatchFetch(`${ORIGIN}${path}`, init);
			await answer.text();
			return answer.status;
		};
		// Asked with no sign-in, so its body is always read.
		expect(await send("/v1/auth/device", 1)).not.toBe(413);
		expect(await send("/v1/auth/device", 3)).toBe(413);
	});

	it("serves a desktop, whose watchers can only watch", async () => {
		const { worker, id } = await setup();
		const desktop = async (viewOnly: boolean) => {
			const { body } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/desktop`, { viewOnly });
			const page = new URL(body.url);
			page.hash = "";
			return page.href;
		};
		const driving = await client(worker, `${await desktop(false)}api/websockets`);
		driving.socket.send("kd,65");
		await eventually(() => expect(driving.got).toEqual(["kd,65"]));
		const watched = await desktop(true);
		const watching = await client(worker, `${watched}api/websockets?role=controller`);
		watching.socket.send("kd,65");
		watching.socket.send("START_VIDEO");
		await eventually(() => expect(watching.got).toEqual(["START_VIDEO"]));
		// The page's files are the stack's to check and keep: read from the sandbox through the object, and this one's
		// aren't Selkies'.
		const page = await worker.miniflare.dispatchFetch(watched);
		expect([page.status, await page.text()]).toEqual([502, expect.stringContaining("isn't Selkies")]);
		// What the stack reads of a port comes and goes over the object's seat: 8 MiB of it, whole and in order.
		expect(await worker.stackEcho(id, 128)).toEqual({ came: 128, inOrder: true });
	});

	it("passes on the largest request there is as the stack does, adding no more to it than to a small one", async () => {
		const seen: string[][] = [];
		for (const objects of ["on", "host_someoneelse"]) {
			const { worker, host, hostId, id } = await setup(objects);
			const { body: port } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port: 3000 });
			// Cloudflare takes 16 KB of address and 128 KB of headers.
			const url = `${port.url}&next=${"n".repeat(15_000)}`;
			const headers = {
				cookie: `app=${"c".repeat(110_000)}; kantel_port=theirs`,
				authorization: `Bearer ${"a".repeat(8_000)}`,
			};
			const page = await worker.miniflare.dispatchFetch(url, {
				headers: { ...headers, "sec-fetch-site": "cross-site" },
			});
			expect(page.status).toBe(200);
			// Read before anything else is opened: a body left waiting can be let go of.
			const text = await page.text();
			const live = await client(worker, url, headers);
			live.socket.send("hot");
			await eventually(() => expect(live.got).toEqual(["hot"]));
			const [handshake = ""] = host.handshakes;
			// What differs by the run: the sandbox's name, and the handshake's key.
			const same = (head: string) =>
				head.replaceAll(new URL(port.url).host, "HOST").replace(/(sec-websocket-key: ).*/i, "$1KEY");
			seen.push([same(text), same(handshake)]);
			if (objects === "on") expect(await worker.mostAdded(hostId)).toBeLessThan(1_000);
		}
		const [apart, stacks] = seen;
		expect(apart).toEqual(stacks);
		for (const head of apart ?? []) {
			expect(head.startsWith(`GET /?next=${"n".repeat(15_000)} HTTP/1.1\r\nHost: HOST\r\n`)).toBe(true);
			expect(head).toContain(`app=${"c".repeat(110_000)}\r\n`);
			expect(head).toContain(`Bearer ${"a".repeat(8_000)}\r\n`);
			expect(head).not.toMatch(/kantel_port|_token|x-kantel-way/i);
		}
	});

	it("does a command once whose object is reset under it", async () => {
		const { worker, host, hostId, run } = await setup();
		let finish: () => void = () => undefined;
		host.hold = new Promise((resolve) => {
			finish = resolve;
		});
		const running = run("deploy");
		await eventually(() => expect(host.commands).toEqual(["deploy"]));
		await worker.resetHost(hostId);
		await eventually(() => expect(host.connections).toBe(2));
		finish();
		expect((await running).body).toMatchObject({ exitCode: 0, stdout: "deploy\n" });
		expect(host.commands).toEqual(["deploy"]);
	});

	it("ends with its host's credential, its clients' with theirs, and lets neither in again", async () => {
		const { worker, host, hostId, id } = await setup();
		const { body: port } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port: 3000 });
		const live = await client(worker, port.url);
		const tunnel = await ssh(worker, id);
		// The port hidden: its socket goes, the tunnel stays.
		await worker.api("DELETE", `/v1/sandboxes/${id}/ports/3000`);
		await eventually(() => expect(live.closed).toEqual([4003]));
		expect(tunnel.closed).toEqual([]);
		expect((await worker.miniflare.dispatchFetch(port.url)).status).toBe(404);

		await worker.api("DELETE", `/v1/hosts/${hostId}`);
		await eventually(() => expect(host.closes).toEqual([4003]));
		await eventually(() => expect(tunnel.closed).toHaveLength(1));
		host.dial();
		await eventually(() => expect(host.closes).toEqual([4003, 4003]));
	});

	it("has fifty hosts that dial at once online, each with a link of its own", async () => {
		const worker = await startWorker("on");
		closers.push(() => worker.close());
		const joined = await Promise.all(Array.from({ length: 50 }, () => worker.join()));
		const hosts = joined.map(({ hostId, credential }) => new DialledHost(worker, hostId, credential));
		closers.push(() => {
			for (const host of hosts) host.stop();
		});
		for (const host of hosts) host.dial();
		const online = async () => {
			const { body } = await worker.api<{ items: { state: string }[] }>("GET", "/v1/hosts");
			return body.items.filter((host) => host.state === "online").length;
		};
		await eventually(async () => expect(await online()).toBe(50));
		// The stack reset under them all: none dials again.
		await worker.resetStack();
		await eventually(() => expect(hosts.every((host) => host.welcomes === 2)).toBe(true));
		expect(await online()).toBe(50);
		expect(hosts.map((host) => host.connections)).toEqual(hosts.map(() => 1));
	});
});

describe("the switch", { timeout: 60_000 }, () => {
	it.each(["on", "host_someoneelse"])(
		"asks the stack once of a request, whoever's it is to serve: %s",
		async (objects) => {
			const { worker, id } = await setup(objects);
			const { body: port } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port: 3000 });
			const open = port.url.replace(/\?.*/, "");
			const calls = async (
				url: string,
				init: { method?: string; body?: string; headers?: Record<string, string> } = {},
			) => {
				await worker.stackCalls();
				const answer = await worker.miniflare.dispatchFetch(url, { redirect: "manual", ...init });
				return { answer, text: await answer.text(), calls: await worker.stackCalls() };
			};
			const upload = { method: "POST", body: "hello" };
			expect(await calls(open, upload)).toMatchObject({ answer: { status: 401 }, calls: 1 });
			expect(await calls(open.replace("3000-", "4000-"))).toMatchObject({ answer: { status: 404 }, calls: 1 });
			const traded = await calls(port.url);
			expect(traded).toMatchObject({ answer: { status: 303 }, calls: 1 });
			const cookie = traded.answer.headers.get("set-cookie")?.replace(/;.*/, "") ?? "";
			const posted = await calls(open, { ...upload, headers: { cookie } });
			expect(posted).toMatchObject({ answer: { status: 200 }, calls: 1 });
			expect(posted.text).toMatch(/^POST \/ HTTP\/1\.1\r\n[\s\S]*\r\n\r\nhello$/);
			expect(posted.answer.headers.get("cache-control")).toBe("private, no-cache");
			// A WebSocket refused: closed with the stack's code, by the Worker.
			for (const [url, code] of [
				[open, 4401],
				[`${ORIGIN}/v1/hosts/tunnel/${"a".repeat(16)}.${"b".repeat(43)}`, 4003],
				[`${ORIGIN}/v1/hosts/desktop/${"a".repeat(16)}.${"b".repeat(43)}/api/websockets`, 4003],
				[`${ORIGIN}/v1/hosts/connect`, 4003],
			] as const) {
				await worker.stackCalls();
				const refused = await client(worker, url);
				await eventually(() => expect(refused.closed).toEqual([code]));
				expect(await worker.stackCalls()).toBe(1);
			}
		},
	);

	it.each(["on", "off"])("tells a port's client how long its server said the answer is: %s", async (objects) => {
		const { worker, id } = await setup(objects);
		const { body: port } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port: 3000 });
		// Over HTTP, as Miniflare's own fetch leaves the length out, and as no page of its own, which would be redirected.
		const { pathname, search, host } = new URL(port.url);
		const page = await new Promise<IncomingMessage>((resolve, reject) => {
			request(new URL(pathname + search, worker.url), { headers: { host, "sec-fetch-site": "cross-site" } }, resolve)
				.on("error", reject)
				.end();
		});
		let length = 0;
		for await (const chunk of page) length += (chunk as Buffer).length;
		expect(length).toBeGreaterThan(0);
		expect(page.headers["content-length"]).toBe(String(length));
	});

	it("leaves a request to a stack that can't be asked yet, as during a deploy, its body and all", async () => {
		const { worker, id } = await setup();
		const { body: port } = await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port: 3000 });
		await worker.olderStack();
		const headers = { "sec-fetch-site": "cross-site" };
		const page = await worker.miniflare.dispatchFetch(port.url, { method: "POST", body: "hello", headers });
		expect([page.status, await page.text()]).toEqual([200, expect.stringMatching(/\r\n\r\nhello$/)]);
		const live = await client(worker, port.url);
		live.socket.send("hot");
		await eventually(() => expect(live.got).toEqual(["hot"]));
	});

	it("holds only the hosts it names apart, and leaves the rest and everything refused to the stack", async () => {
		const worker = await startWorker("host_someoneelse");
		closers.push(() => worker.close());
		const { hostId, credential } = await worker.join();
		const host = new DialledHost(worker, hostId, credential);
		closers.push(() => host.stop());
		host.dial();
		await online(worker, hostId);
		const made = await worker.api<{ id: string }>("POST", "/v1/sandboxes", { type: "microvm", wait: true });
		const tunnel = await ssh(worker, made.body.id);
		tunnel.socket.send(new TextEncoder().encode("ssh"));
		await eventually(() => expect(tunnel.got).toEqual(["ssh"]));
		// Its link is the stack's: it goes with it.
		await worker.resetStack();
		await eventually(() => expect(host.connections).toBe(2));

		const forged = await client(worker, `${ORIGIN}/v1/hosts/tunnel/${"a".repeat(16)}.${"b".repeat(43)}`);
		await eventually(() => expect(forged.closed).toEqual([4003]));
	});
});
