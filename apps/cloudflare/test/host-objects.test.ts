// Hosts' links in objects of their own (HOST-OBJECTS.md), in workerd: the Worker as it is deployed, both kinds of object
// reset under it, and hosts and clients over real WebSockets. packages/hosts/test/held-hosts.test.ts has the two halves'
// own rules.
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
