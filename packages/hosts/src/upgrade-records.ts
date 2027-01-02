/**
 * An upgrade as its isolate's placement keeps it: begun on it before anything is sent, committed or cleared off it, and
 * what settles one that was cut short.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { isKantelError, KantelError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS } from "./checked-calls.ts";
import { shortId } from "./ids.ts";
import { HostMethods, type HostSandbox, type HostSize } from "./protocol.ts";
import { sane } from "./reported-host.ts";
import type { Placement } from "./scheduler.ts";
import type { HostRecord, PlacementRecord } from "./store.ts";
import {
	claimedBy,
	cleared,
	type Intent,
	intending,
	letGoBy,
	madeOnHost,
	messageOf,
	named,
	neverBegins,
	type RolledBack,
	type SnapshotAt,
	upgradingBy,
} from "./upgrade-outcomes.ts";
import type { UpgradedSandbox, UpgradeSandboxInput, UpgradesOptions } from "./upgrades.ts";

/** An upgrade being made: what was asked, and its isolate's placement as it was read. */
export interface Upgrading {
	readonly sandboxId: string;
	readonly input: UpgradeSandboxInput & { readonly operationId: string };
	readonly source: PlacementRecord;
	readonly snapshot: SnapshotAt;
}

/** A store's failure once an upgrade may be on its placement: what the placement says is settled, never guessed. */
export const unsure = (error: unknown): never => {
	throw upgradeOutcomeUnknown(`The upgrade couldn't be recorded, or read back (${messageOf(error)})`);
};

export type UpgradeRecords = ReturnType<typeof createUpgradeRecords>;

export function createUpgradeRecords(
	options: Pick<UpgradesOptions, "store" | "onHost" | "records" | "settleLeaseMs" | "clock">,
) {
	const { store, onHost, settleLeaseMs, clock } = options;
	const { placementOf, settle } = options.records;

	/** An upgrade committed already, by this gateway or another: the microVM its placement says. */
	const committed = async (placement: PlacementRecord): Promise<UpgradedSandbox> => {
		const sandbox = await onHost<HostSandbox>(placement.hostId, HostMethods.get, { sandboxId: placement.sandboxId });
		const host = await store.getHost(placement.hostId);
		return {
			sandbox,
			hostId: placement.hostId,
			placement,
			nestedVirtualisation: host?.facts?.nested ?? false,
			path: placement.cleanup === undefined ? "host" : "control-plane",
			files: sandbox.moved?.files ?? 0,
			bytes: sandbox.moved?.bytes ?? 0,
			// The pool of the host it is placed on, which holds it, so can't have moved since it was admitted.
			...(host?.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/**
	 * Commits upgrade `operationId`, which its own host did: the placement the microVM's, at `size`, only over that
	 * upgrade. One another gateway committed is answered as it is now, wherever the microVM has gone since.
	 */
	const commitOnHost = async (
		sandboxId: string,
		operationId: string,
		host: HostRecord,
		size: HostSize,
		sandbox: HostSandbox,
	): Promise<UpgradedSandbox> => {
		const becomes = (latest: PlacementRecord) => madeOnHost(latest, operationId, host.id, size, clock.now());
		const placement = await settle(sandboxId, becomes, sandbox, host);
		if (placement === undefined) {
			const read = await placementOf(sandboxId);
			if (read.tier === "microvm") return committed(read);
			throw new KantelError("conflict", "The sandbox changed while it was upgraded");
		}
		return {
			sandbox,
			hostId: host.id,
			placement,
			nestedVirtualisation: host.facts?.nested ?? false,
			path: "host",
			files: sandbox.moved?.files ?? 0,
			bytes: sandbox.moved?.bytes ?? 0,
			// Its own host's, which held the isolate all along, so stayed in its pool.
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		};
	};

	/**
	 * Clears upgrade `operationId` off its isolate's placement (`settling` by `token`, where given), as the placement is
	 * now: its host's reports since are kept, and a placement another gateway settled, or a later upgrade's, is left as
	 * it is. It never begins again (`upgradesOver`), unless it `goesOn` to another host. Whether it did.
	 */
	const clearUpgrade = async (
		sandboxId: string,
		operationId: string,
		{ token, goesOn }: { readonly token?: string; readonly goesOn?: boolean } = {},
	): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) =>
			cleared(latest, operationId, { token, goesOn }, clock.now()),
		)) !== undefined;

	/**
	 * Rolls back an upgrade that copied files to another host: the microVM made there (or perhaps made: its create's
	 * answer may be lost) deleted, the isolate thawed, its placement as it was.
	 *
	 * Claimed first, in the store every gateway shares (`upgrade.settling`, for `settleLeaseMs`), so only one gateway
	 * sends the compensating calls at a time, and each is sent only while its claim and the upgrade still stand; the same
	 * write says for good that it has begun (`rollingBack`), so the microVM is never made the sandbox after. A rollback
	 * that is late (its gateway slow, its claim lapsed and another's done since, a newer upgrade begun) never deletes the
	 * newer one's microVM, which has another name to its host, or puts back a placement over it. `done` once rolled back;
	 * `unreachable` when a host couldn't be reached (the claim let go, the upgrade left on the placement to be settled
	 * later); `busy` while another gateway has it; `superseded` when it is no longer this rollback's (settled elsewhere).
	 */
	const rollBackCopy = async (
		sandboxId: string,
		sourceHostId: string,
		targetId: string,
		operationId: string,
	): Promise<RolledBack> => {
		const gone = (error: unknown) => isKantelError(error) && error.code === "not_found";
		const token = shortId("rbk");
		const claimed = await store.updatePlacement(sandboxId, (latest) =>
			claimedBy(latest, operationId, token, clock.now(), settleLeaseMs),
		);
		if (claimed === undefined) {
			return upgradingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return upgradingBy(read, operationId) && read.upgrade?.settling?.by === token;
		};
		/** Lets the claim go, so the next attempt needn't wait for it to lapse. */
		const letGo = () =>
			store.updatePlacement(sandboxId, (latest) => letGoBy(latest, operationId, token)).catch(() => undefined);
		for (const [hostId, method, params] of [
			[targetId, HostMethods.delete, { sandboxId, ...named(claimed.upgrade?.admission) }],
			[sourceHostId, HostMethods.upgradeThaw, { sandboxId, operationId }],
		] as const) {
			if (!(await stillOurs())) return "superseded";
			// A host an operator revoked never connects again: nothing of the upgrade is left there to undo.
			const host = await store.getHost(hostId);
			if (host === undefined || host.revoked) continue;
			try {
				await onHost(hostId, method, params);
			} catch (error) {
				if (!gone(error)) {
					await letGo();
					return "unreachable";
				}
			}
		}
		return (await clearUpgrade(sandboxId, operationId, { token })) ? "done" : "superseded";
	};

	/**
	 * An upgrade's outcome, settled: one committed (the placement a microVM's) is done; one its own host was doing is
	 * asked of that host, which answers it once ended or rolls back one it never finished; one copying files to another
	 * host is rolled back. Rejects while a host it needs can't be reached.
	 */
	const settleWith = async (
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly upgraded: UpgradedSandbox }
		| { readonly state: "failed"; readonly reason?: string }
	> => {
		const placement = await placementOf(sandboxId);
		if (placement.tier === "microvm") return { state: "done", upgraded: await committed(placement) };
		const upgrade = placement.upgrade;
		if (upgrade?.operationId !== operationId) {
			// Nor does it from here: its gateway may only have been slow to begin it, and the isolate runs again now.
			const over = await store.updatePlacement(sandboxId, (latest) => neverBegins(latest, operationId));
			if (over === undefined) throw new KantelError("unavailable", "The upgrade began as it was being settled");
			return { state: "failed", reason: "The upgrade never began" };
		}
		if (upgrade.phase === "copy") {
			const rolled = await rollBackCopy(sandboxId, placement.hostId, upgrade.target, operationId);
			if (rolled === "unreachable") {
				throw new KantelError("unavailable", "A host the upgrade used can't be reached to roll it back yet");
			}
			// Another gateway's: asked again later, the placement then says what became of it.
			if (rolled !== "done") throw new KantelError("unavailable", "The upgrade is being settled by another gateway");
			return { state: "failed", reason: "The upgrade didn't finish, and was rolled back" };
		}
		const host = await store.getHost(upgrade.target);
		const outcome = await onHost<{ state: string; sandbox?: HostSandbox; error?: string }>(
			upgrade.target,
			HostMethods.upgradeSettle,
			{ sandboxId, operationId },
			// It waits for an upgrade under way there, however long that takes.
			{ timeoutMs: DISK_COPY_TIMEOUT_MS },
		);
		if (outcome.state === "done" && outcome.sandbox !== undefined && host !== undefined && upgrade.size !== undefined) {
			const upgraded = await commitOnHost(sandboxId, operationId, sane(host), upgrade.size, outcome.sandbox);
			return { state: "done", upgraded };
		}
		// Its host undid it: the isolate's placement as it is now, only while this upgrade is still on it.
		await clearUpgrade(sandboxId, operationId);
		return { state: "failed", ...(outcome.error === undefined ? {} : { reason: outcome.error }) };
	};

	/**
	 * Keeps an upgrade on its isolate's placement before anything is sent: where its microVM may be, so one whose gateway
	 * or answer is lost is settled (`settleUpgrade`) rather than guessed. Answers it as kept.
	 */
	const intend = async (
		{ sandboxId, input: { operationId }, source }: Upgrading,
		{ host, size }: Placement,
		phase: "host" | "copy",
	): Promise<Intent> => {
		const begun: Intent = {
			operationId,
			target: host.id,
			phase,
			size,
			...(phase === "copy" ? { admission: shortId("adm") } : {}),
		};
		const written = await store
			.updatePlacement(sandboxId, (latest) => intending(latest, source.hostId, begun, clock.now()))
			.catch(unsure);
		if (written?.upgrade !== undefined) return written.upgrade;
		if (source.upgrade === undefined) throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
		throw upgradeOutcomeUnknown("The upgrade was begun before, and is settled instead");
	};

	return { commitOnHost, clearUpgrade, rollBackCopy, settleWith, intend };
}
