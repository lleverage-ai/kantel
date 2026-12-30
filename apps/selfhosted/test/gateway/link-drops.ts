// What people and agents see of a host's link dropping: kantel-host's own link (apps/host/internal/agent, its sandboxes
// in memory) to a gateway replica on this machine, through a proxy that cuts it while commands run and files are read
// and written. Prints how many callers failed, whether anything was done twice, and how long the hosts took to be back.
//
//   go test -c -o /tmp/link.test ./internal/agent    (in apps/host)
//   node apps/selfhosted/test/gateway/link-drops.ts /tmp/link.test [hosts] [drops]
import { type ChildProcess, spawn } from "node:child_process";
import { createHostBackend } from "@kantel/hosts/backend";
import { createMemoryRelayStore } from "@kantel/hosts/relay-store";
import { createTunnelTickets } from "@kantel/hosts/tunnel";
import { type Cleanup, joinHost, sharedDatabase, startReplica } from "./cluster-harness.ts";
import { type TcpProxy, tcpProxy } from "./tcp-proxy.ts";

const [binary, hostCount = "1", dropCount = "5"] = process.argv.slice(2);
if (binary === undefined) throw new Error("usage: link-drops.ts <agent test binary> [hosts] [drops]");
const COMMANDS = 20;
const READERS = 10;
const WRITERS = 5;

const cleanups: Cleanup[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (what: string, done: () => boolean) => {
	for (const began = Date.now(); !done(); await sleep(5)) {
		if (Date.now() - began > 40_000) throw new Error(`${what} never happened`);
	}
};
const stats = (values: number[]) => {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (share: number) => sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
	return `median ${at(0.5)} ms, range ${sorted[0]} to ${sorted.at(-1)} ms (n=${sorted.length})`;
};

try {
	const replica = await startReplica(await sharedDatabase(cleanups), cleanups);
	const { service } = replica.relay;
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "http://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const hosts: { id: string; proxy: TcpProxy; child: ChildProcess; sandbox: string }[] = [];
	const did = new Map<string, number>();
	for (let n = 0; n < Number(hostCount); n += 1) {
		const { hostId, credential } = await joinHost(replica);
		const proxy = await tcpProxy(replica.url);
		const child = spawn(binary, ["-test.run", "TestLinkToAGateway", "-test.timeout", "10m"], {
			env: {
				...process.env,
				KANTEL_LINK_GATEWAY: proxy.url,
				KANTEL_LINK_CREDENTIAL: credential,
				KANTEL_LINK_HOST: hostId,
			},
			stdio: ["pipe", "pipe", process.env.VERBOSE === undefined ? "ignore" : "inherit"],
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString().split("\n")) {
				if (line.startsWith("did ")) did.set(line, (did.get(line) ?? 0) + 1);
			}
		});
		cleanups.push(async () => {
			child.stdin?.end();
			await proxy.close();
		});
		hosts.push({ id: hostId, proxy, child, sandbox: "" });
	}
	await until("every host's connection", () => hosts.every((host) => service.hub.connected(host.id)));
	for (const host of hosts) {
		const made = await service.sandboxes.create({ tier: "microvm", hostIds: [host.id] });
		host.sandbox = made.sandbox.id;
	}

	const failures = new Map<string, number>();
	const callers = new Map<string, number>();
	const back: number[] = [];
	const answered: number[] = [];
	let name = 0;
	const track = async (kind: string, call: Promise<unknown>) => {
		callers.set(kind, (callers.get(kind) ?? 0) + 1);
		await call.catch((error: unknown) => {
			failures.set(kind, (failures.get(kind) ?? 0) + 1);
			if (process.env.VERBOSE !== undefined) console.log(kind, String(error));
		});
	};
	for (let drop = 0; drop < Number(dropCount); drop += 1) {
		// Up long enough that the hosts' backoff starts afresh, as it does in a link that has been up a while.
		await sleep(10_200);
		const work: Promise<void>[] = [];
		let reading = true;
		for (const host of hosts) {
			for (let n = 0; n < COMMANDS; n += 1) {
				name += 1;
				const command = `sleep ${500 + n * 100} c${name}`;
				// Half as the compute API runs them, by its ID, and half as its own commands run.
				work.push(
					track(
						n % 2 === 0 ? "command" : "own command",
						backend.exec(host.sandbox, { command, ...(n % 2 === 0 ? { commandId: `cmd_${name}` } : {}) }),
					),
				);
			}
			for (let n = 0; n < READERS; n += 1) {
				work.push(
					(async () => {
						while (reading) await track("read", backend.readFile(host.sandbox, `/r${n}`)).then(() => sleep(20));
					})(),
				);
			}
			for (let n = 0; n < WRITERS; n += 1) {
				name += 1;
				const path = `/w${name}`;
				work.push(sleep(n * 60).then(() => track("write", backend.writeFile(host.sandbox, path, new Uint8Array(8)))));
			}
			work.push(track("create", service.sandboxes.create({ tier: "microvm", hostIds: [host.id] })));
		}
		await sleep(300);
		const at = Date.now();
		await Promise.all(hosts.map((host) => host.proxy.restart().then(() => host.proxy.up())));
		await until("the drop", () => hosts.every((host) => !service.hub.connected(host.id)));
		await Promise.all(
			hosts.map(async (host) => {
				await until("a host's return", () => service.hub.connected(host.id));
				back.push(Date.now() - at);
				for (;;) {
					const read = await backend.readFile(host.sandbox, "/after").catch(() => undefined);
					if (read !== undefined) break;
					await sleep(20);
				}
				answered.push(Date.now() - at);
			}),
		);
		await sleep(500);
		reading = false;
		await Promise.all(work);
	}
	console.log(
		`${hosts.length} host(s), ${dropCount} drops, per host and drop: ${COMMANDS} commands, ${READERS} readers`,
	);
	for (const [kind, count] of callers) console.log(`  ${kind}: ${failures.get(kind) ?? 0} of ${count} calls failed`);
	const twice = [...did].filter(([, times]) => times > 1);
	console.log(
		`  done twice: ${twice.length}${twice.length > 0 ? ` (${twice.slice(0, 5).map(([what]) => what)})` : ""}`,
	);
	console.log(`  a host connected again after: ${stats(back)}`);
	console.log(`  and answered a call after: ${stats(answered)}`);
} finally {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}
process.exit(0);
