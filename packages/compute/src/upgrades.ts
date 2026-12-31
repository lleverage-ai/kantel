/**
 * Upgrading an isolate to a microVM under its own ID: what machine it becomes and where, the upgrade itself, what puts
 * the isolate back where it didn't happen, and the settling of one whose gateway has gone quiet. The backend makes the
 * microVM (`SandboxBackend.upgrade`); what the record says meanwhile (`upgrading`) is written here.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError, placementError } from "@kantel/contracts";
import type { AccountFence } from "./account-fence.ts";
import { encodeGrantee, type Principal } from "./auth.ts";
import {
	isUpgradeOutcomeUnknown,
	type SandboxBackend,
	type UpgradedPlacement,
	type UpgradeOutcome,
} from "./backend.ts";
import { BOOT_RECONCILE_ROUNDS, type Boots } from "./boots.ts";
import type { SandboxClaims } from "./claims.ts";
import type { Egress } from "./egress.ts";
import { UNENFORCED } from "./egress-enforcement.ts";
import type { EnvironmentSetup } from "./environment-setup.ts";
import { workFor } from "./environments.ts";
import type { Events, Said } from "./events.ts";
import type { GuestCalls } from "./guest-calls.ts";
import type { HostRegistry } from "./host-registry.ts";
import type { Idempotency } from "./idempotency.ts";
import { type AskedMachine, copiedOn, memoryOf, requireMinMemory, restoreAsked, sandboxMachine } from "./machine.ts";
import type { Makers } from "./makers.ts";
import { pooled } from "./pools.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SandboxViews } from "./sandbox-view.ts";
import { checkDisk, requireMaker, shapeFor } from "./shapes.ts";
import type { SnapshotBytes } from "./snapshot-bytes.ts";
import { hostRef, refHost } from "./snapshot-refs.ts";
import type { Snapshots } from "./snapshots.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import type { Usage } from "./usage.ts";
import { messageOf, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

/** What an upgrade whose outcome can't be told yet answers. */
export const UPGRADE_OUTCOME_UNKNOWN =
	"The sandbox's host didn't answer, so whether it is a microVM yet isn't known: it stays starting until Kantel " +
	"settles the upgrade with its host, and is then the microVM or the isolate it was";

/** What an upgrade is refused with where no backend upgrades isolates. */
export const UPGRADE_UNSUPPORTED =
	"This deployment's hosts don't upgrade isolates to microVMs; make a microVM and copy the files across";

/** What an upgrade into a snapshot whose pool can't be told is told to do instead (`poolOfSnapshot`). */
export const UPGRADE_IN_POOL = "upgrade into a snapshot saved in the sandbox's pool";

export interface UpgradesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing" | "track">;
	readonly records: Pick<SandboxRecords, "later" | "mustGetSandbox" | "transition">;
	readonly claims: Pick<SandboxClaims, "keep" | "takeOver">;
	readonly hosts: Pick<
		HostRegistry,
		"ensureHosts" | "keptPool" | "mayKnowHost" | "mayShare" | "poolOfSandbox" | "requireHosts"
	>;
	readonly access: Pick<SandboxAccess, "mayUse" | "sandboxFor" | "settledFor">;
	readonly fence: Pick<AccountFence, "holdAccount">;
	readonly egress: Pick<
		Egress,
		"backendEgressOf" | "deliverEgress" | "egressFor" | "enforceStop" | "environmentsOf" | "unenforceable"
	>;
	readonly snapshots: Pick<Snapshots, "poolOfSnapshot" | "requireMicrovmSnapshot" | "snapshotFrom">;
	readonly snapshotBytes: Pick<SnapshotBytes, "adopt" | "deletedMeanwhile" | "holdsMemory">;
	readonly guestCalls: Pick<GuestCalls, "copyPorts">;
	readonly boots: Pick<Boots, "boot" | "latestRef">;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly usage: Pick<Usage, "rateOf">;
	readonly emit: Events["emit"];
	readonly once: Idempotency["once"];
	readonly sandboxView: SandboxViews["sandboxView"];
}

export interface Upgrades {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "upgradeSandbox">;
	/** `POST /sandboxes/{id}/upgrade`. A microVM is answered as it is. */
	upgradeIsolate(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.UpgradeSandboxBody,
	): Promise<StoredSandbox>;
	/** Settles an upgrade whose gateway has gone quiet with its backend: published, or put back. */
	settleStuckUpgrade(sandbox: StoredSandbox): Promise<void>;
}

export function createUpgrades(options: UpgradesOptions): Upgrades {
	const { store, backend, now, claims, emit, once, sandboxView } = options;
	const { keepGoing, track } = options.work;
	const { later, mustGetSandbox, transition } = options.records;
	const { ensureHosts, keptPool, mayKnowHost, mayShare, poolOfSandbox, requireHosts } = options.hosts;
	const { mayUse, sandboxFor, settledFor } = options.access;
	const { holdAccount } = options.fence;
	const { backendEgressOf, deliverEgress, egressFor, enforceStop, environmentsOf, unenforceable } = options.egress;
	const { poolOfSnapshot, requireMicrovmSnapshot, snapshotFrom } = options.snapshots;
	const { adopt, deletedMeanwhile, holdsMemory } = options.snapshotBytes;
	const { copyPorts } = options.guestCalls;
	const { boot, latestRef } = options.boots;
	const { provision } = options.environmentSetup;
	const { actorOf } = options.makers;
	const { rateOf } = options.usage;

	/**
	 * `POST /sandboxes/{id}/upgrade`: an isolate made a microVM with the same ID, its files, settings and history.
	 *
	 * The record goes `starting` with its upgrade (`upgrading`: an operation ID its backend does at most once, and what
	 * the record was), so its commands and file calls wait for it as they wait for a start (`requireRunning`), every
	 * other lifecycle call queues behind it (`track`), and a gateway that dies meanwhile leaves it for the sweep to settle
	 * (`settleStuckUpgrade`). Its isolate time ends there: every run it had is priced as an isolate's
	 * (`RunPeriod.ratePerHour`). Its backend's microVM is published as a boot's is (`commitUpgrade`, through `boot`), its
	 * egress reconciled first, so a grant revoked meanwhile is enforced before it runs. A failure the backend is sure of
	 * puts the record back exactly as it was (its state, runs and stop times): the isolate is untouched. An outcome the
	 * backend can't tell (`isUpgradeOutcomeUnknown`) is settled with it at once where it can say, else left `starting`
	 * for the sweep, never guessed. A microVM is answered as it is. Answers the record once the upgrade ends, or with
	 * `wait: false` as soon as it is `starting`.
	 */
	async function upgradeIsolate(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.UpgradeSandboxBody,
	): Promise<StoredSandbox> {
		const current = await settledFor(principal, sandboxId);
		if (current.type === "microvm") return current;
		if (current.state !== "running" && current.state !== "stopped") {
			throw new KantelError(
				"conflict",
				`The sandbox is ${current.state}: an isolate is upgraded while it is running or stopped`,
			);
		}
		const upgrade = backend.upgrade;
		if (upgrade === undefined) throw new KantelError("not_supported", UPGRADE_UNSUPPORTED);
		// A microVM's snapshot to start from, as a create from it takes one.
		const from = body.from === undefined ? undefined : await snapshotFrom(principal, current.accountId, body.from);
		if (from !== undefined) requireMicrovmSnapshot(from);
		if (
			body.size !== undefined &&
			body.resources !== undefined &&
			(body.resources.vcpus !== undefined || body.resources.memoryMb !== undefined)
		) {
			throw new KantelError("invalid", "Give resources or a size, not both");
		}
		if (from !== undefined && body.resources?.diskGb !== undefined) {
			throw new KantelError("invalid", "A sandbox made from a snapshot keeps the snapshot's disk; leave out diskGb");
		}
		const read = backend.capabilities();
		const known = ensureHosts(read);
		known.catch(() => undefined);
		const capabilities = await read;
		if (!capabilities.types.includes("microvm")) {
			throw placementError("unavailable", "no_host_for_type", "No host runs microvm sandboxes");
		}
		// A snapshot's own size is its machine, whatever the hosts name now, as for a create from it.
		if (
			body.size !== undefined &&
			body.size !== from?.size &&
			!capabilities.sizes.some((size) => size.name === body.size)
		) {
			throw placementError(
				"not_supported",
				"no_host_offers_size",
				`This deployment doesn't offer the size ${body.size}`,
			);
		}
		// The hosts its microVM may go on, as a create of one would choose: its labels, pin and pool kept. From a snapshot,
		// as a create from it: its host draining too, where only that host holds it.
		const pool = await poolOfSandbox(current);
		const hosts = requireHosts(
			await known,
			current.accountId,
			"microvm",
			{ ...current.hostLabels },
			from !== undefined,
			await mayShare(principal),
			current.hostPin,
			pool,
		);
		// From a snapshot, in the pool the sandbox is kept to, as a create naming that pool takes one (`poolOfSnapshot`).
		if (from !== undefined) await poolOfSnapshot(from, await known, keptPool(pool, UPGRADE_IN_POOL));
		// From a snapshot, the microVM goes only on the host that holds it: refused now, the isolate untouched, when that
		// host isn't one the sandbox may use.
		const into = from === undefined ? undefined : hostRef(from);
		const holder = into === undefined ? undefined : refHost(into);
		if (holder !== undefined && !hosts.includes(holder)) {
			const named = (await known).find((host) => host.id === holder);
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The snapshot is on a host this sandbox can't use now (${named !== undefined && mayKnowHost(principal, named, current.accountId) ? named.name : "not one you can name"}): it is offline, or outside the sandbox's host labels or pin`,
			);
		}
		const eligible = capabilities.hosts.filter((host) => hosts.includes(host.id));
		const diskAlone =
			body.resources !== undefined && body.resources.vcpus === undefined && body.resources.memoryMb === undefined
				? checkDisk("microvm", body.resources.diskGb)
				: undefined;
		const shape = shapeFor(
			"microvm",
			diskAlone === undefined ? body.resources : undefined,
			eligible,
			capabilities.sizes,
			from === undefined,
		);
		const presets = eligible.flatMap((host) => host.sizes ?? capabilities.sizes);
		const wanted: AskedMachine = {
			...(body.size === undefined ? {} : { size: body.size }),
			...(shape === undefined ? {} : { shape }),
			...(diskAlone === undefined ? {} : { diskGb: diskAlone }),
		};
		// Its machine as a create from the snapshot decides it: one that holds memory restores it, so it is that machine.
		const fromOn =
			from === undefined
				? undefined
				: copiedOn(
						capabilities.hosts.find((host) => host.id === holder),
						capabilities.sizes,
					);
		const machine = sandboxMachine(
			from === undefined ? undefined : { copies: from, on: fromOn },
			from === undefined ? wanted : restoreAsked({ ...from, memory: await holdsMemory(from) }, wanted),
			presets,
		);
		if (machine === undefined) {
			throw placementError(
				"not_supported",
				"no_host_offers_size",
				`No host this sandbox may use offers the size ${body.size ?? "default"}`,
			);
		}
		if (from !== undefined) requireMinMemory(from, memoryOf(machine, fromOn?.presets ?? presets, from));
		if (diskAlone !== undefined && machine.shape !== undefined)
			requireMaker(eligible, capabilities.sizes, machine.shape);
		// A stopped isolate's files, for a backend that keeps them in its stop's snapshot (the stub); a host keeps them.
		const fromSnapshot = current.state === "stopped" ? await latestRef(current) : undefined;
		const image = body.image ?? capabilities.defaultImage;
		const operationId = randomId("upg");
		const began = await transition(
			current.id,
			current.state,
			(latest) => {
				const at = now();
				const isolateRate = rateOf(latest);
				const egressRevision = later(latest.egressRevision);
				return {
					...latest,
					state: "starting",
					lifecycle: (latest.lifecycle ?? 0) + 1,
					// Its egress is read afresh for the microVM: an update read before it is older, and loses.
					egressRevision,
					// Its time as an isolate ends now, and every run it had is priced as an isolate's, so none is billed at the
					// microVM's rate once it is one.
					runs: latest.runs.map((run) => ({ ...run, to: run.to ?? at, ratePerHour: run.ratePerHour ?? isolateRate })),
					upgrading: {
						operationId,
						at,
						heartbeatAt: at,
						from: latest.state === "stopped" ? "stopped" : "running",
						before: {
							runs: latest.runs,
							...(latest.stopsAt === undefined ? {} : { stopsAt: latest.stopsAt }),
							...(latest.startedAt === undefined ? {} : { startedAt: latest.startedAt }),
							...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
							...(latest.lastActiveAt === undefined ? {} : { lastActiveAt: latest.lastActiveAt }),
							// Whether the isolate's host had its egress as it was (an update not yet delivered, it hadn't).
							egressInSync:
								latest.egressRevision === undefined ||
								(latest.egressApplied ?? Number.NEGATIVE_INFINITY) >= latest.egressRevision,
						},
						...(machine.size === undefined ? {} : { size: machine.size }),
						...(machine.shape === undefined ? {} : { shape: machine.shape }),
						...(image === undefined ? {} : { image }),
						...(from === undefined ? {} : { snapshotId: from.id }),
						egressRevision,
						...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
					},
				};
			},
			(latest) => latest.type === "isolate" && latest.lifecycle === current.lifecycle,
		);
		if (!("moved" in began)) {
			if (began.lost.type === "microvm") return began.lost;
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}; try the upgrade again`);
		}
		// Depending on its snapshot from the record on (`dependents`), as a create does (`adopt`): one deleted or expired
		// meanwhile puts the isolate back, nothing sent.
		const starting = began.moved;
		// Kept from now, its wait for its turn included: a record gone quiet is a gateway gone, settled by the sweep.
		const claim = claims.keep("upgrading", starting);
		try {
			if (
				from !== undefined &&
				!(await adopt(
					from.id,
					async () => undefined,
					() => restoreUpgrade(sandboxId, operationId),
				))
			) {
				throw deletedMeanwhile();
			}
			await holdAccount(principal, starting.accountId, () => restoreUpgrade(sandboxId, operationId));
		} catch (error) {
			claim.end();
			throw error;
		}
		const work = track([current.id], async (): Promise<StoredSandbox> => {
			try {
				let egress: Awaited<ReturnType<typeof egressFor>>;
				try {
					egress = await egressFor(starting.accountId, starting);
				} catch (error) {
					await restoreUpgrade(sandboxId, operationId);
					throw error;
				}
				let placement: UpgradedPlacement;
				try {
					placement = await upgrade(
						current.id,
						{
							sandboxId: current.id,
							accountId: current.accountId,
							type: "microvm",
							subdomain: current.subdomain,
							...(machine.size === undefined ? {} : { size: machine.size }),
							...(machine.shape === undefined ? {} : { shape: machine.shape }),
							image,
							env: starting.env,
							eligibleHosts: hosts,
							// Its microVM in its pool: kept to it as its host admits it.
							...pooled(current.poolId),
							...(fromSnapshot === undefined ? {} : { fromSnapshot }),
							...(into === undefined ? {} : { intoSnapshot: into }),
							...backendEgressOf(egress),
						},
						operationId,
					);
				} catch (error) {
					if (!isUpgradeOutcomeUnknown(error)) {
						await restoreUpgrade(sandboxId, operationId);
						throw error;
					}
					// Sent, and not answered: asked what became of it, never guessed. One that can't be told yet stays
					// `starting`, for the sweep to settle once its host answers.
					let outcome: UpgradeOutcome | undefined;
					try {
						outcome = await backend.settleUpgrade?.(sandboxId, operationId);
					} catch {
						throw new KantelError("unavailable", UPGRADE_OUTCOME_UNKNOWN);
					}
					if (outcome?.state !== "done") {
						await restoreUpgrade(sandboxId, operationId);
						throw new KantelError("unavailable", `The upgrade didn't happen: ${outcome?.reason ?? messageOf(error)}`);
					}
					placement = outcome.placement;
				}
				return (
					(await commitUpgrade(
						sandboxId,
						operationId,
						placement,
						{ principal, role },
						egress.signingVersion,
						egress.signingState,
					)) ?? (await mustGetSandbox(sandboxId))
				);
			} finally {
				claim.end();
			}
		});
		if (body.wait === false) {
			keepGoing(work, "upgrade");
			return starting;
		}
		return work;
	}

	/**
	 * Puts an upgrading record back as it was before upgrade `operationId` (its state, runs and stop times), once its
	 * backend has said it didn't happen. Nothing happens to one no longer upgrading by that operation.
	 *
	 * A running isolate runs again only with its egress as it is now. A change made while it upgraded (a grant revoked, a
	 * protected variable unbound) skipped it, as one skips any starting sandbox, so it is sent to the isolate while the
	 * record is still `starting`, and again for each change made while that was sent, as a boot does (`boot`). Where its
	 * host refuses it, or it can't be got there in `BOOT_RECONCILE_ROUNDS`, the isolate is stopped instead (`enforceStop`),
	 * never run with what it had. Nothing changed meanwhile (its revision the one the upgrade read), it runs again at
	 * once. A stopped one is put back stopped: its next start sends its egress.
	 */
	async function restoreUpgrade(sandboxId: string, operationId: string): Promise<void> {
		const ours = (latest: StoredSandbox) => latest.upgrading?.operationId === operationId;
		/** What it was before the upgrade, but its state. */
		const before = (latest: StoredSandbox): Partial<StoredSandbox> => {
			const upgrading = latest.upgrading;
			if (upgrading === undefined) return {};
			const { before } = upgrading;
			return {
				runs: before.runs,
				stopsAt: before.stopsAt,
				startedAt: before.startedAt,
				stoppedAt: before.stoppedAt,
				lastActiveAt: before.lastActiveAt,
				upgrading: undefined,
			};
		};
		try {
			const read = await store.sandboxes.get(sandboxId);
			const upgrading = read?.upgrading;
			if (read === undefined || upgrading === undefined || !ours(read)) return;
			const reconciles = upgrading.from === "running" && backend.updateEgress !== undefined;
			// What the isolate's host has: the egress the upgrade read (the same as the isolate's before it), where its host
			// had taken that; else none it can be said to have, so it is sent whatever changed.
			let applied = upgrading.before.egressInSync === false ? undefined : upgrading.egressRevision;
			let sent = false;
			const restored = (latest: StoredSandbox): StoredSandbox => ({
				...latest,
				...before(latest),
				state: latest.upgrading?.from ?? latest.state,
				lifecycle: (latest.lifecycle ?? 0) + 1,
				...(sent && applied !== undefined && (latest.egressApplied ?? Number.NEGATIVE_INFINITY) < applied
					? { egressApplied: applied }
					: {}),
			});
			const ready = (latest: StoredSandbox) =>
				ours(latest) && (!reconciles || (applied !== undefined && latest.egressRevision === applied));
			let result = await transition(sandboxId, "starting", restored, ready);
			for (let round = 0; "lost" in result && result.lost.state === "starting" && ours(result.lost); round++) {
				const lost = result.lost;
				// Stopped, its isolate's time ending now, never running again with the egress it had.
				const stop = (reason: string) =>
					enforceStop(sandboxId, reason, false, lost, undefined, (latest) => {
						const at = now();
						const was = before(latest);
						return {
							...was,
							runs: (was.runs ?? latest.runs).map((run) => (run.to === undefined ? { ...run, to: at } : run)),
						};
					});
				if (round >= BOOT_RECONCILE_ROUNDS) {
					if (await stop("Its egress couldn't be applied to it as its upgrade was undone")) return;
				} else {
					try {
						await deliverEgress(lost);
						applied = lost.egressRevision ?? applied;
						sent = true;
					} catch (error) {
						// Refused for the egress it has still: stopped. One changed since is sent next round.
						if (unenforceable(error) && (await stop(UNENFORCED))) return;
						if (!unenforceable(error)) await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** round));
					}
				}
				result = await transition(sandboxId, "starting", restored, ready);
			}
		} catch {
			// Deleted meanwhile, or its store away: an upgrade still on the record is the sweep's to settle.
		}
	}

	/**
	 * Publishes upgrade `operationId`'s microVM as a boot publishes one (`boot`): its egress reconciled before it runs, a
	 * delete meanwhile destroying it, then the record a microVM with its run begun; then `sandbox.upgraded`, its ports
	 * exposed again (for a caller who may open them) and its environments set up where a microVM keeps them. `by` is who
	 * asked; absent (the sweep), no ports, and only set-up that clones nothing.
	 */
	async function commitUpgrade(
		sandboxId: string,
		operationId: string,
		placement: UpgradedPlacement,
		by?: { readonly principal: Principal; readonly role: MemberRole },
		signingVersion?: number,
		signingState?: string,
	): Promise<StoredSandbox | undefined> {
		const latest = await store.sandboxes.get(sandboxId);
		const upgrading = latest?.upgrading;
		if (latest === undefined || upgrading?.operationId !== operationId) return latest;
		const environments = await environmentsOf(latest);
		const work = environments.flatMap(workFor);
		const becomes = () => ({
			type: "microvm" as const,
			size: upgrading.size,
			shape: upgrading.shape,
			image: upgrading.image,
			upgradedFrom: {
				type: "isolate" as const,
				at: upgrading.at,
				...(upgrading.snapshotId === undefined ? {} : { snapshotId: upgrading.snapshotId }),
			},
			upgrading: undefined,
			// The isolate's snapshots stay theirs, an isolate's: the microVM's own come with its first stop.
			latestSnapshotId: undefined,
			latestSnapshotAt: undefined,
			ports: [],
			// Its environments' files and repositories, where a microVM keeps them, once it runs.
			...(work.length > 0 ? { pendingProvision: work } : {}),
		});
		const upgraded = (): Said => ({
			type: "sandbox.upgraded",
			data: {
				...(by === undefined ? {} : { actor: actorOf(by.principal) }),
				from: "isolate",
				to: "microvm",
				previousState: upgrading.from,
				path: placement.path,
				files: placement.files,
				bytes: placement.bytes,
				durationMs: Math.max(0, now() - upgrading.at),
			},
		});
		const sentSigningVersion = signingVersion ?? upgrading.signingVersion;
		const committed = await boot(
			latest,
			async () => placement,
			undefined,
			{
				egressRevision: upgrading.egressRevision,
				...(sentSigningVersion === undefined ? {} : { signingVersion: sentSigningVersion }),
				...(signingState === undefined ? {} : { signingState }),
			},
			becomes,
			undefined,
			() => [upgraded()],
		);
		// Its host revoked after it replaced the isolate but before the microVM was published: the revocation put the record
		// in error (strandOn) while it still said isolate, and boot found it no longer starting. The isolate is gone all the
		// same, so the record says what replaced it, still in error (and not published: no ports, no set-up below).
		if (committed === undefined) {
			await store.sandboxes.update(sandboxId, (current) =>
				current.state === "error" && current.upgrading?.operationId === operationId
					? { ...current, ...becomes(), pendingProvision: undefined }
					: undefined,
			);
		}
		if (committed === undefined) {
			// Not published running (stopped because its egress couldn't be got there, or its host revoked): the microVM
			// it became all the same, which its event says.
			const ended = await store.sandboxes.get(sandboxId);
			if (ended?.type === "microvm" && ended.upgradedFrom?.at === upgrading.at) {
				const { type, data } = upgraded();
				await emit(type, ended.accountId, { sandbox: ended, data });
			}
			return ended;
		}
		// Its isolate's exposed ports, on the microVM, where a caller who may open them asked.
		if (by !== undefined && latest.ports.length > 0 && mayUse(by.principal, "access", by.role)) {
			await copyPorts(committed, latest.ports, encodeGrantee(by.principal)).catch(() => undefined);
		}
		if (committed.pendingProvision !== undefined) {
			const authorised = environments.filter(
				(environment) => environment.repos.length === 0 || (by !== undefined && mayUse(by.principal, "exec", by.role)),
			);
			await provision(committed.id, authorised).catch(() => undefined);
		}
		return (await store.sandboxes.get(sandboxId)) ?? committed;
	}

	/**
	 * The sweep's settling of an upgrade whose gateway has gone quiet (`upgrading.heartbeatAt`), or whose outcome its
	 * backend couldn't tell: done, published; failed, put back. One its backend still can't tell is left for next time.
	 *
	 * Taken on in the store every gateway shares first: its heartbeat moved on from the quiet one this sweep read, as
	 * its upgrading gateway's would be, and kept moving while this gateway settles it. So another gateway's sweep finds
	 * it under way and leaves it, and only one settles it at a time; one already taken on, or settled, is left.
	 */
	async function settleStuckUpgrade(sandbox: StoredSandbox): Promise<void> {
		const upgrading = sandbox.upgrading;
		if (upgrading === undefined) return;
		const { operationId } = upgrading;
		const claim = await claims.takeOver("upgrading", sandbox);
		if (claim === undefined) return;
		try {
			await track([sandbox.id], async () => {
				const outcome: UpgradeOutcome =
					backend.settleUpgrade === undefined
						? { state: "failed" }
						: await backend.settleUpgrade(sandbox.id, operationId);
				if (outcome.state === "done") await commitUpgrade(sandbox.id, operationId, outcome.placement);
				else await restoreUpgrade(sandbox.id, operationId);
			});
		} catch (error) {
			// Not settled (its backend can't tell yet): let go, quiet as it was, for the next sweep on any gateway.
			await claim.letGo();
			throw error;
		} finally {
			claim.end();
		}
	}

	const handlers: Upgrades["handlers"] = {
		upgradeSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return once(principal, "upgradeSandbox", { params, body, idempotencyKey }, async () =>
				sandboxView(await upgradeIsolate(principal, role, sandbox.id, body), principal),
			);
		},
	};

	return { handlers, upgradeIsolate, settleStuckUpgrade };
}
