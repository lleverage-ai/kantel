/** The templates tests' set-up: the API over a stub backend whose template builds are held, so each test decides when one finishes. */
import type { computeSchema } from "@kantel/api";
import { createKantelClient, KantelApiError } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { afterEach } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import {
	type BackendHost,
	type BackendSize,
	type BuiltTemplate,
	CUSTOM_SHAPES_FEATURE,
	type SandboxBackend,
	type SandboxSpec,
	type TemplateBuildSpec,
} from "../src/backend.ts";
import type { BaseImages } from "../src/base-status.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import type { ComputeStore, StoredTemplate, StoredTemplateVersion } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";

export const BASE_URL = "http://compute.test/v1";

export const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"root-token": { userId: "usr_root", name: "Root", email: "root@example.com", superAdmin: true },
};

export const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
export const D1 = digest("1");
export const D2 = digest("2");
export const D3 = digest("3");

export const SETUP = "mkdir -p /opt/app && echo ready > /opt/app/marker";
export const SPEC: computeSchema.TemplateSpec = {
	setup: SETUP,
	env: { APP_MODE: "template" },
};

const opened: ComputeApi[] = [];
export const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	for (const api of opened.splice(0)) await api.close();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A build the fake backend was asked for, held until the test releases or fails it. */
export interface HeldBuild {
	readonly spec: TemplateBuildSpec;
	/** Runs the stub's build and answers it. */
	release(): void;
	/** Runs the stub's build and answers it as `change` makes it: a host answering something else. */
	releaseWith(change: (built: BuiltTemplate) => BuiltTemplate): void;
	fail(message: string): void;
	/** Rejects with `error` as it is: a `KantelError`'s code, say. */
	reject(error: Error): void;
	/** Runs the stub's build, making its bytes, but answers `unavailable`: a host that finished after its call timed out. */
	timeOut(): void;
	/** Runs the stub's build, making its bytes, and never answers: its gateway died while it ran. */
	finishUnanswered(): void;
}

/** The template snapshot bytes each host holds, as `<hostId> <snapshotId>`: made by a build, gone with a deletion. */
export type BytesOnHosts = Set<string>;

/**
 * The stub backend with template builds held (`builds`), its hosts' runtime changeable (`runtime`, and which hosts have
 * one, `runtimeHosts`), its sizes given (`sizes`, each host's too), more hosts (`moreHosts`), a host made one from before
 * custom shapes, which makes only its named sizes (`hostSizes`), what it was asked recorded (machines made, user snapshots deleted, template snapshots deleted: by ref, or
 * by ID when they have none), and `refuse`: template snapshot deletions failing while `deletes` is set, a template
 * snapshot's host full while `snapshotHost` is (a create from one boots fresh instead, `Placement.bootedFresh`), and
 * every create failing while `creates` is. A build on any of its hosts makes its bytes there (`bytesOnHosts`, which
 * services over one store share).
 */
export function controllableBackend(
	options: {
		readonly templates?: boolean;
		readonly sizes?: readonly BackendSize[];
		readonly moreHosts?: readonly string[];
		readonly bytesOnHosts?: BytesOnHosts;
		/** Each host as the backend says it is, changed (its pool, mesh address, features and fingerprints). */
		readonly hostAs?: (host: BackendHost) => BackendHost;
		readonly hostRuntime?: (hostId: string) => { readonly kernel: string; readonly firecracker: string } | undefined;
	} = {},
) {
	const stub = createStubBackend();
	const bytesOnHosts = options.bytesOnHosts ?? new Set<string>();
	const runtime = { kernel: "6.1.100", firecracker: "1.10.1" };
	const runtimeHosts = [STUB_HOST_ID, ...(options.moreHosts ?? [])];
	/** The hosts that build templates' custom images (`TemplateRuntime.customImages`): every one at first. */
	const customImageHosts = new Set(runtimeHosts);
	const hostSizes = new Map<string, readonly BackendSize[]>();
	/** Hosts from before hosts said their disk limits, which copy a template snapshot's disk as it is. */
	const noDiskLimits = new Set<string>();
	const refuse = { deletes: false, snapshotHost: false, creates: false };
	const builds: HeldBuild[] = [];
	const waiting = new Map<number, (build: HeldBuild) => void>();
	const created: SandboxSpec[] = [];
	const deletedSnapshots: string[] = [];
	const deletedTemplateSnapshots: string[] = [];
	const sizes = options.sizes;
	const capabilities = async () => {
		const offered = await stub.capabilities();
		const [host] = offered.hosts;
		const hosts = [
			...offered.hosts,
			...(host === undefined ? [] : (options.moreHosts ?? []).map((id) => ({ ...host, id, name: id }))),
		];
		return {
			...offered,
			sizes: [...(sizes ?? offered.sizes)],
			hosts: hosts.map((full) => {
				const { disk: _disk, ...legacy } = full;
				const each = noDiskLimits.has(full.id) ? legacy : full;
				const only = hostSizes.get(each.id);
				if (only !== undefined) {
					return { ...each, sizes: only, features: each.features?.filter((name) => name !== CUSTOM_SHAPES_FEATURE) };
				}
				const sized = sizes === undefined ? each : { ...each, sizes };
				return options.hostAs === undefined ? sized : options.hostAs(sized);
			}),
		};
	};
	const base: SandboxBackend = {
		...stub,
		capabilities,
		create: async (spec) => {
			created.push(spec);
			if (refuse.creates) throw new KantelError("unavailable", "The sandbox's disk couldn't be partitioned");
			if (refuse.snapshotHost && spec.template?.snapshot !== undefined) {
				const { snapshot: _full, ...fresh } = spec.template;
				return { ...(await stub.create({ ...spec, template: fresh })), bootedFresh: true };
			}
			return stub.create(spec);
		},
		deleteSnapshot: async (ref) => {
			deletedSnapshots.push(ref);
			return stub.deleteSnapshot(ref);
		},
	};
	const {
		templateRuntimes: _runtimes,
		buildTemplate: _build,
		deleteTemplateSnapshot: _delete,
		...withoutTemplates
	} = base;
	const backend: SandboxBackend =
		options.templates === false
			? withoutTemplates
			: {
					...base,
					templateRuntimes: async () =>
						runtimeHosts.map((hostId) => ({
							hostId,
							...(options.hostRuntime?.(hostId) ?? runtime),
							...(customImageHosts.has(hostId) ? { customImages: true } : {}),
						})),
					buildTemplate: (spec) =>
						new Promise<BuiltTemplate>((resolve, reject) => {
							let released = false;
							// The stub builds as its own host; the bytes are on the host asked.
							const make = () =>
								(stub.buildTemplate as NonNullable<SandboxBackend["buildTemplate"]>)({
									...spec,
									hostId: STUB_HOST_ID,
								}).then((built) => {
									bytesOnHosts.add(`${spec.hostId} ${spec.snapshotId}`);
									return { ...built, hostId: spec.hostId };
								});
							const run = (answer: (built: BuiltTemplate) => void) => {
								if (released) return;
								released = true;
								make().then(answer, reject);
							};
							const held: HeldBuild = {
								spec,
								release: () => run(resolve),
								releaseWith: (change) => run((built) => resolve(change(built))),
								fail: (message) => reject(new Error(message)),
								reject,
								timeOut: () =>
									run(() => reject(new KantelError("unavailable", "The host didn't answer the build in time"))),
								finishUnanswered: () => run(() => undefined),
							};
							builds.push(held);
							waiting.get(builds.length - 1)?.(held);
						}),
					deleteTemplateSnapshot: async (bytes) => {
						if (refuse.deletes) throw new KantelError("unavailable", "The host isn't connected");
						deletedTemplateSnapshots.push(bytes.ref ?? bytes.snapshotId);
						bytesOnHosts.delete(`${bytes.hostId} ${bytes.snapshotId}`);
						return stub.deleteTemplateSnapshot?.(bytes);
					},
				};
	/** Releases every build asked for, as they are asked for, until nothing is left running. */
	const releaseAll = async (idle: () => Promise<void>): Promise<void> => {
		let done = false;
		const settled = idle().then(() => {
			done = true;
		});
		while (!done) {
			for (const held of builds) held.release();
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		await settled;
	};
	/** The `index`th build asked for (from 0), once it is. */
	const build = (index: number): Promise<HeldBuild> => {
		const asked = builds[index];
		if (asked !== undefined) return Promise.resolve(asked);
		return new Promise((resolve) => waiting.set(index, resolve));
	};
	return {
		backend,
		stub,
		runtime,
		runtimeHosts,
		customImageHosts,
		hostSizes,
		noDiskLimits,
		refuse,
		builds,
		build,
		releaseAll,
		created,
		deletedSnapshots,
		deletedTemplateSnapshots,
		bytesOnHosts,
	};
}

export function setup(
	options: {
		readonly templates?: boolean;
		readonly backendTemplates?: boolean;
		readonly store?: ComputeStore;
		readonly sizes?: readonly BackendSize[];
		readonly moreHosts?: readonly string[];
		readonly bytesOnHosts?: BytesOnHosts;
		/** Image patching on, with this index. */
		readonly baseImages?: BaseImages;
		readonly hostAs?: (host: BackendHost) => BackendHost;
		readonly hostRuntime?: (hostId: string) => { readonly kernel: string; readonly firecracker: string } | undefined;
	} = {},
) {
	const fake = controllableBackend({
		...(options.hostAs === undefined ? {} : { hostAs: options.hostAs }),
		...(options.hostRuntime === undefined ? {} : { hostRuntime: options.hostRuntime }),
		...(options.backendTemplates === false ? { templates: false } : {}),
		...(options.sizes === undefined ? {} : { sizes: options.sizes }),
		...(options.moreHosts === undefined ? {} : { moreHosts: options.moreHosts }),
		...(options.bytesOnHosts === undefined ? {} : { bytesOnHosts: options.bytesOnHosts }),
	});
	// Real time, moved on by `clock.skip` (a build tried again once its host has had time to make room).
	const clock = { skip: 0 };
	const api = createComputeApi({
		backend: fake.backend,
		templates: options.templates ?? true,
		now: () => Date.now() + clock.skip,
		...(options.store === undefined ? {} : { store: options.store }),
		...(options.baseImages === undefined ? {} : { baseImages: options.baseImages }),
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
	});
	opened.push(api);
	const client = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	return { api, ...fake, clock, client, tom: client("tom-token"), root: client("root-token") };
}

/** The error a call failed with; fails the test when it succeeded. */
export async function failure(call: Promise<unknown>): Promise<KantelApiError> {
	try {
		await call;
	} catch (error) {
		if (error instanceof KantelApiError) return error;
		throw error;
	}
	throw new Error("Expected the call to fail");
}

/** The SHA-256 hex of a string, as the service hashes a Dockerfile. */
export async function sha256(text: string): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The machine the backend made for a sandbox. */
export function specOf(created: readonly SandboxSpec[], sandboxId: string): SandboxSpec {
	const spec = created.find((each) => each.sandboxId === sandboxId);
	if (spec === undefined) throw new Error(`The backend made no machine for ${sandboxId}`);
	return spec;
}

/** A host's sizes: two with 4 vCPUs, none with a template's default 2 vCPUs and 4096 MB. */
export const HOST_SIZES: readonly BackendSize[] = [
	{ name: "small", vcpus: 1, memoryMb: 1024, diskGb: 10 },
	{ name: "default", vcpus: 4, memoryMb: 2048, diskGb: 20 },
	{ name: "large", vcpus: 4, memoryMb: 8192, diskGb: 50 },
];

/** A template as the store keeps it, at version 1. */
export function storedTemplate(id: string, accountId: string, name: string): StoredTemplate {
	return {
		id,
		accountId,
		name,
		version: 1,
		spec: { ...SPEC, base: { image: "kantel/sandbox", channel: "stable" } },
		cacheEpoch: 0,
		ownerUserId: "usr_tom",
		createdAt: 1,
		updatedAt: 1,
		createdBy: { kind: "user", id: "usr_tom", name: "Tom" },
	};
}

export const firstVersion = (template: StoredTemplate): StoredTemplateVersion => ({
	id: `${template.id}@1`,
	templateId: template.id,
	version: 1,
	spec: template.spec,
	createdAt: template.createdAt,
	createdBy: template.createdBy,
});
