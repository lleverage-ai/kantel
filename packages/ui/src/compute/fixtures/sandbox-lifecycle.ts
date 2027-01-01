// A sandbox made, stopped, started, forked, moved and deleted: each change shows at once, and settles as its host would
// report it.

import { HOUR, MINUTE } from "../../primitives/format.ts";
import type {
	CreateSandboxInput,
	Sandbox,
	SandboxesSource,
	SandboxKind,
	SandboxSize,
	TemplatesSource,
} from "../compute-model.ts";
import { DEFAULT_SANDBOX_SHAPES, presetOf, startingSnapshot } from "../compute-model.ts";
import { PERSONAL, slugOf, VIEWER } from "./accounts.ts";
import { refsOf } from "./environments.ts";
import { HOSTS } from "./hosts.ts";
import { nextId } from "./ids.ts";
import { sampleDisk, sampleResources } from "./machines.ts";
import { poolHosts } from "./pools.ts";
import { hostnameOf } from "./sandbox-samples.ts";
import { snapshotNow } from "./snapshots.ts";
import { type FixtureState, find, put } from "./state.ts";
import { flat, usageSeries } from "./usage.ts";

/** "a microvm", "an isolate". */
const article = (kind: SandboxKind): string => `${kind === "isolate" ? "an" : "a"} ${kind}`;

type Lifecycle = Pick<
	SandboxesSource,
	| "create"
	| "stop"
	| "pause"
	| "resume"
	| "fork"
	| "upgrade"
	| "moveTargets"
	| "move"
	| "recover"
	| "restartOnLatest"
	| "remove"
>;

export function createLifecycleFixtures(state: FixtureState, templates: TemplatesSource | undefined): Lifecycle {
	const { options, hosting, sandboxes, history, hosts, pools, pendingEnvironments, gate, answer, now } = state;
	const settleMs = options.settleMs ?? 1200;
	/** Moves a sandbox to `to` after `settleMs`, as a host would report. */
	const settle = (id: string, to: (box: Sandbox) => Sandbox) => {
		setTimeout(() => {
			const box = sandboxes.get(id);
			if (box !== undefined) put(sandboxes, to(box));
		}, settleMs);
	};
	return {
		create: (input: CreateSandboxInput) =>
			answer("create", async () => {
				// The sample's hosts run microVMs, so that is what Kantel would pick.
				const kind = input.kind === "auto" ? "microvm" : input.kind;
				// In a pool, on one of its hosts that is up and runs the type; refused as Kantel refuses it, naming the pool.
				const pooled = input.poolId === undefined ? undefined : poolHosts(state, input.poolId, kind);
				if (input.poolId !== undefined && pooled?.length === 0) {
					const name = pools.get(input.poolId)?.name ?? input.poolId;
					throw Object.assign(new Error(`No host in pool ${name} can run ${article(kind)} sandbox now`), {
						code: "unavailable",
					});
				}
				const hostId = input.hostId ?? pooled?.[0]?.id;
				const made = input.templateId === undefined ? undefined : await templates?.get(input.templateId);
				// A template's own vCPUs and memory when the sliders weren't moved off them.
				const shape =
					input.shape ?? (made === undefined ? undefined : { vcpus: made.spec.vcpus, memoryMb: made.spec.memoryMb });
				const id = nextId("sbx");
				const name = input.name?.trim() || `sandbox-${id.slice(-4)}`;
				const box: Sandbox = {
					id,
					name,
					hostname: hostnameOf(name, slugOf(state, input.accountId)),
					accountId: input.accountId,
					kind,
					size:
						shape === undefined
							? "medium"
							: ((presetOf(DEFAULT_SANDBOX_SHAPES, shape)?.name ?? "medium") as SandboxSize),
					...(shape === undefined
						? kind === "isolate"
							? {}
							: { resources: sampleResources("medium") }
						: {
								resources: {
									vcpus: shape.vcpus,
									memoryGb: shape.memoryMb / 1024,
									// The disk chosen, else as a host gives it: a preset's own, else the smallest preset's with
									// at least its memory.
									diskGb: kind === "isolate" ? 0 : (input.shape?.diskGb ?? sampleDisk(shape.memoryMb)),
								},
							}),
					state: "starting",
					createdAt: now(),
					createdBy: VIEWER.name,
					creator: { kind: "user", id: VIEWER.id },
					autoStopMinutes: input.autoStopMinutes ?? null,
					...(input.autoStopMinutes === undefined ? {} : { stopsAt: now() + input.autoStopMinutes * MINUTE }),
					...(input.idleStopMinutes === undefined
						? {}
						: { idleStopMinutes: input.idleStopMinutes, idleStopsAt: now() + input.idleStopMinutes * MINUTE }),
					usage: flat(),
					...(hosting === "hosted" ? { costCents: 0 } : {}),
					// The host asked for, else where the sample's placement puts each type.
					...((hostId ?? (kind === "isolate" ? "hst_home" : "hst_hetzner_1")) === "hst_home"
						? { hostId: "hst_home", hostName: "home-server" }
						: hostId === undefined || hostId === "hst_hetzner_1"
							? { hostId: "hst_hetzner_1", hostName: "hetzner-fsn1-01" }
							: {
									hostId,
									hostName: HOSTS.find((host) => host.id === hostId)?.name ?? hostId,
								}),
					shared: input.accountId !== PERSONAL.id,
					...(input.environmentIds === undefined || input.environmentIds.length === 0
						? {}
						: { environments: refsOf(state, input.environmentIds) }),
					...(made === undefined
						? {}
						: {
								template: {
									id: made.id,
									name: made.name,
									version: made.version,
									// Only a snapshot of its current version restores, and only into the vCPUs and memory it was
									// built as.
									start:
										startingSnapshot(made) === undefined ||
										shape?.vcpus !== made.spec.vcpus ||
										shape.memoryMb !== made.spec.memoryMb
											? "boot"
											: "snapshot",
								},
							}),
				};
				put(sandboxes, box);
				history.set(id, []);
				// An isolate is up almost at once; a microVM from a snapshot in about a second.
				settle(id, (current) => ({ ...current, state: "running", usage: usageSeries(id.length, 0.3) }));
				return box;
			}),
		stop: (id) =>
			answer(`stop ${id}`, () => {
				const box = put(sandboxes, { ...find(sandboxes, id, "sandbox"), state: "stopping" });
				settle(id, (current) => {
					const { stopsAt: _, ...rest } = current;
					return { ...rest, state: "stopped", ...snapshotNow(state, current), usage: flat() };
				});
				return box;
			}),
		pause: (id) =>
			answer(`pause ${id}`, () => {
				const box = put(sandboxes, { ...find(sandboxes, id, "sandbox"), state: "stopping" });
				settle(id, (current) => {
					const { stopsAt: _, ...rest } = current;
					return { ...rest, state: "paused", ...snapshotNow(state, current), usage: flat() };
				});
				return box;
			}),
		resume: (id) =>
			answer(`resume ${id}`, () => {
				const { error: _, ...current } = find(sandboxes, id, "sandbox");
				const box = put(sandboxes, { ...current, state: "starting", stopsAt: now() + HOUR });
				settle(id, (latest) => {
					// Running, it has its pending environments' files and repositories.
					pendingEnvironments.delete(id);
					return { ...latest, state: "running", usage: usageSeries(id.length + 3, 0.3) };
				});
				return box;
			}),
		fork: (id) =>
			answer(`fork ${id}`, () => {
				const { snapshot: _, ...from } = find(sandboxes, id, "sandbox");
				const forkId = nextId("sbx");
				const name = `${from.name}-fork`;
				const box: Sandbox = {
					...from,
					id: forkId,
					name,
					hostname: hostnameOf(name, slugOf(state, from.accountId)),
					state: "starting",
					createdAt: now(),
					createdBy: VIEWER.name,
					creator: { kind: "user", id: VIEWER.id },
					stopsAt: now() + HOUR,
					usage: flat(),
					forkedFrom: from.id,
					...(hosting === "hosted" ? { costCents: 0 } : {}),
				};
				put(sandboxes, box);
				history.set(forkId, []);
				settle(forkId, (current) => ({ ...current, state: "running", usage: usageSeries(forkId.length, 0.3) }));
				return box;
			}),
		// As Kantel does: the same sandbox, a microVM now, running once its files are in.
		upgrade: (id) =>
			gate(() => {
				const current = find(sandboxes, id, "sandbox");
				if (current.kind !== "isolate") return current;
				const box = put(sandboxes, { ...current, kind: "microvm", state: "running" });
				return box;
			}),
		// The other online hosts of its host's pool that run microVMs. No dry run: each restarts, with no estimate.
		moveTargets: (box) =>
			gate(() => {
				const own = hosts.get(box.hostId ?? "");
				if (own === undefined) return [];
				return [...hosts.values()]
					.filter((host) => host.id !== own.id && host.poolId === own.poolId && host.state === "online" && host.kvm)
					.map((host) => ({ hostId: host.id, hostName: host.name }));
			}),
		// As Kantel does: `moving` while its disk is copied, then while it starts there, and running there once moved.
		move: (id, choice) =>
			gate(async () => {
				const current = find(sandboxes, id, "sandbox");
				const hostName = hosts.get(choice.hostId)?.name ?? choice.hostId;
				const move = { hostId: choice.hostId, hostName, keepMemory: false, startedAt: now() };
				put(sandboxes, { ...current, state: "moving", move: { ...move, phase: "copying" } });
				await new Promise((resolve) => setTimeout(resolve, settleMs * 2));
				put(sandboxes, { ...find(sandboxes, id, "sandbox"), move: { ...move, phase: "starting" } });
				await new Promise((resolve) => setTimeout(resolve, settleMs));
				const { move: _, ...moved } = find(sandboxes, id, "sandbox");
				return put(sandboxes, { ...moved, state: "running", hostId: choice.hostId, hostName, stopsAt: now() + HOUR });
			}),
		recover: (id) =>
			gate(() => {
				const { error: _, ...current } = find(sandboxes, id, "sandbox");
				const box = put(sandboxes, { ...current, state: "starting" });
				settle(id, (latest) => ({ ...latest, state: "running", stopsAt: now() + HOUR }));
				return box;
			}),
		// As a recover, but it comes back on its base image's latest version: nothing outdated about it any more.
		restartOnLatest: (id) =>
			gate(() => {
				const { error: _, base, ...current } = find(sandboxes, id, "sandbox");
				const onLatest =
					base === undefined
						? {}
						: {
								base: {
									image: base.image,
									outdated: false,
									...(base.latest === undefined
										? base.version === undefined
											? {}
											: { version: base.version }
										: { version: base.latest.version, latest: base.latest }),
								},
							};
				const box = put(sandboxes, { ...current, ...onLatest, state: "starting" });
				settle(id, (latest) => ({
					...latest,
					state: "running",
					stopsAt: now() + HOUR,
					usage: usageSeries(id.length + 5, 0.3),
				}));
				return box;
			}),
		remove: (id) =>
			gate(() => {
				find(sandboxes, id, "sandbox");
				sandboxes.delete(id);
				history.delete(id);
			}),
	};
}
