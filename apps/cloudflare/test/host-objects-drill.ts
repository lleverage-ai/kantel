// What hosts' own objects change (HOST-OBJECTS.md), with kantel-host's own link (apps/host/internal/agent, its sandboxes
// in memory) to the Worker in workerd, the switch off and on: a command's latency, what the stack object handles of a
// port's bytes, and what fails when the stack, the host's object or both (a deploy) are reset under load.
//
//   go test -c -o /tmp/link.test ./internal/agent    (in apps/host)
//   node apps/cloudflare/test/host-objects-drill.ts /tmp/link.test latency|bytes|resets [off|on]
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { startWorker, type TestWorker } from "./worker.ts";

const [binary, what = "latency", only] = process.argv.slice(2);
if (binary === undefined)
	throw new Error("usage: host-objects-drill.ts <agent test binary> latency|bytes|resets [off|on]");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (sorted: readonly number[], share: number) =>
	(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))] ?? 0).toFixed(1);
const spread = (values: readonly number[]) => {
	const sorted = [...values].sort((a, b) => a - b);
	return `median ${at(sorted, 0.5)} ms, p95 ${at(sorted, 0.95)} ms, range ${at(sorted, 0)} to ${at(sorted, 1)} ms (n=${sorted.length})`;
};

/** kantel-host, run against the Worker, with what it says it did. */
async function realHost(worker: TestWorker) {
	const { hostId, credential } = await worker.join();
	const did = new Map<string, number>();
	const child: ChildProcess = spawn(binary as string, ["-test.run", "TestLinkToAGateway", "-test.timeout", "10m"], {
		env: {
			...process.env,
			KANTEL_LINK_GATEWAY: worker.url.origin,
			KANTEL_LINK_CREDENTIAL: credential,
			KANTEL_LINK_HOST: hostId,
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let connections = 0;
	child.stderr?.on("data", (chunk: Buffer) => {
		connections += chunk.toString().split("connected to the control plane").length - 1;
	});
	child.stdout?.on("data", (chunk: Buffer) => {
		for (const line of chunk.toString().split("\n"))
			if (line.startsWith("did ")) did.set(line, (did.get(line) ?? 0) + 1);
	});
	for (const began = Date.now(); ; await sleep(50)) {
		const { body } = await worker.api("GET", `/v1/hosts/${hostId}`);
		if (body.state === "online") break;
		if (Date.now() - began > 20_000) throw new Error("The host never connected");
	}
	const made = await worker.api<{ id: string }>("POST", "/v1/sandboxes", { type: "microvm", wait: true });
	if (made.status !== 201) throw new Error(`No sandbox: ${JSON.stringify(made.body)}`);
	const { id } = made.body;
	return {
		hostId,
		id,
		did,
		connections: () => connections,
		run: (command: string) => worker.api("POST", `/v1/sandboxes/${id}/commands`, { command }),
		stop: () => child.stdin?.end(),
	};
}

/** A server on this machine whose WebSocket answers each message with `bytes` more, in 64 KiB messages. */
async function blobs(bytes: number) {
	const frame = Buffer.alloc(10 + 65_536);
	frame[0] = 0x82;
	frame[1] = 127;
	frame.writeBigUInt64BE(65_536n, 2);
	const server = createServer();
	server.on("upgrade", (request, socket) => {
		const key = `${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`;
		const accept = createHash("sha1").update(key).digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		socket.on("error", () => undefined);
		socket.on("data", () => {
			for (let sent = 0; sent < bytes; sent += 65_536) socket.write(frame);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { port: (server.address() as AddressInfo).port, close: () => server.close() };
}

/** Exposes the port: once, as exposing it again ends what the last URL opened. */
const expose = async (worker: TestWorker, id: string, port: number) =>
	(await worker.api<{ url: string }>("POST", `/v1/sandboxes/${id}/ports`, { port })).body.url;

async function portSocket(worker: TestWorker, url: string) {
	const response = await worker.miniflare.dispatchFetch(url, {
		headers: { upgrade: "websocket", host: new URL(url).host },
	});
	const socket = response.webSocket;
	if (!socket) throw new Error(`No WebSocket: ${response.status}`);
	let received = 0;
	let wake: () => void = () => undefined;
	let closed = false;
	socket.addEventListener("message", ({ data }) => {
		received += (data as ArrayBuffer).byteLength;
		wake();
	});
	socket.addEventListener("close", () => {
		closed = true;
		wake();
	});
	socket.accept();
	return {
		closed: () => closed,
		async take(bytes: number) {
			const until = received + bytes;
			socket.send("more");
			while (received < until && !closed) await new Promise<void>((resolve) => (wake = resolve));
		},
	};
}

/** The CPU time this process's workerd has used, in ms. */
function workerdCpu(): number {
	let ticks = 0;
	for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			if (stat.includes("(workerd)") && Number(fields[1]) === process.pid)
				ticks += Number(fields[11]) + Number(fields[12]);
		} catch {
			// Gone meanwhile.
		}
	}
	return ticks * 10;
}

if (what === "latency") {
	// Both at once, a command to each in turn: whatever else the machine does, it does to both.
	const sides = [];
	for (const mode of ["off", "on"]) {
		const worker = await startWorker(mode);
		sides.push({ mode, worker, host: await realHost(worker), took: [] as number[] });
	}
	for (let n = -100; n < 1_000; n += 1) {
		for (const { host, took } of n % 2 === 0 ? sides : [...sides].reverse()) {
			const began = performance.now();
			const { body } = await host.run(`sleep 0 c${n}`);
			if (body.exitCode !== 0) throw new Error(JSON.stringify(body));
			if (n >= 0) took.push(performance.now() - began);
		}
	}
	for (const { mode, took } of sides) console.log(`${mode}: a command through the API: ${spread(took)}`);
	const [off, on] = sides.map((side) => side.took);
	console.log(`on less off, each pair: ${spread((on ?? []).map((ms, n) => ms - (off?.[n] ?? 0)))}`);
	process.exit(0);
}

for (const mode of only === undefined ? ["off", "on"] : [only]) {
	const worker = await startWorker(mode);
	const host = await realHost(worker);
	try {
		if (what === "bytes") {
			const MB = 1024 * 1024;
			const server = await blobs(MB);
			const socket = await portSocket(worker, await expose(worker, host.id, server.port));
			await socket.take(MB);
			const before = await worker.stackFrames();
			const cpu = workerdCpu();
			const began = performance.now();
			const total = 256;
			for (let n = 0; n < total; n += 1) await socket.take(MB);
			const seconds = (performance.now() - began) / 1000;
			const after = await worker.stackFrames();
			console.log(
				`${mode}: ${total} MB from a port's WebSocket: the stack handled ${((after.frames - before.frames) / total).toFixed(2)} messages and ${((after.bytes - before.bytes) / total / MB).toFixed(3)} MB per MB; workerd's CPU ${((workerdCpu() - cpu) / total).toFixed(1)} ms per MB; ${(total / seconds).toFixed(0)} MB/s`,
			);
			server.close();
		}
		if (what === "resets") {
			const server = await blobs(65_536);
			const url = await expose(worker, host.id, server.port);
			const resets: Record<string, () => Promise<unknown>> = {
				"the stack": () => worker.resetStack(),
				...(mode === "on" ? { "the host's object": () => worker.resetHost(host.hostId) } : {}),
				"both, as a deploy does": () => Promise.all([worker.resetStack(), worker.resetHost(host.hostId)]),
			};
			let name = 0;
			for (const [which, reset] of Object.entries(resets)) {
				// Up long enough that the host's backoff starts afresh, as a link's that has been up a while.
				await sleep(10_200);
				const sockets = await Promise.all(Array.from({ length: 5 }, () => portSocket(worker, url)));
				const was = host.connections();
				const asked: string[] = [];
				let failed = 0;
				const running = Array.from({ length: 20 }, async (_, n) => {
					name += 1;
					const command = `c${name}`;
					asked.push(command);
					const { body } = await host
						.run(`sleep ${500 + n * 50} ${command}`)
						.catch(() => ({ body: {} as { exitCode?: number } }));
					if (body.exitCode !== 0) failed += 1;
				});
				await sleep(300);
				const began = performance.now();
				await reset();
				let back = 0;
				for (; back === 0; await sleep(5)) {
					const { body } = await host.run(`sleep 0 back${name}`).catch(() => ({ body: {} as { exitCode?: number } }));
					if (body.exitCode === 0) back = performance.now() - began;
				}
				await Promise.all(running);
				// Past the longest command, which its host carries on with whoever asked.
				await sleep(2_000);
				const twice = asked.filter((command) => (host.did.get(`did exec ${command}`) ?? 0) > 1).length;
				const never = asked.filter((command) => !host.did.has(`did exec ${command}`)).length;
				console.log(
					`${mode}: reset of ${which}: ${failed} of 20 commands under way failed to their caller (${twice} done twice, ${never} never), ${sockets.filter((socket) => socket.closed()).length} of 5 port sockets dropped, the host connected again ${host.connections() - was} times, a new command answered after ${back.toFixed(0)} ms`,
				);
			}
			server.close();
		}
	} finally {
		host.stop();
		await worker.close();
	}
}
process.exit(0);
