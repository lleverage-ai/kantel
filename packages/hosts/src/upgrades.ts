/**
 * An isolate made a microVM of the same ID, on its own host or, its files copied, on another: kept on the isolate's
 * placement before anything is sent, so one whose answer or gateway is lost is settled rather than guessed.
 */
import { UPGRADE_MOVE_LIMITS, UPGRADE_WORKSPACE, upgradeOutcomeUnknown } from "@kantel/compute";
import { type Clock, isKantelError, KantelError, placementError } from "@kantel/contracts";
import type { FileTransferLimits } from "./backend-files.ts";
import { DISK_COPY_TIMEOUT_MS, type OnHost } from "./checked-calls.ts";
import type { ReliableHub } from "./host-calls.ts";
import { unanswered } from "./host-errors.ts";
import type { HostRoom } from "./host-room.ts";
import { shortId } from "./ids.ts";
import type { LeftCopies } from "./left-copies.ts";
import { type PlacementRecords, samePlacement } from "./placement-records.ts";
import type { CreateSandboxInput, SandboxPlacement } from "./placing.ts";
import { shapeIn } from "./placing-choice.ts";
import {
	GUEST_FEATURES,
	HOST_FEATURES,
	type HostExecResult,
	HostMethods,
	type HostSandbox,
	type HostSize,
	needsEgressPolicy,
} from "./protocol.ts";
import { enforcesPolicy, sane, supportsGitSigning } from "./reported-host.ts";
import { type Candidate, isRefusal, type Placement, place } from "./scheduler.ts";
import { admits, type HostRecord, type HostStore, type PlacementRecord } from "./store.ts";
import {
	failedCopy,
	handedOver,
	mayMoveInstead,
	messageOf,
	moveTarget,
	ownHost,
	type RolledBack,
	type SnapshotAt,
} from "./upgrade-outcomes.ts";
import { createWorkspaceFiles } from "./workspace-files.ts";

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

/**
 * Makes `/workspace` a link to the upgraded files, as root, where the microVM's guest agent is from before it did: an
 * empty directory there is replaced.
 */
const UPGRADE_LINK = `set -e\nif [ -d /workspace ] && [ ! -L /workspace ]; then rmdir /workspace; fi\nln -sfn ${UPGRADE_WORKSPACE} /workspace`;
/**
 * How many upgrades that didn't happen a placement remembers (`upgradesOver`): far more than can fail while the gateway
 * of an earlier one is still to begin it, and few enough that a sandbox whose upgrades keep failing stays small.
 */
const UPGRADES_OVER_KEPT = 16;
/** How long an isolate's host may take to hold it still for an upgrade: its wait for a command under way, and more. */
const FREEZE_TIMEOUT_MS = 3 * 60_000;

export interface UpgradesOptions {
	readonly store: HostStore;
	readonly hub: Pick<ReliableHub, "connected">;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "settle">;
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

/** An upgrade being made: what was asked, and its isolate's placement as it was read. */
interface Upgrading {
	readonly sandboxId: string;
	readonly input: UpgradeSandboxInput & { readonly operationId: string };
	readonly source: PlacementRecord;
	readonly snapshot: SnapshotAt;
}

/** An upgrade as its placement keeps it (`PlacementRecord.upgrade`). */
type Intent = NonNullable<PlacementRecord["upgrade"]>;

/**
 * The name an upgrade's microVM has to its host: a copy's own, or its isolate's (which its own host makes it of, or a
 * gateway from before copies had theirs did). A delete of what an earlier attempt made leaves it either way.
 */
const nameOf = (intent: Intent, source: PlacementRecord): string | undefined => intent.admission ?? source.admission;

/** `admission` as a call or a placement has it. */
const named = (admission: string | undefined) => (admission === undefined ? {} : { admission });

/** A placement on which upgrade `operationId` never begins from now on. */
const withOver = (placement: PlacementRecord, operationId: string): PlacementRecord => {
	const others = (placement.upgradesOver ?? []).filter((each) => each !== operationId);
	return { ...placement, upgradesOver: [...others, operationId].slice(-UPGRADES_OVER_KEPT) };
};

/** A store's failure once an upgrade may be on its placement: what the placement says is settled, never guessed. */
const unsure = (error: unknown): never => {
	throw upgradeOutcomeUnknown(`The upgrade couldn't be recorded, or read back (${messageOf(error)})`);
};

/** A create's params for an upgrade's microVM, as `create` sends them for the size or shape placed. */
const createParams = ({ sandboxId, input }: Upgrading, { size, custom }: Placement, admission: string | undefined) => ({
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

export function createUpgrades(options: UpgradesOptions): Upgrades {
	const { store, hub, onHost, settleLeaseMs, clock, log } = options;
	const { placementOf, settle } = options.records;
	const { reservedOn, reserve } = options.room;
	const { cleanUpSource, oweCleanup } = options.copies;
	const upgradeTimeoutMs = options.upgradeTimeoutMs ?? DISK_COPY_TIMEOUT_MS;
	const moveLimits = options.upgradeMoveLimits ?? UPGRADE_MOVE_LIMITS;
	const { listWorkspace, moveFiles } = createWorkspaceFiles({ onHost, moveLimits, place: options.filePlace });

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

	/** A microVM's placement as an upgrade makes it: its isolate's, on `host` at `size`. */
	const placementOn = (
		sandboxId: string,
		host: Pick<HostRecord, "id">,
		size: HostSize,
		source: PlacementRecord,
		owner: string | undefined,
		admission: string | undefined,
	): PlacementRecord => ({
		sandboxId,
		hostId: host.id,
		tier: "microvm",
		size: size.name,
		...(owner === undefined ? (source.owner === undefined ? {} : { owner: source.owner }) : { owner }),
		vcpus: size.vcpus,
		memoryMiB: size.memoryMiB,
		diskGiB: size.diskGiB,
		state: "starting",
		createdAt: source.createdAt,
		updatedAt: clock.now(),
		// The same attempt's sandbox, by the name its host knows it by.
		...(source.attempt === undefined ? {} : { attempt: source.attempt }),
		...named(admission),
	});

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
		const becomes = (latest: PlacementRecord) =>
			upgradingBy(latest, operationId) && latest.hostId === host.id && latest.upgrade?.target === host.id
				? placementOn(sandboxId, host, size, latest, latest.owner, latest.admission)
				: undefined;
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

	/** Whether a placement is still the isolate upgrade `operationId` is under way on. */
	const upgradingBy = (placement: PlacementRecord | undefined, operationId: string): placement is PlacementRecord =>
		placement?.tier === "isolate" && placement.upgrade?.operationId === operationId;

	/**
	 * Clears upgrade `operationId` off its isolate's placement (`settling` by `token`, where given), as the placement is
	 * now: its host's reports since are kept, and a placement another gateway settled, or a later upgrade's, is left as
	 * it is. It never begins again (`upgradesOver`), unless it `goesOn` to another host. Whether it did.
	 */
	const clearUpgrade = async (
		sandboxId: string,
		operationId: string,
		{ token, goesOn = false }: { readonly token?: string; readonly goesOn?: boolean } = {},
	): Promise<boolean> =>
		(await store.updatePlacement(sandboxId, (latest) => {
			if (!upgradingBy(latest, operationId)) return undefined;
			if (token !== undefined && latest.upgrade?.settling?.by !== token) return undefined;
			const { upgrade: _done, ...placed } = latest;
			return { ...(goesOn ? placed : withOver(placed, operationId)), updatedAt: clock.now() };
		})) !== undefined;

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
		const claimed = await store.updatePlacement(sandboxId, (latest) => {
			if (!upgradingBy(latest, operationId) || latest.upgrade === undefined) return undefined;
			const held = latest.upgrade.settling;
			if (held !== undefined && held.until > clock.now()) return undefined;
			return {
				...latest,
				upgrade: {
					...latest.upgrade,
					settling: { by: token, until: clock.now() + settleLeaseMs },
					rollingBack: true,
				},
			};
		});
		if (claimed === undefined) {
			return upgradingBy(await store.getPlacement(sandboxId), operationId) ? "busy" : "superseded";
		}
		const stillOurs = async () => {
			const read = await store.getPlacement(sandboxId);
			return upgradingBy(read, operationId) && read.upgrade?.settling?.by === token;
		};
		/** Lets the claim go, so the next attempt needn't wait for it to lapse. */
		const letGo = () =>
			store
				.updatePlacement(sandboxId, (latest) => {
					if (!upgradingBy(latest, operationId) || latest.upgrade?.settling?.by !== token) return undefined;
					const { settling: _gone, ...upgrade } = latest.upgrade;
					return { ...latest, upgrade };
				})
				.catch(() => undefined);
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
			const over = await store.updatePlacement(sandboxId, (latest) =>
				latest.tier === "isolate" && latest.upgrade?.operationId !== operationId
					? withOver(latest, operationId)
					: undefined,
			);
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
		// Only on the isolate it was read as, with no other upgrade on it: never over a newer placement, never on one a
		// lost host's fence holds (`sandboxes.fence`), whose loss the upgrade would otherwise hold up, and never once it has
		// been settled. One sent again goes on with what it kept, which its microVM may have been made by.
		const written = await store
			.updatePlacement(sandboxId, (latest) => {
				if (latest.tier !== "isolate" || latest.hostId !== source.hostId) return undefined;
				if (latest.fenced !== undefined || latest.upgradesOver?.includes(operationId) === true) return undefined;
				const kept = latest.upgrade;
				const same = kept?.operationId === operationId && kept.target === host.id && kept.phase === phase;
				if (kept !== undefined && (!same || kept.rollingBack === true || kept.settling !== undefined)) return undefined;
				return { ...latest, upgrade: kept === undefined ? begun : { ...kept, size }, updatedAt: clock.now() };
			})
			.catch(unsure);
		if (written?.upgrade !== undefined) return written.upgrade;
		if (source.upgrade === undefined) throw new KantelError("conflict", "Another upgrade of the sandbox is under way");
		throw upgradeOutcomeUnknown("The upgrade was begun before, and is settled instead");
	};

	/**
	 * Has the isolate's own host make the microVM. Undefined where that host refused, leaving the isolate as it was, and
	 * another may make it instead (`mayMoveInstead`).
	 */
	const upgradeInPlace = async (upgrading: Upgrading, here: Placement): Promise<UpgradedSandbox | undefined> => {
		const { sandboxId, input, snapshot } = upgrading;
		const { operationId } = input;
		const own = here.host;
		const intent = await intend(upgrading, here, "host");
		reserve(own.id, here.size.memoryMiB, here.size.diskGiB);
		let made: HostSandbox;
		try {
			made = await onHost<HostSandbox>(
				own.id,
				HostMethods.upgrade,
				{ ...createParams(upgrading, here, nameOf(intent, upgrading.source)), operationId },
				{ timeoutMs: upgradeTimeoutMs },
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
		await onHost(
			source.hostId,
			HostMethods.upgradeFreeze,
			{ sandboxId, operationId: input.operationId },
			{ timeoutMs: FREEZE_TIMEOUT_MS },
		);
		// Listed before the microVM is made: too much to move is refused without one.
		const listing = await listWorkspace(sandboxId, source.hostId);
		// From a snapshot, as long as its disk takes to copy, as a create from it.
		const sandbox = await onHost<HostSandbox>(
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
		const linked = await onHost<HostExecResult>(target.id, HostMethods.exec, {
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
		const { operationId } = input;
		const admission = nameOf(intent, source);
		const becomes = (latest: PlacementRecord): PlacementRecord | undefined => {
			if (!upgradingBy(latest, operationId) || !samePlacement(latest, source)) return undefined;
			const { upgrade } = latest;
			if (upgrade?.target !== target.id || upgrade.admission !== intent.admission) return undefined;
			if (upgrade.rollingBack === true || upgrade.settling !== undefined) return undefined;
			return {
				...placementOn(sandboxId, target, size, latest, input.owner, admission),
				cleanup: { hostId: source.hostId, operationId },
			};
		};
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
