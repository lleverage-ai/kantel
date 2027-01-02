/**
 * An upgrade whose files move to another host: the isolate held still, the microVM made there with them and made the
 * sandbox, or what was done of it undone.
 */
import { UPGRADE_MOVE_LIMITS, UPGRADE_WORKSPACE, upgradeOutcomeUnknown } from "@kantel/compute";
import { isKantelError, KantelError, placementError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import { GUEST_FEATURES, HOST_FEATURES, type HostExecResult, HostMethods, type HostSandbox } from "./protocol.ts";
import { sane } from "./reported-host.ts";
import type { Placement } from "./scheduler.ts";
import { heldTo } from "./send-rules.ts";
import { admits, type HostRecord, type PlacementRecord } from "./store.ts";
import { failedCopy, handedOver, type Intent, messageOf, named, nameOf, takingOver } from "./upgrade-outcomes.ts";
import { type UpgradeRecords, type Upgrading, unsure } from "./upgrade-records.ts";
import type { UpgradedSandbox, UpgradesOptions } from "./upgrades.ts";
import { createWorkspaceFiles } from "./workspace-files.ts";

/**
 * Makes `/workspace` a link to the upgraded files, as root, where the microVM's guest agent is from before it did: an
 * empty directory there is replaced.
 */
const UPGRADE_LINK = `set -e\nif [ -d /workspace ] && [ ! -L /workspace ]; then rmdir /workspace; fi\nln -sfn ${UPGRADE_WORKSPACE} /workspace`;
/** How long an isolate's host may take to hold it still for an upgrade: its wait for a command under way, and more. */
const FREEZE_TIMEOUT_MS = 3 * 60_000;

/** A create's params for an upgrade's microVM, as `create` sends them for the size or shape placed. */
export const createParams = (
	{ sandboxId, input }: Upgrading,
	{ size, custom }: Placement,
	admission: string | undefined,
) => ({
	sandboxId,
	...named(admission),
	tier: "microvm",
	size: custom ? "" : size.name,
	...(custom ? { vcpus: size.vcpus, memoryMiB: size.memoryMiB, diskGiB: size.diskGiB } : {}),
	// Its files go in only through a guest agent that extracts into a real directory alone: the snapshot's own agent
	// (its image's, or the one its memory held) may predate that, and is refused before anything is written.
	...(input.from === undefined ? {} : { from: input.from, guestFeatures: [GUEST_FEATURES.extractRealTarget] }),
	...(input.owner === undefined ? {} : { owner: input.owner }),
	...(input.env === undefined ? {} : { env: input.env }),
	...(input.egress === undefined ? {} : { egress: input.egress }),
	...(input.revision === undefined ? {} : { revision: input.revision }),
	...(input.gitSigning === undefined ? {} : { gitSigning: input.gitSigning }),
	...(input.signingVersion === undefined ? {} : { signingVersion: input.signingVersion }),
});

export function createUpgradeCopies(
	options: Pick<
		UpgradesOptions,
		"store" | "onHost" | "records" | "room" | "copies" | "upgradeMoveLimits" | "filePlace" | "clock" | "log"
	> &
		Pick<UpgradeRecords, "clearUpgrade" | "intend" | "rollBackCopy">,
) {
	const { store, onHost, clock, log, clearUpgrade, intend, rollBackCopy } = options;
	const { settle, moment } = options.records;
	const { reserve } = options.room;
	const { cleanUpSource, oweCleanup } = options.copies;
	const moveLimits = options.upgradeMoveLimits ?? UPGRADE_MOVE_LIMITS;

	/**
	 * Has another host make the microVM, under the same ID while the isolate, held still on its own host, stays the
	 * placement until the files are in; then the placement moves, and the isolate's removal is owed its host until it is
	 * done.
	 */
	const upgradeByCopy = async (upgrading: Upgrading, chosen: Placement): Promise<UpgradedSandbox> => {
		const { sandboxId, source } = upgrading;
		const target = chosen.host;
		const sourceHost = await store.getHost(source.hostId);
		if (sourceHost === undefined || sane(sourceHost).facts?.features?.includes(HOST_FEATURES.isolateFreeze) !== true) {
			throw new KantelError(
				"not_supported",
				"The isolate's host can't hold it still for its files to move to another host; upgrade its kantel-host",
			);
		}
		const { intent, poolId } = await admitCopy(upgrading, chosen);
		reserve(target.id, chosen.size.memoryMiB, chosen.size.diskGiB);
		const { sandbox, moved } = await copyTo(upgrading, sane(sourceHost), chosen, intent).catch((error: unknown) =>
			rollBack(upgrading, intent, error),
		);
		const placement = await handOver(upgrading, chosen, intent, sandbox);
		// From here the isolate may be deleted: nothing rolls back. A removal not done, or not recorded, stays owed
		// (`cleanup`), done once its host is back.
		const cleaned = await cleanUpSource(source.hostId, sandboxId).catch((error: unknown) => {
			log(
				`[hosts] the isolate ${sandboxId}'s removal from ${source.hostId} wasn't recorded (${messageOf(error)}); again once it's back`,
			);
			oweCleanup(source.hostId, sandboxId);
			return undefined;
		});
		return {
			sandbox,
			hostId: target.id,
			placement: cleaned ?? placement,
			nestedVirtualisation: target.facts?.nested ?? false,
			path: "control-plane",
			...moved,
			...(poolId === undefined ? {} : { poolId }),
		};
	};

	/**
	 * Writes a copy's intent, before its create is sent: a microVM may be on its target from then on, whatever becomes of
	 * the answer. Answers it as kept, and the pool the target was in as it admitted it.
	 */
	const admitCopy = async (
		upgrading: Upgrading,
		chosen: Placement,
	): Promise<{ readonly intent: Intent; readonly poolId?: string | undefined }> => {
		const { sandboxId, input, source } = upgrading;
		const target = chosen.host;
		const intent = await intend(upgrading, chosen, "copy");
		// Kept before the host is read again, as a create's placement is kept only on a host taking sandboxes: a drain
		// written before this read refuses it (and its intent goes, nothing sent yet), and one written after finds the
		// intent, so a move of the drained host waits for it (`holds`).
		// (A retry of the same upgrade keeps the intent it may have acted on: its target is counted already.)
		const taking = source.upgrade === undefined ? await store.getHost(target.id).catch(unsure) : target;
		if (admits(taking, input.poolId)) return { intent, poolId: taking.poolId };
		await clearUpgrade(sandboxId, input.operationId).catch(unsure);
		throw placementError(
			"unavailable",
			"host_unavailable",
			`The host ${target.name} is draining, or was moved to another pool`,
		);
	};

	/** Makes the microVM on `chosen`'s host with the isolate's files, the isolate held still first: nothing it writes is lost. */
	const copyTo = async (upgrading: Upgrading, from: HostRecord, chosen: Placement, intent: Intent) => {
		const { sandboxId, input, source } = upgrading;
		const target = chosen.host;
		const { operationId } = input;
		// Each only while this copy is under way: one settled by another gateway meanwhile is sent nothing more. All but the
		// first have waited for the ones before.
		const since = moment();
		const send: OnHost = (hostId, method, params, how, known) => {
			const held = heldTo(
				options.records,
				{ sandboxId, hostId, since, waited: true },
				{ rule: "upgrading", operationId },
			);
			return onHost(hostId, method, params, { ...how, ...held }, known);
		};
		const { listWorkspace, moveFiles } = createWorkspaceFiles({ onHost: send, moveLimits, place: options.filePlace });
		await send(
			source.hostId,
			HostMethods.upgradeFreeze,
			{ sandboxId, operationId: input.operationId },
			{ timeoutMs: FREEZE_TIMEOUT_MS },
		);
		// Listed before the microVM is made: too much to move is refused without one.
		const listing = await listWorkspace(sandboxId, source.hostId);
		// From a snapshot, as long as its disk takes to copy, as a create from it.
		const sandbox = await send<HostSandbox>(
			target.id,
			HostMethods.create,
			createParams(upgrading, chosen, nameOf(intent, source)),
			input.from === undefined ? undefined : { timeoutMs: DISK_COPY_TIMEOUT_MS },
			target,
		);
		const admission = nameOf(intent, source);
		const { linked: done, ...moved } = await moveFiles(
			sandboxId,
			listing,
			{ hostId: from.id, together: from.facts?.features?.includes(HOST_FEATURES.readsTogether) === true },
			{
				hostId: target.id,
				admission,
				parts: target.facts?.features?.includes(HOST_FEATURES.fileParts) === true,
			},
		);
		if (done) return { sandbox, moved };
		const linked = await send<HostExecResult>(target.id, HostMethods.exec, {
			sandboxId,
			...named(admission),
			argv: ["sh", "-c", UPGRADE_LINK],
			user: "root",
			timeoutMs: 30_000,
		});
		if (linked.exitCode !== 0) {
			throw new KantelError("unavailable", `/workspace couldn't be linked in the microVM: ${linked.stderr.trim()}`);
		}
		return { sandbox, moved };
	};

	/** Rolls a copy back: only before the placement is the microVM's, while the isolate is still there. */
	const rollBack = async (upgrading: Upgrading, intent: Intent, error: unknown): Promise<never> => {
		const { sandboxId, input, source } = upgrading;
		// Its claim, or a check of it, failing in the store leaves it as short of done as a host not answering.
		const rolled = await rollBackCopy(sandboxId, source.hostId, intent.target, input.operationId).catch(
			() => "unreachable" as const,
		);
		if (rolled === "busy" || rolled === "superseded") await undoLate(upgrading, intent);
		throw failedCopy(error, rolled);
	};

	/**
	 * Undoes what this gateway did of a copy after another had rolled it back (a freeze sent late, a microVM made on a
	 * host that had forgotten it was given up on), which nothing else would: by the copy's own operation and name, so a
	 * later upgrade's are left. What can't be done now is logged: no record is left to do it by.
	 */
	const undoLate = async ({ sandboxId, input, source }: Upgrading, intent: Intent): Promise<void> => {
		const { target, admission } = intent;
		try {
			if (handedOver(await store.getPlacement(sandboxId), target, nameOf(intent, source))) return;
			const keeps = (await store.getHost(target))?.facts?.features?.includes(HOST_FEATURES.admissions) === true;
			const undone = await Promise.allSettled([
				onHost(source.hostId, HostMethods.upgradeThaw, { sandboxId, operationId: input.operationId }),
				// A host that keeps no names would delete whichever is there.
				...(keeps && admission !== undefined ? [onHost(target, HostMethods.delete, { sandboxId, admission })] : []),
			]);
			for (const each of undone) {
				if (each.status === "rejected" && !isKantelError(each.reason, "not_found")) throw each.reason;
			}
		} catch (error) {
			log(`[hosts] what ${sandboxId}'s upgrade did after it was rolled back wasn't all undone (${messageOf(error)})`);
		}
	};

	/**
	 * Makes the microVM the sandbox, owing its isolate's host the isolate's removal: only over this copy's own intent, no
	 * rollback of it begun. A write that fails may still have landed: the placement read back says, and only one that
	 * never was is rolled back.
	 */
	const handOver = async (
		upgrading: Upgrading,
		{ host: target, size }: Placement,
		intent: Intent,
		sandbox: HostSandbox,
	): Promise<PlacementRecord> => {
		const { sandboxId, input, source } = upgrading;
		const admission = nameOf(intent, source);
		const becomes = (latest: PlacementRecord) => takingOver(latest, source, intent, size, input.owner, clock.now());
		let failed: unknown;
		try {
			const placement = await settle(sandboxId, becomes, sandbox, target);
			if (placement !== undefined) return placement;
			failed = new KantelError("conflict", "The sandbox changed while it was upgraded");
		} catch (error) {
			failed = error;
		}
		const read = await store.getPlacement(sandboxId).catch(() => {
			throw upgradeOutcomeUnknown(
				`The microVM's placement couldn't be recorded (${messageOf(failed)}), nor read back yet`,
			);
		});
		return handedOver(read, target.id, admission) ? read : rollBack(upgrading, intent, failed);
	};

	return { upgradeByCopy };
}
