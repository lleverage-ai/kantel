// protocol.ts and kantel-host's Go types describe one protocol by hand. Each is held to the same samples: the Go by
// samples_test.go in apps/host/internal/proto, and here protocol.ts's types, as this file is typechecked, and its
// methods and features, as it runs. What the gateway sends is held to them by FakeHost, in every test that has one.
import { describe, expect, it, vi } from "vitest";
import { createHostBackend } from "../src/backend.ts";
import type { HostFileList } from "../src/backend-files.ts";
import type { HostSnapshot as SnapshotRead } from "../src/backend-snapshots.ts";
import {
	HOST_FEATURES,
	type HostBucketSource,
	type HostCapacity,
	type HostCpuFingerprint,
	type HostDiskFetchParams,
	type HostDiskLocateParams,
	type HostDiskLocateResult,
	type HostEgress,
	type HostEnvAnswer,
	type HostEnvParams,
	type HostExecOutput,
	type HostExecOutputParams,
	type HostExecParams,
	type HostExecRef,
	type HostExecResult,
	type HostExecStatus,
	type HostFileOpen,
	type HostFilePart,
	type HostGitSigning,
	type HostImages,
	type HostIsolateRuntime,
	type HostMeshPeer,
	type HostMessage,
	type HostMethod,
	HostMethods,
	type HostMount,
	type HostMountStatus,
	type HostMountsRefresh,
	type HostObjectHolding,
	type HostProcessesParams,
	type HostProcessList,
	type HostResumeParams,
	type HostSandbox,
	type HostSandboxExportDeleteParams,
	type HostSandboxExportParams,
	type HostSandboxExportResult,
	type HostSandboxImportParams,
	type HostSandboxMemory,
	type HostSandboxMemoryParams,
	type HostSecrets,
	type HostSigningKey,
	type HostSigningParams,
	type HostSnapshot,
	type HostSnapshotKeep,
	type HostSnapshotRead,
	type HostSnapshotReadParams,
	type HostStickyCommitParams,
	type HostStickyCommitResult,
	type HostTemplateBuild,
	type HostTemplateBuilt,
	type HostTemplateImage,
} from "../src/protocol.ts";
import { createMemoryRelayStore } from "../src/relay-store.ts";
import { createHostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { createTunnelTickets } from "../src/tunnel.ts";
import { FakeHost, facts } from "./fake-host.ts";
import { samples } from "./protocol-samples.ts";

type Samples = typeof samples;

interface OfSandbox {
	readonly sandboxId: string;
}

/** What each of the samples' shapes is. `unknown`, here and below, is one written only where it is sent or read. */
interface Shapes {
	cpu: HostCpuFingerprint;
	isolate: HostIsolateRuntime;
	meshPeer: HostMeshPeer;
	holding: HostObjectHolding;
	capacity: HostCapacity;
	mountStatus: HostMountStatus;
	mount: HostMount;
	sandbox: HostSandbox;
	snapshot: HostSnapshot;
	egress: HostEgress;
	gitSigning: HostGitSigning;
	templateImage: HostTemplateImage;
	create: unknown;
	boot: OfSandbox & HostResumeParams;
	execResult: HostExecResult;
	execStatus: HostExecStatus;
	fileList: HostFileList;
}

type Params<P> = { params: P; result: unknown };
type Result<R> = { params: unknown; result: R };
type Call<P, R> = { params: P; result: R };
type Untyped = Call<unknown, unknown>;

/** What each call sends and is answered. */
interface Calls extends Record<HostMethod, Untyped> {
	"sandbox.create": Result<HostSandbox>;
	"sandbox.stop": Result<HostSnapshot>;
	"sandbox.resume": Call<OfSandbox & HostResumeParams, HostSandbox>;
	"sandbox.start": Call<OfSandbox & HostResumeParams, HostSandbox>;
	"sandbox.fork": Result<HostSandbox>;
	"sandbox.egress": Untyped;
	"sandbox.delete": Untyped;
	"sandbox.get": Result<HostSandbox>;
	"sandbox.list": Result<HostSandbox[]>;
	"sandbox.exec": Call<OfSandbox & HostExecParams, HostExecResult | HostExecStatus>;
	"sandbox.exec.get": Call<OfSandbox & HostExecRef, HostExecStatus>;
	"sandbox.exec.kill": Params<OfSandbox & Pick<HostExecRef, "commandId">>;
	"sandbox.exec.output": Call<OfSandbox & HostExecOutputParams, HostExecOutput>;
	"sandbox.files.read": Untyped;
	"sandbox.files.write": Untyped;
	"sandbox.files.delete": Untyped;
	"sandbox.files.list": Result<HostFileList>;
	"sandbox.files.open": Params<HostFileOpen>;
	"sandbox.files.extract": Untyped;
	"sandbox.files.part": Params<Omit<HostFilePart, "size" | "sha256" | "mode">>;
	"sandbox.files.complete": Params<Omit<HostFilePart, "offset" | "data">>;
	"sandbox.files.abort": Params<Pick<HostFilePart, "sandboxId" | "path" | "upload" | "admission">>;
	"sandbox.processes": Call<OfSandbox & HostProcessesParams, HostProcessList>;
	"sandbox.secrets": Untyped;
	"sandbox.env": Params<HostEnvParams>;
	"sandbox.signing": Params<HostSigningParams>;
	"sandbox.mounts.refresh": Call<HostMountsRefresh, HostMountStatus[]>;
	"sandbox.upgrade": Result<HostSandbox>;
	"sandbox.upgrade.freeze": Untyped;
	"sandbox.upgrade.thaw": Untyped;
	"sandbox.upgrade.settle": Untyped;
	"sandbox.export": Call<HostSandboxExportParams, HostSandboxExportResult>;
	"sandbox.export.delete": Params<HostSandboxExportDeleteParams>;
	"sandbox.import": Call<HostSandboxImportParams, HostSandbox>;
	"sandbox.import.cancel": Params<Pick<HostSandboxExportParams, "sandboxId" | "version">>;
	"sandbox.memory": Call<HostSandboxMemoryParams, HostSandboxMemory>;
	"snapshot.list": Untyped;
	"snapshot.save": Result<HostSnapshot>;
	"snapshot.keep": Call<HostSnapshotKeep, HostSnapshot>;
	"snapshot.delete": Untyped;
	"snapshot.tree": Result<HostFileList>;
	"snapshot.read": Call<HostSnapshotReadParams, HostSnapshotRead>;
	"port.open": Untyped;
	"host.update": Untyped;
	"host.images": Result<HostImages>;
	"host.pools": Untyped;
	"sticky.commit": Call<HostStickyCommitParams, HostStickyCommitResult>;
	"sticky.delete": Untyped;
	"disk.fetch": Params<HostDiskFetchParams>;
	"template.build": Call<HostTemplateBuild, HostTemplateBuilt>;
	"template.delete": Untyped;
	"secrets.fetch": Result<HostSecrets>;
	"env.fetch": Result<HostEnvAnswer>;
	"signing.fetch": Result<HostSigningKey>;
	"bucket.fetch": Result<HostBucketSource>;
	"disk.locate": Call<HostDiskLocateParams, HostDiskLocateResult>;
}

/** What a field is where it is given. */
type Given<T> = unknown extends T ? unknown : NonNullable<T>;
/** The fields of a type, of every kind of it where it is a union. */
type Fields<T> = T extends unknown ? { [K in keyof T]: [Given<T[K]>] extends [never] ? never : K }[keyof T] : never;
type At<T, K> = T extends unknown ? (K extends keyof T ? Given<T[K]> : never) : never;
type Kind<T> = T extends string ? "string" : T extends number ? "number" : T extends boolean ? "boolean" : "object";
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** Where a type and its sample differ: a field that only one has, or another type of value. */
type Differs<T, S, Path extends string> = unknown extends T
	? never
	: [T] extends [string | number | boolean]
		? Same<Kind<T>, Kind<S>> extends true
			? never
			: Path
		: [T] extends [readonly (infer E)[]]
			? [S] extends [readonly (infer F)[]]
				? Differs<E, F, Path>
				: Path
			: string extends keyof T
				? Differs<T[string], At<S, "*">, `${Path}.*`>
				: [Fields<S>] extends [`$${infer Name extends keyof Shapes}`]
					? Same<T, Shapes[Name]> extends true
						? never
						: Path
					: {
							[K in (Fields<T> | Fields<S>) & string]: K extends Fields<T> & Fields<S>
								? Differs<At<T, K>, At<S, K>, `${Path}.${K}`>
								: `${Path}.${K}`;
						}[(Fields<T> | Fields<S>) & string];

type Differences =
	| Differs<HostMessage, Samples["messages"][keyof Samples["messages"]], "message">
	| { [N in keyof Shapes]: Differs<Shapes[N], Samples["shapes"][N], N> }[keyof Shapes]
	// Only what it reads of one.
	| Differs<SnapshotRead, Pick<Samples["shapes"]["snapshot"], keyof SnapshotRead>, "snapshot read">
	| {
			[M in HostMethod]:
				| Differs<Calls[M]["params"], Samples["methods"][M]["params"], `${M} params`>
				| Differs<Calls[M]["result"], Samples["methods"][M]["result"], `${M} result`>;
	  }[HostMethod];

/**
 * Every difference there is, and why. The typecheck is the test: it names a field that isn't here as one missing, and one
 * here that no longer differs as one too many.
 */
const DIFFERENCES: Record<Differences, string> = {
	"capacity.warm": "always empty, for a gateway from before warm pools were removed",
	"sandbox.owner": "not read here",
	"mountStatus.kind": "not read here",
	"mountStatus.bytes": "not read here",
	"mountStatus.refreshedAt": "not read here",
	"mountStatus.listCalls": "not read here",
	"snapshot.memoryKept": "of a stop's answer, read as the HostSnapshot of backend-snapshots.ts",
	"snapshot.takenAt": "not read here",
	"execResult.pid": "not read here",
	"fileList.entries.mode": "not read here",
	"fileList.entries.target": "not read here",
	"sticky.commit result.thawError": "not read here",
	"boot.mounts": "sent, and not read by a host: a sandbox keeps its create's",
	"boot.rebaseTo": "sent by backend-boots.ts",
	"boot.reset": "sent by backend-boots.ts",
	"sandbox.exec params.argv": "sent in place of `command` by upgrades.ts, workspace-files.ts and backend-access.ts",
	"sandbox.exec params.stream": "never sent",
	"sandbox.exec params.attribution": "never sent",
	"message.error.unanswered": "Kantel's own mark, never a host's",
	"message.event.sandboxId": "never sent: a host sends the event's `sandbox`",
	"message.event.mounts": "never sent: a host sends the event's `sandbox`",
};

describe("the host protocol's samples", () => {
	it("are of protocol.ts's types, but for the differences said", () => {
		// Typechecked above; here only so that a run of this file says what holds the types.
		expect(DIFFERENCES).toBeDefined();
	});

	it("are of its methods, each on both sides", () => {
		expect(Object.keys(samples.methods).sort()).toEqual(Object.values(HostMethods).sort());
	});

	it("have every feature a host reports", () => {
		expect([...samples.messages.hello.hello.facts.features].sort()).toEqual(Object.values(HOST_FEATURES).sort());
	});

	// The rest of what is sent with no type of its own is sent in other tests: here, what isn't in any.
	it("are of what the gateway writes where it sends it", async () => {
		const service = createHostsService({
			store: createMemoryHostStore(),
			publicUrl: "https://kantel.test",
			log: () => undefined,
		});
		const tickets = createTunnelTickets(createMemoryRelayStore());
		const backend = createHostBackend({ hosts: service, publicUrl: "https://kantel.test", tickets });
		const { token } = await service.createJoinToken({});
		const { hostId } = await service.register({ token, facts: facts({}, Object.values(HOST_FEATURES)) });
		const host = new FakeHost(service, hostId, Object.values(HOST_FEATURES));
		host.connect();
		await vi.waitFor(() => expect(host.welcomed()).toBe(true));
		const signing = { gitSigning: { ...samples.shapes.gitSigning, format: "ssh" }, signingVersion: 1 } as const;

		await service.sandboxes.create({ sandboxId: "sbx_1", tier: "microvm", sshAuthorizedKeys: ["ssh"], ...signing });
		await service.sandboxes.fork("sbx_1", { newId: "sbx_2", ...signing });
		await backend.start("sbx_1", { env: {}, eligibleHosts: [hostId], ...signing });
		host.answer = (method) => (method === HostMethods.fileWrite ? { ok: true, fenced: true } : undefined);
		const written = await backend.writeFile("sbx_1", "/a", new Uint8Array([1]), 0o600, { fence: 1, piece: "pw_1" });
		expect(written).toMatchObject({ fenced: true });
		host.answer = () => ({});
		await backend.deleteFile("sbx_1", "/a");
		await backend.policyUpdates.secrets("sbx_1", 1);
		await service.stickyDelete(hostId, "disk_1", "v1");

		// FakeHost holds each to its sample; here, that each was sent.
		const sent = Object.fromEntries(host.calls.map(({ method, params }) => [method, Object.keys(params)]));
		const boot = Object.keys(signing);
		expect(sent).toMatchObject({
			"sandbox.create": expect.arrayContaining(["sshAuthorizedKeys", ...boot]),
			"sandbox.fork": expect.arrayContaining(boot),
			"sandbox.start": expect.arrayContaining(boot),
			"sandbox.files.write": expect.arrayContaining(["fence", "piece"]),
			"sandbox.files.delete": expect.arrayContaining(["recursive"]),
			"sandbox.secrets": expect.arrayContaining(["version"]),
			"sticky.delete": expect.arrayContaining(["version"]),
		});
		service.close();
	});
});
