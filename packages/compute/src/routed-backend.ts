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
 * `T`, or nothing where it doesn't name every method a backend may have: an optional one left out compiles anywhere else,
 * and would only look as though neither backend had it.
 */
type Whole<T> = Exclude<keyof SandboxBackend, keyof T> extends never ? T : never;

export interface RoutedBackendOptions {
	readonly primary: SandboxBackend;
	readonly fallback: SandboxBackend;
	/** The host `primary` placed the sandbox on, or none where it doesn't hold it. */
	hostOf(sandboxId: string): Promise<string | undefined>;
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
	/** The backend that holds the sandbox, with the host `primary` has it on, refused when neither does. */
	const held = async (sandboxId: string): Promise<{ readonly backend: SandboxBackend; readonly hostId?: string }> => {
		const hostId = await options.hostOf(sandboxId);
		if (hostId !== undefined) return { backend: primary, hostId };
		if (fallbackHolds === undefined) return { backend: fallback };
		if (await fallbackHolds(sandboxId)) {
			madeOnFallback.delete(sandboxId);
			return { backend: fallback };
		}
		if (madeOnFallback.has(sandboxId)) return { backend: fallback };
		throw placementError("unavailable", "host_unavailable", NOT_HELD);
	};
	const on = async (sandboxId: string): Promise<SandboxBackend> => (await held(sandboxId)).backend;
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

	/** Template calls, when either backend has templates: absent, the routed backend has none either. */
	const templates: Pick<SandboxBackend, "templateRuntimes" | "buildTemplate" | "deleteTemplateSnapshot"> =
		hasTemplates(primary) || hasTemplates(fallback)
			? {
					async templateRuntimes() {
						const [first, second] = await Promise.all([
							hasTemplates(primary) ? primary.templateRuntimes?.() : [],
							hasTemplates(fallback) ? fallback.templateRuntimes?.() : [],
						]);
						return [...(first ?? []), ...(second ?? [])];
					},
					async buildTemplate(spec) {
						const backend = await forHost(spec.hostId);
						if (!hasTemplates(backend) || backend.buildTemplate === undefined) {
							throw new KantelError("not_supported", `The host ${spec.hostId} can't build templates`);
						}
						return backend.buildTemplate(spec);
					},
					async deleteTemplateSnapshot(bytes) {
						// Bytes its build never answered for are on the host it was built on.
						const backend = bytes.ref === undefined ? await forHost(bytes.hostId) : forRef(bytes.ref);
						await backend.deleteTemplateSnapshot?.(bytes);
					},
				}
			: {};

	/** A create made again for a sandbox `primary` holds: on `own`, `primary`'s eligible hosts, refused when it has none now. */
	function heldBy(spec: SandboxSpec, own: readonly string[]): SandboxSpec {
		if (spec.fromSnapshot !== undefined && !options.holdsSnapshot(spec.fromSnapshot)) {
			throw new KantelError("conflict", HELD_ELSEWHERE);
		}
		if (own.length === 0) throw placementError("unavailable", "host_unavailable", HELD_ELSEWHERE);
		return { ...spec, eligibleHosts: own };
	}

	const routed = {
		...templates,
		// The backend that has the host says; one with no word (the stub) has every host it has connected.
		...(primary.hostConnected === undefined && fallback.hostConnected === undefined
			? {}
			: {
					async hostConnected(hostId: string) {
						return (await primary.hostConnected?.(hostId)) ?? fallback.hostConnected?.(hostId);
					},
				}),
		...(primary.hostReached === undefined && fallback.hostReached === undefined
			? {}
			: {
					async hostReached(hostId: string) {
						const owner = (await primary.hostConnected?.(hostId)) === undefined ? fallback : primary;
						return (await owner.hostReached?.(hostId)) ?? (await owner.hostConnected?.(hostId)) ?? true;
					},
				}),
		// Each backend fences what it placed there; one whose hosts are never lost has none.
		...(primary.fenceHost === undefined && fallback.fenceHost === undefined
			? {}
			: {
					async fenceHost(hostId: string, sandboxIds: readonly string[], seenAt: number | undefined) {
						return [
							...((await primary.fenceHost?.(hostId, sandboxIds, seenAt)) ?? []),
							...((await fallback.fenceHost?.(hostId, sandboxIds, seenAt)) ?? []),
						];
					},
				}),
		...(primary.hostSandboxes === undefined && fallback.hostSandboxes === undefined
			? {}
			: {
					async hostSandboxes(hostId: string) {
						return [
							...((await primary.hostSandboxes?.(hostId)) ?? []),
							...((await fallback.hostSandboxes?.(hostId)) ?? []),
						];
					},
				}),
		...(primary.fencedOn === undefined && fallback.fencedOn === undefined
			? {}
			: {
					async fencedOn(sandboxId: string) {
						return (await primary.fencedOn?.(sandboxId)) ?? fallback.fencedOn?.(sandboxId);
					},
				}),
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
			if ((await options.hostOf(spec.sandboxId)) !== undefined) return primary.create(heldBy(spec, own));
			const placement = await backend.create(await affine(backend, spec));
			made(backend, [spec.sandboxId]);
			return placement;
		},
		async start(id, boot) {
			const backend = await on(id);
			return backend.start(id, await affine(backend, boot));
		},
		async prepareRebase(id, how) {
			// The backend that holds it checks, among its own hosts; one with no versioned images has nothing to check.
			const backend = await on(id);
			return await backend.prepareRebase?.(id, await affine(backend, how));
		},
		stop: async (id, how) => (await on(id)).stop(id, how),
		async resume(id, boot) {
			const backend = await on(id);
			return backend.resume(id, await affine(backend, boot));
		},
		async fork(source, targets) {
			const backend = source.snapshot === undefined ? await on(source.sandboxId) : forRef(source.snapshot);
			const placements = await backend.fork(
				source,
				await Promise.all(targets.map((target) => affine(backend, target))),
			);
			made(
				backend,
				targets.map((target) => target.sandboxId),
			);
			return placements;
		},
		async recover(id, boot) {
			const backend = await on(id);
			return backend.recover(id, await affine(backend, boot));
		},
		// An upgrade stays on the backend that holds the isolate, among its own hosts: its files are there.
		...(primary.upgrade === undefined && fallback.upgrade === undefined
			? {}
			: {
					async upgrade(id: string, spec: UpgradeSpec, operationId: string) {
						const backend = await on(id);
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
					},
					async settleUpgrade(id: string, operationId: string) {
						const backend = await on(id);
						if (backend.settleUpgrade === undefined) return { state: "failed" as const };
						return backend.settleUpgrade(id, operationId);
					},
				}),
		// A create is settled by the backend that placed it. One `primary` doesn't hold is `fallback`'s to say, or, where that
		// never says (the stub), on neither.
		...(primary.settleCreate === undefined && fallback.settleCreate === undefined
			? {}
			: {
					async settleCreate(id: string, attempt: number, gateway: CreateGateway): Promise<CreateOutcome> {
						const placed = (await options.hostOf(id)) !== undefined;
						const outcome = await (placed ? primary : fallback).settleCreate?.(id, attempt, gateway);
						return outcome ?? { state: placed ? "pending" : "unplaced" };
					},
				}),
		// A start is settled by the backend that holds the sandbox; one that can't say leaves it as it is.
		...(primary.settleStart === undefined && fallback.settleStart === undefined
			? {}
			: {
					async settleStart(id: string): Promise<StartOutcome> {
						const backend = await on(id);
						return (await backend.settleStart?.(id)) ?? { state: "pending" };
					},
				}),
		// A move stays on the backend that holds the sandbox, among its own hosts: its disk is there.
		...(primary.move === undefined && fallback.move === undefined
			? {}
			: {
					async move(id: string, spec: MoveSpec, operationId: string) {
						const backend = await on(id);
						if (backend.move === undefined) {
							throw new KantelError("not_supported", "This sandbox's hosts don't move sandboxes between them");
						}
						return backend.move(id, await affine(backend, spec), operationId);
					},
					async settleMove(id: string, operationId: string) {
						const backend = await on(id);
						if (backend.settleMove === undefined) return { state: "failed" as const };
						return backend.settleMove(id, operationId);
					},
					async planMove(id: string, spec: MovePlanSpec) {
						const backend = await on(id);
						if (backend.planMove === undefined) return undefined;
						return backend.planMove(id, await affine(backend, spec));
					},
				}),
		// One `primary` holds is its to destroy, as is one neither holds: `primary` settles that by the host its record names
		// (written off, deleted there, or refused while that host can't be reached), which `fallback`, a stub, can't speak
		// for. Without `fallbackHolds`, `fallback` holds everything `primary` doesn't, and answers it.
		async destroy(id, destroyOptions?: DestroyOptions) {
			const made = madeOnFallback.delete(id);
			if ((await options.hostOf(id)) !== undefined) return primary.destroy(id, destroyOptions);
			if (fallbackHolds !== undefined && !made && !(await fallbackHolds(id)))
				return primary.destroy(id, destroyOptions);
			return fallback.destroy(id, destroyOptions);
		},
		async exec(id, request) {
			const { backend, hostId } = await held(id);
			return backend.exec(id, { ...request, hostId });
		},
		async killCommand(id, commandId) {
			const backend = await on(id);
			if (backend.killCommand === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend can't stop a command");
			}
			await backend.killCommand(id, commandId);
		},
		async commandResult(id, commandId, how) {
			const { backend, hostId } = await held(id);
			if (backend.commandResult === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend keeps no command results");
			}
			return backend.commandResult(id, commandId, { ...how, hostId });
		},
		async commandOutput(id, commandId, stream, range, signal) {
			const backend = await on(id);
			if (backend.commandOutput === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend keeps no command output past its result");
			}
			return backend.commandOutput(id, commandId, stream, range, signal);
		},
		readFile: async (id, path, range) => (await on(id)).readFile(id, path, range),
		writeFile: async (id, path, content, mode, options) => (await on(id)).writeFile(id, path, content, mode, options),
		deleteFile: async (id, path) => (await on(id)).deleteFile(id, path),
		listFiles: async (id, path, page) => (await on(id)).listFiles(id, path, page),
		streamsFiles: async (id) => (await (await on(id)).streamsFiles?.(id)) ?? false,
		...(primary.readFileStream === undefined && fallback.readFileStream === undefined
			? {}
			: {
					async readFileStream(id: string, path: string) {
						const backend = await on(id);
						if (backend.readFileStream === undefined) {
							throw new KantelError("not_supported", "This sandbox's backend can't stream files");
						}
						return backend.readFileStream(id, path);
					},
				}),
		...(primary.fileStreamSize === undefined && fallback.fileStreamSize === undefined
			? {}
			: {
					async fileStreamSize(id: string, path: string) {
						const backend = await on(id);
						if (backend.fileStreamSize === undefined) {
							throw new KantelError("not_supported", "This sandbox's backend can't stream files");
						}
						return backend.fileStreamSize(id, path);
					},
				}),
		...(primary.writeFileStream === undefined && fallback.writeFileStream === undefined
			? {}
			: {
					async writeFileStream(
						id: string,
						path: string,
						body: ReadableStream<Uint8Array>,
						mode?: number,
						signal?: AbortSignal,
					) {
						const backend = await on(id);
						if (backend.writeFileStream === undefined) {
							throw new KantelError("not_supported", "This sandbox's backend can't stream files");
						}
						return backend.writeFileStream(id, path, body, mode, signal);
					},
				}),
		...(primary.extractArchive === undefined && fallback.extractArchive === undefined
			? {}
			: {
					async extractArchive(id: string, archive: string, target: string) {
						const backend = await on(id);
						if (backend.extractArchive === undefined) {
							throw new KantelError("not_supported", "This sandbox's backend can't extract archives");
						}
						return backend.extractArchive(id, archive, target);
					},
				}),
		...(primary.refreshMounts === undefined && fallback.refreshMounts === undefined
			? {}
			: {
					async refreshMounts(id: string, path?: string) {
						const backend = await on(id);
						if (backend.refreshMounts === undefined) {
							throw new KantelError("not_supported", "This sandbox's backend can't refresh its mounts");
						}
						return backend.refreshMounts(id, path);
					},
				}),
		async writeFilePart(id, path, upload, offset, body) {
			const backend = await on(id);
			if (backend.writeFilePart === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend can't take files in parts");
			}
			return backend.writeFilePart(id, path, upload, offset, body);
		},
		async completeFileParts(id, path, upload, size, sha256, mode) {
			const backend = await on(id);
			if (backend.completeFileParts === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend can't take files in parts");
			}
			return backend.completeFileParts(id, path, upload, size, sha256, mode);
		},
		async abortFileParts(id, path, upload) {
			const backend = await on(id);
			if (backend.abortFileParts === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend can't take files in parts");
			}
			return backend.abortFileParts(id, path, upload);
		},
		async processes(id, limit) {
			const backend = await on(id);
			if (backend.processes === undefined) {
				throw new KantelError("not_supported", "This sandbox's backend can't list its processes");
			}
			return backend.processes(id, limit);
		},
		takeSnapshot: async (id, options) => (await on(id)).takeSnapshot(id, options),
		// On the backend its source is on; one without it never drops a snapshot's bytes on its own (`undefined`).
		...(primary.keepSnapshot === undefined && fallback.keepSnapshot === undefined
			? {}
			: { keepSnapshot: async (ref: string) => forRef(ref).keepSnapshot?.(ref) }),
		listSnapshotFiles: (ref, path, page) => forRef(ref).listSnapshotFiles(ref, path, page),
		readSnapshotFile: (ref, path) => forRef(ref).readSnapshotFile(ref, path),
		deleteSnapshot: (ref) => forRef(ref).deleteSnapshot(ref),
		exposePort: async (id, port, how) => (await on(id)).exposePort(id, port, how),
		hidePort: async (id, port) => (await on(id)).hidePort(id, port),
		openSsh: async (id, how) => (await on(id)).openSsh(id, how),
		openDesktop: async (id, how) => (await on(id)).openDesktop(id, how),
		openBrowser: async (id, how) => (await on(id)).openBrowser(id, how),
		usage: async (id) => (await on(id)).usage(id),
		...(primary.usageReports === undefined && fallback.usageReports === undefined
			? {}
			: {
					async usageReports(since: number, until: number) {
						const [first, second] = await Promise.all([
							primary.usageReports?.(since, until) ?? [],
							fallback.usageReports?.(since, until) ?? [],
						]);
						return [...first, ...second].sort((a, b) => a.at - b.at);
					},
				}),
		...(primary.placedOn === undefined && fallback.placedOn === undefined
			? {}
			: {
					// Where the backend holding it placed it, even while it boots there.
					async placedOn(id: string) {
						return ((await options.hostOf(id)) === undefined ? fallback : primary).placedOn?.(id);
					},
				}),
		async updateEgress(id, egress, revision) {
			await (await on(id)).updateEgress?.(id, egress, revision);
		},
		// On the backend holding it; one without it gives the sandbox its new env at its next boot.
		...(primary.updateEnv === undefined && fallback.updateEnv === undefined
			? {}
			: {
					async updateEnv(id: string, env: { readonly [name: string]: string }) {
						await (await on(id)).updateEnv?.(id, env);
					},
				}),
		// On the backend holding it, which drops what it holds of its protected values; one without it holds none.
		...(primary.updateSecrets === undefined && fallback.updateSecrets === undefined
			? {}
			: {
					async updateSecrets(id: string, version: number) {
						await (await on(id)).updateSecrets?.(id, version);
					},
				}),
		// On the backend holding it, which updates or clears the sandbox's host-side Git signing config.
		...(primary.updateSigning === undefined && fallback.updateSigning === undefined
			? {}
			: {
					async updateSigning(
						id: string,
						signing: Parameters<NonNullable<SandboxBackend["updateSigning"]>>[1],
						version: number,
					) {
						await (await on(id)).updateSigning?.(id, signing, version);
					},
				}),
		async revokeHost(hostId) {
			await primary.revokeHost?.(hostId);
		},
		// On the backend holding the sandbox; a disk's versions may be on either backend's hosts.
		...(primary.commitStickyDisk === undefined && fallback.commitStickyDisk === undefined
			? {}
			: {
					async commitStickyDisk(id: string, diskId: string, version: string) {
						const backend = await on(id);
						if (backend.commitStickyDisk === undefined) {
							throw new KantelError("not_supported", "This sandbox's host has no sticky disks");
						}
						return backend.commitStickyDisk(id, diskId, version);
					},
				}),
		...(primary.deleteStickyDisk === undefined && fallback.deleteStickyDisk === undefined
			? {}
			: {
					async deleteStickyDisk(diskId: string) {
						const left = await Promise.all([primary.deleteStickyDisk?.(diskId), fallback.deleteStickyDisk?.(diskId)]);
						return left.flatMap((hosts) => hosts ?? []);
					},
				}),
		...(primary.stickyHoldings === undefined && fallback.stickyHoldings === undefined
			? {}
			: {
					async stickyHoldings() {
						const [first, second] = await Promise.all([primary.stickyHoldings?.(), fallback.stickyHoldings?.()]);
						return [...(first ?? []), ...(second ?? [])];
					},
				}),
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
		...(primary.hostHolds === undefined && fallback.hostHolds === undefined
			? {}
			: {
					async hostHolds(hostId: string) {
						const [first, second] = await Promise.all([primary.hostHolds?.(hostId), fallback.hostHolds?.(hostId)]);
						return first === true || second === true;
					},
				}),
		// Hosts are the primary's (as for a revoke): the routed backend updates them only where the primary does.
		...(primary.updateHostAgent === undefined ? {} : { updateHostAgent: primary.updateHostAgent.bind(primary) }),
		...(primary.checkHostUpdates === undefined ? {} : { checkHostUpdates: primary.checkHostUpdates.bind(primary) }),
		...(primary.fetchDisk === undefined ? {} : { fetchDisk: primary.fetchDisk.bind(primary) }),
		// On the backend whose host it is; one without it can't say (`undefined`), as a host that doesn't measure.
		...(primary.snapshotSizes === undefined && fallback.snapshotSizes === undefined
			? {}
			: { snapshotSizes: async (hostId: string) => (await forHost(hostId)).snapshotSizes?.(hostId) }),
	} satisfies SandboxBackend;
	return routed satisfies Whole<typeof routed>;
}
