// The pools the hosts are in.

import { DAY } from "../../primitives/format.ts";
import type { Host, HostsSource, Pool, SandboxKind } from "../compute-model.ts";
import { POOL_NAME_PATTERN } from "../compute-model.ts";
import { nextId } from "./ids.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { type FixtureClock, type FixtureState, find } from "./state.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The sample pools, by the `pools` option: the default first. */
function samplePools(kind: "many" | "one" | "long-names", at: (time: number) => number): Pool[] {
	const pool = (id: string, name: string, made: number): Pool => ({
		id,
		name,
		default: id === "pool_default",
		hosts: 0,
		createdAt: at(FIXTURE_NOW - made),
	});
	if (kind === "one") return [pool("pool_default", "default", 30 * DAY)];
	const long = kind === "long-names";
	return [
		pool("pool_default", long ? "default-pool-for-the-analytical-engines-research-and-dev-team" : "default", 30 * DAY),
		pool("pool_ci", long ? "continuous-integration-runners-for-every-repository-we-maintain" : "ci", 20 * DAY),
		pool(
			"pool_workflows",
			long ? "workflow-runtimes-and-scheduled-jobs-for-the-production-stack" : "workflows",
			2 * DAY,
		),
	];
}

/** The pools a source starts with, by its `pools` option. */
export function seedPools(options: ComputeFixtureOptions, { at }: FixtureClock): Map<string, Pool> {
	const poolKind = options.pools ?? "many";
	return new Map(
		poolKind === "none" || poolKind === "fail" ? [] : samplePools(poolKind, at).map((pool) => [pool.id, pool]),
	);
}

/** A pool as the API answers it: how many hosts are in it now. */
export const poolView = ({ hosts }: FixtureState, pool: Pool): Pool => ({
	...pool,
	hosts: [...hosts.values()].filter((host) => host.poolId === pool.id).length,
});

/** Every pool, as each page that offers them reads them: refused where the `pools` option is `fail`. */
export function readPools(state: FixtureState): Pool[] {
	if (state.options.pools === "fail") throw new Error("Kantel couldn't read the pools right now.");
	return [...state.pools.values()].map((pool) => poolView(state, pool));
}

/** A pool's hosts that are up and run `kind`. */
export const poolHosts = ({ hosts }: FixtureState, poolId: string, kind: SandboxKind): Host[] =>
	[...hosts.values()].filter(
		(host) => host.poolId === poolId && host.state === "online" && (kind === "isolate" || host.kvm),
	);

export function createPoolFixtures(state: FixtureState): NonNullable<HostsSource["pools"]> {
	const { pools, gate, now } = state;
	const poolNamed = (name: string, except?: string) => {
		if (!POOL_NAME_PATTERN.test(name)) {
			throw new Error("A pool's name is lower-case letters, digits and dashes, such as ci");
		}
		if ([...pools.values()].some((pool) => pool.name === name && pool.id !== except)) {
			throw Object.assign(new Error(`The account has a pool named ${name}`), { code: "conflict" });
		}
	};
	return {
		list: () => gate(() => readPools(state)),
		create: (name: string) =>
			gate(() => {
				poolNamed(name);
				const pool: Pool = { id: nextId("pool"), name, default: false, hosts: 0, createdAt: now() };
				pools.set(pool.id, pool);
				return poolView(state, pool);
			}),
		rename: (id: string, name: string) =>
			gate(() => {
				poolNamed(name, id);
				const pool = { ...find(pools, id, "pool"), name };
				pools.set(id, pool);
				return poolView(state, pool);
			}),
		makeDefault: (id: string) =>
			gate(() => {
				find(pools, id, "pool");
				for (const [key, pool] of pools) pools.set(key, { ...pool, default: key === id });
				return poolView(state, find(pools, id, "pool"));
			}),
		remove: (id: string) =>
			gate(() => {
				const pool = poolView(state, find(pools, id, "pool"));
				if (pool.default) {
					throw Object.assign(new Error(`${pool.name} is the default pool: make another the default first`), {
						code: "conflict",
					});
				}
				if (pool.hosts > 0) {
					throw Object.assign(
						new Error(
							`${pool.name} still has ${pool.hosts === 1 ? "a host" : `${pool.hosts} hosts`} in it: move them to another pool first`,
						),
						{ code: "conflict" },
					);
				}
				pools.delete(id);
			}),
	};
}
