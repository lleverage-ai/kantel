// Nothing of a sandbox is sent to a host unless its placement, as it is right then, is the one it was to be sent for: there,
// by that admission, neither lost nor fenced. Whatever carries it, and however what sends it came to wait.
import type { BootOptions } from "@kantel/compute";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostBackend, hostOfPlacement } from "../src/backend.ts";
import type { PortRouter } from "../src/ports.ts";
import { FILE_STREAM_WINDOW_BYTES, HOST_FEATURES, type HostSandbox } from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore, type PlacementRecord } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { heldStore } from "./barrier.ts";
import { FakeHost } from "./fake-host.ts";

const ID = "sbx-sent";
const PRIVATE = "for its own host alone";
const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

async function setup() {
	const store = createMemoryHostStore();
	const { store: through, hold, quiet } = heldStore(store);
	const service = createHostsService({ store: through, publicUrl: "https://kantel.test", log: () => undefined });
	closers.push(() => service.close());
	const backend = createHostBackend({
		hosts: service,
		publicUrl: "https://kantel.test",
		tickets: createTunnelTickets(createMemoryRelayStore()),
	});
	const join = async () => {
		const token = await service.createJoinToken({ name: "box" });
		const { hostId } = await service.register({ token: token.token });
		const host = new FakeHost(service, hostId, [
			HOST_FEATURES.admissions,
			HOST_FEATURES.fileStreams,
			HOST_FEATURES.fileParts,
			HOST_FEATURES.sandboxEnv,
			HOST_FEATURES.execControl,
			HOST_FEATURES.stickyDisks,
		]);
		host.connect();
		await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
		return host;
	};
	const host = await join();
	await service.sandboxes.create({ sandboxId: ID, tier: "microvm" });
	const held = host.sandboxes.get(ID) as HostSandbox;
	host.files.set("/f", new TextEncoder().encode(PRIVATE));
	const drop = () => service.hub.disconnect(host.hostId, 1001, "gone");
	const connects = async (...sandboxes: HostSandbox[]) => {
		host.sandboxes.clear();
		host.connect(sandboxes);
		await vi.waitFor(() => expect(service.hub.connected(host.hostId)).toBe(true));
	};
	const change = (next: Partial<PlacementRecord>) =>
		store.updatePlacement(ID, (latest) => ({ ...latest, ...next, updatedAt: latest.updatedAt + 1 }));
	/** What the host was sent since: each call, and the bytes of any stream. */
	const since = () => {
		const [calls, frames] = [host.calls.length, host.binary.length];
		return () => [
			...host.calls.slice(calls).map(({ method }) => method),
			...host.binary.slice(frames).map(() => "bytes"),
		];
	};
	const { fileStreams, fileParts, keptCommands } = backend;
	const bytes = new TextEncoder().encode(PRIVATE);
	const body = () => new Blob([bytes]).stream() as ReadableStream<Uint8Array>;
	const sink = { data: () => undefined, end: () => undefined };
	/** Everything that carries something of a sandbox to its host. */
	const sends = {
		"a command": () => backend.exec(ID, { command: "env", env: { TOKEN: PRIVATE }, commandId: "cmd_1" }),
		"a command a router found": async () => {
			const at = hostOfPlacement(await service.sandboxes.placement(ID));
			const found = at?.gone === true ? {} : { hostId: at?.hostId, placed: at?.placed };
			return backend.exec(ID, { command: "env", env: { TOKEN: PRIVATE }, ...found });
		},
		"a command's result": () => keptCommands.result(ID, "cmd_1"),
		"its environment": () => backend.updateEnv(ID, { TOKEN: PRIVATE }),
		"a start": () => service.sandboxes.call(ID, "sandbox.start", { env: { TOKEN: PRIVATE } }),
		"a boot": () =>
			backend.start(ID, { env: { TOKEN: PRIVATE }, eligibleHosts: [host.hostId] } as unknown as BootOptions),
		"a stop": () => backend.stop(ID, { keepMemory: false }),
		"a snapshot": () => backend.takeSnapshot(ID),
		"a disk's commit": () => backend.commitStickyDisk(ID, "dsk_1", "v1"),
		"an SSH key": () => backend.openSsh(ID, { ttlMinutes: 5 }),
		"a browser": () => backend.openBrowser(ID, { ttlMinutes: 5, viewOnly: false }),
		"a file whole": () => backend.writeFile(ID, "/f", bytes),
		"a file streamed in": () => fileStreams.write(ID, "/f", body()),
		"a file streamed out": () => fileStreams.read(ID, "/f"),
		"a file's part": () => fileParts.write(ID, "/f", "upload-1", 0, body()),
		"a file's parts made one": () => fileParts.complete(ID, "/f", "upload-1", bytes.length, "0".repeat(64)),
		"a port": () => service.sandboxes.openPort(ID, 8080, sink),
	};
	return { store, service, backend, host, join, held, hold, quiet, drop, connects, change, since, sends, sink };
}

type Sends = Awaited<ReturnType<typeof setup>>["sends"];
const KINDS: readonly (keyof Sends)[] = [
	"a command",
	"a command a router found",
	"a command's result",
	"its environment",
	"a start",
	"a boot",
	"a stop",
	"a snapshot",
	"a disk's commit",
	"an SSH key",
	"a browser",
	"a file whole",
	"a file streamed in",
	"a file streamed out",
	"a file's part",
	"a file's parts made one",
	"a port",
];
const outcome = (work: Promise<unknown>) =>
	work.then(
		() => "sent",
		(error: Error) => error.message,
	);

describe.each(KINDS)("%s", (kind) => {
	it("is sent nowhere for a sandbox its host hasn't, or that a lost host's fence holds, and is once it is there", async () => {
		const { sends, change, since } = await setup();
		for (const gone of [{ state: "lost" }, { state: "running", fenced: 1 }]) {
			await change(gone);
			const sent = since();
			expect(await outcome(sends[kind]())).toBe("The sandbox's host no longer has it");
			expect(sent()).toEqual([]);
			await change({ state: "running", fenced: undefined });
		}
		const sent = since();
		await outcome(sends[kind]());
		expect(sent().length).toBeGreaterThan(0);
	});

	it.each([
		{ as: "without the sandbox", why: "no longer has it" },
		// Its fence deleted it there as it came back, and its placement went.
		{ as: "once it is fenced", why: "No such sandbox" },
		{ as: "once it has moved", why: "moved to another host" },
		{ as: "once it was made again there", why: "was made again" },
		{ as: "once it is deleted", why: "No such sandbox" },
	])("that waited for its host is sent nowhere where the host is back $as", async ({ as, why }) => {
		const { sends, store, held, hold, quiet, drop, connects, change, since } = await setup();
		const sent = since();
		// Its placement read, and its host gone before anything is sent.
		const at = hold("getPlacement");
		const sending = outcome(sends[kind]());
		await at.entered;
		drop();
		at.open();
		// It is waiting: what follows is not what it read.
		await quiet();
		if (as === "once it is fenced") await change({ state: "lost", fenced: 1 });
		if (as === "once it has moved") await change({ hostId: "host_other" });
		if (as === "once it was made again there") await change({ admission: "adm_next", createdAt: 5 });
		if (as === "once it is deleted") await store.removePlacement(ID);
		const back = as === "without the sandbox" || as === "once it is deleted" ? [] : [held];
		await connects(...(as === "once it was made again there" ? [{ ...held, admission: "adm_next" }] : back));
		expect(await sending).toContain(why);
		// The fence's own delete, which is what a fence is for, aside.
		expect(sent().filter((method) => method !== "sandbox.delete")).toEqual([]);
	});
});

describe("what a wait of its own holds up", () => {
	const again = { admission: "adm_next", createdAt: 5 };
	/** The host connects with another made under the sandbox's ID. */
	const madeAgain = async ({ change, connects, drop, held }: Awaited<ReturnType<typeof setup>>) => {
		drop();
		await change(again);
		await connects({ ...held, admission: again.admission });
	};

	it("is a snapshot of the sandbox it was asked of, never of one made there as its bytes were reserved", async () => {
		for (const replaced of [true, false]) {
			const made = await setup();
			const sent = made.since();
			const saving = outcome(
				made.backend.takeSnapshot(ID, {
					reserve: async () => {
						if (replaced) return madeAgain(made);
						made.drop();
						await made.connects(made.held);
					},
				}),
			);
			expect((await saving).includes("was made again")).toBe(replaced);
			expect(sent().includes("snapshot.save")).toBe(!replaced);
		}
	});

	it("is a boot of the sandbox it was asked of, never of one made there as it was prepared", async () => {
		for (const replaced of [true, false]) {
			const made = await setup();
			const ports = {
				forget: async () => {
					if (replaced) return madeAgain(made);
					made.drop();
					await made.connects(made.held);
				},
			} as unknown as PortRouter;
			const backend = createHostBackend({
				hosts: made.service,
				publicUrl: "https://kantel.test",
				tickets: createTunnelTickets(createMemoryRelayStore()),
				ports,
			});
			const sent = made.since();
			const how = { env: { TOKEN: PRIVATE }, eligibleHosts: [made.host.hostId] } as unknown as BootOptions;
			expect((await outcome(backend.start(ID, how))).includes("was made again")).toBe(replaced);
			expect(sent().includes("sandbox.start")).toBe(!replaced);
		}
	});

	it("is a stop of the sandbox it was asked of, never of one made there as it was to be sent again", async () => {
		const made = await setup();
		const { backend, host, drop } = made;
		let stops = 0;
		host.hold = (method) => {
			if (method !== "sandbox.stop") return undefined;
			stops += 1;
			queueMicrotask(drop);
			return new Promise(() => undefined);
		};
		const stopping = outcome(backend.stop(ID, { keepMemory: false, waitForHost: true }));
		await vi.waitFor(() => expect(stops).toBe(1));
		await made.change(again);
		await made.connects({ ...made.held, admission: again.admission });
		expect(await stopping).not.toBe("sent");
		expect(stops).toBe(1);
	});
});

describe("what waited for something, its host connected here all along,", () => {
	/** How the sandbox's placement changes without its host connecting again, and what is said of it then. */
	const changes: readonly { readonly as: string; readonly to: Partial<PlacementRecord>; readonly why: string }[] = [
		{ as: "moved", to: { hostId: "host_other" }, why: "moved to another host" },
		{ as: "was made again", to: { admission: "adm_next", createdAt: 5 }, why: "was made again" },
		{ as: "was fenced", to: { fenced: 1 }, why: "no longer has it" },
	];

	it.each(changes)(
		"is a snapshot, sent nowhere once its sandbox $as as its bytes were reserved",
		async ({ to, why }) => {
			const { backend, change, since } = await setup();
			const sent = since();
			const reserve = async () => void (await change(to));
			expect(await outcome(backend.takeSnapshot(ID, { reserve }))).toContain(why);
			expect(sent()).toEqual([]);
		},
	);

	it.each(changes)("is the rest of a file's part, sent nowhere once its sandbox $as", async ({ to, why }) => {
		const { backend, host, change, since } = await setup();
		let more: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				more = controller;
			},
		});
		const writing = outcome(backend.fileParts.write(ID, "/f", "upload-1", 0, body));
		more?.enqueue(new Uint8Array(3 * 1024 * 1024));
		await vi.waitFor(() => expect(host.parts.length).toBeGreaterThan(0));
		await change(to);
		const sent = since();
		more?.enqueue(new Uint8Array(3 * 1024 * 1024));
		expect(await writing).toContain(why);
		expect(sent()).toEqual([]);
	});
});

describe("a host that connects again without the sandbox", () => {
	it("as a call to it was being made is sent nothing, though it is connected as the call is", async () => {
		const { service, hold, drop, connects, since } = await setup();
		// Between its placement's read and its send is its host's record's, for whether it may have the key.
		const at = hold("getHost");
		const egress = { attributionKey: PRIVATE };
		const updating = outcome(service.sandboxes.call(ID, "sandbox.egress", { egress }));
		await at.entered;
		drop();
		await connects();
		const sent = since();
		at.open();
		expect(await updating).toBe("The sandbox's host no longer has it");
		expect(sent()).toEqual([]);
	});

	it("as a file's part was being sent is sent no more of it", async () => {
		const { backend, host, drop, connects, since } = await setup();
		let more: ReadableStreamDefaultController<Uint8Array> | undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				more = controller;
			},
		});
		const writing = outcome(backend.fileParts.write(ID, "/f", "upload-1", 0, body));
		more?.enqueue(new Uint8Array(3 * 1024 * 1024));
		await vi.waitFor(() => expect(host.parts.length).toBeGreaterThan(0));
		drop();
		await connects();
		const sent = since();
		more?.enqueue(new Uint8Array(3 * 1024 * 1024));
		expect(await writing).toBe("The sandbox's host no longer has it");
		expect(sent()).toEqual([]);
	});

	it.each([
		{ made: "with the sandbox", again: true },
		{ made: "with another made under its ID", again: false },
	])("$made as a read of a file began: opened again only there ($again)", async ({ again }) => {
		const { backend, host, held, drop, connects, change, since } = await setup();
		// More than its host sends before some of it is read.
		const large = "x".repeat(2 * FILE_STREAM_WINDOW_BYTES);
		host.files.set("/f", new TextEncoder().encode(large));
		host.chunkBytes = 256 * 1024;
		const file = await backend.fileStreams.read(ID, "/f");
		drop();
		if (!again) await change({ admission: "adm_next", createdAt: 5 });
		const sent = since();
		await connects(again ? held : { ...held, admission: "adm_next" });
		const read = await outcome(new Response(file.body).text().then((text) => expect(text === large).toBe(true)));
		expect(read === "sent").toBe(again);
		expect(sent().filter((method) => method === "sandbox.files.open")).toHaveLength(again ? 1 : 0);
		expect(host.files.size).toBe(1);
	});
});

describe("a create that waited for its host", () => {
	it.each(["deleted", "made again"])("is never sent once its sandbox was %s", async (since) => {
		const { service, store, host, hold, drop, connects, held } = await setup();
		const before = host.calls.length;
		const at = hold("placeOnTakingHost");
		const making = outcome(
			service.sandboxes.create({ sandboxId: "sbx-next", tier: "microvm", env: { TOKEN: PRIVATE } }),
		);
		await at.entered;
		drop();
		at.open();
		await vi.waitFor(async () => expect(await store.getPlacement("sbx-next")).toBeDefined());
		if (since === "deleted") await store.removePlacement("sbx-next");
		else await store.updatePlacement("sbx-next", (latest) => ({ ...latest, admission: "adm_next", createdAt: 5 }));
		await connects(held);
		expect(await making).toContain("before its host could be asked");
		expect(host.calls.slice(before).map(({ method }) => method)).not.toContain("sandbox.create");
		if (since === "made again") expect(await store.getPlacement("sbx-next")).toMatchObject({ admission: "adm_next" });
	});
});
