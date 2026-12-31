// The routed backend: each call goes to the backend that holds the sandbox or snapshot, and gets the service's
// eligible hosts narrowed to that backend's own, so the service's constraints (type, labels, owner) survive.
import { describe, expect, it } from "vitest";
import type {
	BackendCapabilities,
	BackendHost,
	BuiltTemplate,
	SandboxBackend,
	TemplateBuildSpec,
	TemplateRuntime,
	TemplateSnapshotBytes,
} from "../src/backend.ts";
import { createRoutedBackend, HELD_ELSEWHERE, NOT_HELD } from "../src/routed-backend.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";

const host = (id: string, accountId?: string): BackendHost => ({
	id,
	name: id,
	tiers: ["microvm"],
	kvm: true,
	nestedVirtualisation: false,
	capacity: { vcpus: 4, memoryMb: 4096, diskGb: 40 },
	labels: {},
	connected: true,
	...(accountId === undefined ? {} : { accountId }),
});

/** A backend with `hosts` that records the eligible hosts of every call it answers. */
function fake(hosts: BackendHost[]) {
	const seen: { method: string; eligible: readonly string[] }[] = [];
	const capabilities: BackendCapabilities = { types: ["microvm"], sizes: [], hosts };
	const placement = { hostId: hosts[0]?.id ?? "", capabilities: {} as never };
	const backend = new Proxy({} as SandboxBackend, {
		get(_target, method: string) {
			// Not a thenable: the routed backend awaits the backend it picks.
			if (method === "then") return undefined;
			if (method === "capabilities") return async () => capabilities;
			return async (_id: unknown, input: { eligibleHosts?: readonly string[] } | unknown[]) => {
				const list = Array.isArray(input) ? input : [input ?? _id];
				for (const item of list as { eligibleHosts?: readonly string[] }[]) {
					if (item?.eligibleHosts !== undefined) seen.push({ method, eligible: item.eligibleHosts });
				}
				return method === "fork" ? list.map(() => placement) : placement;
			};
		},
	});
	return { backend, seen };
}

describe("createRoutedBackend", () => {
	const setup = () => {
		const primary = fake([host("host_own", "acc_a")]);
		const fallback = fake([host("host_stub"), host("host_other_shared")]);
		const routed = createRoutedBackend({
			primary: primary.backend,
			fallback: fallback.backend,
			hostOf: async (id) => (id.startsWith("sbx_p") ? "host_own" : undefined),
			holdsSnapshot: (ref) => ref.startsWith("host_"),
		});
		return { routed, primary, fallback };
	};
	const spec = (sandboxId: string, eligibleHosts: string[], fromSnapshot?: string) => ({
		sandboxId,
		accountId: "acc_a",
		type: "microvm" as const,
		subdomain: sandboxId,
		env: {},
		eligibleHosts,
		...(fromSnapshot === undefined ? {} : { fromSnapshot }),
	});

	it("puts a fresh sandbox on the primary when any eligible host is its own, else on the fallback", async () => {
		const { routed, primary, fallback } = setup();
		await routed.create(spec("sbx_1", ["host_own", "host_stub"]));
		await routed.create(spec("sbx_2", ["host_stub"]));
		expect(primary.seen).toEqual([{ method: "create", eligible: ["host_own"] }]);
		expect(fallback.seen).toEqual([{ method: "create", eligible: ["host_stub"] }]);
	});

	it("asks whichever backend holds a folder for the page it was asked for", async () => {
		const asked: unknown[] = [];
		const listing = (name: string) => async (id: string, _path: string, page: unknown) => {
			asked.push([name, id, page]);
			return { entries: [] };
		};
		const backends = Object.assign(createStubBackend(), {
			listFiles: listing("files"),
			listSnapshotFiles: listing("snapshot"),
		});
		const both = createRoutedBackend({
			primary: backends,
			fallback: backends,
			hostOf: async () => "host_own",
			holdsSnapshot: () => true,
		});
		const page = { limit: 2, after: btoa("b") };
		await both.listFiles("sbx_1", "/x", page);
		await both.listSnapshotFiles("snap_1", "/x", page);
		expect(asked).toEqual([
			["files", "sbx_1", page],
			["snapshot", "snap_1", page],
		]);
	});

	it("reads neither the primary's hosts nor who holds the sandbox for a create on the primary's own", async () => {
		const primary = fake([host("host_own", "acc_a")]);
		const asked: string[] = [];
		const routed = createRoutedBackend({
			primary: { ...createStubBackend(), create: primary.backend.create, capabilities: () => Promise.reject("read") },
			fallback: createStubBackend(),
			hostOf: async (id) => {
				asked.push(id);
				return id === "sbx_held" ? "host_own" : undefined;
			},
			holdsSnapshot: (ref) => ref.startsWith("host_"),
		});
		await routed.create(spec("sbx_1", ["host_own", STUB_HOST_ID]));
		expect(primary.seen).toEqual([{ method: "create", eligible: ["host_own"] }]);
		expect(asked).toEqual([]);
		// One that would go to the fallback is asked about, and never made there too while the primary holds it.
		await expect(routed.create(spec("sbx_held", [STUB_HOST_ID]))).rejects.toMatchObject({ message: HELD_ELSEWHERE });
		await expect(routed.create(spec("sbx_held", ["host_own"], "ref_stub"))).rejects.toMatchObject({ code: "conflict" });
		expect(asked).toEqual(["sbx_held", "sbx_held"]);
	});

	it("gives what the fallback holds the fallback's hosts among those eligible, never more", async () => {
		const { routed, fallback } = setup();
		// The service passes every qualifying host the account may use; its labels ruled out host_other_shared.
		const eligible = ["host_own", "host_stub"];
		await routed.start("sbx_f", { env: {}, eligibleHosts: eligible });
		await routed.resume("sbx_f", { env: {}, eligibleHosts: eligible });
		await routed.recover("sbx_f", { env: {}, eligibleHosts: eligible });
		await routed.fork({ sandboxId: "sbx_f" }, [spec("sbx_f2", eligible)]);
		await routed.create(spec("sbx_f3", eligible, "ref_stub_snapshot"));
		expect(fallback.seen.map((call) => [call.method, call.eligible])).toEqual([
			["start", ["host_stub"]],
			["resume", ["host_stub"]],
			["recover", ["host_stub"]],
			["fork", ["host_stub"]],
			["create", ["host_stub"]],
		]);
	});

	it("upgrades an isolate into a snapshot only on the backend that holds the isolate", async () => {
		const { routed, primary, fallback } = setup();
		const into = (intoSnapshot: string) => ({ ...spec("sbx_p1", ["host_own", "host_stub"]), intoSnapshot });
		await routed.upgrade?.("sbx_p1", into("host_own/snap_1"), "upg_1");
		expect(primary.seen).toEqual([{ method: "upgrade", eligible: ["host_own"] }]);
		// A snapshot the other backend holds is out of its reach: refused, nothing sent to either.
		await expect(routed.upgrade?.("sbx_p1", into("ref_stub_snapshot"), "upg_2")).rejects.toMatchObject({
			code: "unavailable",
			message: expect.stringContaining("an isolate upgrades into a snapshot on its own hosts"),
		});
		expect(primary.seen).toHaveLength(1);
		expect(fallback.seen).toEqual([]);
	});

	it("gives what the primary holds the primary's hosts among those eligible", async () => {
		const { routed, primary } = setup();
		await routed.start("sbx_p1", { env: {}, eligibleHosts: ["host_own", "host_stub"] });
		await routed.create(spec("sbx_p2", ["host_own", "host_stub"], "host_own/snap_1"));
		expect(primary.seen.map((call) => call.eligible)).toEqual([["host_own"], ["host_own"]]);
	});

	it("asks the backend that holds a sandbox whether a rebase can land, among its own hosts", async () => {
		const { routed, primary, fallback } = setup();
		await routed.prepareRebase?.("sbx_p1", { eligibleHosts: ["host_own", "host_stub"], rebaseTo: "v2" });
		await routed.prepareRebase?.("sbx_f1", { eligibleHosts: ["host_own", "host_stub"] });
		expect(primary.seen).toEqual([{ method: "prepareRebase", eligible: ["host_own"] }]);
		expect(fallback.seen).toEqual([{ method: "prepareRebase", eligible: ["host_stub"] }]);
	});

	it("refuses a sandbox neither holds rather than ask the fallback for it, and places it again only with create", async () => {
		const primary = fake([host("host_own", "acc_a")]);
		const fallback = fake([host("host_stub")]);
		const destroyed: unknown[] = [];
		/** `backend`, its destroys noted with their options. */
		const destroying = (name: string, backend: SandboxBackend): SandboxBackend =>
			new Proxy(backend, {
				get: (target, method: string) =>
					method === "destroy"
						? async (id: string, options?: unknown) => {
								destroyed.push({ on: name, id, ...(options === undefined ? {} : { options }) });
							}
						: Reflect.get(target, method),
			});
		const routed = createRoutedBackend({
			primary: destroying("primary", primary.backend),
			fallback: destroying("fallback", fallback.backend),
			hostOf: async (id) => (id.startsWith("sbx_p") ? "host_own" : undefined),
			fallbackHolds: async (id) => id.startsWith("sbx_f"),
			holdsSnapshot: (ref) => ref.startsWith("host_"),
		});
		const eligible = ["host_own", "host_stub"];
		// Its create failed on the account's host: neither has it.
		for (const call of [
			routed.start("sbx_lost", { env: {}, eligibleHosts: eligible }),
			routed.resume("sbx_lost", { env: {}, eligibleHosts: eligible }),
			routed.recover("sbx_lost", { env: {}, eligibleHosts: eligible }),
			routed.exec("sbx_lost", { command: "true" }),
		]) {
			await expect(call).rejects.toMatchObject({
				code: "unavailable",
				message: NOT_HELD,
				details: { reason: "host_unavailable" },
			});
		}
		expect([...primary.seen, ...fallback.seen]).toEqual([]);
		// What the fallback holds still goes there. A destroy of one neither holds goes to the account's hosts, with the host
		// its record names, to be settled by that host: the fallback, a stub, can't speak for an account's host.
		await routed.start("sbx_f1", { env: {}, eligibleHosts: eligible });
		await routed.destroy("sbx_lost", { hostId: "host_own" });
		await routed.destroy("sbx_f1");
		expect(destroyed).toEqual([
			{ on: "primary", id: "sbx_lost", options: { hostId: "host_own" } },
			{ on: "fallback", id: "sbx_f1" },
		]);
		// Made again as a create, it goes where a new sandbox goes: the account's own host.
		await routed.create(spec("sbx_lost", eligible));
		expect(fallback.seen).toEqual([{ method: "start", eligible: ["host_stub"] }]);
		expect(primary.seen).toEqual([{ method: "create", eligible: ["host_own"] }]);
	});

	it("says why the fallback can't take a sandbox it holds when none of the hosts it may use is the fallback's", async () => {
		const stub = createStubBackend();
		const routed = createRoutedBackend({
			primary: fake([host("host_own", "acc_a")]).backend,
			fallback: stub,
			hostOf: async () => undefined,
			holdsSnapshot: () => false,
		});
		await routed.create(spec("sbx_f1", [STUB_HOST_ID]));
		// It may use only the account's host now: narrowed to the stub's own, none is left.
		await expect(routed.recover("sbx_f1", { env: {}, eligibleHosts: ["host_own"] })).rejects.toMatchObject({
			code: "unavailable",
			message: "It is on the deployment's shared hosts, none of which it may use now; it may use host_own",
		});
		// The stub, asked itself, says as much.
		await expect(stub.recover("sbx_f1", { env: {}, eligibleHosts: [] })).rejects.toMatchObject({
			message: `The stub's host (${STUB_HOST_ID}) isn't one this sandbox may use now: none of its eligible hosts is the stub's`,
		});
		await expect(stub.recover("sbx_f1", { env: {}, eligibleHosts: ["host_own"] })).rejects.toMatchObject({
			message: `The stub's host (${STUB_HOST_ID}) isn't one this sandbox may use now; it may use host_own`,
		});
	});

	it("says a create that no account host has, and the stub never says of, is on no host", async () => {
		const routed = createRoutedBackend({
			primary: { ...createStubBackend(), settleCreate: async () => ({ state: "pending" }) },
			fallback: createStubBackend(),
			hostOf: async (id) => (id === "sbx_p1" ? "host_own" : undefined),
			holdsSnapshot: () => false,
		});
		expect(await routed.settleCreate?.("sbx_p1", 0, { lastAt: 0, gone: true })).toEqual({ state: "pending" });
		expect(await routed.settleCreate?.("sbx_f1", 0, { lastAt: 0, gone: true })).toEqual({ state: "unplaced" });
	});

	it("puts a sandbox made from a template snapshot on the backend holding the snapshot", async () => {
		const { routed, primary, fallback } = setup();
		const template = { baseImage: "kantel/sandbox", baseDigest: "" };
		await routed.create({
			...spec("sbx_t1", ["host_own", "host_stub"]),
			template: { ...template, snapshot: "host_own/tsn_1" },
		});
		await routed.create({ ...spec("sbx_t2", ["host_stub"]), template: { ...template, snapshot: "tpl-snap:tsn_2" } });
		expect(primary.seen).toEqual([{ method: "create", eligible: ["host_own"] }]);
		expect(fallback.seen).toEqual([{ method: "create", eligible: ["host_stub"] }]);
	});
});

describe("createRoutedBackend's templates", () => {
	/** A backend with `hosts` and, unless `templates` is false, templates on each of them; it records its template calls. */
	function templated(hosts: BackendHost[], templates = true) {
		const calls: string[] = [];
		const backend = {
			capabilities: async (): Promise<BackendCapabilities> => ({ types: ["microvm"], sizes: [], hosts }),
			...(templates
				? {
						templateRuntimes: async (): Promise<TemplateRuntime[]> =>
							hosts.map((each) => ({ hostId: each.id, kernel: "6.1", firecracker: "v1.17.0" })),
						buildTemplate: async (spec: TemplateBuildSpec): Promise<BuiltTemplate> => {
							calls.push(`build ${spec.hostId}`);
							return { ref: `${spec.hostId}/${spec.snapshotId}`, hostId: spec.hostId, sizeBytes: 1 };
						},
						deleteTemplateSnapshot: async (bytes: TemplateSnapshotBytes) => {
							calls.push(`delete ${bytes.ref ?? `${bytes.hostId} ${bytes.snapshotId}`}`);
						},
					}
				: {}),
		} as unknown as SandboxBackend;
		return { backend, calls };
	}
	const buildSpec = (hostId: string): TemplateBuildSpec => ({
		snapshotId: "tsn_1",
		accountId: "acc_a",
		templateId: "tpl_1",
		version: 1,
		baseImage: "kantel/sandbox",
		baseDigest: "sha256:a",
		shape: { vcpus: 2, memoryMb: 2048 },
		env: {},
		keyHash: "k",
		hostId,
	});
	const route = (primary: SandboxBackend, fallback: SandboxBackend) =>
		createRoutedBackend({
			primary,
			fallback,
			hostOf: async () => undefined,
			holdsSnapshot: (ref) => ref.startsWith("host_"),
		});

	it("lists both backends' runtimes, and sends each build and delete (by ref, or by ID) to the backend of its host", async () => {
		const primary = templated([host("host_own", "acc_a")]);
		const fallback = templated([host("host_stub")]);
		const routed = route(primary.backend, fallback.backend);
		expect((await routed.templateRuntimes?.())?.map((runtime) => runtime.hostId)).toEqual(["host_own", "host_stub"]);
		await routed.buildTemplate?.(buildSpec("host_own"));
		await routed.buildTemplate?.(buildSpec("host_stub"));
		await routed.deleteTemplateSnapshot?.({ snapshotId: "tsn_1", hostId: "host_own", ref: "host_own/tsn_1" });
		await routed.deleteTemplateSnapshot?.({ snapshotId: "tsn_1", hostId: "host_stub", ref: "tpl-snap:tsn_1" });
		// A build that never answered has no ref: its bytes are deleted by ID on the host it was built on.
		await routed.deleteTemplateSnapshot?.({ snapshotId: "tsn_2", hostId: "host_own" });
		await routed.deleteTemplateSnapshot?.({ snapshotId: "tsn_3", hostId: "host_stub" });
		expect(primary.calls).toEqual(["build host_own", "delete host_own/tsn_1", "delete host_own tsn_2"]);
		expect(fallback.calls).toEqual(["build host_stub", "delete tpl-snap:tsn_1", "delete host_stub tsn_3"]);
	});

	it("has templates when either backend has, and none when neither has", async () => {
		const bare = route(templated([host("host_own")], false).backend, templated([host("host_stub")], false).backend);
		expect(bare.templateRuntimes).toBeUndefined();
		expect(bare.buildTemplate).toBeUndefined();
		expect(bare.deleteTemplateSnapshot).toBeUndefined();
		const half = route(templated([host("host_own")], false).backend, templated([host("host_stub")]).backend);
		expect((await half.templateRuntimes?.())?.map((runtime) => runtime.hostId)).toEqual(["host_stub"]);
		await expect(half.buildTemplate?.(buildSpec("host_own"))).rejects.toMatchObject({ code: "not_supported" });
	});
});

describe("createRoutedBackend's keepSnapshot", () => {
	const kept = { ref: "kept", sizeBytes: 1 };
	const keeping = (calls: string[], keeps: boolean): SandboxBackend => {
		const { keepSnapshot: _own, ...stub } = createStubBackend();
		return keeps
			? {
					...stub,
					keepSnapshot: async (ref: string) => {
						calls.push(ref);
						return kept;
					},
				}
			: stub;
	};
	const route = (primary: SandboxBackend, fallback: SandboxBackend) =>
		createRoutedBackend({
			primary,
			fallback,
			hostOf: async () => undefined,
			holdsSnapshot: (ref) => ref.startsWith("host_"),
		});

	it("keeps a snapshot on the backend its ref is on, and answers none where that backend has no keep", async () => {
		const primary: string[] = [];
		const fallback: string[] = [];
		const routed = route(keeping(primary, true), keeping(fallback, true));
		expect(await routed.keepSnapshot?.("host_own/snap_1")).toEqual(kept);
		expect(await routed.keepSnapshot?.("ref_stub")).toEqual(kept);
		expect(primary).toEqual(["host_own/snap_1"]);
		expect(fallback).toEqual(["ref_stub"]);
		const half = route(keeping([], true), keeping([], false));
		expect(await half.keepSnapshot?.("ref_stub")).toBeUndefined();
		expect(route(keeping([], false), keeping([], false)).keepSnapshot).toBeUndefined();
	});
});

describe("createRoutedBackend's snapshotSizes", () => {
	/** A backend with one host that answers its snapshots' sizes (`measures`), or has no `snapshotSizes`. */
	const sizing = (hostId: string, calls: string[], measures: boolean): SandboxBackend => {
		const { snapshotSizes: _none, ...stub } = createStubBackend();
		const own: SandboxBackend = {
			...stub,
			capabilities: async () => ({ types: ["microvm"], sizes: [], hosts: [host(hostId)] }),
		};
		return measures
			? {
					...own,
					snapshotSizes: async (asked: string) => {
						calls.push(asked);
						return new Map([[`${asked}/snap_1`, 7]]);
					},
				}
			: own;
	};
	const route = (primary: SandboxBackend, fallback: SandboxBackend) =>
		createRoutedBackend({ primary, fallback, hostOf: async () => undefined, holdsSnapshot: () => false });

	it("asks the backend whose host it is, and answers none where that backend can't say", async () => {
		const primary: string[] = [];
		const fallback: string[] = [];
		const routed = route(sizing("host_a", primary, true), sizing("host_b", fallback, true));
		expect(await routed.snapshotSizes?.("host_a")).toEqual(new Map([["host_a/snap_1", 7]]));
		expect(await routed.snapshotSizes?.("host_b")).toEqual(new Map([["host_b/snap_1", 7]]));
		expect(primary).toEqual(["host_a"]);
		expect(fallback).toEqual(["host_b"]);
		// The fallback's host, on a fallback without it: none, not the primary's answer.
		const asked: string[] = [];
		const half = route(sizing("host_a", asked, true), sizing("host_b", [], false));
		expect(await half.snapshotSizes?.("host_b")).toBeUndefined();
		expect(asked).toEqual([]);
		expect(route(sizing("host_a", [], false), sizing("host_b", [], false)).snapshotSizes).toBeUndefined();
	});
});

describe("createRoutedBackend's optional file and mount methods", () => {
	const emptyStream = () =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			},
		});

	it("forwards readFileStream, writeFileStream, extractArchive and refreshMounts to the holding backend", async () => {
		const calls: string[] = [];
		const stub = createStubBackend();
		const primary: SandboxBackend = {
			...stub,
			streamsFiles: async () => true,
			readFileStream: async (id, path) => {
				calls.push(`readFileStream ${id} ${path}`);
				return { size: 0, body: emptyStream() };
			},
			fileStreamSize: async (id, path) => {
				calls.push(`fileStreamSize ${id} ${path}`);
				return 7;
			},
			writeFileStream: async (id, path, _body, mode, signal) => {
				calls.push(`writeFileStream ${id} ${path} ${mode ?? ""}${signal?.aborted === true ? " given up" : ""}`.trim());
				return { size: 3 };
			},
			extractArchive: async (id, archive, target) => {
				calls.push(`extractArchive ${id} ${archive} ${target}`);
			},
			refreshMounts: async (id, path) => {
				calls.push(`refreshMounts ${id} ${path ?? ""}`.trim());
				return [{ path: "/data", status: "ready", listedAt: 1 }];
			},
		};
		const routed = createRoutedBackend({
			primary,
			fallback: stub,
			hostOf: async (id) => (id.startsWith("sbx_p") ? "host_own" : undefined),
			holdsSnapshot: () => false,
		});

		expect(await routed.streamsFiles?.("sbx_p1")).toBe(true);
		expect(await routed.streamsFiles?.("sbx_f1")).toBe(false);
		expect((await routed.readFileStream?.("sbx_p1", "/a"))?.size).toBe(0);
		expect(await routed.fileStreamSize?.("sbx_p1", "/a")).toBe(7);
		expect(await routed.writeFileStream?.("sbx_p1", "/a", emptyStream(), 0o644)).toEqual({ size: 3 });
		await routed.writeFileStream?.("sbx_p1", "/b", emptyStream(), undefined, AbortSignal.abort());
		await routed.extractArchive?.("sbx_p1", "/tmp/a.tar", "/out");
		expect(await routed.refreshMounts?.("sbx_p1", "/data")).toEqual([{ path: "/data", status: "ready", listedAt: 1 }]);
		expect(calls).toEqual([
			"readFileStream sbx_p1 /a",
			"fileStreamSize sbx_p1 /a",
			"writeFileStream sbx_p1 /a 420",
			"writeFileStream sbx_p1 /b  given up",
			"extractArchive sbx_p1 /tmp/a.tar /out",
			"refreshMounts sbx_p1 /data",
		]);

		// Routed to the fallback without those methods: refuses not_supported without reading writeFileStream's body.
		let readBody = false;
		const body = new ReadableStream<Uint8Array>(
			{
				pull() {
					readBody = true;
				},
			},
			{ highWaterMark: 0 },
		);
		await expect(routed.fileStreamSize?.("sbx_f1", "/a")).rejects.toMatchObject({ code: "not_supported" });
		await expect(routed.readFileStream?.("sbx_f1", "/a")).rejects.toMatchObject({ code: "not_supported" });
		await expect(routed.writeFileStream?.("sbx_f1", "/a", body)).rejects.toMatchObject({ code: "not_supported" });
		expect(readBody).toBe(false);
		expect(body.locked).toBe(false);
		await expect(routed.extractArchive?.("sbx_f1", "/tmp/a.tar", "/out")).rejects.toMatchObject({
			code: "not_supported",
		});
		await expect(routed.refreshMounts?.("sbx_f1")).rejects.toMatchObject({ code: "not_supported" });

		// Absent when neither backend implements them.
		const bare = createRoutedBackend({
			primary: stub,
			fallback: stub,
			hostOf: async () => undefined,
			holdsSnapshot: () => false,
		});
		expect(bare.readFileStream).toBeUndefined();
		expect(bare.writeFileStream).toBeUndefined();
		expect(bare.extractArchive).toBeUndefined();
		expect(bare.refreshMounts).toBeUndefined();
	});
});
