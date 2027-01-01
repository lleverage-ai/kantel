// The sandboxes as the console reads and changes them. Making and ending one is `sandbox-lifecycle.ts`; the other parts
// of a sandbox's page come from the subject each is of.

import { sandboxNameProblem } from "@kantel/contracts";
import { MINUTE } from "../../primitives/format.ts";
import type { SandboxesSource, TemplatesSource } from "../compute-model.ts";
import { DEFAULT_SANDBOX_SHAPES } from "../compute-model.ts";
import { createAccessFixtures } from "./access.ts";
import { createActivityFixtures } from "./activity.ts";
import { createSandboxEnvironmentFixtures } from "./environments.ts";
import { sampleFolder, samplePart } from "./files.ts";
import { HOSTS } from "./hosts.ts";
import { poolHosts, readPools } from "./pools.ts";
import { createLifecycleFixtures } from "./sandbox-lifecycle.ts";
import { type FixtureState, find, put } from "./state.ts";
import { createUsageFixtures } from "./usage.ts";

export function createSandboxFixtures(state: FixtureState, templates: TemplatesSource | undefined): SandboxesSource {
	const { hosting, sandboxes, sandboxGrants, hosts, gate, now, moved } = state;
	return {
		...createLifecycleFixtures(state, templates),
		...createAccessFixtures(state),
		...createActivityFixtures(state),
		...createUsageFixtures(state),
		environments: createSandboxEnvironmentFixtures(state),
		// A pool's shapes are the sample's, with no microVMs where none of its hosts that are up runs them.
		shapes: (_accountId: string, _hostId?: string, poolId?: string) =>
			gate(() => ({
				isolate: DEFAULT_SANDBOX_SHAPES.isolate,
				microvm:
					poolId === undefined || poolHosts(state, poolId, "microvm").length > 0
						? DEFAULT_SANDBOX_SHAPES.microvm
						: { ...DEFAULT_SANDBOX_SHAPES.microvm, available: false },
				...(hosting === "hosted" && DEFAULT_SANDBOX_SHAPES.rates !== undefined
					? { rates: DEFAULT_SANDBOX_SHAPES.rates }
					: {}),
			})),
		// The sample's hosts as a super-admin sees them: each one shared, so any account may be put on one.
		hosts: () =>
			gate(() =>
				HOSTS.map((sample) => {
					const host = hosts.get(sample.id) ?? sample;
					return {
						id: host.id,
						name: host.name,
						state: host.state,
						kinds: host.kvm ? (["microvm", "isolate"] as const) : (["isolate"] as const),
						shared: true,
						...(host.poolId === undefined ? {} : { poolId: host.poolId }),
					};
				}),
			),
		// The pools the Hosts page has, which the `pools` option chooses: `fail` can't be read.
		pools: () => gate(() => readPools(state)),
		// Each in its host's pool as the `pools` option puts the hosts.
		list: (accountId) =>
			gate(() =>
				[...sandboxes.values()]
					.filter((box) => box.accountId === accountId)
					.map((box) => {
						const poolId = box.hostId === undefined ? undefined : hosts.get(box.hostId)?.poolId;
						const grants = sandboxGrants.get(box.id);
						return {
							...box,
							...(poolId === undefined ? {} : { poolId }),
							...(grants === undefined ? {} : { grants }),
						};
					})
					.sort((a, b) => b.createdAt - a.createdAt),
			),
		get: (id) => gate(() => find(sandboxes, id, "sandbox")),
		setAutoStop: (id, minutes) =>
			gate(() => {
				const { stopsAt: _, ...box } = find(sandboxes, id, "sandbox");
				return put(
					sandboxes,
					minutes === undefined
						? { ...box, autoStopMinutes: null }
						: { ...box, autoStopMinutes: minutes, stopsAt: now() + minutes * MINUTE },
				);
			}),
		setIdleStop: (id, minutes) =>
			gate(() => {
				const { idleStopMinutes: _, idleStopsAt: __, ...box } = find(sandboxes, id, "sandbox");
				return put(
					sandboxes,
					minutes === undefined ? box : { ...box, idleStopMinutes: minutes, idleStopsAt: now() + minutes * MINUTE },
				);
			}),
		rename: (id, name) =>
			gate(() => {
				const box = find(sandboxes, id, "sandbox");
				const problem = sandboxNameProblem(name);
				if (problem !== undefined) throw new Error(problem);
				// As the API's: the name only, its address stays.
				return put(sandboxes, { ...box, name });
			}),
		files: {
			list: (id, path) =>
				gate(() => ({
					items: sampleFolder(sandboxes.get(id)?.kind, path).map((entry) => moved(entry, ["modifiedAt"])),
				})),
			read: (_id, path, range) => gate(() => samplePart(path, range)),
		},
	};
}
