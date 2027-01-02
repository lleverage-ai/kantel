/**
 * Upgrading an isolate to a microVM under its own ID, as planned (`upgrade-plan.ts`): begun, sent and settled, what puts
 * the isolate back where it didn't happen, and the settling of one whose gateway has gone quiet. The backend makes the
 * microVM (`SandboxBackend.upgrade`); what the record says meanwhile (`upgrading`) is written here.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { AccountFence } from "./accounts/account-fence.ts";
import { encodeGrantee, type Principal } from "./auth.ts";
import {
	isUpgradeOutcomeUnknown,
	type SandboxBackend,
	type UpgradedPlacement,
	type UpgradeOutcome,
} from "./backend.ts";
import type { BootSources } from "./boot-sources.ts";
import { BOOT_RECONCILE_ROUNDS, type Boots } from "./boots.ts";
import type { SandboxClaim, SandboxClaims } from "./claims.ts";
import type { Egress } from "./egress/egress.ts";
import { UNENFORCED } from "./egress/egress-enforcement.ts";
import type { EnvironmentSetup } from "./environments/environment-setup.ts";
import { workFor } from "./environments/pending-set-up.ts";
import type { Events, Said } from "./events.ts";
import type { GuestCalls } from "./guest-calls.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import { pooled } from "./hosts/pools.ts";
import type { Idempotency } from "./idempotency.ts";
import type { Makers } from "./makers.ts";
import { portsAfter } from "./ports-kept.ts";
import type { SandboxAccess } from "./sandbox-access.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SandboxViews } from "./sandbox-view.ts";
import type { SnapshotBytes } from "./snapshots/snapshot-bytes.ts";
import type { Snapshots } from "./snapshots/snapshots.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { createUpgradePlans, type UpgradePlan, upgradingRecord } from "./upgrade-plan.ts";
import type { Usage } from "./usage/usage.ts";
import { messageOf, randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type MemberRole = computeSchema.MemberRole;

/** What an upgrade whose outcome can't be told yet answers. */
export const UPGRADE_OUTCOME_UNKNOWN =
	"The sandbox's host didn't answer, so whether it is a microVM yet isn't known: it stays starting until Kantel " +
	"settles the upgrade with its host, and is then the microVM or the isolate it was";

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
	readonly bootSources: Pick<BootSources, "latestRef">;
	readonly boots: Pick<Boots, "boot">;
	readonly environmentSetup: Pick<EnvironmentSetup, "provision">;
	readonly makers: Pick<Makers, "actorOf">;
	readonly usage: Pick<Usage, "rateOf">;
	readonly emit: Events["emit"];
	readonly once: Idempotency["once"];
	readonly sandboxView: SandboxViews["sandboxView"];
}

/** An upgrade begun: its operation, the record as that left it, and this gateway's claim on it. */
interface Begun {
	readonly operationId: string;
	readonly starting: StoredSandbox;
	readonly claim: SandboxClaim;
}

type SentEgress = Awaited<ReturnType<Egress["egressFor"]>>;

export interface Upgrades {
	readonly handlers: Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "upgradeSandbox">;
	/**
	 * `POST /sandboxes/{id}/upgrade`. A microVM is answered as it is. `scope`: what its call was let in with, which a
	 * command that upgrades its own isolate (`autoUpgrade`) was with `exec` alone.
	 */
	upgradeIsolate(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.UpgradeSandboxBody,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredSandbox>;
	/** Settles an upgrade whose gateway has gone quiet with its backend: published, or put back. */
	settleStuckUpgrade(sandbox: StoredSandbox): Promise<void>;
}

export function createUpgrades(options: UpgradesOptions): Upgrades {
	const { store, backend, now, claims, emit, once, sandboxView } = options;
	const { keepGoing, track } = options.work;
	const { later, mustGetSandbox, transition } = options.records;
	const { mayUse, sandboxFor, settledFor } = options.access;
	const { holdAccount } = options.fence;
	const { backendEgressOf, deliverEgress, egressFor, enforceStop, environmentsOf, unenforceable } = options.egress;
	const { adopt, deletedMeanwhile } = options.snapshotBytes;
	const { copyPorts } = options.guestCalls;
	const { boot } = options.boots;
	const { provision } = options.environmentSetup;
	const { actorOf } = options.makers;
	const { rateOf } = options.usage;
	const { planUpgrade } = createUpgradePlans(options);

	/**
	 * Begins a planned upgrade: the record `starting` with it (`upgradingRecord`), and this gateway's claim on it. Where
	 * its snapshot or its account has gone meanwhile the isolate is put back, nothing sent. Answers the microVM where
	 * another upgrade made it one first.
	 */
	async function beginUpgrade(
		principal: Principal,
		{ isolate, machine, image, from }: UpgradePlan,
	): Promise<Begun | { readonly microvm: StoredSandbox }> {
		const operationId = randomId("upg");
		const began = await transition(
			isolate.id,
			isolate.state,
			(latest) => {
				const at = now();
				const isolateRate = rateOf(latest);
				const egressRevision = later(latest.egressRevision);
				return upgradingRecord(latest, { machine, image, from }, { operationId, at, isolateRate, egressRevision });
			},
			(latest) => latest.type === "isolate" && latest.lifecycle === isolate.lifecycle,
		);
		if (!("moved" in began)) {
			if (began.lost.type === "microvm") return { microvm: began.lost };
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}; try the upgrade again`);
		}
		const starting = began.moved;
		const undo = () => restoreUpgrade(starting.id, operationId);
		// Kept from now, its wait for its turn included: a record gone quiet is a gateway gone, settled by the sweep.
		const claim = claims.keep("upgrading", starting);
		try {
			// Depending on its snapshot from the record on (`dependents`), as a create does (`adopt`): one deleted or expired
			// meanwhile puts the isolate back.
			if (from !== undefined && !(await adopt(from.id, async () => undefined, undo))) throw deletedMeanwhile();
			await holdAccount(principal, starting.accountId, undo);
		} catch (error) {
			claim.end();
			throw error;
		}
		return { operationId, starting, claim };
	}

	/**
	 * Has the backend make the microVM, with the egress the record says now. A failure the backend is sure of puts the
	 * isolate back; an outcome it can't tell is asked after (`settleSent`).
	 */
	async function sendUpgrade(
		{ isolate, machine, image, eligibleHosts, intoSnapshot, fromSnapshot }: UpgradePlan,
		{ operationId, starting }: Begun,
	): Promise<{ readonly placement: UpgradedPlacement; readonly egress: SentEgress }> {
		let egress: SentEgress;
		try {
			egress = await egressFor(starting.accountId, starting);
		} catch (error) {
			await restoreUpgrade(isolate.id, operationId);
			throw error;
		}
		try {
			const placement = await backend.upgrade(
				isolate.id,
				{
					sandboxId: isolate.id,
					accountId: isolate.accountId,
					type: "microvm",
					subdomain: isolate.subdomain,
					...(machine.size === undefined ? {} : { size: machine.size }),
					...(machine.shape === undefined ? {} : { shape: machine.shape }),
					image,
					env: starting.env,
					eligibleHosts,
					// Its microVM in its pool: kept to it as its host admits it.
					...pooled(isolate.poolId),
					...(fromSnapshot === undefined ? {} : { fromSnapshot }),
					...(intoSnapshot === undefined ? {} : { intoSnapshot }),
					...backendEgressOf(egress),
				},
				operationId,
			);
			return { placement, egress };
		} catch (error) {
			if (isUpgradeOutcomeUnknown(error))
				return { placement: await settleSent(isolate.id, operationId, error), egress };
			await restoreUpgrade(isolate.id, operationId);
			throw error;
		}
	}

	/**
	 * Asks the backend what became of an upgrade sent and not answered (`unanswered`), never guessing: made, its microVM;
	 * not made, the isolate is put back. One that can't be told yet stays `starting`, for the sweep to settle once its
	 * host answers.
	 */
	async function settleSent(sandboxId: string, operationId: string, unanswered: unknown): Promise<UpgradedPlacement> {
		let outcome: UpgradeOutcome;
		try {
			outcome = await backend.settleUpgrade(sandboxId, operationId);
		} catch {
			throw new KantelError("unavailable", UPGRADE_OUTCOME_UNKNOWN);
		}
		if (outcome.state === "done") return outcome.placement;
		await restoreUpgrade(sandboxId, operationId);
		throw new KantelError("unavailable", `The upgrade didn't happen: ${outcome.reason ?? messageOf(unanswered)}`);
	}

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
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredSandbox> {
		const current = await settledFor(principal, sandboxId, scope);
		if (current.type === "microvm") return current;
		const plan = await planUpgrade(principal, current, body);
		const begun = await beginUpgrade(principal, plan);
		if ("microvm" in begun) return begun.microvm;
		const { operationId, starting, claim } = begun;
		const work = track([sandboxId], async (): Promise<StoredSandbox> => {
			try {
				const { placement, egress } = await sendUpgrade(plan, begun);
				const { signingVersion, signingState } = egress;
				const by = { principal, role };
				const upgraded = await commitUpgrade(sandboxId, operationId, placement, by, signingVersion, signingState);
				return upgraded ?? (await mustGetSandbox(sandboxId));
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
			const reconciles = upgrading.from === "running" && backend.policyUpdates !== undefined;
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
					enforceStop(lost, {
						reason,
						publishing: (latest) => {
							const at = now();
							const was = before(latest);
							return {
								...was,
								runs: (was.runs ?? latest.runs).map((run) => (run.to === undefined ? { ...run, to: at } : run)),
							};
						},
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
			// Its host revoked as it upgraded: in error, as that leaves it, and depending on no snapshot.
			await store.sandboxes.update(sandboxId, (latest) =>
				latest.state === "error" && ours(latest) ? { ...latest, upgrading: undefined } : undefined,
			);
		} catch (error) {
			// Deleted meanwhile, or its store away: an upgrade still on the record is the sweep's to settle.
			loggedAs("undoing an upgrade", sandboxId)(error);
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
				snapshotId: upgrading.snapshotId,
			},
			upgrading: undefined,
			// The isolate's snapshots stay theirs, an isolate's: the microVM's own come with its first stop.
			latestSnapshotId: undefined,
			latestSnapshotAt: undefined,
			...portsAfter("upgrade"),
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
		const committed = await boot(latest, async () => placement, {
			sent: {
				egressRevision: upgrading.egressRevision,
				signingVersion: signingVersion ?? upgrading.signingVersion,
				signingState,
			},
			publishing: becomes,
			says: () => [upgraded()],
		});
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
			await copyPorts(committed, latest.ports, encodeGrantee(by.principal)).catch(
				loggedAs("copying ports", committed.id),
			);
		}
		if (committed.pendingProvision !== undefined) {
			const authorised = environments.filter(
				(environment) => environment.repos.length === 0 || (by !== undefined && mayUse(by.principal, "exec", by.role)),
			);
			await provision(committed.id, authorised);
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
				const outcome = await backend.settleUpgrade(sandbox.id, operationId);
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
				sandboxView(await upgradeIsolate(principal, role, sandbox.id, body, "sandboxes:write"), principal),
			);
		},
	};

	return { handlers, upgradeIsolate, settleStuckUpgrade };
}
