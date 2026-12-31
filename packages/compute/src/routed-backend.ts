/**
 * Two backends as one: sandboxes on `primary` (the hosts that joined, such as an account's own hosts) and
 * on `fallback` (such as the stub) side by side, each sandbox and snapshot answered by the backend that holds it.
 *
 * The compute service places a sandbox by choosing its eligible hosts from `capabilities()`, which lists both
 * backends' hosts: a create goes to `primary` when any eligible host is one of its own, and to `fallback` otherwise. A
 * hosted deployment uses it to run an account's sandboxes on the account's own hosts while every other account keeps
 * the stand-in it had.
 *
 * A sandbox or snapshot stays on the backend that holds it: adding a host changes where new sandboxes go, not where
 * existing disks are. For those calls the service passes every qualifying host the account may use (online, the
 * type, the labels), and the backend that answers gets the ones among them that are its own. A sandbox neither holds
 * (its create failed, say) isn't sent to `fallback` to be answered as if it were there: it is refused (`NOT_HELD`), and
 * the service makes it again with `create`, which places it as any new sandbox. Its destroy goes to `primary`, which
 * settles it by the host its record names (`DestroyOptions.hostId`): its host may have deleted it and forgotten its
 * placement before the delete's answer was lost, and `fallback` (a stub) can't speak for an account's host.
 *
 * Templates are each backend's own too: their runtimes are both backends' hosts', a build goes to the backend whose host
 * it names, and a template snapshot is answered by the backend its reference is of (`holdsSnapshot`).
 */
// biome-ignore lint/correctness/noNodejsModules: node:async_hooks (AsyncLocalStorage) is provided by Node, Bun and Cloudflare Workers with nodejs_compat.
import { AsyncLocalStorage } from "node:async_hooks";
import { KantelError, placementError } from "@kantel/contracts";
import type {
	BackendCapabilities,
	BackendSize,
	CreateGateway,
	CreateOutcome,
	DestroyOptions,
	MovePlanSpec,
	MoveSpec,
	Placement,
	SandboxBackend,
	SandboxSpec,
	StartOutcome,
	UpgradeSpec,
} from "./backend.ts";

/**
 * Per-call handoff of a sandbox's placement from `holds` to `primary`: written once while `holds` runs and consumed
 * once on `primary`'s first lookup, so a routed call reads the placement once while any later lookup in the same call
 * (a move check after a failure, a retry) reads the store afresh.
 */
interface RoutingHandoff {
	readonly sandboxId: string;
	accepting: boolean;
	placement?: unknown;
}

const activeRouting = new AsyncLocalStorage<RoutingHandoff>();

/** Keeps the placement `holds` just read for `sandboxId` so `primary` can consume it once in the same call. */
export function rememberRoutedPlacement<T>(sandboxId: string, placement: T): void {
	const handoff = activeRouting.getStore();
	if (handoff === undefined || !handoff.accepting || handoff.sandboxId !== sandboxId) return;
	handoff.placement = placement;
	handoff.accepting = false;
}

/** Takes and clears the placement `holds` just read for `sandboxId` in the active routed call, if any. */
export function takeRoutedPlacement<T>(sandboxId: string): T | undefined {
	const handoff = activeRouting.getStore();
	if (handoff === undefined || handoff.sandboxId !== sandboxId || handoff.placement === undefined) return undefined;
	const placement = handoff.placement as T;
	handoff.placement = undefined;
	return placement;
}

/** Every method on `SandboxBackend`, optional ones required here (`undefined` when neither backend implements one). */
type EveryBackendMethod = { [K in Exclude<keyof SandboxBackend, never>]: SandboxBackend[K] };

export interface RoutedBackendOptions {
	readonly primary: SandboxBackend;
	readonly fallback: SandboxBackend;
	/** Whether `primary` holds the sandbox (it was placed there). */
	holds(sandboxId: string): Promise<boolean>;
	/**
	 * Whether `fallback` holds a sandbox `primary` doesn't (its placement there is recorded). Absent, it is taken to hold
	 * every such sandbox. One `fallback` has just made here is taken as held before then, so the calls of its boot (its
	 * egress, sent before it is recorded as running) reach it.
	 */
	fallbackHolds?(sandboxId: string): Promise<boolean>;
	/** Whether a snapshot reference is `primary`'s. */
	holdsSnapshot(ref: string): boolean;
}

/** What a call for a sandbox neither backend holds is refused with. */
export const NOT_HELD =
	"No backend holds this sandbox: it isn't on one of the account's own hosts or on the deployment's shared hosts " +
	"(it was never placed, if its create failed)";

/**
 * What a create made again is refused with when `primary` holds the sandbox but can't take it now: it stays placed on
 * one of the account's own hosts until that host says what it has, or the sandbox is deleted.
 */
export const HELD_ELSEWHERE =
	"It is placed on one of the account's own hosts, none of which may take it now; it stays there until that host " +
	"says whether it has it, or until it is deleted";

export function createRoutedBackend(options: RoutedBackendOptions): SandboxBackend {
	const { primary, fallback, fallbackHolds } = options;
	/** Sandboxes `fallback` made here whose placement `fallbackHolds` doesn't see yet; each goes once it does. */
	const madeOnFallback = new Set<string>();
	const made = (backend: SandboxBackend, sandboxIds: readonly string[]) => {
		if (backend === fallback && fallbackHolds !== undefined) for (const id of sandboxIds) madeOnFallback.add(id);
	};
	const fallbackFor = async (sandboxId: string): Promise<SandboxBackend> => {
		if (fallbackHolds === undefined) return fallback;
		if (await fallbackHolds(sandboxId)) {
			madeOnFallback.delete(sandboxId);
			return fallback;
		}
		if (madeOnFallback.has(sandboxId)) return fallback;
		throw placementError("unavailable", "host_unavailable", NOT_HELD);
	};
	/** Checks `options.holds(sandboxId)` and runs `run` in one handoff scope so `primary` reuses the placement read. */
	const withHolds = <T>(sandboxId: string, run: (held: boolean) => Promise<T>): Promise<T> => {
		const handoff: RoutingHandoff = { sandboxId, accepting: true };
		return activeRouting.run(handoff, async () => {
			let held: boolean;
			try {
				held = await options.holds(sandboxId);
			} finally {
				handoff.accepting = false;
			}
			return run(held);
		});
	};
	/** Runs `run` on the backend that holds the sandbox, refusing when neither does. */
	const withSandbox = <T>(sandboxId: string, run: (backend: SandboxBackend) => Promise<T>): Promise<T> =>
		withHolds(sandboxId, async (held) => run(held ? primary : await fallbackFor(sandboxId)));
	const forRef = (ref: string): SandboxBackend => (options.holdsSnapshot(ref) ? primary : fallback);

	/**
	 * Which of the service's eligible hosts are `backend`'s own. Told by `fallback`'s hosts, a stub's few, kept in memory:
	 * `primary` would read every host it has, on every call. One in neither, gone since, is `primary`'s to refuse.
	 */
	async function ownOf(backend: SandboxBackend, eligibleHosts: readonly string[]): Promise<string[]> {
		const shared = new Set((await fallback.capabilities()).hosts.map((host) => host.id));
		return eligibleHosts.filter((id) => shared.has(id) === (backend === fallback));
	}

	/**
	 * The service's eligible hosts narrowed to `backend`'s own: the constraints kept, the disk's backend respected. On
	 * `fallback`, none left is refused here, saying which hosts it may use (`primary` says which host its disk is on).
	 */
	async function affine<T extends { readonly eligibleHosts: readonly string[] }>(
		backend: SandboxBackend,
		input: T,
	): Promise<T> {
		const eligibleHosts = await ownOf(backend, input.eligibleHosts);
		if (backend === fallback && eligibleHosts.length === 0 && input.eligibleHosts.length > 0) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				`It is on the deployment's shared hosts, none of which it may use now; it may use ${input.eligibleHosts.join(", ")}`,
			);
		}
		return { ...input, eligibleHosts };
	}

	/** The backend a host is on: `primary` when it is one of its hosts, else `fallback`. */
	const forHost = async (hostId: string): Promise<SandboxBackend> =>
		(await primary.capabilities()).hosts.some((host) => host.id === hostId) ? primary : fallback;

	const hasTemplates = (backend: SandboxBackend) =>
		backend.templateRuntimes !== undefined &&
		backend.buildTemplate !== undefined &&
		backend.deleteTemplateSnapshot !== undefined;
	const anyTemplates = hasTemplates(primary) || hasTemplates(fallback);
	const anyUpgrade = primary.upgrade !== undefined || fallback.upgrade !== undefined;
	const anyMove = primary.move !== undefined || fallback.move !== undefined;

	/** A create made again for a sandbox `primary` holds: on `own`, `primary`'s eligible hosts, refused when it has none now. */
	function heldBy(spec: SandboxSpec, own: readonly string[]): SandboxSpec {
		if (spec.fromSnapshot !== undefined && !options.holdsSnapshot(spec.fromSnapshot)) {
			throw new KantelError("conflict", HELD_ELSEWHERE);
		}
		if (own.length === 0) throw placementError("unavailable", "host_unavailable", HELD_ELSEWHERE);
		return { ...spec, eligibleHosts: own };
	}

	const routed: EveryBackendMethod = {
		templateRuntimes: anyTemplates
			? async () => {
					const [first, second] = await Promise.all([
						hasTemplates(primary) ? primary.templateRuntimes?.() : [],
						hasTemplates(fallback) ? fallback.templateRuntimes?.() : [],
					]);
					return [...(first ?? []), ...(second ?? [])];
				}
			: undefined,
		buildTemplate: anyTemplates
			? async (spec) => {
					const backend = await forHost(spec.hostId);
					if (!hasTemplates(backend) || backend.buildTemplate === undefined) {
						throw new KantelError("not_supported", `The host ${spec.hostId} can't build templates`);
					}
					return backend.buildTemplate(spec);
				}
			: undefined,
		deleteTemplateSnapshot: anyTemplates
			? async (bytes) => {
					// Bytes its build never answered for are on the host it was built on.
					const backend = bytes.ref === undefined ? await forHost(bytes.hostId) : forRef(bytes.ref);
					await backend.deleteTemplateSnapshot?.(bytes);
				}
			: undefined,
		// The backend that has the host says; one with no word (the stub) has every host it has connected.
		hostConnected:
			primary.hostConnected === undefined && fallback.hostConnected === undefined
				? undefined
				: async (hostId: string) => (await primary.hostConnected?.(hostId)) ?? fallback.hostConnected?.(hostId),
		hostReached:
			primary.hostReached === undefined && fallback.hostReached === undefined
				? undefined
				: async (hostId: string) => {
						const owner = (await primary.hostConnected?.(hostId)) === undefined ? fallback : primary;
						return (await owner.hostReached?.(hostId)) ?? (await owner.hostConnected?.(hostId)) ?? true;
					},
		// Each backend fences what it placed there; one whose hosts are never lost has none.
		fenceHost:
			primary.fenceHost === undefined && fallback.fenceHost === undefined
				? undefined
				: async (hostId: string, sandboxIds: readonly string[], seenAt: number | undefined) => [
						...((await primary.fenceHost?.(hostId, sandboxIds, seenAt)) ?? []),
						...((await fallback.fenceHost?.(hostId, sandboxIds, seenAt)) ?? []),
					],
		hostSandboxes:
			primary.hostSandboxes === undefined && fallback.hostSandboxes === undefined
				? undefined
				: async (hostId: string) => [
						...((await primary.hostSandboxes?.(hostId)) ?? []),
						...((await fallback.hostSandboxes?.(hostId)) ?? []),
					],
		fencedOn:
			primary.fencedOn === undefined && fallback.fencedOn === undefined
				? undefined
				: async (sandboxId: string) => (await primary.fencedOn?.(sandboxId)) ?? fallback.fencedOn?.(sandboxId),
		async capabilities(): Promise<BackendCapabilities> {
			const [first, second] = await Promise.all([primary.capabilities(), fallback.capabilities()]);
			const sizes = new Map<string, BackendSize>();
			for (const size of [...first.sizes, ...second.sizes]) if (!sizes.has(size.name)) sizes.set(size.name, size);
			return {
				types: [...new Set([...first.types, ...second.types])],
				sizes: [...sizes.values()],
				hosts: [...first.hosts, ...second.hosts],
			};
		},
		async create(spec): Promise<Placement> {
			// A new sandbox goes to the backend its snapshot (or its template's) is on, else to `primary` for any of its hosts.
			const own = await ownOf(primary, spec.eligibleHosts);
			const snapshot = spec.fromSnapshot ?? spec.template?.snapshot;
			const backend = snapshot !== undefined ? forRef(snapshot) : own.length > 0 ? primary : fallback;
			// One `primary` holds already is a create made again (its first went unanswered, and is kept placed there until
			// its host says): it stays with `primary`, whose own checks decide it (refused while unsettled or there, made
			// again once lost). It never goes to `fallback` too, which would leave two backends holding one ID: so whether it
			// is held is asked only of one that would.
			if (backend === primary && own.length > 0) return primary.create({ ...spec, eligibleHosts: own });
			return withHolds(spec.sandboxId, async (held) => {
				if (held) return primary.create(heldBy(spec, own));
				const placement = await backend.create(await affine(backend, spec));
				made(backend, [spec.sandboxId]);
				return placement;
			});
		},
		start: (id, boot) => withSandbox(id, async (backend) => backend.start(id, await affine(backend, boot))),
		// The backend that holds it checks, among its own hosts; one with no versioned images has nothing to check.
		prepareRebase: (id, how) =>
			withSandbox(id, async (backend) => await backend.prepareRebase?.(id, await affine(backend, how))),
		stop: (id, how) => withSandbox(id, (backend) => backend.stop(id, how)),
		resume: (id, boot) => withSandbox(id, async (backend) => backend.resume(id, await affine(backend, boot))),
		async fork(source, targets) {
			const run = async (backend: SandboxBackend) => {
				const placements = await backend.fork(
					source,
					await Promise.all(targets.map((target) => affine(backend, target))),
				);
				made(
					backend,
					targets.map((target) => target.sandboxId),
				);
				return placements;
			};
			return source.snapshot === undefined ? withSandbox(source.sandboxId, run) : run(forRef(source.snapshot));
		},
		recover: (id, boot) => withSandbox(id, async (backend) => backend.recover(id, await affine(backend, boot))),
		// An upgrade stays on the backend that holds the isolate, among its own hosts: its files are there.
		upgrade: anyUpgrade
			? (id: string, spec: UpgradeSpec, operationId: string) =>
					withSandbox(id, async (backend) => {
						if (backend.upgrade === undefined) {
							throw new KantelError("not_supported", "This sandbox's hosts don't upgrade isolates to microVMs");
						}
						// A snapshot on the other backend's hosts is out of its reach: no host the sandbox may use holds it.
						if (spec.intoSnapshot !== undefined && forRef(spec.intoSnapshot) !== backend) {
							throw placementError(
								"unavailable",
								"host_unavailable",
								"The snapshot is on hosts this sandbox's upgrade can't use: an isolate upgrades into a snapshot on its own hosts",
							);
						}
						return backend.upgrade(id, await affine(backend, spec), operationId);
					})
			: undefined,
		settleUpgrade: anyUpgrade
			? (id: string, operationId: string) =>
					withSandbox(id, async (backend) =>
						backend.settleUpgrade === undefined ? { state: "failed" as const } : backend.settleUpgrade(id, operationId),
					)
			: undefined,
		// A create is settled by the backend that placed it. One `primary` doesn't hold is `fallback`'s to say, or, where that
		// never says (the stub), on neither.
		settleCreate:
			primary.settleCreate === undefined && fallback.settleCreate === undefined
				? undefined
				: (id: string, attempt: number, gateway: CreateGateway): Promise<CreateOutcome> =>
						withHolds(id, async (held) => {
							const outcome = await (held ? primary : fallback).settleCreate?.(id, attempt, gateway);
							return outcome ?? { state: held ? "pending" : "unplaced" };
						}),
		// A start is settled by the backend that holds the sandbox; one that can't say leaves it as it is.
		settleStart:
			primary.settleStart === undefined && fallback.settleStart === undefined
				? undefined
				: (id: string): Promise<StartOutcome> =>
						withSandbox(id, async (backend) => (await backend.settleStart?.(id)) ?? { state: "pending" }),
		// A move stays on the backend that holds the sandbox, among its own hosts: its disk is there.
		move: anyMove
			? (id: string, spec: MoveSpec, operationId: string) =>
					withSandbox(id, async (backend) => {
						if (backend.move === undefined) {
							throw new KantelError("not_supported", "This sandbox's hosts don't move sandboxes between them");
						}
						return backend.move(id, await affine(backend, spec), operationId);
					})
			: undefined,
		settleMove: anyMove
			? (id: string, operationId: string) =>
					withSandbox(id, async (backend) =>
						backend.settleMove === undefined ? { state: "failed" as const } : backend.settleMove(id, operationId),
					)
			: undefined,
		planMove: anyMove
			? (id: string, spec: MovePlanSpec) =>
					withSandbox(id, async (backend) => {
						if (backend.planMove === undefined) return undefined;
						return backend.planMove(id, await affine(backend, spec));
					})
			: undefined,
		// One `primary` holds is its to destroy, as is one neither holds: `primary` settles that by the host its record names
		// (written off, deleted there, or refused while that host can't be reached), which `fallback`, a stub, can't speak
		// for. Without `fallbackHolds`, `fallback` holds everything `primary` doesn't, and answers it.
		destroy(id, destroyOptions?: DestroyOptions) {
			const made = madeOnFallback.delete(id);
			return withHolds(id, async (held) => {
				if (held) return primary.destroy(id, destroyOptions);
				if (fallbackHolds !== undefined && !made && !(await fallbackHolds(id))) {
					return primary.destroy(id, destroyOptions);
				}
				return fallback.destroy(id, destroyOptions);
			});
		},
		exec: (id, request) => withSandbox(id, (backend) => backend.exec(id, request)),
		killCommand: (id, commandId) =>
			withSandbox(id, async (backend) => {
				if (backend.killCommand === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend can't stop a command");
				}
				await backend.killCommand(id, commandId);
			}),
		commandResult: (id, commandId, how) =>
			withSandbox(id, (backend) => {
				if (backend.commandResult === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend keeps no command results");
				}
				return backend.commandResult(id, commandId, how);
			}),
		commandOutput: (id, commandId, stream, range, signal) =>
			withSandbox(id, (backend) => {
				if (backend.commandOutput === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend keeps no command output past its result");
				}
				return backend.commandOutput(id, commandId, stream, range, signal);
			}),
		readFile: (id, path, range) => withSandbox(id, (backend) => backend.readFile(id, path, range)),
		writeFile: (id, path, content, mode, options) =>
			withSandbox(id, (backend) => backend.writeFile(id, path, content, mode, options)),
		readFileStream:
			primary.readFileStream === undefined && fallback.readFileStream === undefined
				? undefined
				: (id, path) =>
						withSandbox(id, (backend) => {
							if (backend.readFileStream === undefined) {
								throw new KantelError("not_supported", "This sandbox's backend can't stream files");
							}
							return backend.readFileStream(id, path);
						}),
		writeFileStream:
			primary.writeFileStream === undefined && fallback.writeFileStream === undefined
				? undefined
				: (id, path, body, mode) =>
						withSandbox(id, (backend) => {
							if (backend.writeFileStream === undefined) {
								throw new KantelError("not_supported", "This sandbox's backend can't stream files");
							}
							return backend.writeFileStream(id, path, body, mode);
						}),
		deleteFile: (id, path) => withSandbox(id, (backend) => backend.deleteFile(id, path)),
		listFiles: (id, path) => withSandbox(id, (backend) => backend.listFiles(id, path)),
		writeFilePart: (id, path, upload, offset, body) =>
			withSandbox(id, (backend) => {
				if (backend.writeFilePart === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend can't take files in parts");
				}
				return backend.writeFilePart(id, path, upload, offset, body);
			}),
		completeFileParts: (id, path, upload, size, sha256, mode) =>
			withSandbox(id, (backend) => {
				if (backend.completeFileParts === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend can't take files in parts");
				}
				return backend.completeFileParts(id, path, upload, size, sha256, mode);
			}),
		abortFileParts: (id, path, upload) =>
			withSandbox(id, (backend) => {
				if (backend.abortFileParts === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend can't take files in parts");
				}
				return backend.abortFileParts(id, path, upload);
			}),
		extractArchive:
			primary.extractArchive === undefined && fallback.extractArchive === undefined
				? undefined
				: (id, archive, target) =>
						withSandbox(id, (backend) => {
							if (backend.extractArchive === undefined) {
								throw new KantelError("not_supported", "This sandbox's backend can't extract archives");
							}
							return backend.extractArchive(id, archive, target);
						}),
		processes: (id, limit) =>
			withSandbox(id, (backend) => {
				if (backend.processes === undefined) {
					throw new KantelError("not_supported", "This sandbox's backend can't list its processes");
				}
				return backend.processes(id, limit);
			}),
		refreshMounts:
			primary.refreshMounts === undefined && fallback.refreshMounts === undefined
				? undefined
				: (id, path) =>
						withSandbox(id, (backend) => {
							if (backend.refreshMounts === undefined) {
								throw new KantelError("not_supported", "This sandbox's backend can't refresh its mounts");
							}
							return backend.refreshMounts(id, path);
						}),
		takeSnapshot: (id, options) => withSandbox(id, (backend) => backend.takeSnapshot(id, options)),
		// On the backend its source is on; one without it never drops a snapshot's bytes on its own (`undefined`).
		keepSnapshot:
			primary.keepSnapshot === undefined && fallback.keepSnapshot === undefined
				? undefined
				: async (ref: string) => forRef(ref).keepSnapshot?.(ref),
		listSnapshotFiles: (ref, path) => forRef(ref).listSnapshotFiles(ref, path),
		readSnapshotFile: (ref, path) => forRef(ref).readSnapshotFile(ref, path),
		deleteSnapshot: (ref) => forRef(ref).deleteSnapshot(ref),
		exposePort: (id, port, how) => withSandbox(id, (backend) => backend.exposePort(id, port, how)),
		hidePort: (id, port) => withSandbox(id, (backend) => backend.hidePort(id, port)),
		openSsh: (id, how) => withSandbox(id, (backend) => backend.openSsh(id, how)),
		openDesktop: (id, how) => withSandbox(id, (backend) => backend.openDesktop(id, how)),
		openBrowser: (id, how) => withSandbox(id, (backend) => backend.openBrowser(id, how)),
		usage: (id) => withSandbox(id, (backend) => backend.usage(id)),
		usageReports:
			primary.usageReports === undefined && fallback.usageReports === undefined
				? undefined
				: async (since: number, until: number) => {
						const [first, second] = await Promise.all([
							primary.usageReports?.(since, until) ?? [],
							fallback.usageReports?.(since, until) ?? [],
						]);
						return [...first, ...second].sort((a, b) => a.at - b.at);
					},
		// Where the backend holding it placed it, even while it boots there.
		placedOn:
			primary.placedOn === undefined && fallback.placedOn === undefined
				? undefined
				: (id: string) => withHolds(id, async (held) => (held ? primary : fallback).placedOn?.(id)),
		updateEgress: (id, egress, revision) =>
			withSandbox(id, async (backend) => {
				await backend.updateEgress?.(id, egress, revision);
			}),
		// On the backend holding it; one without it gives the sandbox its new env at its next boot.
		updateEnv:
			primary.updateEnv === undefined && fallback.updateEnv === undefined
				? undefined
				: (id: string, env: { readonly [name: string]: string }) =>
						withSandbox(id, async (backend) => {
							await backend.updateEnv?.(id, env);
						}),
		// On the backend holding it, which drops what it holds of its protected values; one without it holds none.
		updateSecrets:
			primary.updateSecrets === undefined && fallback.updateSecrets === undefined
				? undefined
				: (id: string, version: number) =>
						withSandbox(id, async (backend) => {
							await backend.updateSecrets?.(id, version);
						}),
		// On the backend holding it, which updates or clears the sandbox's host-side Git signing config.
		updateSigning:
			primary.updateSigning === undefined && fallback.updateSigning === undefined
				? undefined
				: (id: string, signing: Parameters<NonNullable<SandboxBackend["updateSigning"]>>[1], version: number) =>
						withSandbox(id, async (backend) => {
							await backend.updateSigning?.(id, signing, version);
						}),
		async revokeHost(hostId) {
			await primary.revokeHost?.(hostId);
		},
		// On the backend holding the sandbox; a disk's versions may be on either backend's hosts.
		commitStickyDisk:
			primary.commitStickyDisk === undefined && fallback.commitStickyDisk === undefined
				? undefined
				: (id: string, diskId: string, version: string) =>
						withSandbox(id, (backend) => {
							if (backend.commitStickyDisk === undefined) {
								throw new KantelError("not_supported", "This sandbox's host has no sticky disks");
							}
							return backend.commitStickyDisk(id, diskId, version);
						}),
		deleteStickyDisk:
			primary.deleteStickyDisk === undefined && fallback.deleteStickyDisk === undefined
				? undefined
				: async (diskId: string) => {
						const left = await Promise.all([primary.deleteStickyDisk?.(diskId), fallback.deleteStickyDisk?.(diskId)]);
						return left.flatMap((hosts) => hosts ?? []);
					},
		stickyHoldings:
			primary.stickyHoldings === undefined && fallback.stickyHoldings === undefined
				? undefined
				: async () => {
						const [first, second] = await Promise.all([primary.stickyHoldings?.(), fallback.stickyHoldings?.()]);
						return [...(first ?? []), ...(second ?? [])];
					},
		async updateHost(hostId, change) {
			await primary.updateHost?.(hostId, change);
		},
		// Pools' hosts are the primary's, as hosts are.
		async updatePool(poolId, change) {
			await primary.updatePool?.(poolId, change);
		},
		// The grant keys are for the primary's hosts, which sync with each other.
		async grantKeysChanged() {
			await primary.grantKeysChanged?.();
		},
		hostHolds:
			primary.hostHolds === undefined && fallback.hostHolds === undefined
				? undefined
				: async (hostId: string) => {
						const [first, second] = await Promise.all([primary.hostHolds?.(hostId), fallback.hostHolds?.(hostId)]);
						return first === true || second === true;
					},
		// Hosts are the primary's (as for a revoke): the routed backend updates them only where the primary does.
		updateHostAgent: primary.updateHostAgent?.bind(primary),
		checkHostUpdates: primary.checkHostUpdates?.bind(primary),
		fetchDisk: primary.fetchDisk?.bind(primary),
		// On the backend whose host it is; one without it can't say (`undefined`), as a host that doesn't measure.
		snapshotSizes:
			primary.snapshotSizes === undefined && fallback.snapshotSizes === undefined
				? undefined
				: async (hostId: string) => (await forHost(hostId)).snapshotSizes?.(hostId),
	};

	return Object.fromEntries(
		Object.entries(routed).filter(([, value]) => value !== undefined),
	) as unknown as SandboxBackend;
}
