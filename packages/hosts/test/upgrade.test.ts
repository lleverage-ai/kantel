// Upgrading an isolate to a microVM on kantel-host hosts, through the compute API and the hub: on the isolate's own
// host (`sandbox.upgrade`, the files never leaving it), or on another host with Kantel moving the files (listed and
// read from the isolate's host, written as a tar into the microVM and extracted there), with the placement following
// only once the microVM has them, and a failure leaving the isolate where and as it was. And a command's needsMicrovm,
// passed through from the host. apps/host/test/upgrade-crosshost.sh moves one between real hosts.
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { type ComputeApi, createComputeApi, isUpgradeOutcomeUnknown, joinTokenSpender } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import {
	createHostCluster,
	createMemoryClusterStore,
	createReplicaKey,
	type HostCluster,
	type PeerTransport,
} from "../src/cluster.ts";
import { GUEST_FEATURES, HOST_FEATURES, type HostFacts, type HostMessage } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore, type HostStore, type PlacementRecord } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { answeredByHost, sentToHost } from "./protocol-samples.ts";

const BOTH = ["microvm", "isolate"] as const;

const factsOf = (tiers: readonly ("microvm" | "isolate")[], features: readonly string[]): HostFacts => ({
	version: "0.1.0",
	protocol: 1,
	os: "linux",
	arch: "amd64",
	kernel: "6.8",
	hostname: "box",
	cpus: 16,
	memoryMiB: 32_768,
	diskGiB: 500,
	kvm: tiers.includes("microvm"),
	nested: true,
	tiers: [...tiers],
	sizes: tiers.includes("microvm") ? [{ name: "default", vcpus: 2, memoryMiB: 2048, diskGiB: 20 }] : [],
	egress: "proxy",
	features: [...features],
});

const b64 = (bytes: Uint8Array) => {
	let binary = "";
	for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
};
const unb64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
const text = (bytes: Uint8Array | undefined) => (bytes === undefined ? undefined : new TextDecoder().decode(bytes));

/** The entries of a tar, as the host's extract would write them: name, type and bytes. */
function readTar(tar: Uint8Array): { name: string; type: string; link: string; mode: number; data: Uint8Array }[] {
	const out: { name: string; type: string; link: string; mode: number; data: Uint8Array }[] = [];
	const field = (block: Uint8Array, at: number, width: number) =>
		new TextDecoder().decode(block.subarray(at, at + width)).replace(/\0.*$/s, "");
	let pax: string | undefined;
	for (let at = 0; at + 512 <= tar.length; ) {
		const block = tar.subarray(at, at + 512);
		if (block.every((byte) => byte === 0)) break;
		const size = Number.parseInt(field(block, 124, 12), 8) || 0;
		const type = field(block, 156, 1);
		const data = tar.subarray(at + 512, at + 512 + size);
		at += 512 + Math.ceil(size / 512) * 512;
		if (type === "x") {
			pax = /\d+ path=(.*)\n/.exec(new TextDecoder().decode(data))?.[1];
			continue;
		}
		out.push({
			name: pax ?? field(block, 0, 100),
			type,
			link: field(block, 157, 100),
			mode: Number.parseInt(field(block, 100, 8), 8),
			data: data.slice(),
		});
		pax = undefined;
	}
	return out;
}

interface Held {
	tier: "microvm" | "isolate";
	state: string;
	size: string;
	/** An isolate's /workspace (relative paths), or a microVM's files (absolute paths). */
	readonly files: Map<string, { kind: "file" | "dir" | "symlink"; data?: Uint8Array; target?: string; mode?: number }>;
	/** The placement it was made for, where the host keeps them (`HOST_FEATURES.admissions`). */
	readonly admission?: string;
}

/** kantel-host as an upgrade sees it: isolates over manifests, microVMs with files, and the calls it was sent. */
class Host {
	readonly sandboxes = new Map<string, Held>();
	readonly calls: { method: string; params: { [key: string]: unknown } }[] = [];
	/** An error `sandbox.upgrade` answers instead. */
	refuseUpgrade?: { code: string; message: string };
	/** An error `sandbox.files.extract` answers instead. */
	refuseExtract?: { code: string; message: string };
	/** What an isolate's command answers. */
	isolateExec?: (command: string) => unknown;
	/** What a command in a microVM ends with (an upgrade's link of `/workspace`). */
	microvmExitCode = 0;
	/** An error a method answers instead, by method. */
	refuseMethod?: (method: string) => { code: string; message: string } | undefined;
	/** `sandbox.upgrade` is done but its answer `drop`ped, or sent this many milliseconds late. */
	upgradeAnswer?: "drop" | number;
	/** `sandbox.create` makes the sandbox but its answer is dropped. */
	dropCreateAnswer = false;
	/** What a microVM made from a snapshot (`from`) starts with, by absolute path. */
	snapshotFiles?: Held["files"];
	/**
	 * A microVM's guest agent from before `realTarget`: a create requiring `GUEST_FEATURES.extractRealTarget` is refused,
	 * as kantel-host refuses it, and `sandbox.files.extract` goes through a link at or above its target.
	 */
	olderAgent = false;
	/** A link put in the microVM as `sandbox.files.extract` starts, by what runs in a snapshot restored with its memory. */
	linkOnExtract?: { readonly path: string; readonly target: string };
	/** The next `sandbox.upgrade.thaw` is done, but answered only once this settles. */
	holdThaw?: Promise<void>;
	/** How long a file read takes to answer, in milliseconds, and the most answered at once so far. */
	readDelayMs = 0;
	private readsUnderWay = 0;
	mostReadsAtOnce = 0;
	/** A file whose reads answer this many more bytes than its listing says (it grows as it is read). */
	growing?: { name: string; extra: number };
	/** Each upgrade by sandbox, as kantel-host keeps it: its operation, and its outcome once it has one. */
	readonly upgrades = new Map<
		string,
		{ op: string; done: Promise<{ state: string; sandbox?: unknown; error?: string }> }
	>();
	/** Isolates held still for an upgrade, by sandbox: the operation. */
	readonly frozen = new Map<string, string>();
	/** Detached isolate commands' ends, by command ID (`sandbox.exec.get`). */
	readonly ended = new Map<string, unknown>();
	/** The placements whose sandbox it was told to delete, where it keeps them: it makes nothing more for them. */
	readonly gone = new Set<string>();
	/** The upgrades it was told to thaw, which hold nothing again. */
	readonly over = new Set<string>();
	/** From before it refused what is for another placement's microVM. */
	takesAnyPlacements = false;
	/** Its microVMs' guest agent links /workspace as it extracts an upgrade's files; one from before it doesn't. */
	linksWorkspace = false;
	/** What a call waits for before the host does it, or before its answer goes: undefined, nothing. */
	hold?: (method: string, when: "before" | "after") => Promise<void> | undefined;
	/** Commands under way in isolates. */
	readonly running = new Set<Promise<void>>();
	receive!: (text: string) => void;

	constructor(
		readonly service: HostsService,
		readonly hostId: string,
		readonly facts: HostFacts,
	) {}

	heartbeat(freeMemoryMiB = 30_000) {
		this.receive(
			JSON.stringify({
				type: "heartbeat",
				heartbeat: { capacity: { freeMemoryMiB, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0 } },
			}),
		);
	}

	async connect() {
		const held = this.service.hub.accept(this.hostId, {
			sendText: (raw) => this.onText(JSON.parse(raw) as HostMessage),
			sendBinary: () => undefined,
			close: () => undefined,
		});
		this.receive = (raw) => held.receive(raw);
		this.receive(
			JSON.stringify({
				type: "hello",
				hello: {
					hostId: this.hostId,
					facts: this.facts,
					sandboxes: [...this.sandboxes.entries()].map(([id, held]) => ({
						id,
						tier: held.tier,
						size: held.size,
						state: held.state,
						createdAt: 1,
					})),
					capacity: { freeMemoryMiB: 30_000, freeDiskGiB: 400, running: 0, stopped: 0, load1: 0 },
				},
			}),
		);
		while (!this.service.hub.connected(this.hostId)) await new Promise((resolve) => setTimeout(resolve, 1));
	}

	methods(): string[] {
		return this.calls.map((call) => call.method);
	}

	private onText(message: HostMessage) {
		if (message.type !== "call") return;
		const p = message.params as { [key: string]: unknown };
		this.calls.push({ method: message.method ?? "", params: p });
		sentToHost(message);
		const held = this.hold?.(message.method ?? "", "before");
		if (held === undefined) this.carryOut(message, p);
		else void held.then(() => this.carryOut(message, p));
	}

	private carryOut(message: HostMessage, p: { [key: string]: unknown }) {
		const answer = (result: unknown) => {
			answeredByHost(message.method, result);
			const send = () => this.receive(JSON.stringify({ type: "result", id: message.id, result }));
			const held = this.hold?.(message.method ?? "", "after");
			if (held === undefined) send();
			else void held.then(send);
		};
		const fail = (error: { code: string; message: string }) =>
			this.receive(JSON.stringify({ type: "result", id: message.id, error }));
		const id = String(p.sandboxId);
		const sandbox = this.sandboxes.get(id);
		const info = (s: Held, extra: object = {}) => ({
			id,
			tier: s.tier,
			size: s.size,
			state: s.state,
			createdAt: 1,
			...extra,
		});
		const path = String(p.path ?? "");
		const key = sandbox?.tier === "isolate" ? path.replace(/^\/workspace\/?/, "") : path;
		const refused = this.refuseMethod?.(message.method ?? "");
		if (refused !== undefined) return fail(refused);
		const frozen = () => fail({ code: "conflict", message: `sandbox ${id} is being upgraded to a microVM` });
		const keepsAdmissions = this.facts.features?.includes(HOST_FEATURES.admissions) === true;
		const admission = keepsAdmissions && typeof p.admission === "string" ? p.admission : undefined;
		const forAnother =
			/^sandbox\.(exec|files\.(write|part|complete|extract))$/.test(message.method ?? "") &&
			!this.takesAnyPlacements &&
			admission !== undefined &&
			(sandbox?.admission ?? admission) !== admission;
		if (forAnother) return fail({ code: "conflict", message: `sandbox ${id} was made for another placement` });
		switch (message.method) {
			case "sandbox.create": {
				const required = Array.isArray(p.guestFeatures) ? p.guestFeatures : [];
				if (this.olderAgent && required.includes(GUEST_FEATURES.extractRealTarget)) {
					// Made, asked and deleted on the host: nothing of it is left, nothing was written into it.
					return fail({ code: "unsupported", message: OLDER_GUEST });
				}
				if (admission !== undefined && (this.gone.has(admission) || sandbox !== undefined)) {
					return fail({ code: "conflict", message: "given up on, or there already" });
				}
				const made: Held = {
					...(admission === undefined ? {} : { admission }),
					tier: p.tier === "isolate" ? "isolate" : "microvm",
					state: "running",
					size: p.tier === "isolate" ? "isolate" : String(p.size || "default"),
					files: new Map(p.from === undefined ? [] : (this.snapshotFiles ?? [])),
				};
				this.sandboxes.set(id, made);
				if (this.dropCreateAnswer) return;
				return answer(info(made));
			}
			case "sandbox.get":
				return sandbox === undefined ? fail({ code: "not_found", message: "no such sandbox" }) : answer(info(sandbox));
			case "sandbox.upgrade": {
				const op = String(p.operationId);
				const kept = this.upgrades.get(id);
				if (kept?.op === op) {
					void kept.done.then((outcome) =>
						outcome.state === "done"
							? answer(outcome.sandbox)
							: fail({ code: "unavailable", message: outcome.error ?? "" }),
					);
					return;
				}
				if (this.refuseUpgrade !== undefined) return fail(this.refuseUpgrade);
				if (sandbox?.tier !== "isolate") return fail({ code: "conflict", message: "not an isolate" });
				let files = 0;
				let bytes = 0;
				const moved = new Map<string, Held["files"] extends Map<string, infer V> ? V : never>();
				for (const [name, entry] of sandbox.files) {
					moved.set(`/home/user/workspace/${name}`, entry);
					files += 1;
					bytes += entry.data?.length ?? 0;
				}
				const delay = typeof this.upgradeAnswer === "number" ? this.upgradeAnswer : 0;
				const done = new Promise<{ state: string; sandbox?: unknown }>((resolve) =>
					setTimeout(() => {
						const microvm: Held = {
							tier: "microvm",
							state: "running",
							size: String(p.size || "default"),
							files: moved,
						};
						this.sandboxes.set(id, microvm);
						resolve({
							state: "done",
							sandbox: info(microvm, { moved: { files, bytes }, timings: { "upgrade.total": 1200 } }),
						});
					}, delay),
				);
				this.upgrades.set(id, { op, done });
				if (this.upgradeAnswer === "drop") return;
				void done.then((outcome) => answer(outcome.sandbox));
				return;
			}
			case "sandbox.upgrade.settle": {
				const op = String(p.operationId);
				const kept = this.upgrades.get(id);
				if (kept?.op === op) {
					void kept.done.then(answer);
					return;
				}
				this.upgrades.set(id, { op, done: Promise.resolve({ state: "failed", error: "rolled back" }) });
				return answer({ state: "failed", error: "rolled back" });
			}
			case "sandbox.upgrade.freeze": {
				if (sandbox?.tier !== "isolate") return fail({ code: "not_found", message: "no such isolate" });
				const holder = this.frozen.get(id);
				if (holder !== undefined && holder !== String(p.operationId)) return frozen();
				if (this.over.has(String(p.operationId))) return fail({ code: "conflict", message: "that upgrade is over" });
				// What is under way ends first; nothing after it gets in.
				void Promise.all(this.running).then(() => {
					this.frozen.set(id, String(p.operationId));
					answer({ ok: true });
				});
				return;
			}
			case "sandbox.upgrade.thaw": {
				this.over.add(String(p.operationId));
				if (this.frozen.get(id) === String(p.operationId)) this.frozen.delete(id);
				const held = this.holdThaw;
				this.holdThaw = undefined;
				if (held !== undefined) {
					void held.then(() => answer({ ok: true }));
					return;
				}
				return answer({ ok: true });
			}
			case "sandbox.delete":
				if (admission !== undefined) {
					this.gone.add(admission);
					if (sandbox === undefined || (sandbox.admission ?? admission) !== admission) {
						return fail({ code: "not_found", message: "made for another placement" });
					}
				}
				this.sandboxes.delete(id);
				return answer({ ok: true });
			case "sandbox.exec": {
				if (sandbox?.tier === "isolate" && this.frozen.has(id)) return frozen();
				// A command that writes a file a moment after it starts.
				const slow = /^slow-write (\S+)$/.exec(String(p.command ?? ""));
				if (sandbox?.tier === "isolate" && slow !== null) {
					const work = new Promise<void>((resolve) =>
						setTimeout(() => {
							sandbox.files.set(slow[1] ?? "", { kind: "file", data: enc("late\n"), mode: 0o644 });
							resolve();
						}, 150),
					);
					this.running.add(work);
					void work.then(() => {
						this.running.delete(work);
						answer({ exitCode: 0, stdout: "", stderr: "", durationMs: 150 });
					});
					return;
				}
				if (sandbox?.tier === "isolate" && this.isolateExec !== undefined) {
					const result = this.isolateExec(String(p.command));
					// Detached (`execControl`): started at once, its end `sandbox.exec.get`'s.
					if (p.detached === true && typeof p.commandId === "string") {
						this.ended.set(p.commandId, result);
						return answer({ commandId: p.commandId, state: "running" });
					}
					return answer(result);
				}
				// An upgrade's tar, written in pieces.
				const join = /^cat (.+) > (\S+) && rm -f /.exec(String((p.argv as string[] | undefined)?.[2]));
				if (sandbox !== undefined && join !== null) {
					const names = (join[1] ?? "").split(" ");
					const pieces = names.map((name) => sandbox.files.get(name)?.data ?? new Uint8Array());
					for (const name of names) sandbox.files.delete(name);
					sandbox.files.set(join[2] ?? "", { kind: "file", data: new Uint8Array(Buffer.concat(pieces)) });
				}
				return answer({ exitCode: this.microvmExitCode, stdout: "", stderr: "", durationMs: 1 });
			}
			case "sandbox.exec.get": {
				const result = this.ended.get(String(p.commandId));
				if (result === undefined) return fail({ code: "not_found", message: "no such command" });
				return answer({ commandId: p.commandId, state: "exited", result });
			}
			case "sandbox.files.write":
				if (sandbox?.tier === "isolate" && this.frozen.has(id)) return frozen();
				sandbox?.files.set(key, { kind: "file", data: unb64(String(p.data)), mode: Number(p.mode ?? 0o644) });
				return answer({ ok: true });
			case "sandbox.files.part":
			case "sandbox.files.complete": {
				if (sandbox === undefined) return fail({ code: "not_found", message: "no such sandbox" });
				const staged = `${path} ${p.upload}`;
				const held = sandbox.files.get(staged)?.data ?? new Uint8Array();
				if (message.method === "sandbox.files.complete") {
					sandbox.files.delete(staged);
					if (held.length !== p.size) return fail({ code: "invalid", message: `${held.length} bytes, not ${p.size}` });
					sandbox.files.set(path, { kind: "file", data: held });
					return answer({ size: held.length, mode: "600" });
				}
				const part = unb64(String(p.data));
				const offset = Number(p.offset);
				const data = new Uint8Array(Math.max(held.length, offset + part.length));
				data.set(held);
				data.set(part, offset);
				sandbox.files.set(staged, { kind: "file", data });
				return answer({ size: part.length });
			}
			case "sandbox.files.read": {
				const listed = sandbox?.files.get(key)?.data;
				const data =
					listed !== undefined && this.growing?.name === key
						? new Uint8Array(listed.length + this.growing.extra).fill(1)
						: listed;
				if (data === undefined) return fail({ code: "not_found", message: `no file ${path}` });
				const offset = Number(p.offset ?? 0);
				const part = p.length === undefined ? data : data.subarray(offset, offset + Number(p.length));
				const result = { data: b64(part), size: part.length, fileSize: data.length };
				if (this.readDelayMs === 0) return answer(result);
				this.readsUnderWay += 1;
				this.mostReadsAtOnce = Math.max(this.mostReadsAtOnce, this.readsUnderWay);
				setTimeout(() => {
					this.readsUnderWay -= 1;
					answer(result);
				}, this.readDelayMs);
				return;
			}
			case "sandbox.files.list": {
				if (sandbox?.tier === "microvm") {
					// A directory's own entries, each as it is (a link a link).
					const dir = key === "/" ? "" : key;
					const entries = [...sandbox.files.entries()]
						.filter(([name]) => name.startsWith(`${dir}/`) && !name.slice(dir.length + 1).includes("/"))
						.map(([name, entry]) => ({
							name: name.slice(dir.length + 1),
							path: name,
							type: entry.kind,
							size: entry.data?.length ?? 0,
							...(entry.target === undefined ? {} : { target: entry.target }),
						}));
					return answer({ entries });
				}
				const prefix = key === "" ? "" : `${key}/`;
				const entries = [...(sandbox?.files.entries() ?? [])]
					.filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes("/"))
					.map(([name, entry]) => ({
						name: name.slice(prefix.length),
						path: `/workspace/${name}`,
						type: entry.kind,
						size: entry.data?.length ?? 0,
						mode: entry.mode ?? 0,
						...(entry.target === undefined ? {} : { target: entry.target }),
					}));
				return answer({ entries });
			}
			case "sandbox.files.extract": {
				if (this.refuseExtract !== undefined) return fail(this.refuseExtract);
				const archive = sandbox?.files.get(String(p.archive))?.data;
				if (sandbox === undefined || archive === undefined) return fail({ code: "not_found", message: "no archive" });
				sandbox.files.delete(String(p.archive));
				if (this.linkOnExtract !== undefined) {
					sandbox.files.set(this.linkOnExtract.path, { kind: "symlink", target: this.linkOnExtract.target });
				}
				// A link at or above the target: refused when asked for a real one, else gone through, as the guest's
				// extractor does.
				let target = "";
				for (const part of String(p.target)
					.split("/")
					.filter((each) => each !== "")) {
					const at = `${target}/${part}`;
					const there = sandbox.files.get(at);
					if (there?.kind !== "symlink") {
						target = at;
						continue;
					}
					if (p.realTarget === true && !this.olderAgent) {
						return fail({ code: "invalid", message: `${at} is a symbolic link; nothing is extracted through one` });
					}
					target = there.target ?? "";
				}
				for (const entry of readTar(archive)) {
					const at = `${target}/${entry.name.replace(/\/$/, "")}`;
					sandbox.files.set(
						at,
						entry.type === "5"
							? { kind: "dir" }
							: entry.type === "2"
								? { kind: "symlink", target: entry.link }
								: { kind: "file", data: entry.data, mode: entry.mode },
					);
				}
				if (p.linkWorkspace !== true || !this.linksWorkspace) return answer({ ok: true });
				if (this.microvmExitCode !== 0) return fail({ code: "invalid", message: "/workspace has files in it" });
				return answer({ ok: true, linked: true });
			}
			case "sandbox.egress":
			case "sandbox.env":
				return answer({ ok: true });
			case "snapshot.save":
				if (sandbox === undefined) return fail({ code: "not_found", message: "no such sandbox" });
				return answer({ id: String(p.snapshotId), sandboxId: id, sizeBytes: 0 });
			default:
				return fail({ code: "unsupported", message: `unknown method ${message.method}` });
		}
	}
}

/** What kantel-host answers an upgrade into a snapshot whose guest agent predates `realTarget`. */
const OLDER_GUEST =
	"the snapshot was saved with an older Kantel guest agent, which can't lay an isolate's files into it safely: save it again from a sandbox started afresh on a current host to upgrade into it";

const ROOT = { userId: "usr_root", name: "Root", superAdmin: true };
const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

async function setup(
	hosts: readonly { readonly name: string; readonly facts: HostFacts }[],
	options: Partial<Parameters<typeof createHostsService>[0]> = {},
) {
	const service = createHostsService({ store: createMemoryHostStore(), publicUrl: "https://kantel.test", ...options });
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const api: ComputeApi = createComputeApi({
		backend,
		authenticatePerson: async (request) => (request.headers.get("authorization") === "Bearer root" ? ROOT : undefined),
		fetch: async () => new Response(null, { status: 204 }),
		publicUrl: "https://kantel.test",
	});
	service.useJoinTokens(joinTokenSpender(api.store));
	closers.push(
		() => service.close(),
		() => api.close(),
	);
	const root = createKantelClient({
		baseUrl: "https://kantel.test/v1",
		token: "root",
		fetch: (input, init) =>
			api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
	});
	const made: Host[] = [];
	for (const each of hosts) {
		const token = await root.createHostJoinToken({ name: each.name });
		const { hostId } = await service.register({ token: token.token, facts: each.facts });
		const host = new Host(service, hostId, each.facts);
		await host.connect();
		made.push(host);
	}
	return { service, api, root, hosts: made };
}

async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

const enc = (value: string) => new TextEncoder().encode(value);

describe("upgrading an isolate on kantel-host hosts", () => {
	it("is done by the isolate's own host when it can, the files never leaving it", async () => {
		const { root, service, hosts } = await setup([
			{ name: "both", facts: factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]) },
		]);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		host.sandboxes.get(sandbox.id)?.files.set("notes.md", { kind: "file", data: enc("# notes\n") });

		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ id: sandbox.id, type: "microvm", state: "running", hostId: host.hostId });
		expect(host.methods()).toContain("sandbox.upgrade");
		expect(host.methods()).not.toContain("sandbox.files.read");
		const sent = host.calls.find((call) => call.method === "sandbox.upgrade")?.params;
		expect(sent).toMatchObject({ sandboxId: sandbox.id, tier: "microvm", size: "default" });
		// Ordered with no egress too, so a stop of the isolate still on its way is refused for the microVM.
		expect(sent?.egress).toBeUndefined();
		expect(sent?.revision).toEqual(expect.any(Number));
		// Made for the placement its isolate was, so a late delete of an earlier attempt's leaves it too.
		expect(sent?.admission).toEqual(expect.stringMatching(/^adm_/));
		expect(sent?.admission).toBe((await service.sandboxes.placement(sandbox.id))?.admission);
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm", hostId: host.hostId });
		const event = (await root.listEvents({ sandboxId: sandbox.id })).items.find(
			(each) => each.type === "sandbox.upgraded",
		);
		expect(event?.data).toMatchObject({ path: "host", files: 1, bytes: 8 });
		expect(text(host.sandboxes.get(sandbox.id)?.files.get("/home/user/workspace/notes.md")?.data)).toBe("# notes\n");
	});

	it("moves the files to a microVM on another host when its own can't make one", { timeout: 60_000 }, async () => {
		const { root, service, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{
				name: "vms",
				facts: factsOf(
					["microvm"],
					[HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, HOST_FEATURES.fileStreams],
				),
			},
		]);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		expect(isolates.sandboxes.has(sandbox.id)).toBe(true);
		const workspace = isolates.sandboxes.get(sandbox.id)?.files;
		const long = `${"d".repeat(60)}/${"f".repeat(80)}.txt`;
		workspace?.set("src", { kind: "dir" });
		workspace?.set("src/a.txt", { kind: "file", data: enc("hello\n"), mode: 0o644 });
		workspace?.set("run.sh", { kind: "file", data: enc("#!/bin/sh\n"), mode: 0o755 });
		workspace?.set("link", { kind: "symlink", target: "src/a.txt" });
		// Links to absolute paths in the isolate's /workspace, which the microVM's extractor refuses as they are: made
		// relative to where they are, the rest of the path as it was.
		workspace?.set("src/up", { kind: "symlink", target: "/workspace/run.sh" });
		workspace?.set("src/top", { kind: "symlink", target: "/workspace" });
		workspace?.set("abs", { kind: "symlink", target: "/workspace//src/../src/a.txt" });
		// Through a link, then up: out of the workspace as text, in it where the isolate resolves it.
		workspace?.set("src/deep", { kind: "dir" });
		workspace?.set("jump", { kind: "symlink", target: "/workspace/src/deep" });
		// One the isolate can't resolve (through a missing directory) is left as it was, for the extractor to refuse.
		workspace?.set("src/broken", { kind: "symlink", target: "../jump/../../missing/../run.sh" });
		workspace?.set("src/file-dot", { kind: "symlink", target: "../jump/../../run.sh/." });
		workspace?.set("src/missing-dot", { kind: "symlink", target: "../jump/../../missing/." });
		workspace?.set("to-file", { kind: "symlink", target: "/workspace/jump/../../run.sh" });
		workspace?.set("src/through", { kind: "symlink", target: "../jump/../../run.sh" });
		workspace?.set("d".repeat(60), { kind: "dir" });
		workspace?.set(long, { kind: "file", data: enc("long\n") });
		// A big file, read a part at a time.
		const big = new Uint8Array(9 * 1024 * 1024).fill(7);
		workspace?.set("big.bin", { kind: "file", data: big });

		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ id: sandbox.id, type: "microvm", hostId: vms.hostId });
		const files = vms.sandboxes.get(sandbox.id)?.files;
		expect(text(files?.get("/home/user/workspace/src/a.txt")?.data)).toBe("hello\n");
		expect(files?.get("/home/user/workspace/run.sh")?.mode).toBe(0o755);
		expect(files?.get("/home/user/workspace/link")).toEqual({ kind: "symlink", target: "src/a.txt" });
		expect(files?.get("/home/user/workspace/src/up")).toEqual({ kind: "symlink", target: "../run.sh" });
		expect(files?.get("/home/user/workspace/src/top")).toEqual({ kind: "symlink", target: ".." });
		expect(files?.get("/home/user/workspace/abs")).toEqual({ kind: "symlink", target: "src/../src/a.txt" });
		expect(files?.get("/home/user/workspace/jump")).toEqual({ kind: "symlink", target: "src/deep" });
		expect(files?.get("/home/user/workspace/to-file")).toEqual({ kind: "symlink", target: "run.sh" });
		expect(files?.get("/home/user/workspace/src/through")).toEqual({ kind: "symlink", target: "../run.sh" });
		expect(files?.get("/home/user/workspace/src/file-dot")?.target).toBe("../jump/../../run.sh/.");
		expect(files?.get("/home/user/workspace/src/missing-dot")?.target).toBe("../jump/../../missing/.");
		expect(files?.get("/home/user/workspace/src/broken")).toEqual({
			kind: "symlink",
			target: "../jump/../../missing/../run.sh",
		});
		expect(text(files?.get(`/home/user/workspace/${long}`)?.data)).toBe("long\n");
		expect(files?.get("/home/user/workspace/big.bin")?.data?.length).toBe(big.length);
		const reads = isolates.calls.filter(
			(call) => call.method === "sandbox.files.read" && call.params.path === "/workspace/big.bin",
		);
		expect(reads.length).toBe(5);
		// /workspace linked as root, the staged tar gone, the isolate deleted from its host, the placement moved.
		const link = vms.calls.findLast((call) => call.method === "sandbox.exec")?.params;
		expect(link).toMatchObject({ user: "root" });
		expect(JSON.stringify(link?.argv)).toContain("ln -sfn /home/user/workspace /workspace");
		expect([...(files?.keys() ?? [])].some((name) => name.startsWith("/tmp/"))).toBe(false);
		expect(isolates.sandboxes.has(sandbox.id)).toBe(false);
		// Deleted keeping its snapshots, which stay the sandbox's, an isolate's.
		expect(isolates.calls.find((call) => call.method === "sandbox.delete")?.params).toEqual({
			sandboxId: sandbox.id,
			keepSnapshots: true,
			tier: "isolate",
		});
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm", hostId: vms.hostId });
		const event = (await root.listEvents({ sandboxId: sandbox.id })).items.find(
			(each) => each.type === "sandbox.upgraded",
		);
		expect(event?.data).toMatchObject({ path: "control-plane", files: 17, bytes: 6 + 10 + 5 + big.length });
		// Its commands go to the microVM now.
		await root.runCommand(sandbox.id, { command: "ls" });
		expect(vms.calls.filter((call) => call.method === "sandbox.exec")).toHaveLength(3);
	});

	it("sends its host the sandbox's egress, signing key and custom shape", async () => {
		const features = [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade, HOST_FEATURES.customShapes];
		const { root, service, hosts } = await setup([
			{ name: "both", facts: factsOf(BOTH, [...features, HOST_FEATURES.gitSigning]) },
		]);
		const { id } = await root.createSandbox({ type: "isolate", wait: true });
		const shape = { vcpus: 3, memoryMiB: 3072, diskGiB: 30 };
		const own = {
			egress: { mode: "none" },
			gitSigning: { format: "ssh", keyId: "key_1", fingerprint: "SHA256:abc", publicKey: "ssh-ed25519", version: 1 },
			signingVersion: 1,
		} as const;
		await service.sandboxes.upgrade(id, { operationId: "upg_1", shape, ...own });
		expect(hosts[0]?.calls.find((call) => call.method === "sandbox.upgrade")?.params).toMatchObject({
			...shape,
			...own,
		});
	});

	it("is refused on a placement a lost host's fence holds, leaving the fence its loss needs", async () => {
		const both = factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]);
		const store = createMemoryHostStore();
		const { root, service, hosts } = await setup([{ name: "both", facts: both }], { store });
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		// A loss pass on another replica, which had the host lost, fenced it just before the upgrade reached its placement.
		await store.updatePlacement(sandbox.id, (latest) => ({ ...latest, state: "lost", fenced: Date.now() }));
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBeGreaterThanOrEqual(400);
		expect(host.methods()).not.toContain("sandbox.upgrade");
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "isolate", hostId: host.hostId });
		expect(placement?.fenced).toBeTypeOf("number");
		expect(placement?.upgrade).toBeUndefined();
	});

	it("leaves the isolate where and as it was when its own host has no room and no other can take it", async () => {
		const both = factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]);
		const { root, service, hosts } = await setup([{ name: "both", facts: both }]);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		host.refuseUpgrade = { code: "capacity", message: "no room for the microVM" };
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(429);
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: host.hostId });
		expect(await root.getSandbox(sandbox.id)).toMatchObject({ type: "isolate", state: "running" });
		expect(host.sandboxes.get(sandbox.id)?.tier).toBe("isolate");
	});

	it("deletes the microVM it made elsewhere and keeps the isolate when the files can't be put in", async () => {
		const { root, service, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		vms.refuseExtract = { code: "invalid", message: "the archive is refused" };
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("a.txt", { kind: "file", data: enc("a") });
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.message).toContain("the archive is refused");
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		expect(vms.methods()).toContain("sandbox.delete");
		expect(isolates.sandboxes.get(sandbox.id)?.tier).toBe("isolate");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
	});

	it("refuses to move more files than Kantel carries between hosts, thawing the isolate", async () => {
		const { root, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ upgradeMoveLimits: { files: 100, bytes: 1 << 20 } },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const workspace = isolates.sandboxes.get(sandbox.id)?.files;
		for (let index = 0; index <= 100; index++) workspace?.set(`f${index}`, { kind: "symlink", target: "x" });
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(501);
		expect(refused.message).toContain("too many files");
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		expect(isolates.frozen.has(sandbox.id)).toBe(false);
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
	});

	it("refuses a workspace past the limits as listed, before it makes a microVM or reads a file", async () => {
		const { root, service, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ upgradeMoveLimits: { files: 100, bytes: 1000 } },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const many = await root.createSandbox({ type: "isolate", wait: true });
		for (let index = 0; index <= 100; index++) {
			isolates.sandboxes.get(many.id)?.files.set(`f${index}`, { kind: "file", data: enc("x") });
		}
		const big = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(big.id)?.files.set("big.bin", { kind: "file", data: new Uint8Array(1001) });
		for (const [sandbox, why] of [
			[many, "too many files"],
			[big, "too many bytes"],
		] as const) {
			const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
			expect(refused.status).toBe(501);
			expect(refused.message).toContain(why);
			expect(isolates.frozen.has(sandbox.id)).toBe(false);
			expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
		}
		expect(isolates.methods()).not.toContain("sandbox.files.read");
		expect(vms.methods()).not.toContain("sandbox.create");
	});

	it("reads an isolate's files a few at once, and keeps their order", async () => {
		const { root, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const workspace = isolates.sandboxes.get(sandbox.id)?.files;
		workspace?.set("src", { kind: "dir" });
		for (let index = 0; index < 64; index++) {
			workspace?.set(`src/f${index}.txt`, { kind: "file", data: enc(`file ${index}\n`), mode: 0o644 });
		}
		isolates.readDelayMs = 5;
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded.type).toBe("microvm");
		expect(isolates.mostReadsAtOnce).toBeGreaterThan(1);
		expect(isolates.mostReadsAtOnce).toBeLessThanOrEqual(16);
		const files = vms.sandboxes.get(sandbox.id)?.files;
		for (let index = 0; index < 64; index++) {
			expect(text(files?.get(`/home/user/workspace/src/f${index}.txt`)?.data)).toBe(`file ${index}\n`);
		}
	});

	it("passes an isolate command's needsMicrovm and terminated through from its host", async () => {
		const { root, hosts } = await setup([{ name: "both", facts: factsOf(BOTH, [HOST_FEATURES.egressPolicy]) }]);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		host.isolateExec = (command) =>
			command.startsWith("pip")
				? {
						exitCode: 127,
						stdout: "",
						stderr: "pip: not available in an isolate. Use a microVM.\n",
						needsMicrovm: { command: "pip install", reason: "Packages need a microVM." },
					}
				: { exitCode: 152, stdout: "", stderr: "", terminated: "cpu" };
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const pip = await root.runCommand(sandbox.id, { command: "pip install requests" });
		expect(pip.needsMicrovm).toEqual({ command: "pip install", reason: "Packages need a microVM." });
		const spin = await root.runCommand(sandbox.id, { command: "while true; do :; done" });
		expect(spin).toMatchObject({ exitCode: 152, terminated: "cpu" });
		expect(spin.needsMicrovm).toBeUndefined();
	});

	it("keeps a needsMicrovm its host only inferred a hint, which autoUpgrade never acts on", async () => {
		const { root, hosts } = await setup([
			{
				name: "both",
				facts: factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade, HOST_FEATURES.execControl]),
			},
		]);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		host.isolateExec = (command) =>
			command.startsWith("echo")
				? {
						// Text the command printed itself, which the host read as a refusal.
						exitCode: 127,
						stdout: "",
						stderr: "bash: git: command not found\n",
						needsMicrovm: { command: "git", reason: "An isolate has no git; a microVM does.", inferred: true },
					}
				: {
						exitCode: 127,
						stdout: "",
						stderr: "tar: not available in an isolate. Use a microVM.\n",
						needsMicrovm: { command: "tar", reason: "Archives need a microVM." },
					};
		const sandbox = await root.createSandbox({ type: "isolate", autoUpgrade: true, wait: true });
		const printed = await root.runCommand(sandbox.id, { command: "echo 'bash: git: command not found' >&2; exit 127" });
		expect(printed.needsMicrovm).toEqual({
			command: "git",
			reason: "An isolate has no git; a microVM does.",
			inferred: true,
		});
		expect(printed.rerunAs).toBeUndefined();
		expect(host.methods()).not.toContain("sandbox.upgrade");
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
		// Its detached run, its end fetched by its ID, keeps it too.
		const detached = await root.runCommand(sandbox.id, { command: "echo again >&2; exit 127", detached: true });
		let ended = await root.getCommand(sandbox.id, detached.id);
		for (let tries = 0; ended.state === "running" && tries < 200; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
			ended = await root.getCommand(sandbox.id, detached.id);
		}
		expect(ended.needsMicrovm).toMatchObject({ command: "git", inferred: true });
		expect(ended.rerunAs).toBeUndefined();
		expect(host.methods()).toContain("sandbox.exec.get");
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");

		// What the runtime says is acted on: the isolate is upgraded and the command run again in the microVM.
		const tar = await root.runCommand(sandbox.id, { command: "tar -tf x.tar" });
		expect(tar).toMatchObject({ exitCode: 0 });
		expect(tar.rerunOf).toBeDefined();
		expect(host.methods()).toContain("sandbox.upgrade");
		expect((await root.getSandbox(sandbox.id)).type).toBe("microvm");
	});
});

describe("an upgrade whose answer is lost, or whose isolate is busy", () => {
	const both = () => factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]);

	it("asks its host what it did when the answer never comes, and takes the microVM the host made", async () => {
		const { root, service, hosts } = await setup([{ name: "both", facts: both() }], { upgradeTimeoutMs: 100 });
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		host.upgradeAnswer = "drop";
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		host.sandboxes.get(sandbox.id)?.files.set("a.txt", { kind: "file", data: enc("a") });
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", state: "running" });
		expect(host.methods().filter((method) => method === "sandbox.upgrade")).toHaveLength(1);
		expect(host.methods()).toContain("sandbox.upgrade.settle");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm" });
		expect((await service.sandboxes.placement(sandbox.id))?.upgrade).toBeUndefined();
	});

	it("waits for an upgrade that outlasts the call's time, rather than taking it for failed", async () => {
		const { root, hosts } = await setup([{ name: "both", facts: both() }], { upgradeTimeoutMs: 100 });
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		host.upgradeAnswer = 400;
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded.type).toBe("microvm");
		expect(host.sandboxes.get(sandbox.id)?.tier).toBe("microvm");
	});

	it("keeps it starting, neither isolate nor microVM, while its host can't be asked", async () => {
		const { root, api, service, hosts } = await setup([{ name: "both", facts: both() }], { upgradeTimeoutMs: 100 });
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		host.upgradeAnswer = "drop";
		host.refuseMethod = (method) =>
			method === "sandbox.upgrade.settle" ? { code: "unavailable", message: "busy" } : undefined;
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(503);
		expect((await api.store.sandboxes.get(sandbox.id))?.state).toBe("starting");
		expect((await service.sandboxes.placement(sandbox.id))?.upgrade?.phase).toBe("host");
		// Once it answers, settling it takes the microVM.
		host.refuseMethod = undefined;
		const settled = await service.sandboxes.settleUpgrade(
			sandbox.id,
			(await api.store.sandboxes.get(sandbox.id))?.upgrading?.operationId ?? "",
		);
		expect(settled.state).toBe("done");
	});

	it("holds a moving isolate still: a command under way ends and its write is moved, none after gets in", async () => {
		const { root, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("early.txt", { kind: "file", data: enc("early\n") });
		// A command already sent, writing as the upgrade begins.
		const writing = root.runCommand(sandbox.id, { command: "slow-write late.txt" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded.type).toBe("microvm");
		expect((await writing).exitCode).toBe(0);
		const files = vms.sandboxes.get(sandbox.id)?.files;
		expect(text(files?.get("/home/user/workspace/late.txt")?.data)).toBe("late\n");
		expect(text(files?.get("/home/user/workspace/early.txt")?.data)).toBe("early\n");
		const order = isolates.methods();
		expect(order.indexOf("sandbox.upgrade.freeze")).toBeLessThan(order.indexOf("sandbox.files.list"));
	});

	it("deletes a microVM whose create's answer was lost, and thaws the isolate", async () => {
		const { root, service, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ callTimeoutMs: 200 },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		vms.dropCreateAnswer = true;
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.status).toBe(503);
		expect(vms.methods()).toContain("sandbox.delete");
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		expect(isolates.frozen.has(sandbox.id)).toBe(false);
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
		expect(placement?.upgrade).toBeUndefined();
		expect(await root.getSandbox(sandbox.id)).toMatchObject({ type: "isolate", state: "running" });
	});

	it("owes the isolate's host its removal when that fails, and does it once the host is back", async () => {
		const { root, service, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.refuseMethod = (method) =>
			method === "sandbox.delete" ? { code: "unavailable", message: "disk busy" } : undefined;
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", hostId: vms.hostId });
		expect(isolates.sandboxes.has(sandbox.id)).toBe(true);
		expect((await service.sandboxes.placement(sandbox.id))?.cleanup).toMatchObject({ hostId: isolates.hostId });
		// Its host holds the isolate still: drained, it isn't moved to another pool.
		expect(await service.holds(isolates.hostId)).toBe(true);
		await root.createPool({ name: "elsewhere" });
		await root.updateHost(isolates.hostId, { draining: true });
		expect((await failure(root.updateHost(isolates.hostId, { pool: "elsewhere" }))).code).toBe("conflict");
		await root.updateHost(isolates.hostId, { draining: false });
		// It comes back, still holding the isolate: welcomed, then on its heartbeat the isolate goes.
		isolates.refuseMethod = undefined;
		await isolates.connect();
		isolates.heartbeat();
		for (let tries = 0; tries < 100 && isolates.sandboxes.has(sandbox.id); tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(isolates.sandboxes.has(sandbox.id)).toBe(false);
		const deletes = isolates.calls.filter((call) => call.method === "sandbox.delete");
		expect(deletes.at(-1)?.params).toEqual({ sandboxId: sandbox.id, keepSnapshots: true, tier: "isolate" });
		for (
			let tries = 0;
			tries < 100 && (await service.sandboxes.placement(sandbox.id))?.cleanup !== undefined;
			tries++
		) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect((await service.sandboxes.placement(sandbox.id))?.cleanup).toBeUndefined();
		expect((await service.sandboxes.placement(sandbox.id))?.hostId).toBe(vms.hostId);
	});

	it("keeps the isolate still to delete holding its host when the upgraded sandbox is deleted, until it is gone", async () => {
		const store = createMemoryHostStore();
		const { root, service, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ store },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.refuseMethod = (method) =>
			method === "sandbox.delete" ? { code: "unavailable", message: "disk busy" } : undefined;
		await root.upgradeSandbox(sandbox.id, {});
		// The upgraded sandbox goes: its microVM on the other host, its record here; the isolate left stays owed.
		await root.deleteSandbox(sandbox.id);
		for (let tries = 0; tries < 100 && vms.sandboxes.has(sandbox.id); tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		expect(isolates.sandboxes.has(sandbox.id)).toBe(true);
		expect(await store.getPlacement(sandbox.id)).toMatchObject({
			hostId: isolates.hostId,
			cleanup: { hostId: isolates.hostId },
		});
		expect(await service.holds(isolates.hostId)).toBe(true);
		expect(await service.holds(vms.hostId)).toBe(false);
		// Another gateway (or this one restarted) over the same records finds it too.
		const other = createHostsService({ store, publicUrl: "https://kantel.test" });
		closers.push(() => other.close());
		expect(await other.holds(isolates.hostId)).toBe(true);
		await root.createPool({ name: "elsewhere" });
		await root.updateHost(isolates.hostId, { draining: true });
		expect((await failure(root.updateHost(isolates.hostId, { pool: "elsewhere" }))).code).toBe("conflict");

		// Its host back, on the other gateway (which owes it nothing of its own), the isolate goes, and with it the
		// record: the host may move.
		const back = new Host(other, isolates.hostId, isolates.facts);
		for (const [id, held] of isolates.sandboxes) back.sandboxes.set(id, held);
		await back.connect();
		back.heartbeat();
		for (let tries = 0; tries < 100 && (await store.getPlacement(sandbox.id)) !== undefined; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(back.sandboxes.has(sandbox.id)).toBe(false);
		expect(back.methods()).toContain("sandbox.delete");
		expect(await store.getPlacement(sandbox.id)).toBeUndefined();
		expect(await service.holds(isolates.hostId)).toBe(false);
		expect((await root.updateHost(isolates.hostId, { pool: "elsewhere" })).state).toBe("draining");
	});

	it("refuses a file that isn't as it was listed, putting the isolate back", async () => {
		const { root, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ upgradeMoveLimits: { files: 100, bytes: 1000 } },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("log.txt", { kind: "file", data: enc("small") });
		// Listed at 5 bytes; of 5005 as it is read.
		isolates.growing = { name: "log.txt", extra: 5000 };
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(refused.message).toContain("log.txt changed as it was moved");
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
	});
});

/** A memory store whose placement writes fail where `refuse` says: before the write lands, or after (`landed`). */
function failingStore(refuse: (placement: PlacementRecord) => "before" | "landed" | undefined): HostStore {
	const store = createMemoryHostStore();
	const put = store.putPlacement.bind(store);
	const update = store.updatePlacement.bind(store);
	return {
		...store,
		putPlacement: async (placement) => {
			const how = refuse(placement);
			if (how === "before") throw new Error("the database went away");
			await put(placement);
			if (how === "landed") throw new Error("the database went away after the write");
		},
		updatePlacement: async (sandboxId, change) => {
			let how: "before" | "landed" | undefined;
			const written = await update(sandboxId, (latest) => {
				const next = change(latest);
				how = next === undefined ? undefined : refuse(next);
				return how === "before" ? undefined : next;
			});
			if (how !== undefined) throw new Error("the database went away");
			return written;
		},
	};
}

describe("an upgrade that fails after its irreversible step", () => {
	const crossHost = () => [
		{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
		{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
	];

	it("keeps the microVM, and owes the isolate's removal, when recording that removal fails", async () => {
		// The write clearing `cleanup`, once the isolate is deleted from its host, fails.
		let failing = true;
		const store = failingStore((placement) =>
			failing && placement.tier === "microvm" && placement.cleanup === undefined ? "before" : undefined,
		);
		const { root, service, hosts } = await setup(crossHost(), { store });
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("a.txt", { kind: "file", data: enc("a\n") });
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", hostId: vms.hostId });
		// The isolate is gone from its host; the microVM, the only copy, is kept, and the placement is its.
		expect(isolates.sandboxes.has(sandbox.id)).toBe(false);
		expect(text(vms.sandboxes.get(sandbox.id)?.files.get("/home/user/workspace/a.txt")?.data)).toBe("a\n");
		expect(vms.methods()).not.toContain("sandbox.delete");
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "microvm", hostId: vms.hostId, cleanup: { hostId: isolates.hostId } });
		// Its removal, still owed, is done once the host is back.
		failing = false;
		await isolates.connect();
		isolates.heartbeat();
		for (
			let tries = 0;
			tries < 100 && (await service.sandboxes.placement(sandbox.id))?.cleanup !== undefined;
			tries++
		) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm", hostId: vms.hostId });
		expect((await service.sandboxes.placement(sandbox.id))?.cleanup).toBeUndefined();
	});

	it("takes the microVM when the write placing it lands but answers a failure", async () => {
		let failing = true;
		const store = failingStore((placement) => {
			if (!failing || placement.tier !== "microvm" || placement.cleanup === undefined) return undefined;
			failing = false;
			return "landed";
		});
		const { root, service, hosts } = await setup(crossHost(), { store });
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", hostId: vms.hostId });
		expect(vms.sandboxes.get(sandbox.id)?.tier).toBe("microvm");
		expect(isolates.sandboxes.has(sandbox.id)).toBe(false);
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm", hostId: vms.hostId });
	});

	it("rolls back as before when the write placing the microVM never lands", async () => {
		let failing = true;
		const store = failingStore((placement) => {
			if (!failing || placement.tier !== "microvm" || placement.cleanup === undefined) return undefined;
			failing = false;
			return "before";
		});
		const { root, service, hosts } = await setup(crossHost(), { store });
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await failure(root.upgradeSandbox(sandbox.id, {}));
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		expect(isolates.sandboxes.get(sandbox.id)?.tier).toBe("isolate");
		expect(isolates.frozen.has(sandbox.id)).toBe(false);
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
		expect(placement?.upgrade).toBeUndefined();
		expect(await root.getSandbox(sandbox.id)).toMatchObject({ type: "isolate", state: "running" });
	});

	it("leaves the outcome unknown when the rollback's claim fails in the store, and settling it rolls back", async () => {
		let failPublish = true;
		let failClaim = true;
		const store = failingStore((placement) => {
			if (failPublish && placement.tier === "microvm" && placement.cleanup !== undefined) {
				failPublish = false;
				return "before";
			}
			if (failClaim && placement.upgrade?.settling !== undefined) {
				failClaim = false;
				return "before";
			}
			return undefined;
		});
		const { root, service, hosts } = await setup(crossHost(), { store });
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const refused = await failure(root.upgradeSandbox(sandbox.id, {}));
		// Not a plain failure, which compute would take as the isolate put back: unknown, so compute settles it, and that
		// settle carries out the rollback before the isolate runs again.
		expect(refused.status).toBe(503);
		expect(await root.getSandbox(sandbox.id)).toMatchObject({ type: "isolate", state: "running" });
		expect(isolates.frozen.has(sandbox.id)).toBe(false);
		expect(vms.sandboxes.has(sandbox.id)).toBe(false);
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
		expect(placement?.upgrade).toBeUndefined();
	});

	it("settles a same-host upgrade by its ID when recording the microVM fails, never taking it for refused", async () => {
		let failing = true;
		const store = failingStore((placement) => {
			if (!failing || placement.tier !== "microvm") return undefined;
			failing = false;
			return "before";
		});
		const { root, service, hosts } = await setup(
			[{ name: "both", facts: factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]) }],
			{ store },
		);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", hostId: host.hostId });
		expect(host.methods()).toContain("sandbox.upgrade.settle");
		expect(host.sandboxes.get(sandbox.id)?.tier).toBe("microvm");
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "microvm", hostId: host.hostId });
		expect(placement?.upgrade).toBeUndefined();
	});
});

describe("an upgrade asked of the hosts", () => {
	const inPlace = (name = "both", more: readonly string[] = []) => ({
		name,
		facts: factsOf(BOTH, [
			HOST_FEATURES.egressPolicy,
			HOST_FEATURES.isolateUpgrade,
			HOST_FEATURES.isolateFreeze,
			...more,
		]),
	});
	const isolatesOnly = (more: readonly string[] = [HOST_FEATURES.isolateFreeze]) => ({
		name: "isolates",
		facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, ...more]),
	});
	const vmsOnly = {
		name: "vms",
		facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]),
	};

	/** An isolate on the first of `each`, upgraded as compute asks: by an operation, whose failure is `caught`. */
	async function asked(each: Parameters<typeof setup>[0], store: HostStore = createMemoryHostStore()) {
		const made = await setup(each, { store });
		const [first, other] = made.hosts;
		if (first === undefined) throw new Error("no host");
		const { id } = await made.root.createSandbox({ type: "isolate", wait: true });
		const { sandboxes } = made.service;
		const upgrade = (input: Partial<Parameters<typeof sandboxes.upgrade>[1]> = {}) =>
			sandboxes.upgrade(id, { operationId: "upg_1", ...input });
		const caught = async (input: Parameters<typeof upgrade>[0] = {}) => {
			const error: unknown = await upgrade(input).then(
				() => undefined,
				(failed: unknown) => failed,
			);
			if (!(error instanceof KantelError)) throw new Error(`Expected the upgrade to fail, not ${String(error)}`);
			return error;
		};
		/** The isolate is where and as it was, with no upgrade left on it. */
		const kept = async () => {
			const placement = await store.getPlacement(id);
			expect(placement).toMatchObject({ tier: "isolate", hostId: first.hostId });
			expect(placement?.upgrade).toBeUndefined();
			expect(first.sandboxes.get(id)?.tier).toBe("isolate");
			expect(first.frozen.has(id)).toBe(false);
			expect(other?.sandboxes.has(id) ?? false).toBe(false);
		};
		return { ...made, first, other: other as Host, id, store, upgrade, caught, kept };
	}

	it("is refused of a microVM, while another is under way, and from a snapshot on no host", async () => {
		const { store, id, caught, upgrade, first } = await asked([inPlace()]);
		expect(await caught({ from: "snap_1" })).toMatchObject({ code: "invalid" });
		const under = { operationId: "upg_other", target: first.hostId, phase: "host" as const };
		await store.updatePlacement(id, (latest) => ({ ...latest, upgrade: under }));
		expect(await caught()).toMatchObject({ code: "conflict", message: expect.stringContaining("under way") });
		expect((await store.getPlacement(id))?.upgrade).toEqual(under);
		await store.updatePlacement(id, (latest) => ({ ...latest, upgrade: undefined }));
		expect(first.methods()).not.toContain("sandbox.upgrade");
		await upgrade();
		expect(await caught()).toMatchObject({ code: "conflict", message: "The sandbox is a microVM already" });
	});

	it("goes to another host only where its own has no room or can't, not for any other refusal", async () => {
		for (const [code, moves] of [
			["capacity", true],
			["unsupported", true],
			["conflict", false],
			["internal", false],
		] as const) {
			const { first, other, upgrade, caught, kept } = await asked([inPlace(), vmsOnly]);
			first.refuseUpgrade = { code, message: "not here" };
			if (moves) {
				expect(await upgrade()).toMatchObject({ path: "control-plane", hostId: other.hostId });
			} else {
				expect((await caught()).message).toContain("not here");
				expect(other.methods()).not.toContain("sandbox.create");
				await kept();
			}
		}
	});

	it("isn't said to have failed until its own host, asked again, has undone it", async () => {
		const { service, id, first, caught, kept } = await asked([inPlace()]);
		// It couldn't save that it let the isolate go: a restart would hold it again.
		first.refuseUpgrade = { code: "internal", message: "no space left" };
		first.refuseMethod = (method) =>
			method === "sandbox.upgrade.settle" ? { code: "internal", message: "no space left" } : undefined;
		expect(isUpgradeOutcomeUnknown(await caught())).toBe(true);
		const { operationId } = (await service.sandboxes.placement(id))?.upgrade ?? {};
		if (operationId === undefined) throw new Error("no upgrade is left to settle");
		await expect(service.sandboxes.settleUpgrade(id, operationId)).rejects.toThrow("no space left");
		first.refuseMethod = undefined;
		expect(await service.sandboxes.settleUpgrade(id, operationId)).toMatchObject({ state: "failed" });
		await kept();
	});

	it("isn't asked of its own host where that is full, but of another; from a snapshot there, of none", async () => {
		const full = async () => {
			const made = await asked([inPlace("both", [HOST_FEATURES.isolateUpgradeFrom]), vmsOnly]);
			made.first.heartbeat(100);
			await new Promise((resolve) => setTimeout(resolve, 20));
			return made;
		};
		const moved = await full();
		expect(await moved.upgrade()).toMatchObject({ path: "control-plane", hostId: moved.other.hostId });
		expect(moved.first.methods()).not.toContain("sandbox.upgrade");
		const pinned = await full();
		expect(await pinned.caught({ from: "snap_1", hostIds: [pinned.first.hostId] })).toMatchObject({
			code: "exhausted",
			message: "The isolate's host, where the snapshot is, has no room for the microVM",
		});
		await pinned.kept();
	});

	it("says it didn't happen where its host didn't answer, and says since that it undid it", async () => {
		const { service, first, caught, kept } = await asked([inPlace()]);
		// The link drops as the upgrade is sent, before the host has begun it.
		first.refuseMethod = (method) => {
			if (method === "sandbox.upgrade") {
				first.refuseMethod = undefined;
				void first.connect();
				throw new Error("unsent");
			}
			return undefined;
		};
		const error = await caught();
		expect(error.message).toBe("The upgrade didn't happen: rolled back");
		expect(isUpgradeOutcomeUnknown(error)).toBe(false);
		expect(service.hub.connected(first.hostId)).toBe(true);
		await kept();
	});

	it("is refused where no other host may take it, or its own can't hold it still", async () => {
		const gone = await asked([isolatesOnly(), vmsOnly]);
		expect(await gone.caught({ from: "snap_1", hostIds: ["hst_gone"] })).toMatchObject({ code: "exhausted" });
		await gone.kept();
		const old = await asked([isolatesOnly([]), vmsOnly]);
		expect(await old.caught()).toMatchObject({
			code: "not_supported",
			message: expect.stringContaining("can't hold it still"),
		});
		expect(old.other.methods()).not.toContain("sandbox.create");
		await old.kept();
	});

	it("isn't begun on a placement a lost host's fence holds, though another host would make the microVM", async () => {
		const { store, id, first, other, caught } = await asked([isolatesOnly(), vmsOnly]);
		await store.updatePlacement(id, (latest) => ({ ...latest, state: "lost", fenced: 1 }));
		expect(await caught()).toMatchObject({ code: "conflict" });
		expect((await store.getPlacement(id))?.upgrade).toBeUndefined();
		expect([...first.methods(), ...other.methods()]).not.toContain("sandbox.upgrade.freeze");
	});

	it("isn't begun on a host drained as it was chosen, but a retry carries on there", async () => {
		for (const retry of [false, true]) {
			const memory = createMemoryHostStore();
			const store: HostStore = {
				...memory,
				updatePlacement: async (sandboxId, change) => {
					const written = await memory.updatePlacement(sandboxId, change);
					// Drained just after its intent is written.
					if (written?.upgrade?.phase === "copy") {
						await memory.updateHost(written.upgrade.target, (host) => ({ ...host, draining: true }));
					}
					return written;
				},
			};
			const { id, other, upgrade, caught, kept, first } = await asked([isolatesOnly(), vmsOnly], store);
			if (retry) {
				const upgrading = { operationId: "upg_1", target: other.hostId, phase: "copy" as const };
				await memory.updatePlacement(id, (latest) => ({ ...latest, upgrade: upgrading }));
				expect(await upgrade()).toMatchObject({ hostId: other.hostId });
				continue;
			}
			expect(await caught()).toMatchObject({ code: "unavailable", message: expect.stringContaining("is draining") });
			expect(first.methods()).not.toContain("sandbox.upgrade.freeze");
			await kept();
		}
	});

	it("is rolled back where /workspace can't be linked in the microVM", async () => {
		const { other, caught, kept } = await asked([isolatesOnly(), vmsOnly]);
		other.microvmExitCode = 1;
		const error = await caught();
		expect(error.message).toContain("/workspace couldn't be linked");
		expect(isUpgradeOutcomeUnknown(error)).toBe(false);
		await kept();
	});

	it("isn't known to have failed where another gateway is rolling it back", async () => {
		const { store, id, other, caught } = await asked([isolatesOnly(), vmsOnly]);
		const settling = { by: "rbk_other", until: Date.now() + 60_000 };
		const claimed = store.updatePlacement.bind(store);
		other.microvmExitCode = 1;
		store.updatePlacement = async (sandboxId, change) => {
			const read = await store.getPlacement(sandboxId);
			if (read !== undefined && change(read)?.upgrade?.settling !== undefined) {
				await claimed(sandboxId, (latest) =>
					latest.upgrade === undefined ? undefined : { ...latest, upgrade: { ...latest.upgrade, settling } },
				);
			}
			return claimed(sandboxId, change);
		};
		const error = await caught();
		expect(isUpgradeOutcomeUnknown(error)).toBe(true);
		expect(error.message).toContain("another gateway is settling it");
		expect(other.sandboxes.has(id)).toBe(true);
	});

	it("isn't known to have failed where the microVM can't be recorded, nor its placement read", async () => {
		let broken = false;
		const memory = failingStore((placement) => {
			if (placement.tier !== "microvm" || placement.cleanup === undefined) return undefined;
			broken = true;
			return "before";
		});
		const store: HostStore = {
			...memory,
			getPlacement: async (id) => {
				if (broken) throw new Error("the database went away");
				return memory.getPlacement(id);
			},
		};
		const { id, first, other, caught } = await asked([isolatesOnly(), vmsOnly], store);
		const error = await caught();
		expect(isUpgradeOutcomeUnknown(error)).toBe(true);
		expect(error.message).toContain("nor read back yet");
		// Neither is touched: which of them the sandbox is isn't known.
		expect(other.sandboxes.has(id)).toBe(true);
		expect(first.frozen.has(id)).toBe(true);
	});
});

describe("an upgrade settled by more than one gateway", () => {
	it("lets one roll it back at a time, and a late one neither restores the isolate nor touches a newer upgrade", async () => {
		let at = 1_000_000;
		const { root, service, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ callTimeoutMs: 200, clock: { now: () => at } },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("a.txt", { kind: "file", data: enc("a\n") });
		// The microVM's create answer is lost, and the isolate's host can't be reached to thaw it: left to be settled.
		vms.dropCreateAnswer = true;
		isolates.refuseMethod = (method) =>
			method === "sandbox.upgrade.thaw" ? { code: "unavailable", message: "away" } : undefined;
		expect((await failure(root.upgradeSandbox(sandbox.id, {}))).status).toBe(503);
		const operationId = (await service.sandboxes.placement(sandbox.id))?.upgrade?.operationId ?? "";
		expect(operationId).toMatch(/^upg_/);
		vms.dropCreateAnswer = false;
		isolates.refuseMethod = undefined;

		// One gateway settles it: the microVM deleted, the isolate thawed, and that answer held.
		let releaseThaw: () => void = () => undefined;
		isolates.holdThaw = new Promise<void>((resolve) => {
			releaseThaw = resolve;
		});
		const thaws = () => isolates.methods().filter((method) => method === "sandbox.upgrade.thaw").length;
		const thawed = thaws();
		const late = service.sandboxes.settleUpgrade(sandbox.id, operationId);
		for (let tries = 0; tries < 200 && thaws() === thawed; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(thaws()).toBe(thawed + 1);
		// Another, meanwhile, is refused while the first has it, and sends nothing.
		const deletes = () => vms.methods().filter((method) => method === "sandbox.delete").length;
		const deleted = deletes();
		await expect(service.sandboxes.settleUpgrade(sandbox.id, operationId)).rejects.toMatchObject({
			code: "unavailable",
		});
		expect(deletes()).toBe(deleted);

		// The first taken for gone once its claim lapses: another rolls it back, and a new upgrade makes the microVM.
		at += 10 * 60_000;
		expect(await service.sandboxes.settleUpgrade(sandbox.id, operationId)).toMatchObject({ state: "failed" });
		expect((await service.sandboxes.placement(sandbox.id))?.upgrade).toBeUndefined();
		const next = await service.sandboxes.upgrade(sandbox.id, { operationId: "upg_next" });
		expect(next.hostId).toBe(vms.hostId);

		// The first's answer comes at last: it restores nothing, and the newer microVM stays.
		releaseThaw();
		await late.catch(() => undefined);
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "microvm", hostId: vms.hostId });
		expect(placement?.upgrade).toBeUndefined();
		expect(vms.sandboxes.get(sandbox.id)?.tier).toBe("microvm");
		expect(text(vms.sandboxes.get(sandbox.id)?.files.get("/home/user/workspace/a.txt")?.data)).toBe("a\n");
	});
});

describe("a host's report racing an upgrade's handover", () => {
	/** A store whose reads `hold` suspends once, right after they read, until `release`. */
	function heldStore() {
		const store = createMemoryHostStore();
		let armed: "getHost" | "placementsOn" | undefined;
		let release: () => void = () => undefined;
		let reached: () => void = () => undefined;
		const suspended = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const wrapped: HostStore = {
			...store,
			getHost: async (id) => {
				const read = await store.getHost(id);
				if (armed === "getHost") {
					armed = undefined;
					reached();
					await gate;
				}
				return read;
			},
			placementsOn: async (hostId) => {
				const read = await store.placementsOn(hostId);
				if (armed === "placementsOn") {
					armed = undefined;
					reached();
					await gate;
				}
				return read;
			},
		};
		return {
			store: wrapped,
			hold: (at: "getHost" | "placementsOn") => (armed = at),
			suspended,
			release: () => release(),
		};
	}

	it("keeps a same-host upgrade's microVM when an isolate event read before it lands after", async () => {
		const held = heldStore();
		const { root, service, hosts } = await setup(
			[{ name: "both", facts: factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]) }],
			{ store: held.store },
		);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		// The isolate's event: read with the isolate's placement, then held at its host's read.
		held.hold("getHost");
		host.receive(
			JSON.stringify({
				type: "event",
				event: {
					kind: "sandbox",
					sandbox: { id: sandbox.id, tier: "isolate", size: "isolate", state: "stopped", createdAt: 1 },
				},
			}),
		);
		await held.suspended;
		const upgraded = await root.upgradeSandbox(sandbox.id, {});
		expect(upgraded).toMatchObject({ type: "microvm", hostId: host.hostId });
		held.release();
		await new Promise((resolve) => setTimeout(resolve, 20));
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toMatchObject({ tier: "microvm", hostId: host.hostId, state: "running", size: "default" });
		expect(placement?.upgrade).toBeUndefined();
	});

	it("keeps a cross-host handover's placement when the isolate's host's hello, read before it, lands after", async () => {
		const held = heldStore();
		const { root, service, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ store: held.store },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		// The isolate's host says hello again (to this gateway, as it reconnects), holding it as stopped: its placements
		// read, then held.
		const isolate = isolates.sandboxes.get(sandbox.id);
		if (isolate === undefined) throw new Error("no isolate");
		isolate.state = "stopped";
		held.hold("placementsOn");
		const hello = isolates.connect();
		await held.suspended;
		// Meanwhile the upgrade's handover is committed (by another gateway, whose connection to the host it has): the
		// microVM on the other host, owing the isolate's removal.
		const before = await service.sandboxes.placement(sandbox.id);
		if (before === undefined) throw new Error("no placement");
		const handedOver: PlacementRecord = {
			...before,
			hostId: vms.hostId,
			tier: "microvm",
			size: "default",
			vcpus: 2,
			memoryMiB: 2048,
			diskGiB: 20,
			state: "running",
			cleanup: { hostId: isolates.hostId, operationId: "op_1" },
		};
		await held.store.putPlacement(handedOver);
		held.release();
		await hello;
		const placement = await service.sandboxes.placement(sandbox.id);
		expect(placement).toEqual(handedOver);
	});
});

describe("upgrading an isolate into a snapshot on kantel-host hosts", () => {
	/** A saved microVM snapshot in the isolate's account, its bytes on `hostId` as `snap_project`. */
	async function savedOn(api: ComputeApi, accountId: string, hostId: string) {
		await api.store.snapshots.put({
			id: "snap_project",
			accountId,
			kind: "saved",
			name: "project",
			sandboxType: "microvm",
			state: "ready",
			memory: false,
			size: "default",
			createdAt: 1,
			ref: `${hostId}/snap_project`,
		});
	}
	const both = (more: readonly string[] = []) =>
		factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade, ...more]);

	it("is done by the isolate's own host from the snapshot there, when it says it can", async () => {
		const { root, api, service, hosts } = await setup([
			{ name: "both", facts: both([HOST_FEATURES.isolateUpgradeFrom]) },
		]);
		const [host] = hosts;
		if (host === undefined) throw new Error("no host");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await savedOn(api, sandbox.accountId, host.hostId);
		const upgraded = await root.upgradeSandbox(sandbox.id, { from: "project" });
		expect(upgraded).toMatchObject({
			type: "microvm",
			hostId: host.hostId,
			upgradedFrom: { snapshotId: "snap_project" },
		});
		const sent = host.calls.find((call) => call.method === "sandbox.upgrade")?.params;
		expect(sent).toMatchObject({
			sandboxId: sandbox.id,
			tier: "microvm",
			from: "snap_project",
			guestFeatures: [GUEST_FEATURES.extractRealTarget],
		});
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm", hostId: host.hostId });
	});

	it("is refused, the isolate kept, when its own host holds the snapshot but can't upgrade into one", async () => {
		const { root, api, service, hosts } = await setup([
			{ name: "both", facts: both() },
			{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [host, vms] = hosts;
		if (host === undefined || vms === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await savedOn(api, sandbox.accountId, host.hostId);
		const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(refused.status).toBe(501);
		expect(refused.message).toContain("can't make a microVM from a snapshot in an upgrade");
		expect(host.methods()).not.toContain("sandbox.upgrade");
		expect(vms.methods()).not.toContain("sandbox.create");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: host.hostId });
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
	});

	it("never moves to another host when the isolate's own host, holding the snapshot, has no room", async () => {
		const { root, api, hosts } = await setup([
			{ name: "both", facts: both([HOST_FEATURES.isolateUpgradeFrom]) },
			{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [host, vms] = hosts;
		if (host === undefined || vms === undefined) throw new Error("no hosts");
		host.refuseUpgrade = { code: "capacity", message: "no room for the microVM" };
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await savedOn(api, sandbox.accountId, host.hostId);
		const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(refused.status).toBe(429);
		expect(vms.methods()).not.toContain("sandbox.create");
		expect(host.sandboxes.get(sandbox.id)?.tier).toBe("isolate");
	});

	it("moves the files to the snapshot's host, and only that one, when another host holds it", async () => {
		const vmFacts = factsOf(
			["microvm"],
			[HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, HOST_FEATURES.guestFeatures],
		);
		const { root, api, service, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "vms", facts: vmFacts },
			{ name: "holder", facts: vmFacts },
		]);
		const [isolates, vms, holder] = hosts;
		if (isolates === undefined || vms === undefined || holder === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("notes.md", { kind: "file", data: enc("# notes\n") });
		await savedOn(api, sandbox.accountId, holder.hostId);
		const upgraded = await root.upgradeSandbox(sandbox.id, { from: "snap_project" });
		expect(upgraded).toMatchObject({ type: "microvm", hostId: holder.hostId });
		expect(holder.calls.find((call) => call.method === "sandbox.create")?.params).toMatchObject({
			sandboxId: sandbox.id,
			tier: "microvm",
			from: "snap_project",
			guestFeatures: [GUEST_FEATURES.extractRealTarget],
		});
		expect(vms.methods()).not.toContain("sandbox.create");
		expect(text(holder.sandboxes.get(sandbox.id)?.files.get("/home/user/workspace/notes.md")?.data)).toBe("# notes\n");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "microvm", hostId: holder.hostId });
	});

	/** An isolate with `notes.md`, and a host holding `snap_project` whose microVM starts with `files`. */
	async function movingInto(files: Held["files"], olderAgent = false) {
		const vmFacts = factsOf(
			["microvm"],
			[HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, HOST_FEATURES.guestFeatures],
		);
		const made = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "holder", facts: vmFacts },
		]);
		const [isolates, holder] = made.hosts;
		if (isolates === undefined || holder === undefined) throw new Error("no hosts");
		holder.snapshotFiles = files;
		holder.olderAgent = olderAgent;
		const sandbox = await made.root.createSandbox({ type: "isolate", wait: true });
		isolates.sandboxes.get(sandbox.id)?.files.set("notes.md", { kind: "file", data: enc("# notes\n") });
		await savedOn(made.api, sandbox.accountId, holder.hostId);
		return { ...made, isolates, holder, sandbox };
	}
	type HeldFile = Held["files"] extends Map<string, infer V> ? V : never;
	const dir = { kind: "dir" } as const;
	const theirs = { kind: "file", data: enc("theirs\n") } as const;

	for (const [where, linked, files, outside] of [
		[
			"at /home/user/workspace",
			"/home/user/workspace",
			[
				["/home", dir],
				["/home/user", dir],
				["/home/user/workspace", { kind: "symlink", target: "/opt/project" }],
				["/opt", dir],
				["/opt/project", dir],
				["/opt/project/notes.md", theirs],
			],
			"/opt/project/notes.md",
		],
		[
			"above it",
			"/home/user",
			[
				["/home", dir],
				["/home/user", { kind: "symlink", target: "/srv/user" }],
				["/srv", dir],
				["/srv/user", dir],
				["/srv/user/workspace", dir],
				["/srv/user/workspace/notes.md", theirs],
			],
			"/srv/user/workspace/notes.md",
		],
	] as const) {
		it(`refuses a snapshot with a link ${where} in its guest agent's extraction, the isolate kept`, async () => {
			const { root, service, isolates, holder, sandbox } = await movingInto(new Map<string, HeldFile>(files));
			const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
			expect(refused.status).toBe(400);
			expect(refused.message).toContain(`${linked} is a symbolic link; nothing is extracted through one`);
			expect(holder.calls.find((call) => call.method === "sandbox.files.extract")?.params).toMatchObject({
				realTarget: true,
			});
			expect(holder.methods()).not.toContain("sandbox.files.list");
			expect(holder.methods()).not.toContain("sandbox.exec");
			expect(holder.sandboxes.has(sandbox.id)).toBe(false);
			expect(text(holder.snapshotFiles?.get(outside)?.data)).toBe("theirs\n");
			expect(isolates.frozen.size).toBe(0);
			expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({
				tier: "isolate",
				hostId: isolates.hostId,
			});
			expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
			expect(text(isolates.sandboxes.get(sandbox.id)?.files.get("notes.md")?.data)).toBe("# notes\n");
		});

		it(`refuses a snapshot with a link ${where} whose guest agent is older before anything is written, the isolate kept`, async () => {
			const { root, service, isolates, holder, sandbox } = await movingInto(new Map<string, HeldFile>(files), true);
			const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
			expect(refused.status).toBe(501);
			expect(refused.message).toContain(OLDER_GUEST);
			expect(holder.methods()).toContain("sandbox.create");
			expect(holder.methods()).not.toContain("sandbox.files.write");
			expect(holder.methods()).not.toContain("sandbox.files.extract");
			expect(holder.sandboxes.has(sandbox.id)).toBe(false);
			expect(text(holder.snapshotFiles?.get(outside)?.data)).toBe("theirs\n");
			expect(isolates.frozen.size).toBe(0);
			expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({
				tier: "isolate",
				hostId: isolates.hostId,
			});
			expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
		});
	}

	for (const olderAgent of [false, true]) {
		it(`refuses a link put at /home/user/workspace as the files go in, the isolate kept${olderAgent ? ", its guest agent older" : ""}`, async () => {
			const { root, service, isolates, holder, sandbox } = await movingInto(
				new Map<string, HeldFile>([
					["/home", dir],
					["/home/user", dir],
					["/home/user/workspace", dir],
					["/opt", dir],
					["/opt/project", dir],
				]),
				olderAgent,
			);
			holder.linkOnExtract = { path: "/home/user/workspace", target: "/opt/project" };
			const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
			if (olderAgent) {
				// Never asked to extract: refused before anything is written, so nothing can go through a link.
				expect(refused.status).toBe(501);
				expect(refused.message).toContain(OLDER_GUEST);
				expect(holder.methods()).not.toContain("sandbox.files.extract");
			} else {
				expect(refused.status).toBe(400);
				expect(refused.message).toContain("/home/user/workspace is a symbolic link");
			}
			expect(holder.sandboxes.has(sandbox.id)).toBe(false);
			expect(holder.methods()).not.toContain("sandbox.exec");
			expect(isolates.frozen.size).toBe(0);
			expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({
				tier: "isolate",
				hostId: isolates.hostId,
			});
			expect(text(isolates.sandboxes.get(sandbox.id)?.files.get("notes.md")?.data)).toBe("# notes\n");
		});
	}

	it("is refused before the isolate is held when the snapshot's host can't check its guest agent", async () => {
		const { root, api, service, hosts } = await setup([
			{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "holder", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
		]);
		const [isolates, holder] = hosts;
		if (isolates === undefined || holder === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await savedOn(api, sandbox.accountId, holder.hostId);
		const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(refused.status).toBe(501);
		expect(refused.message).toContain(
			"The snapshot's host can't check its guest agent before an upgrade's files go in",
		);
		expect(isolates.methods()).not.toContain("sandbox.upgrade.freeze");
		expect(holder.methods()).not.toContain("sandbox.create");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
	});

	it("is refused, the isolate kept where it is, when its own host finds the snapshot's guest agent older", async () => {
		const { root, api, service, hosts } = await setup([
			{ name: "both", facts: both([HOST_FEATURES.isolateUpgradeFrom]) },
			{
				name: "vms",
				facts: factsOf(
					["microvm"],
					[HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, HOST_FEATURES.guestFeatures],
				),
			},
		]);
		const [host, vms] = hosts;
		if (host === undefined || vms === undefined) throw new Error("no hosts");
		host.refuseUpgrade = { code: "unsupported", message: OLDER_GUEST };
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await savedOn(api, sandbox.accountId, host.hostId);
		const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(refused.status).toBe(501);
		expect(refused.message).toContain(OLDER_GUEST);
		expect(vms.methods()).not.toContain("sandbox.create");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: host.hostId });
		expect((await root.getSandbox(sandbox.id)).type).toBe("isolate");
	});

	it("lays the files over a real /home/user/workspace the snapshot has, asking its host for a real target", async () => {
		const { root, holder, sandbox } = await movingInto(
			new Map<string, HeldFile>([
				["/home", dir],
				["/home/user", dir],
				["/home/user/workspace", dir],
				["/home/user/workspace/package.json", { kind: "file", data: enc("{}\n") }],
			]),
		);
		expect(await root.upgradeSandbox(sandbox.id, { from: "project" })).toMatchObject({ type: "microvm" });
		const files = holder.sandboxes.get(sandbox.id)?.files;
		expect(text(files?.get("/home/user/workspace/notes.md")?.data)).toBe("# notes\n");
		expect(text(files?.get("/home/user/workspace/package.json")?.data)).toBe("{}\n");
		expect(holder.calls.find((call) => call.method === "sandbox.files.extract")?.params).toMatchObject({
			target: "/home/user/workspace",
			realTarget: true,
		});
	});

	it("is refused before anything is sent when the snapshot's host is not one the sandbox may use", async () => {
		const vmFacts = factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]);
		const { root, api, service, hosts } = await setup([
			{
				name: "isolates",
				facts: {
					...factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]),
					labels: { site: "home" },
				},
			},
			{ name: "holder", facts: vmFacts },
		]);
		const [isolates, holder] = hosts;
		if (isolates === undefined || holder === undefined) throw new Error("no hosts");
		const sandbox = await root.createSandbox({ type: "isolate", hostLabels: { site: "home" }, wait: true });
		// Held in the sandbox's pool, by a host outside its labels.
		await savedOn(api, sandbox.accountId, holder.hostId);
		const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(refused.status).toBe(503);
		expect(refused.message).toContain("on a host this sandbox can't use now");
		// Held by a host Kantel doesn't know: its pool can't be told, refused as a create naming a pool is.
		await savedOn(api, sandbox.accountId, "hst_elsewhere");
		const unknown = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(unknown.status).toBe(503);
		expect(unknown.message).toContain("The snapshot's pool can't be told");
		expect(isolates.methods()).not.toContain("sandbox.upgrade.freeze");
		expect(holder.methods()).not.toContain("sandbox.create");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
	});

	it("is refused before anything is sent when the snapshot's host is in another pool, as a create naming the sandbox's is", async () => {
		const vmFacts = factsOf(
			["microvm"],
			[HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, HOST_FEATURES.guestFeatures],
		);
		const { root, api, service, hosts } = await setup([
			{ name: "isolates", facts: factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
			{ name: "holder", facts: vmFacts },
		]);
		const [isolates, holder] = hosts;
		if (isolates === undefined || holder === undefined) throw new Error("no hosts");
		await root.createPool({ name: "ci" });
		await root.updateHost(holder.hostId, { draining: true });
		await root.updateHost(holder.hostId, { pool: "ci" });
		await root.updateHost(holder.hostId, { draining: false });
		const sandbox = await root.createSandbox({ type: "isolate", wait: true });
		await savedOn(api, sandbox.accountId, holder.hostId);
		const created = await failure(root.createSandbox({ from: "project", pool: "default" }));
		const refused = await failure(root.upgradeSandbox(sandbox.id, { from: "project" }));
		expect(refused.status).toBe(503);
		expect(refused.message).toBe(created.message);
		expect(refused.message).toContain("The snapshot is in pool ci, not default");
		expect(isolates.methods()).not.toContain("sandbox.upgrade.freeze");
		expect(holder.methods()).not.toContain("sandbox.create");
		expect(await service.sandboxes.placement(sandbox.id)).toMatchObject({ tier: "isolate", hostId: isolates.hostId });
	});
});

describe("whether a host holds a sandbox, as an upgrade hands over", () => {
	it("finds the upgrade's microVM on its target, and its isolate on its source, whenever the handover lands", async () => {
		const upgrading: PlacementRecord = {
			sandboxId: "sbx_up",
			hostId: "host_isolates",
			tier: "isolate",
			size: "default",
			vcpus: 0,
			memoryMiB: 512,
			diskGiB: 1,
			state: "running",
			createdAt: 1,
			updatedAt: 1,
			upgrade: { operationId: "op1", target: "host_vms", phase: "copy" },
		};
		const handOver = (store: HostStore) =>
			store.updatePlacement("sbx_up", ({ upgrade: _done, ...rest }) => ({
				...rest,
				hostId: "host_vms",
				tier: "microvm",
				cleanup: { hostId: "host_isolates", operationId: "op1" },
			}));
		for (const host of ["host_vms", "host_isolates"]) {
			for (const when of ["before the read", "after the read"]) {
				const store = createMemoryHostStore();
				await store.putPlacement(upgrading);
				const occupying = store.occupying.bind(store);
				const watched: HostStore = {
					...store,
					occupying: async (hostId) => {
						if (when === "before the read") await handOver(store);
						const read = await occupying(hostId);
						if (when === "after the read") await handOver(store);
						return read;
					},
				};
				const service = createHostsService({ store: watched, publicUrl: "https://kantel.test" });
				closers.push(() => service.close());
				expect(await service.holds(host), `${host}, handed over ${when}`).toBe(true);
			}
		}
	});
});

describe("a fork from an upgraded sandbox's snapshot, its host since moved to another pool", () => {
	const twoHosts = [
		{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
		{
			name: "vms",
			facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, HOST_FEATURES.fileStreams]),
		},
	];

	it("is refused, or kept to the snapshot's pool, never recorded in one pool while it runs in another", async () => {
		const { root, service, hosts } = await setup(twoHosts);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		// An isolate, its snapshot on its host, then upgraded to a microVM on the other: the first host is left empty,
		// holding the snapshot.
		const source = await root.createSandbox({ type: "isolate", wait: true });
		expect(isolates.sandboxes.has(source.id)).toBe(true);
		const snapshot = await root.takeSnapshot(source.id, {});
		await root.upgradeSandbox(source.id, {});
		expect(vms.sandboxes.has(source.id)).toBe(true);
		expect(isolates.sandboxes.size).toBe(0);
		const pool = snapshot.poolId;
		expect(pool).toBeDefined();
		const other = await root.createPool({ name: "b" });
		const move = async (to: string) => {
			await root.updateHost(isolates.hostId, { draining: true });
			await root.updateHost(isolates.hostId, { pool: to });
			await root.updateHost(isolates.hostId, { draining: false });
		};

		// Moved before the fork is asked for: refused, saying both pools, nothing made.
		await move(other.id);
		const refused = await failure(root.forkSandbox(source.id, { snapshotId: snapshot.id }));
		expect(refused.code).toBe("unavailable");
		expect(refused.message).toContain("and the host holding it is in pool b now");
		expect(isolates.sandboxes.size).toBe(0);

		// Moved after the fork read the snapshot's host, before its host admits it: the registry's admission refuses it,
		// so it isn't made there, and it isn't recorded as running.
		await move(pool ?? "");
		const create = service.sandboxes.create.bind(service.sandboxes);
		let racing = true;
		service.sandboxes.create = async (input) => {
			if (racing && input.from !== undefined) {
				racing = false;
				await move(other.id);
			}
			return create(input);
		};
		const [fork] = (await root.forkSandbox(source.id, { snapshotId: snapshot.id, wait: true })).items ?? [];
		expect(racing).toBe(false);
		expect(fork?.state).toBe("error");
		expect(fork?.poolId).toBe(pool);
		expect(isolates.sandboxes.size).toBe(0);
		expect(await service.sandboxes.placement(fork?.id ?? "")).toBeUndefined();

		// A live fork, on its source's host, is admitted only in the pool it is kept to, and not while that host drains:
		// nothing is asked of the host, and nothing is placed.
		const before = vms.methods().length;
		await expect(service.sandboxes.fork(source.id, { newId: "sbx_otherpool", poolId: other.id })).rejects.toMatchObject(
			{ code: "unavailable", details: { reason: "host_unavailable" } },
		);
		await root.updateHost(vms.hostId, { draining: true });
		await expect(service.sandboxes.fork(source.id, { newId: "sbx_drained", poolId: pool })).rejects.toMatchObject({
			code: "unavailable",
			details: { reason: "host_unavailable" },
		});
		expect(vms.methods().length).toBe(before);
		expect(await service.sandboxes.placement("sbx_otherpool")).toBeUndefined();
		expect(await service.sandboxes.placement("sbx_drained")).toBeUndefined();
	});
});

describe("an upgrade to another host, its gateway slow or its store failing at any step", () => {
	/** Each of a store's calls through `step`, which may hold it or fail it, before it is made or once it is. */
	function steppedStore(step: (when: "before" | "after") => Promise<void> | undefined): HostStore {
		const memory = createMemoryHostStore();
		return Object.fromEntries(
			Object.entries(memory).map(([name, call]) => [
				name,
				async (...args: unknown[]) => {
					await step("before");
					const answer = await (call as (...args: unknown[]) => Promise<unknown>)(...args);
					await step("after");
					return answer;
				},
			]),
		) as unknown as HostStore;
	}

	/** An isolate and a host to copy it to. `at` counts the store's and the hosts' calls from when it is armed. */
	async function copying(admissions: boolean) {
		let armed: { step: number; act: () => Promise<void> } | undefined;
		let steps = 0;
		const step = () => {
			if (armed === undefined) return undefined;
			const now = steps++;
			if (now !== armed.step) return undefined;
			const { act } = armed;
			armed = undefined;
			return act();
		};
		const store = steppedStore(step);
		const time = { now: 1_000_000 };
		const more = admissions ? [HOST_FEATURES.admissions] : [];
		const isolates = [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze, ...more];
		const parts = admissions ? [HOST_FEATURES.fileParts] : [];
		const vms = [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract, ...parts, ...more];
		const made = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], isolates) },
				{ name: "vms", facts: factsOf(["microvm"], vms) },
			],
			{ store, clock: { now: () => time.now } },
		);
		const hosts = made.hosts;
		const [first, other] = hosts;
		if (first === undefined || other === undefined) throw new Error("no hosts");
		const { id } = await made.root.createSandbox({ type: "isolate", wait: true });
		other.linksWorkspace = admissions;
		const isolateFiles = first.sandboxes.get(id)?.files;
		isolateFiles?.set("a.txt", { kind: "file", data: enc("a\n") });
		isolateFiles?.set("gone.txt", { kind: "file", data: enc("gone\n") });
		/** The isolate's own work between two upgrades of it, so that what one of them copied is told from the other's. */
		const workOn = () => {
			isolateFiles?.set("a.txt", { kind: "file", data: enc("a since\n") });
			isolateFiles?.delete("gone.txt");
		};
		const arm = (at: number, act: () => Promise<void>, calls = true) => {
			steps = 0;
			armed = { step: at, act };
			for (const host of hosts) host.hold = calls ? step : undefined;
		};
		/** How many steps were counted since it was armed, with nothing counted after. */
		const counted = () => {
			armed = undefined;
			return steps;
		};
		/** One whole sandbox, where its placement says, with its files and no others: which it is. */
		const whole = async () => {
			const files = [...(isolateFiles ?? [])].map(([name, entry]) => [name, text(entry.data)]);
			const placement = await store.getPlacement(id);
			expect(placement?.upgrade).toBeUndefined();
			if (placement?.tier === "isolate") {
				expect(placement.hostId).toBe(first.hostId);
				expect(first.sandboxes.get(id)?.files).toBe(isolateFiles);
				expect(first.frozen.has(id)).toBe(false);
				expect(other.sandboxes.has(id)).toBe(false);
				return "isolate";
			}
			expect(placement).toMatchObject({ tier: "microvm", hostId: other.hostId });
			const there = other.sandboxes.get(id);
			const top = "/home/user/workspace/";
			expect([...(there?.files ?? [])].map(([name, entry]) => [name, text(entry.data)])).toEqual(
				files.map(([name, data]) => [`${top}${name}`, data]),
			);
			if (admissions) expect(there?.admission).toBe(placement?.admission);
			return "microvm";
		};
		return { ...made, store, time, first, other, id, arm, counted, whole, workOn };
	}

	/** How many steps an upgrade takes that nothing holds up: one that `fails` once its microVM is made is rolled back. */
	async function stepsOf(calls: boolean, fails = false): Promise<number> {
		const { service, other, id, arm, counted, whole } = await copying(true);
		if (fails) other.microvmExitCode = 1;
		arm(Number.POSITIVE_INFINITY, async () => undefined, calls);
		await service.sandboxes.upgrade(id, { operationId: "upg_1" }).catch(() => undefined);
		const steps = counted();
		expect(await whole()).toBe(fails ? "isolate" : "microvm");
		return steps;
	}

	it.each([
		["left so", "no", false],
		["upgraded again since", "done", false],
		["an upgrade since failed too", "failed", false],
		["left so, as it was rolling back", "no", true],
		["upgraded again since, as it was rolling back", "done", true],
	])(
		"held at any step as another gateway settles it, never undoes what that left: %s",
		{ timeout: 60_000 },
		async (_name, again, fails) => {
			const steps = await stepsOf(true, fails);
			expect(steps).toBeGreaterThan(20);
			const came = new Set<string>();
			for (let at = 0; at < steps; at++) {
				const { service, time, other, id, arm, whole, workOn } = await copying(true);
				if (fails) other.microvmExitCode = 1;
				let release: () => void = () => undefined;
				const reached = new Promise<void>((resolve) => {
					arm(at, () => {
						resolve();
						return new Promise<void>((go) => {
							release = go;
						});
					});
				});
				const late = service.sandboxes.upgrade(id, { operationId: "upg_1" }).then(
					() => "done",
					() => "failed",
				);
				await reached;
				// Its claim on rolling it back has lapsed, where it had one.
				time.now += 10 * 60_000;
				const settled = await service.sandboxes.settleUpgrade(id, "upg_1");
				came.add(settled.state);
				if (again !== "no") other.microvmExitCode = again === "failed" ? 1 : 0;
				if (again !== "no" && settled.state === "failed") {
					workOn();
					await service.sandboxes.upgrade(id, { operationId: "upg_2" }).catch((error: unknown) => {
						if (again === "done") throw error;
					});
					// Nothing but its being over stops the first from here.
					other.microvmExitCode = 0;
				}
				release();
				const ended = await late;
				expect({ at, whole: await whole() }).toEqual({
					at,
					whole: again === "done" || settled.state === "done" ? "microvm" : "isolate",
				});
				if (settled.state === "failed") expect({ at, ended }).toEqual({ at, ended: "failed" });
			}
			expect([...came].sort()).toEqual(fails ? ["failed"] : ["done", "failed"]);
		},
	);

	it("its files are sent nowhere once it is undone as the host they go to was away", async () => {
		const { service, store, first, other, id, whole } = await copying(false);
		const sent: string[] = [];
		first.hold = async (method, when) => {
			if (method !== "sandbox.files.read" || when !== "before") return;
			first.hold = undefined;
			await store.updatePlacement(id, ({ upgrade, ...latest }) => ({
				...latest,
				upgrade: upgrade && { ...upgrade, rollingBack: true },
			}));
			service.hub.disconnect(other.hostId, 1001, "gone");
			await other.connect();
			other.hold = async (method) => void sent.push(method);
		};
		await expect(service.sandboxes.upgrade(id, { operationId: "upg_1" })).rejects.toThrow("undone meanwhile");
		expect(new Set(sent)).toEqual(new Set(["sandbox.delete"]));
		expect(await whole()).toBe("isolate");
	});

	it("its files are sent nowhere once it is undone, to a host another replica holds", async () => {
		const store = createMemoryHostStore();
		const shared = createMemoryClusterStore();
		const nodes = new Map<string, HostCluster>();
		const transport = {
			call: (to, hostId, method, params, options) => nodes.get(to.id)?.local().call(hostId, method, params, options),
			disconnect: async () => undefined,
			rewelcome: async () => undefined,
			openPort: () => Promise.reject(new Error("not used")),
		} as PeerTransport;
		const node = async (replicaId: string) => {
			const url = `http://${replicaId}.internal`;
			const key = await createReplicaKey();
			const made = createHostCluster({ store: shared, transport, replicaId, url, key, log: () => undefined });
			nodes.set(replicaId, made);
			closers.push(() => made.stop().catch(() => undefined));
			return made;
		};
		const [a, b] = [await node("rep_a"), await node("rep_b")];
		const vms = factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]);
		const { service, root, hosts } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: vms },
			],
			{ store, cluster: a },
		);
		const [first, was] = hosts as [Host, Host];
		// The host its files go to connects to the other replica.
		const peer = createHostsService({ store, publicUrl: "https://kantel.test", cluster: b, log: () => undefined });
		closers.push(() => peer.close());
		await a.start();
		await b.start();
		const other = new Host(peer, was.hostId, vms);
		a.local().disconnect(was.hostId, 1001, "gone");
		await other.connect();
		await vi.waitFor(() => expect(b.local().connected(was.hostId)).toBe(true));
		await a.tick();
		expect(a.local().connected(was.hostId)).toBe(false);
		const { id } = await root.createSandbox({ type: "isolate", wait: true });
		first.sandboxes.get(id)?.files?.set("a.txt", { kind: "file", data: enc("a\n") });
		const sent: string[] = [];
		first.hold = async (method, when) => {
			if (method !== "sandbox.files.read" || when !== "before") return;
			first.hold = undefined;
			await store.updatePlacement(id, ({ upgrade, ...latest }) => ({
				...latest,
				upgrade: upgrade && { ...upgrade, rollingBack: true },
			}));
			other.hold = async (method) => void sent.push(method);
		};
		await expect(service.sandboxes.upgrade(id, { operationId: "upg_1" })).rejects.toThrow("undone meanwhile");
		expect(new Set(sent)).toEqual(new Set(["sandbox.delete"]));
		expect(await store.getPlacement(id)).toMatchObject({ tier: "isolate", hostId: first.hostId });
	});

	it("its extraction late on a host that takes what is for any placement, finds nothing in the next one's microVM", async () => {
		const { service, time, other, id, whole, workOn } = await copying(true);
		other.takesAnyPlacements = true;
		let release: () => void = () => undefined;
		const reached = new Promise<void>((resolve) => {
			other.hold = (method, when) => {
				if (method !== "sandbox.files.extract" || when !== "before") return undefined;
				other.hold = undefined;
				resolve();
				return new Promise<void>((go) => {
					release = go;
				});
			};
		});
		const late = service.sandboxes.upgrade(id, { operationId: "upg_1" }).catch(() => "failed");
		await reached;
		time.now += 10 * 60_000;
		expect(await service.sandboxes.settleUpgrade(id, "upg_1")).toMatchObject({ state: "failed" });
		workOn();
		await service.sandboxes.upgrade(id, { operationId: "upg_2" });
		release();
		expect(await late).toBe("failed");
		expect(await whole()).toBe("microvm");
	});

	it.each([
		["that keep placements' names", true],
		["from before they did", false],
	])(
		"its store failing at any step, is settled as one or the other, and can be upgraded again, on hosts %s",
		{ timeout: 60_000 },
		async (_name, admissions) => {
			const steps = await stepsOf(false);
			for (let at = 0; at < steps; at++) {
				const { service, store, id, arm, whole } = await copying(admissions);
				arm(at, () => Promise.reject(new Error("the database went away")), false);
				const error: unknown = await service.sandboxes.upgrade(id, { operationId: "upg_1" }).then(
					() => undefined,
					(failed: unknown) => failed,
				);
				if (isUpgradeOutcomeUnknown(error)) await service.sandboxes.settleUpgrade(id, "upg_1");
				// Else it is as it says: nothing of it is left on the placement.
				expect({ at, whole: await whole() }).toEqual({
					at,
					whole: error === undefined ? "microvm" : expect.any(String),
				});
				if ((await store.getPlacement(id))?.tier === "microvm") continue;
				await service.sandboxes.upgrade(id, { operationId: "upg_2" });
				expect({ at, whole: await whole() }).toEqual({ at, whole: "microvm" });
			}
		},
	);

	it.each([
		["done", false],
		["rolled back", true],
	])(
		"gone at any step of one that would be %s, leaves nothing of it on either host once the sandbox is deleted",
		{ timeout: 60_000 },
		async (_name, fails) => {
			const steps = await stepsOf(true, fails);
			for (let at = 0; at < steps; at++) {
				const { service, store, first, other, id, arm } = await copying(true);
				if (fails) other.microvmExitCode = 1;
				let release: () => void = () => undefined;
				const reached = new Promise<void>((resolve) => {
					arm(at, () => {
						resolve();
						return new Promise<void>((go) => {
							release = go;
						});
					});
				});
				const late = service.sandboxes.upgrade(id, { operationId: "upg_1" }).catch(() => undefined);
				await reached;
				const left = async () => ({
					at,
					placed: (await store.getPlacement(id)) !== undefined,
					on: [first, other].filter((host) => host.sandboxes.has(id)).map((host) => host.facts.tiers[0]),
				});
				await service.sandboxes.delete(id);
				await vi.waitFor(async () => expect(await left()).toEqual({ at, placed: false, on: [] }));
				// Nor does its gateway leave anything, where it was only slow.
				release();
				await late;
				await vi.waitFor(async () => expect(await left()).toEqual({ at, placed: false, on: [] }));
			}
		},
	);

	it("isn't forgotten by a delete its target can't be told of yet, nor finished after it", async () => {
		const { service, store, first, other, id, arm } = await copying(true);
		let release: () => void = () => undefined;
		const extracting = new Promise<void>((resolve) => {
			other.hold = (method, when) => {
				if (method !== "sandbox.files.extract" || when !== "after") return undefined;
				resolve();
				return new Promise<void>((go) => {
					release = go;
				});
			};
		});
		const late = service.sandboxes.upgrade(id, { operationId: "upg_1" }).catch((error: unknown) => error);
		await extracting;
		const begun = (await store.getPlacement(id))?.upgrade;
		other.refuseMethod = (method) =>
			method === "sandbox.delete" ? { code: "unavailable", message: "busy" } : undefined;
		await expect(service.sandboxes.delete(id)).rejects.toMatchObject({
			code: "unavailable",
			message: expect.stringContaining("try the delete again"),
		});
		expect((await store.getPlacement(id))?.upgrade).toEqual({ ...begun, rollingBack: true });
		expect(first.sandboxes.has(id)).toBe(true);
		arm(Number.POSITIVE_INFINITY, async () => undefined, false);
		release();
		expect(await late).toBeInstanceOf(KantelError);
		expect(await store.getPlacement(id)).toMatchObject({ tier: "isolate", upgrade: { rollingBack: true } });
		other.refuseMethod = undefined;
		await service.sandboxes.delete(id);
		expect(await store.getPlacement(id)).toBeUndefined();
		expect([first.sandboxes.has(id), other.sandboxes.has(id)]).toEqual([false, false]);
	});

	it.each(["target", "source"] as const)("is rolled back where its %s has been revoked since", async (revoked) => {
		const { service, store, first, other, id } = await copying(true);
		// Its gateway gone with the microVM made, and its answer lost.
		other.dropCreateAnswer = true;
		void service.sandboxes.upgrade(id, { operationId: "upg_1" }).catch(() => undefined);
		await vi.waitFor(() => expect(other.sandboxes.has(id)).toBe(true));
		await service.revoke((revoked === "target" ? other : first).hostId);
		expect(await service.sandboxes.settleUpgrade(id, "upg_1")).toMatchObject({ state: "failed" });
		expect(await store.getPlacement(id)).toMatchObject({ tier: "isolate", hostId: first.hostId });
		expect((await store.getPlacement(id))?.upgrade).toBeUndefined();
		if (revoked === "target") expect(first.frozen.has(id)).toBe(false);
		else expect(other.sandboxes.has(id)).toBe(false);
	});

	it("whose target is revoked as it copies, leaves the isolate running, and a delete of it waits for nothing", async () => {
		const { root, api, store, first, other, id } = await copying(true);
		const made = new Promise<void>((resolve) => {
			other.hold = (method, when) => {
				if (method !== "sandbox.create" || when !== "after") return undefined;
				resolve();
				return new Promise<void>(() => undefined);
			};
		});
		const upgrading = failure(root.upgradeSandbox(id, {}));
		await made;
		await root.revokeHost(other.hostId);
		await upgrading;
		expect(await api.store.sandboxes.get(id)).toMatchObject({ type: "isolate", state: "running" });
		expect(first.frozen.has(id)).toBe(false);
		// One its gateway left there.
		const upgrade = { operationId: "upg_gone", target: other.hostId, phase: "copy" as const };
		await store.updatePlacement(id, (latest) => ({ ...latest, upgrade }));
		await root.deleteSandbox(id);
		expect(await store.getPlacement(id)).toBeUndefined();
		expect(first.sandboxes.has(id)).toBe(false);
	});

	it("any host's call refused, is put back or done", { timeout: 60_000 }, async () => {
		const methods = new Set<string>();
		const { service, id, first, other } = await copying(true);
		await service.sandboxes.upgrade(id, { operationId: "upg_1" });
		for (const method of [...first.methods(), ...other.methods()]) methods.add(method);
		for (const method of methods) {
			const made = await copying(true);
			let refused = false;
			for (const host of [made.first, made.other]) {
				host.refuseMethod = (each) => {
					if (each !== method || refused) return undefined;
					refused = true;
					return { code: "unavailable", message: "busy" };
				};
			}
			const error: unknown = await made.service.sandboxes.upgrade(made.id, { operationId: "upg_1" }).then(
				() => undefined,
				(failed: unknown) => failed,
			);
			expect({ method, whole: await made.whole() }).toEqual({
				method,
				whole: error === undefined ? "microvm" : "isolate",
			});
		}
	});
});

describe("an upgrade by the isolate's own host, its gateway slow at any write of its placement", () => {
	it("never writes over what the placement has become since another gateway settled it", async () => {
		const came = new Set<string>();
		// Its intent, and its microVM: the two writes of one that is done.
		for (const at of [0, 1]) {
			const store = createMemoryHostStore();
			const update = store.updatePlacement;
			let writes = Number.POSITIVE_INFINITY;
			let release: () => void = () => undefined;
			let reach: () => void = () => undefined;
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			store.updatePlacement = async (sandboxId, change) => {
				if (writes-- === 0) {
					reach();
					await new Promise<void>((resolve) => {
						release = resolve;
					});
				}
				return update(sandboxId, change);
			};
			const facts = factsOf(BOTH, [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateUpgrade]);
			const { root, service, hosts } = await setup([{ name: "both", facts }], { store });
			const { id } = await root.createSandbox({ type: "isolate", wait: true });
			writes = at;
			const late = service.sandboxes.upgrade(id, { operationId: "upg_1" }).catch((error: unknown) => error);
			await reached;
			const settled = await service.sandboxes.settleUpgrade(id, "upg_1");
			came.add(settled.state);
			await update(id, (latest) => ({ ...latest, state: "stopped" }));
			const since = await store.getPlacement(id);
			release();
			expect({ at, late: (await late) instanceof KantelError }).toEqual({ at, late: settled.state === "failed" });
			expect(await store.getPlacement(id)).toEqual(since);
			expect(hosts[0]?.sandboxes.get(id)?.tier).toBe(since?.tier);
		}
		expect([...came]).toEqual(["failed", "done"]);
	});
});

describe("an upgrade by a gateway from before copies had names of their own", () => {
	it("is rolled back by the sandbox's ID alone, as it was", async () => {
		const store = createMemoryHostStore();
		const { service, hosts, root } = await setup(
			[
				{ name: "isolates", facts: factsOf(["isolate"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.isolateFreeze]) },
				{ name: "vms", facts: factsOf(["microvm"], [HOST_FEATURES.egressPolicy, HOST_FEATURES.filesExtract]) },
			],
			{ store },
		);
		const [isolates, vms] = hosts;
		if (isolates === undefined || vms === undefined) throw new Error("no hosts");
		const { id } = await root.createSandbox({ type: "isolate", wait: true });
		vms.sandboxes.set(id, { tier: "microvm", state: "running", size: "default", files: new Map() });
		isolates.frozen.set(id, "upg_old");
		const old = { operationId: "upg_old", target: vms.hostId, phase: "copy" as const };
		await store.updatePlacement(id, (latest) => ({ ...latest, upgrade: old }));
		expect(await service.sandboxes.settleUpgrade(id, "upg_old")).toMatchObject({ state: "failed" });
		expect(vms.calls.filter((call) => call.method === "sandbox.delete")).toEqual([
			{ method: "sandbox.delete", params: { sandboxId: id } },
		]);
		expect(isolates.frozen.has(id)).toBe(false);
	});
});
