/**
 * What a boot leaves, from what came of it. Nothing here reads or writes: the rules are in one place for `boots.ts` to
 * carry out, and for `test/boot-outcomes.test.ts` to go through one by one.
 */
import { isBootDroppedMemory, isCreateOutcomeUnknown, isStartOutcomeUnknown, type Placement } from "./backend.ts";
import { UNENFORCED, UNSUPPORTED_SIGNING } from "./egress-enforcement.ts";
import { neverPlaced } from "./sandbox-records.ts";
import type { StoredSandbox } from "./store.ts";

/**
 * Where a boot that failed leaves its sandbox.
 *
 * One its host was sent and never answered may have been made, so it stays `starting` until the sweep settles it from
 * what the host has, never failed on a guess: a create (`settleLostCreate`), or an ordinary boot (`settleStuckStart`),
 * which the sweep finds by its lease. One with no lease (a move's start again) fails, as nothing would settle it.
 */
export function failedBootOutcome(
	error: unknown,
	{ booting }: Pick<StoredSandbox, "booting">,
): "starting" | "error" | "memory lost" {
	if (isCreateOutcomeUnknown(error)) return "starting";
	if (isStartOutcomeUnknown(error)) return booting === undefined ? "error" : "starting";
	return isBootDroppedMemory(error) ? "memory lost" : "error";
}

/** What the commands a sandbox's memory kept running say once a resume of it found that memory gone. */
const RESUMED_COLD =
	"kantel: killed: the memory it was paused with was gone, so the sandbox was started afresh from its disk, without its processes\n";

/**
 * What the commands that ran in a sandbox's memory are killed saying, where the boot now published let that memory go:
 * one from its disk that was to (`memoryDropping`), or one that was to bring it back (a pause's, or what a move kept) and
 * found it gone. None: its memory came back, or it had none, as one stopped hasn't.
 */
export function memoryLetGo(
	{
		memoryDropping,
		booting,
		pausedSnapshotId,
		moving,
	}: Pick<StoredSandbox, "memoryDropping" | "booting" | "pausedSnapshotId" | "moving">,
	{ resumedCold }: Pick<Placement, "resumedCold">,
): string | undefined {
	if (memoryDropping !== undefined) return memoryDropping;
	// A resume tried again after one that failed is from `error`, and has its pause's snapshot still.
	const kept = booting?.paused !== undefined || pausedSnapshotId !== undefined || moving?.keepMemory === true;
	return resumedCold === true && kept ? RESUMED_COLD : undefined;
}

/** What a machine was sent of its sandbox's egress and Git signing: their revision, version and state as sent. */
export interface SentConfig {
	readonly egressRevision: number | undefined;
	readonly signingVersion?: number;
	readonly signingState?: string;
}

/** Of a sandbox's egress and its Git signing, which its machine hasn't as they are now. */
export interface Lacking {
	readonly egress: boolean;
	readonly signing: boolean;
}

/**
 * What a booted machine that has `has` lacks, of what its backend `takes` while it runs. `sandbox` is as it is to be
 * published: an upgrade's is the microVM it becomes, and only a microVM signs.
 */
export function lacking(
	sandbox: Pick<StoredSandbox, "type" | "egressRevision" | "signingFloor">,
	has: SentConfig,
	takes: Lacking,
): Lacking {
	const { type, egressRevision, signingFloor } = sandbox;
	return {
		egress: takes.egress && egressRevision !== has.egressRevision,
		signing:
			takes.signing &&
			type === "microvm" &&
			signingFloor !== undefined &&
			(has.signingVersion ?? Number.NEGATIVE_INFINITY) < signingFloor,
	};
}

/**
 * What a sandbox whose machine was made on `hostId` is published as; undefined while that machine lacks what it is to
 * have. Its host revoked while it booted, by a scan that found it placed there (`strandOn`), it is `error` whenever it
 * comes to be published, and what it lacks isn't waited for. A host another attempt was placed on, or this one before
 * it moved, isn't its host and doesn't count.
 */
export function publishedState(
	{ strandedOn }: Pick<StoredSandbox, "strandedOn">,
	hostId: string,
	lacks: Lacking,
): "running" | "error" | undefined {
	if (strandedOn?.includes(hostId) === true) return "error";
	return lacks.egress || lacks.signing ? undefined : "running";
}

/** What came of a round of sending a booted machine what it lacks: `spent` where no round was left to send it in. */
export type Sending = "sent" | "failed" | "refused" | "spent";

/**
 * Why a sandbox whose machine still `lacks` that is stopped, rather than ever run without it. None: it is tried again.
 * Its egress is sent first, so one refused with its egress there was refused for its signing.
 */
export function stoppedForLacking(sending: Sending, lacks: Lacking): string | undefined {
	if (sending === "refused") return lacks.egress ? UNENFORCED : UNSUPPORTED_SIGNING;
	if (sending !== "spent") return undefined;
	return lacks.signing
		? "Its Git signing configuration couldn't be applied to it while it started"
		: "Its egress couldn't be applied to it while it started";
}

/** Whether a record is still of the attempt `began` was: a delete keeps it, and another start moves it on. */
export const sameAttempt = (
	began: Pick<StoredSandbox, "lifecycle">,
	sandbox: Pick<StoredSandbox, "lifecycle">,
): boolean => (sandbox.lifecycle ?? 0) === (began.lifecycle ?? 0);

/**
 * What becomes of the machine a boot made, where its sandbox had moved on to `lost` (undefined: its record is gone)
 * before it was published.
 *
 * Its sandbox deleted, or being deleted, whose destroy may have come before this machine existed: it is destroyed, so
 * none outlives its record. The boot given up on meanwhile as never made (`settleLostCreate`): this attempt's alone is,
 * which would refuse the machine a start makes, and which that start may be making now. So too for one made again after
 * its host was lost, given up on as lost there still: had this machine been taken on, it would be on another. Any other
 * record has the machine, or whatever moved it on does.
 */
export function unpublishedMachine(
	began: Pick<StoredSandbox, "lifecycle" | "recreating">,
	lost: Pick<StoredSandbox, "state" | "lifecycle" | "hostId" | "latestSnapshotId"> | undefined,
): "destroyed" | "attempt destroyed" | "left" {
	if (lost === undefined || lost.state === "deleted" || lost.state === "deleting") return "destroyed";
	if (sameAttempt(began, lost)) return "left";
	const unadopted =
		lost.state === "lost"
			? began.recreating !== undefined && lost.hostId === began.recreating.hostId
			: (lost.state === "error" || lost.state === "starting") && neverPlaced(lost);
	return unadopted ? "attempt destroyed" : "left";
}
