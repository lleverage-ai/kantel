/**
 * The calls that boot a sandbox that is there already: a start, a resume, a recovery, and a restart on the latest base.
 * Each checks who asks and where it may go, moves it to `starting`, and boots it in the background (`boots.ts`). It needs
 * who may see a sandbox, the hosts, and the parts that say what a boot carries, and keeps nothing.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import type { Principal } from "./auth.ts";
import type { BootOptions, SandboxBackend } from "./backend.ts";
import { baseImageOf, HOST_BASE_IMAGE, hostImageChannel } from "./base-status.ts";
import { type Boots, sizingOf } from "./boots.ts";
import type { SandboxClaim, SandboxClaims } from "./claims.ts";
import type { Commands } from "./commands.ts";
import type { Egress } from "./egress.ts";
import type { EnvironmentSetup } from "./environment-setup.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import type { ImagePatching } from "./image-patching.ts";
import { backendMounts, pendingMounts } from "./mount-statuses.ts";
import { type Moves, movingConflict } from "./moves.ts";
import { startDropsMemory } from "./not-running.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import { pausedMemoryGone, type SandboxRecords } from "./sandbox-records.ts";
import type { SandboxViews } from "./sandbox-view.ts";
import type { Stops } from "./stops.ts";
import type { StoredSandbox } from "./store.ts";
import { messageOf } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;
type Sandbox = computeSchema.Sandbox;

export interface StartsOptions {
	readonly backend: SandboxBackend;
	/** Where the API's routes are served, for the call a refusal names. */
	readonly apiBasePath: string;
	readonly work: Pick<GatewayWork, "keepGoing" | "pending" | "track">;
	readonly records: Pick<SandboxRecords, "later" | "mustGetSandbox" | "requireCapacity" | "transition" | "withState">;
	readonly claims: Pick<SandboxClaims, "keep" | "stale">;
	readonly hosts: Pick<HostRegistry, "ensureHosts" | "mayShare" | "requireHosts">;
	readonly access: Pick<SandboxAccess, "sandboxFor" | "settledFor">;
	readonly fence: Pick<AccountFence, "holdAccount" | "putBack">;
	readonly commands: Pick<Commands, "sendPendingKills">;
	readonly egress: Pick<Egress, "backendEgressOf" | "egressFor" | "sentSigningOf">;
	readonly environmentSetup: Pick<EnvironmentSetup, "provisionedAgain" | "requireSetupScope">;
	readonly imagePatching: Pick<ImagePatching, "lastIndex" | "refreshBase" | "requireImagePatching">;
	readonly boots: Pick<Boots, "bootAgain" | "bootLease" | "bootProvisioned" | "hostsToBoot" | "latestRef">;
	readonly moves: Pick<Moves, "settleStuckMove">;
	readonly stops: Pick<Stops, "beginStop">;
	readonly once: Idempotency["once"];
	readonly sandboxView: SandboxViews["sandboxView"];
}

/** The routes that boot a sandbox. */
export type StartHandlers = Pick<
	RouteHandlers<SignedInComputeRoutes, Principal>,
	"recoverSandbox" | "restartSandboxOnLatest" | "resumeSandbox" | "startSandbox"
>;

export function createStartHandlers(options: StartsOptions): StartHandlers {
	const { backend, apiBasePath, claims, once, sandboxView } = options;
	const { keepGoing, pending, track } = options.work;
	const { later, mustGetSandbox, requireCapacity, transition, withState } = options.records;
	const { ensureHosts, mayShare, requireHosts } = options.hosts;
	const { sandboxFor, settledFor } = options.access;
	const { holdAccount, putBack } = options.fence;
	const { sendPendingKills } = options.commands;
	const { backendEgressOf, egressFor, sentSigningOf } = options.egress;
	const { provisionedAgain, requireSetupScope } = options.environmentSetup;
	const { lastIndex, refreshBase, requireImagePatching } = options.imagePatching;
	const { bootAgain, bootLease, bootProvisioned, hostsToBoot, latestRef } = options.boots;
	const { settleStuckMove } = options.moves;
	const { beginStop } = options.stops;

	/**
	 * What a boot needs once its sandbox is `starting` (moved there from `was`), and its lease, kept fresh from here to the
	 * boot's end. Where any of it fails the sandbox is put back as it was, here alone: no boot is coming to end its start.
	 * One whose boot ends its ports (`endsPorts`) keeps them until all of it is ready, so one exposed or hidden meanwhile
	 * stays so; one another call has moved by then is that call's, and isn't booted.
	 */
	async function prepareBoot(
		principal: Principal,
		role: MemberRole,
		{ was, moved: starting }: { readonly was: StoredSandbox; readonly moved: StoredSandbox },
		{ endsPorts = false } = {},
	) {
		let claim: SandboxClaim | undefined;
		try {
			await holdAccount(principal, starting.accountId);
			claim = claims.keep("booting", starting);
			// An environment attached while it was stopped: its files and repositories, once it runs.
			const provisioning = await provisionedAgain(principal, role, starting, true);
			// As written now it is starting: a change from here on moves its revision on, and its boot reconciles.
			const resolved = await egressFor(starting.accountId, starting);
			const prepared = {
				claim,
				provisioning,
				egress: backendEgressOf(resolved),
				sent: { egressRevision: starting.egressRevision, ...sentSigningOf(resolved) },
			};
			if (!endsPorts) return { starting, ...prepared };
			// Those it has by now, one exposed meanwhile included; with none, nothing is written.
			const ours = (latest: StoredSandbox) => latest.state === "starting" && latest.lifecycle === starting.lifecycle;
			const ended = await transition(
				starting.id,
				"starting",
				(latest) => ({ ...latest, ports: [] }),
				(latest) => ours(latest) && latest.ports.length > 0,
				undefined,
				starting,
			);
			if ("lost" in ended && !ours(ended.lost)) {
				throw new KantelError("conflict", `The sandbox is ${ended.lost.state}`);
			}
			// Otherwise as this call moved it: its egress revision is the one `egress` was read for.
			return { starting: { ...starting, ports: [] }, ...prepared };
		} catch (error) {
			claim?.end();
			await putBack(was, starting).catch(() => undefined);
			throw error;
		}
	}

	/** Starts (fresh from the newest snapshot) or resumes (from memory when paused) a sandbox. */
	async function restart(
		principal: Principal,
		sandboxId: string,
		body: {
			readonly size?: computeSchema.SandboxSizeName;
			readonly wait?: boolean;
			/** `false`: a start refuses to let a paused one's memory go. */
			readonly dropMemory?: boolean;
		},
		how: "start" | "resume",
		settled = false,
	): Promise<Sandbox> {
		const { sandbox, role } = await sandboxFor(principal, sandboxId, "sandboxes:write");
		// Read again only where something is, or was as it was read, under way on it: as that leaves it.
		const passing = pending.has(sandbox.id) || sandbox.state === "stopping" || sandbox.state === "starting";
		const current = passing ? await settledFor(principal, sandbox.id) : sandbox;
		// A move not yet settled may have a copy running on another host: settled first (one gone quiet here, else the
		// sweep), never booted over; a running one's too, before it is answered as running.
		if (!settled && claims.stale("moving", current)) {
			await settleStuckMove(current).catch(() => undefined);
			return restart(principal, sandboxId, body, how, true);
		}
		if (current.state === "running") return sandboxView(current, principal);
		if (current.moving !== undefined) {
			throw new KantelError("conflict", "The sandbox's move to another host isn't settled yet; try again shortly");
		}
		if (current.state !== "stopped" && current.state !== "paused" && current.state !== "error") {
			throw new KantelError("conflict", `The sandbox is ${current.state}`);
		}
		// Refused on the state the boot below is claimed from (`transition`), so one paused since is refused there.
		if (how === "start" && current.state === "paused" && body.dropMemory === false) {
			throw startDropsMemory(current, apiBasePath);
		}
		if (current.type === "isolate" && body.size !== undefined)
			throw new KantelError("invalid", "Isolates have no size");
		const hosts = await hostsToBoot(principal, current);
		const fromSnapshot = await latestRef(current);
		requireSetupScope(principal, role, current);
		// Refused now, as its create would be; read again once it is starting, for an attach meanwhile.
		await provisionedAgain(principal, role, current);
		const starts = (latest: StoredSandbox) =>
			withState(latest, "starting", {
				size: body.size ?? latest.size,
				// A size it names replaces the shape it had; without one it keeps its shape.
				shape: body.size === undefined ? latest.shape : undefined,
				pausedSnapshotId: how === "resume" ? latest.pausedSnapshotId : undefined,
				...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
				// Paused, and started from its disk rather than resumed: the commands its memory kept running go with that
				// memory. (One in `error` is left as it is: its machine may still be running, as a pause whose snapshot failed
				// resumes it, and a start finds it running.)
				...(how === "start" && latest.state === "paused"
					? { memoryDropping: pausedMemoryGone("started afresh from its disk") }
					: {}),
				// Its egress is read afresh for the boot: a revision of its own, so an update read before (from when it last
				// ran, still being retried) never equals it, and loses.
				egressRevision: later(latest.egressRevision),
				...bootLease(latest),
			});
		const began = await transition(current.id, current.state, starts, undefined, undefined, current);
		if (!("moved" in began)) {
			// Another call (on another gateway) got there first: a sandbox it has started is answered as it is.
			if (began.lost.state === "running" || began.lost.state === "starting") return sandboxView(began.lost, principal);
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
		}
		const { starting, claim, provisioning, egress, sent } = await prepareBoot(principal, role, began);
		const bootOptions: BootOptions = {
			fromSnapshot,
			...sizingOf(starting),
			env: starting.env,
			eligibleHosts: hosts,
			...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
			// The ports it kept through its stop come back as they were. One in `error` has none (its exit cleared them).
			...(starting.ports.length === 0 ? {} : { ports: starting.ports.map((entry) => entry.port) }),
		};
		const work = claim.over(() =>
			track([current.id], async () => {
				// Resumed (from paused, or from error after a resume that failed): a kill made while it was paused reaches the
				// command its memory kept, if that memory came back; a guest that doesn't know the command takes it as done.
				const resumes = how === "resume";
				return bootProvisioned(
					starting,
					async () => {
						const placement = await bootAgain(starting, { ...bootOptions, ...egress }, (options) =>
							how === "start" ? backend.start(current.id, options) : backend.resume(current.id, options),
						);
						// As soon as it runs, before it is published (whatever happens to its publishing).
						if (resumes) await sendPendingKills(current.id).catch(() => undefined);
						return placement;
					},
					provisioning,
					sent,
				);
			}),
		);
		if (body.wait === true) {
			await work;
			return sandboxView(await mustGetSandbox(current.id), principal);
		}
		keepGoing(work, "start");
		return sandboxView(starting, principal);
	}

	return {
		startSandbox: async (principal, { params, body }) => restart(principal, params.sandboxId, body, "start"),

		resumeSandbox: async (principal, { params, body }) => restart(principal, params.sandboxId, body, "resume"),

		recoverSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			// A running sandbox is recovered too, so a retry would restart it again: with the key it answers the first.
			// Without a wait its key is for the same request as one kept before a recovery took a body.
			const asked = { params, ...(body.wait === true ? { body } : {}), idempotencyKey };
			return once(principal, "recoverSandbox", asked, async () => {
				const current = await settledFor(principal, sandbox.id);
				if (current.state !== "running" && current.state !== "error") {
					throw new KantelError("conflict", `A ${current.state} sandbox is started or resumed, not recovered`);
				}
				if (current.moving !== undefined) throw movingConflict();
				const hosts = await hostsToBoot(principal, current);
				const fromSnapshot = await latestRef(current);
				requireSetupScope(principal, role, current);
				// Refused now, as its create would be; read again once it is starting, for an attach meanwhile.
				await provisionedAgain(principal, role, current);
				// A boot's egress is read afresh, so it gets a revision of its own: an update read before (from when it last ran,
				// say, still being retried) never equals it, and loses.
				// Never over a move begun since the read above (on another gateway): its stop and publish are its own.
				const began = await transition(
					current.id,
					current.state,
					(latest) =>
						withState(latest, "starting", {
							egressRevision: later(latest.egressRevision),
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							...bootLease(latest),
						}),
					(latest) => latest.moving === undefined,
					undefined,
					current,
				);
				if (!("moved" in began)) {
					if (began.lost.moving !== undefined) throw movingConflict();
					throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
				}
				const { starting, claim, provisioning, egress, sent } = await prepareBoot(principal, role, began, {
					endsPorts: true,
				});
				keepGoing(
					claim.over(() =>
						track([current.id], () =>
							bootProvisioned(
								starting,
								() =>
									bootAgain(
										starting,
										{
											fromSnapshot,
											env: starting.env,
											eligibleHosts: hosts,
											...sizingOf(starting),
											...egress,
											...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
										},
										(options) => backend.recover(current.id, options),
									),
								provisioning,
								sent,
							),
						),
					),
					"recover",
				);
				return sandboxView(body.wait === true ? await settledFor(principal, current.id) : starting, principal);
			});
		},

		restartSandboxOnLatest: async (principal, { params, idempotencyKey }) => {
			requireImagePatching();
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			// Once it is running again, a retry would stop and reboot it a second time: with the key it answers the first.
			return once(principal, "restartSandboxOnLatest", { params, idempotencyKey }, async () => {
				// Mid-lifecycle (another restart's boot, a stop, a delete): refused as it is, rather than waited for and then
				// restarted again over what that work did.
				if (sandbox.state === "starting" || sandbox.state === "stopping" || sandbox.state === "deleting") {
					throw new KantelError("conflict", `The sandbox is ${sandbox.state}`);
				}
				let current = await settledFor(principal, sandbox.id);
				if (
					current.state !== "running" &&
					current.state !== "stopped" &&
					current.state !== "paused" &&
					current.state !== "error"
				) {
					throw new KantelError("conflict", `The sandbox is ${current.state}`);
				}
				// One never placed is made again from its template (`bootAgain`), its setup run: checked before anything moves.
				requireSetupScope(principal, role, current);
				// Its lifecycle as checked here: the stop and the boot below are claimed only while nothing else (another restart, a
				// recovery, on any gateway) has moved it since, even if it is back in the state read.
				// Nor while it moves (on any gateway): its move's stop and boot are its own.
				if (current.moving !== undefined) throw movingConflict();
				const unmoved = (seen: StoredSandbox) => (latest: StoredSandbox) =>
					(latest.lifecycle ?? 0) === (seen.lifecycle ?? 0) && latest.moving === undefined;
				// A running one holds its place already; the hosts are checked before it is stopped, so a sandbox no host can
				// take now is refused as it is, not left stopped.
				if (current.state !== "running") await requireCapacity(current.accountId, 1);
				const hosts = requireHosts(await ensureHosts(), {
					accountId: current.accountId,
					type: current.type,
					labels: current.hostLabels,
					affine: true,
					shared: await mayShare(principal),
					pin: current.hostPin,
				});
				// Where it is to land: the host images version the index's `stable` names, whatever base it reported (none, for
				// one from before image patching); a container's image (a digest) is its backend's to pick. Checked with the
				// machine its disk is on before anything stops, so a restart that can't get there (no stable host images in the
				// index, a host that isn't eligible, doesn't patch images, or hasn't taken that version yet) leaves the sandbox
				// as it is.
				await refreshBase();
				const onHostImages = current.base === undefined || baseImageOf(current.base) === HOST_BASE_IMAGE;
				const baseIndex = lastIndex();
				const rebaseTo = onHostImages && baseIndex !== undefined ? hostImageChannel(baseIndex)?.version : undefined;
				const prepared = await backend.prepareRebase?.(current.id, {
					eligibleHosts: hosts,
					...(rebaseTo === undefined ? {} : { rebaseTo }),
				});
				// One recorded as `error` may still be running on its host (a boot that finished after its call gave up): it is
				// stopped as a running one is, since the host's start would otherwise find it running and not boot it anew.
				// Once this restart has stopped it, a move it then loses is `aborted` (409 too), not `conflict`: its key stays held
				// (`once`), so a retry never stops whatever started the sandbox since.
				let stoppedIt = false;
				if (current.state === "running" || (current.state === "error" && prepared?.running === true)) {
					// Its disk is saved first, as a stop saves it (without its memory, which a new base can't take): the boot below
					// starts from that snapshot. Waited for, as the boot needs it.
					const { work, stopping } = await beginStop(current, false, undefined, principal, unmoved(current));
					// Its stop has begun (its commands are ended): from here any failure is `aborted`, which keeps the key.
					stoppedIt = true;
					try {
						await work;
					} catch (error) {
						throw new KantelError("aborted", `The restart stopped part way: ${messageOf(error)}`);
					}
					current = await mustGetSandbox(current.id);
					// Stopped by this stop and nothing since: one step on from the `stopping` it wrote.
					if (current.state !== "stopped" || (current.lifecycle ?? 0) !== (stopping.lifecycle ?? 0) + 1) {
						throw new KantelError("aborted", `The sandbox is ${current.state}`);
					}
				}
				const fromSnapshot = await latestRef(current);
				// Stopped, and its place taken since by another sandbox, say: it stays stopped, its disk saved.
				const keptStopped = (error: unknown): never => {
					throw stoppedIt ? new KantelError("aborted", `The sandbox was stopped: ${messageOf(error)}`) : error;
				};
				// A boot's egress is read afresh, so it gets a revision of its own, as a recovery's does. A paused sandbox's memory
				// is let go: the machine boots cold on the new base.
				const began = await transition(
					current.id,
					current.state,
					(latest) =>
						withState(latest, "starting", {
							pausedSnapshotId: undefined,
							egressRevision: later(latest.egressRevision),
							// Its mounts go with it, as a start's do, each pending until the boot says.
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							// Paused: the commands its memory kept running go with that memory, once it has booted fresh
							// (`memoryDropping`, made `memoryDropped` as it is published).
							...(latest.state === "paused"
								? { memoryDropping: pausedMemoryGone("started afresh from its disk") }
								: {}),
							...bootLease(latest),
						}),
					unmoved(current),
					undefined,
					current,
				).catch(keptStopped);
				if (!("moved" in began))
					throw new KantelError(stoppedIt ? "aborted" : "conflict", `The sandbox is ${began.lost.state}`);
				const stopped = current;
				const { starting, claim, provisioning, egress, sent } = await prepareBoot(principal, role, began, {
					endsPorts: true,
				}).catch(keptStopped);
				keepGoing(
					claim.over(() =>
						track([stopped.id], () =>
							bootProvisioned(
								starting,
								() =>
									bootAgain(
										starting,
										{
											fromSnapshot,
											env: starting.env,
											eligibleHosts: hosts,
											// Its size and shape as recorded, as a start keeps them: only its base changes.
											...sizingOf(stopped),
											...egress,
											...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
											rebase: true,
											...(rebaseTo === undefined ? {} : { rebaseTo }),
										},
										(options) => backend.start(stopped.id, options),
									),
								provisioning,
								sent,
							),
						),
					),
					"start",
				);
				return sandboxView(starting, principal);
			});
		},
	};
}
