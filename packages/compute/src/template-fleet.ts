/**
 * The hosts templates are built for: each one's runtime, its pool, and whether it can make a template's shape. It needs
 * the backend, and which hosts an account's template may be built on, and keeps nothing.
 */
import type { BackendHost, BackendShape, BackendSize, SandboxBackend, TemplateRuntime } from "./backend.ts";
import { makesShape } from "./machine.ts";
import type { StoredTemplate } from "./store.ts";
import { DEFAULT_TEMPLATE_IMAGE } from "./template-records.ts";

/** A host's runtime, and the pool the host is in: a template is built once for each runtime in each pool. */
export interface PooledRuntime extends TemplateRuntime {
	readonly poolId?: string;
}

/** What the cache is built for: each host's runtime, the hosts themselves, and the sizes the backend offers. */
export interface Fleet {
	readonly runtimes: readonly TemplateRuntime[];
	readonly hosts: readonly BackendHost[];
	readonly sizes: readonly BackendSize[];
}

/**
 * The runtimes a template is built for, as `shape`: one per distinct kernel and Firecracker in each pool among the
 * hosts it may use (a pool's hosts share its build; pools share nothing), each on a host that can make that shape
 * (`makesShape`, as a create of it is placed), which alone can build it. A custom image's are only hosts that build
 * custom images (`customImages`).
 */
export function runtimesFor(eligible: readonly PooledRuntime[]): PooledRuntime[] {
	const distinct = new Map<string, PooledRuntime>();
	for (const runtime of eligible) {
		const key = JSON.stringify([runtime.poolId ?? null, runtime.kernel, runtime.firecracker]);
		if (!distinct.has(key)) distinct.set(key, runtime);
	}
	return [...distinct.values()];
}

export interface TemplateFleetOptions {
	readonly backend: Pick<SandboxBackend, "capabilities" | "templateRuntimes">;
	/**
	 * The hosts an account's template may be built on: connected, not draining, running microVMs, which it may use (its
	 * own when it has any, else the shared ones `userId` may use), each with its pool. Empty when there are none.
	 */
	readonly buildHosts: (
		accountId: string,
		userId: string,
	) => Promise<readonly { readonly id: string; readonly poolId?: string }[]>;
}

export interface TemplateFleet {
	/** Each host's runtime. */
	runtimes(): Promise<TemplateRuntime[]>;
	/** What the cache is built for: each host's runtime, the hosts, and the sizes offered. */
	fleet(): Promise<Fleet>;
	/** Every host a template's builds may use now, with its runtime and pool. */
	eligibleRuntimes(template: StoredTemplate, given: Fleet, shape: BackendShape): Promise<PooledRuntime[]>;
}

export function createTemplateFleet(options: TemplateFleetOptions): TemplateFleet {
	const { backend } = options;

	const runtimes = async (): Promise<TemplateRuntime[]> => (await backend.templateRuntimes?.()) ?? [];

	/** What the cache is built for: each host's runtime, the hosts, and the sizes offered. */
	const fleet = async (): Promise<Fleet> => {
		const [all, capabilities] = await Promise.all([runtimes(), backend.capabilities()]);
		return { runtimes: all, hosts: capabilities.hosts, sizes: capabilities.sizes };
	};

	/**
	 * Every host a template's builds may use now, with its runtime and pool: connected with a runtime, one the
	 * template's account may build on, making its shape, and building custom images when its image is one.
	 * `runtimesFor` is one a runtime in each pool.
	 */
	async function eligibleRuntimes(
		template: StoredTemplate,
		given: Fleet,
		shape: BackendShape,
	): Promise<PooledRuntime[]> {
		const hosts = new Map(
			(await options.buildHosts(template.accountId, template.ownerUserId)).map((host) => [host.id, host]),
		);
		const custom = (template.spec.image ?? DEFAULT_TEMPLATE_IMAGE).kind !== "kantel-base";
		return given.runtimes.flatMap((runtime) => {
			const build = hosts.get(runtime.hostId);
			if (build === undefined) return [];
			if (custom && runtime.customImages !== true) return [];
			const host = given.hosts.find((each) => each.id === runtime.hostId);
			if (host === undefined || !makesShape(host, given.sizes, shape)) return [];
			return [build.poolId === undefined ? runtime : { ...runtime, poolId: build.poolId }];
		});
	}

	return { runtimes, fleet, eligibleRuntimes };
}
