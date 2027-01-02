/**
 * An isolate made a microVM of the same ID, on its own host or, its files copied, on another: kept on the isolate's
 * placement before anything is sent, so one whose answer or gateway is lost is settled rather than guessed.
 */
import { upgradeOutcomeUnknown } from "@kantel/compute";
import { type Clock, KantelError } from "@kantel/contracts";
import type { FileTransferLimits } from "./backend-files.ts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import type { ReliableHub } from "./host-calls.ts";
import { unanswered } from "./host-errors.ts";
import type { HostRoom } from "./host-room.ts";
import type { LeftCopies } from "./left-copies.ts";
import type { PlacementRecords } from "./placement-records.ts";
import type { CreateSandboxInput, SandboxPlacement } from "./placing.ts";
import { shapeIn } from "./placing-choice.ts";
import { HostMethods, type HostSandbox, needsEgressPolicy } from "./protocol.ts";
import { enforcesPolicy, sane, supportsGitSigning } from "./reported-host.ts";
import { type Candidate, isRefusal, type Placement, place } from "./scheduler.ts";
import { heldTo, placedAs } from "./send-rules.ts";
import type { HostRecord, HostStore } from "./store.ts";
import { createParams, createUpgradeCopies } from "./upgrade-copies.ts";
import { mayMoveInstead, messageOf, moveTarget, nameOf, ownHost } from "./upgrade-outcomes.ts";
import { createUpgradeRecords, type Upgrading, unsure } from "./upgrade-records.ts";

/**
 * A microVM to make from an isolate (`sandboxes.upgrade`): a microVM create's input, without a template or mounts. One
 * `from` a snapshot goes on the snapshot's host, the one `hostIds` names, as a create from it does.
 */
export type UpgradeSandboxInput = Omit<CreateSandboxInput, "sandboxId" | "tier" | "mounts" | "template">;

/** An upgrade's microVM: its placement, and whether its own host (`host`) or Kantel (`control-plane`) moved its files. */
export interface UpgradedSandbox extends SandboxPlacement {
	readonly path: "host" | "control-plane";
	readonly files: number;
	readonly bytes: number;
}

export interface UpgradesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "settle" | "sendsBy" | "moment">;
	readonly room: Pick<HostRoom, "reservedOn" | "reserve">;
	readonly copies: Pick<LeftCopies, "cleanUpSource" | "oweCleanup">;
	/** How long a gateway's claim on rolling one back lasts. */
	readonly settleLeaseMs: number;
	readonly upgradeTimeoutMs?: number;
	readonly upgradeMoveLimits?: { readonly files: number; readonly bytes: number };
	readonly filePlace?: FileTransferLimits["place"];
	readonly clock: Clock;
	readonly log: (message: string) => void;
}

export interface Upgrades {
	/**
	 * Makes an isolate a microVM with the same ID and its files: on its own host where that host does it
	 * (`HOST_FEATURES.isolateUpgrade`, with room), else on another that may take it, the files moved by Kantel (up to
	 * `UPGRADE_MOVE_LIMITS`), the isolate deleted from its host once the microVM runs with them. A failure leaves the
	 * isolate as it was, placed where it was. Answers the microVM's placement, how its files went and how many.
	 */
	upgrade(sandboxId: string, input: UpgradeSandboxInput & { readonly operationId: string }): Promise<UpgradedSandbox>;
	/**
	 * Upgrade `operationId`'s outcome, for one whose answer or gateway was lost: done (the microVM, placed), or failed
	 * and rolled back. Rejects while a host it needs can't be reached.
	 */
	settleUpgrade(
		sandboxId: string,
		operationId: string,
	): Promise<
		| { readonly state: "done"; readonly upgraded: UpgradedSandbox }
		| { readonly state: "failed"; readonly reason?: string }
	>;
}

export function createUpgrades(options: UpgradesOptions): Upgrades {
	const { store, hub, onHost, log } = options;
	const { placementOf, moment } = options.records;
	const { reservedOn, reserve } = options.room;
	const upgradeTimeoutMs = options.upgradeTimeoutMs ?? DISK_COPY_TIMEOUT_MS;
	// What its placement keeps of an upgrade (`upgrade-records.ts`), and one whose files move (`upgrade-copies.ts`).
	const upgradeRecords = createUpgradeRecords(options);
	const { commitOnHost, clearUpgrade, settleWith, intend } = upgradeRecords;
	const { upgradeByCopy } = createUpgradeCopies({ ...options, ...upgradeRecords });

	const candidateOf = (host: HostRecord): Candidate => {
		const held = reservedOn(host);
		return {
			host,
			connected: hub.connected(host.id),
			reservedMemoryMiB: held.memoryMiB,
			reservedDiskGiB: held.diskGiB,
			heldMemory: held.memory,
			owners: new Set(),
		};
	};

	/**
	 * Has the isolate's own host make the microVM. Undefined where that host refused, leaving the isolate as it was, and
	 * another may make it instead (`mayMoveInstead`).
	 */
	const upgradeInPlace = async (upgrading: Upgrading, here: Placement): Promise<UpgradedSandbox | undefined> => {
		const { sandboxId, input, snapshot } = upgrading;
		const { operationId } = input;
		const own = here.host;
		const since = moment();
		const intent = await intend(upgrading, here, "host");
		reserve(own.id, here.size.memoryMiB, here.size.diskGiB);
		let made: HostSandbox;
		try {
			made = await onHost<HostSandbox>(
				own.id,
				HostMethods.upgrade,
				{ ...createParams(upgrading, here, nameOf(intent, upgrading.source)), operationId },
				{
					timeoutMs: upgradeTimeoutMs,
					...heldTo(
						options.records,
						{ sandboxId, hostId: own.id, since },
						{ rule: "upgrading", operationId, at: placedAs(upgrading.source) },
					),
				},
				own,
			);
		} catch (error) {
			if (!mayMoveInstead(error, snapshot)) return askedSince(upgrading, own, error);
			// The host had no room, and rolled back what it did: the isolate is as it was, placed as it was (as it is now,
			// and only while this upgrade is on it: one settled meanwhile goes no further). It says so only once that it let
			// the isolate go is on its disk, and `unavailable` where that failed, which is settled above.
			if (!(await clearUpgrade(sandboxId, operationId, { goesOn: true }).catch(unsure))) throw error;
			log(`[hosts] host ${own.id} couldn't upgrade ${sandboxId} itself (${error.message}); moving it`);
			return undefined;
		}
		// Its host has replaced the isolate: only recording that is left. A failure here is no refusal, and the
		// placement keeps the upgrade (or has the microVM, if the write landed), so it is settled by its ID.
		try {
			return await commitOnHost(sandboxId, operationId, own, here.size, made);
		} catch (error) {
			throw upgradeOutcomeUnknown(
				`Host ${own.name} made the microVM, but it couldn't be recorded yet (${messageOf(error)})`,
			);
		}
	};

	/**
	 * What the isolate's own host did of an upgrade it didn't answer, or answered as failed: asked, never guessed. One that
	 * failed is over only once its host has said so again, as what it couldn't undo (an isolate it couldn't save as let
	 * go, held again once the host restarts) it then does.
	 */
	const askedSince = async (
		{ sandboxId, input }: Upgrading,
		own: HostRecord,
		error: unknown,
	): Promise<UpgradedSandbox> => {
		const outcome = await settleWith(sandboxId, input.operationId).catch(() => undefined);
		if (outcome === undefined) {
			throw upgradeOutcomeUnknown(
				`The upgrade failed on host ${own.name} (${messageOf(error)}), which can't be asked yet what it did of it`,
			);
		}
		if (outcome.state === "done") return outcome.upgraded;
		if (!unanswered(error)) throw error;
		throw new KantelError("unavailable", `The upgrade didn't happen: ${outcome.reason ?? "its host rolled it back"}`);
	};

	return {
		async upgrade(sandboxId, input) {
			const source = await placementOf(sandboxId);
			if (source.tier !== "isolate") throw new KantelError("conflict", "The sandbox is a microVM already");
			if (source.upgrade !== undefined && source.upgrade.operationId !== input.operationId) {
				throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
			}
			const shape = input.shape === undefined ? undefined : shapeIn(input.shape, "microvm");
			const only = input.hostIds === undefined ? undefined : new Set(input.hostIds);
			if (input.from !== undefined && only?.size !== 1) {
				throw new KantelError("invalid", "A microVM made from a snapshot goes on the snapshot's host");
			}
			const snapshot = input.from === undefined ? undefined : only?.has(source.hostId) ? "here" : "elsewhere";
			const hosts = (await store.listHosts())
				.map(sane)
				.filter((host) => only === undefined || only.has(host.id))
				.filter((host) => host.accountId === undefined || host.accountId === input.owner)
				.filter((host) => !needsEgressPolicy(input.egress) || enforcesPolicy(host))
				.filter((host) => input.gitSigning === undefined || supportsGitSigning(host));
			const request = {
				tier: "microvm" as const,
				...(input.size === undefined ? {} : { size: input.size }),
				...(shape === undefined ? {} : { shape }),
				...(input.owner === undefined ? {} : { owner: input.owner }),
				...(input.labels === undefined ? {} : { labels: input.labels }),
			};
			const upgrading: Upgrading = { sandboxId, input, source, snapshot };
			const own = ownHost(hosts, source.hostId, snapshot);
			const here = own === undefined ? undefined : place(request, [candidateOf(own)]);
			if (here !== undefined && !isRefusal(here)) {
				const upgraded = await upgradeInPlace(upgrading, here);
				if (upgraded !== undefined) return upgraded;
			}
			return upgradeByCopy(upgrading, moveTarget(request, hosts.map(candidateOf), source.hostId, snapshot));
		},
		settleUpgrade: settleWith,
	};
}
