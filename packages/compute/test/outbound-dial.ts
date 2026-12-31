/**
 * What the outbound guard does on a real socket, on whichever runtime runs this: `node packages/compute/test/outbound-dial.ts`
 * or `bun …`. The gateway runs on either, and they differ in what an HTTP client lets a caller decide (Bun ignores an
 * undici dispatcher), so `outbound.test.ts` runs it on Node, and on Bun where there is one. Exits 1 on the first failure.
 *
 * It runs itself again with NODE_EXTRA_CA_CERTS naming a certificate made for the run, as both read it only at start.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, createServer as createTcpServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseOutboundAllow } from "../src/outbound.ts";
import { createNodeOutbound, nodeDialer } from "../src/outbound-node.ts";

const REQUEST = { headers: { "x-key": "k", host: "other.test" }, body: '{"é":1}', timeoutMs: 5_000 };

async function listening(server: Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return (server.address() as AddressInfo).port;
}

/** The guard with names answered from `names`, each call taking the next of its answers, over real connections. */
function guarded(names: { readonly [host: string]: readonly (readonly string[])[] }, allow = "") {
	const asked: string[] = [];
	const outbound = createNodeOutbound(parseOutboundAllow(allow), {
		...nodeDialer,
		resolve: async (host) => {
			const answers = names[host] ?? [];
			const answer = answers[Math.min(asked.filter((each) => each === host).length, answers.length - 1)] ?? [];
			asked.push(host);
			return answer;
		},
	});
	return { outbound, asked };
}

async function checks(cert: Buffer, key: Buffer): Promise<void> {
	const seen: { url: string; host: string | undefined; body: string; headers: IncomingMessage["headers"] }[] = [];
	const answer = (request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const url = request.url ?? "";
			seen.push({
				url,
				host: request.headers.host,
				body: Buffer.concat(chunks).toString(),
				headers: request.headers,
			});
			if (url === "/moved") return response.writeHead(307, { location: `http://127.0.0.1:${plainPort}/` }).end();
			response.writeHead(200);
			if (url !== "/endless") return response.end("ok");
			const more = setInterval(() => response.write("x".repeat(65_536)), 1);
			response.on("close", () => {
				clearInterval(more);
				endlessClosed();
			});
		});
	};
	let endlessClosed = () => {};
	const endless = new Promise<void>((resolve) => {
		endlessClosed = resolve;
	});
	let secureConnections = 0;
	let plainConnections = 0;
	const secure = createHttpsServer({ cert, key }, answer);
	secure.on("connection", () => {
		secureConnections++;
	});
	const plain = createHttpServer(answer);
	plain.on("connection", () => {
		plainConnections++;
	});
	const port = await listening(secure);
	const plainPort = await listening(plain);
	const url = `https://hook.test:${port}/in?a=1`;
	const private1 = { "hook.test": [["127.0.0.1"]] };
	const hits = async (work: () => Promise<unknown>) => {
		const before = seen.length;
		await work();
		return seen.length - before;
	};

	// Sent to the address, as the name: its Host, its certificate, its own headers (not a Host of the caller's).
	assert.deepEqual(await guarded(private1, "hook.test").outbound.post(url, "The endpoint", REQUEST), {
		ok: true,
		status: 200,
	});
	assert.equal(seen[0]?.url, "/in?a=1");
	assert.equal(seen[0]?.host, `hook.test:${port}`);
	assert.equal(seen[0]?.body, REQUEST.body);
	assert.equal(seen[0]?.headers["x-key"], "k");

	// Not allowed, the same name is never connected to.
	assert.equal(
		await hits(async () => {
			const result = await guarded(private1).outbound.post(url, "The endpoint", REQUEST);
			assert.equal(result.refused, true);
			assert.match(result.error ?? "", /public address/);
			assert.doesNotMatch(result.error ?? "", /127\./);
		}),
		0,
	);

	// Public as it was saved, private as it is sent to: judged by the answer it would be dialled by, asked for once.
	assert.equal(
		await hits(async () => {
			const moving = guarded({ "hook.test": [["93.184.215.14"], ["127.0.0.1"]] });
			await moving.outbound.check(url, "The URL");
			assert.equal((await moving.outbound.post(url, "The endpoint", REQUEST)).refused, true);
			assert.deepEqual(moving.asked, ["hook.test", "hook.test"]);
		}),
		0,
	);

	// Of several addresses only those that pass are dialled, one that refuses gives way to the next, and the winning
	// connection carries the POST itself (one TCP connection, not a probe plus a second dial).
	const secureBefore = secureConnections;
	const several = guarded({ "hook.test": [["10.255.255.1", "127.0.0.2", "127.0.0.1"]] }, "127.0.0.0/8");
	assert.equal((await several.outbound.post(url, "The endpoint", REQUEST)).status, 200);
	assert.equal(secureConnections - secureBefore, 1);

	const plainBefore = plainConnections;
	const severalPlain = guarded({ "hook.test": [["127.0.0.2", "127.0.0.1"]] }, "127.0.0.0/8");
	assert.equal(
		(await severalPlain.outbound.post(`http://hook.test:${plainPort}/in`, "The endpoint", REQUEST)).status,
		200,
	);
	assert.equal(plainConnections - plainBefore, 1);

	// The certificate is still the name's to prove.
	const misnamed = await guarded({ "other.test": [["127.0.0.1"]] }, "other.test").outbound.post(
		`https://other.test:${port}/`,
		"The endpoint",
		REQUEST,
	);
	assert.deepEqual(misnamed, { ok: false, error: "The endpoint's TLS certificate is for another name" });

	// A redirect is the answer: nothing goes to where it leads.
	assert.equal(
		await hits(async () => {
			const moved = await guarded(private1, "127.0.0.1").outbound.post(
				`https://hook.test:${port}/moved`,
				"The endpoint",
				REQUEST,
			);
			assert.equal(moved.status, 307);
			assert.match(moved.error ?? "", /redirect/);
		}),
		1,
	);

	// Addresses in the URL, and names the system resolves.
	const system = createNodeOutbound();
	for (const host of ["localhost", "127.0.0.1", "127.1", "0x7f000001", "2130706433", "[::ffff:127.0.0.1]", "[::1]"]) {
		assert.equal((await system.post(`https://${host}:${port}/`, "The endpoint", REQUEST)).refused, true, host);
	}
	const local = createNodeOutbound(parseOutboundAllow(`localhost:${plainPort}`));
	assert.equal((await local.post(`http://localhost:${plainPort}/`, "The endpoint", REQUEST)).status, 200);
	assert.equal((await local.post(`https://localhost:${port}/`, "The endpoint", REQUEST)).refused, true);

	// An answer without end is left at its status, and its connection closed.
	const open = guarded(private1, "127.0.0.1").outbound;
	assert.equal((await open.post(`https://hook.test:${port}/endless`, "The endpoint", REQUEST)).status, 200);
	// Bun before 1.4 (the self-hosted image runs 1.4) answers the status but leaves the connection to the server to end.
	if (!/^(?:0|1\.[0-3])\./.test(process.versions.bun ?? "")) await endless;

	// One that never answers, or keeps sending headers, ends at the time allowed.
	const sockets = new Set<Socket>();
	const slow = createTcpServer((socket) => {
		sockets.add(socket);
		socket.on("error", () => undefined);
		socket.write("HTTP/1.1 200 OK\r\n");
		const more = setInterval(() => socket.write("x: y\r\n"), 50);
		socket.on("close", () => clearInterval(more));
	});
	const slowPort = await listening(slow);
	const started = Date.now();
	const late = await createNodeOutbound(parseOutboundAllow("127.0.0.1")).post(
		`http://127.0.0.1:${slowPort}/`,
		"The endpoint",
		{ ...REQUEST, timeoutMs: 500 },
	);
	assert.deepEqual(late, { ok: false, error: "The endpoint didn't answer within 0.5 seconds" });
	assert.ok(Date.now() - started < 3_000);

	// An interim 100 Continue is skipped to read the final status, and oversized headers are rejected.
	const raw = createTcpServer((socket) => {
		socket.on("error", () => undefined);
		socket.once("data", (chunk) => {
			if (chunk.toString().startsWith("POST /continue ")) {
				socket.write("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 204 No Content\r\n\r\n");
			} else {
				socket.write(`HTTP/1.1 200 OK\r\n${"x-pad: aaaaaaaaaa\r\n".repeat(1200)}\r\n`);
			}
		});
	});
	const rawPort = await listening(raw);
	const rawOutbound = createNodeOutbound(parseOutboundAllow("127.0.0.1"));
	assert.deepEqual(await rawOutbound.post(`http://127.0.0.1:${rawPort}/continue`, "The endpoint", REQUEST), {
		ok: true,
		status: 204,
	});
	assert.equal((await rawOutbound.post(`http://127.0.0.1:${rawPort}/overflow`, "The endpoint", REQUEST)).ok, false);
}

const script = fileURLToPath(import.meta.url);
const directory = process.env.OUTBOUND_DIAL_CERTIFICATE;
if (directory === undefined) {
	const made = mkdtempSync(join(tmpdir(), "outbound-dial-"));
	try {
		execFileSync(
			"openssl",
			[
				...["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2"],
				...["-keyout", join(made, "key.pem"), "-out", join(made, "cert.pem")],
				...["-subj", "/CN=hook.test", "-addext", "subjectAltName=DNS:hook.test"],
			],
			{ stdio: "ignore" },
		);
		const env = { ...process.env, OUTBOUND_DIAL_CERTIFICATE: made, NODE_EXTRA_CA_CERTS: join(made, "cert.pem") };
		const { status } = spawnSync(process.execPath, [script], { env, stdio: "inherit", timeout: 30_000 });
		process.exitCode = status ?? 1;
	} finally {
		rmSync(made, { recursive: true, force: true });
	}
} else {
	await checks(readFileSync(join(directory, "cert.pem")), readFileSync(join(directory, "key.pem")));
	const runtime = process.versions.bun === undefined ? `Node ${process.versions.node}` : `Bun ${process.versions.bun}`;
	console.log(`The outbound guard holds on ${runtime}`);
	process.exit(0);
}
