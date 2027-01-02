/**
 * Which host may be given what is one sandbox's (its protected values, its signing key, its env and its mounts' sources),
 * and is heard of what it did (`egress-reports.ts`).
 */
import type { SandboxBackend } from "../backend.ts";
import type { StoredSandbox } from "../store.ts";

type Served = Pick<StoredSandbox, "id" | "state" | "hostId" | "losing" | "deleteOwed">;

/** A deleted one, or a lost one until it is placed again, though its record still names the host it was lost with. */
const isNobodys = ({ state, deleteOwed }: Served): boolean =>
	state === "deleted" || state === "lost" || deleteOwed?.previousState === "lost";

/**
 * Whether `hostId` may be given what is `sandbox`'s: it is the host `sandbox` is on or, while it starts, the one the
 * backend's scheduler placed it on, and the scheduler has it placed there now. The placement is recorded before the host
 * is asked to boot it, so the host can fetch what the boot needs, and no other host can, whoever's it is. Its stored host
 * may then be the one it ran on before, and has no more part in it.
 *
 * Its placement is asked about in every state, not only as it starts: a host that connects without it has it placed there
 * no more from that hello on, whatever its record says yet, until the host says it has it again. So has one that was
 * lost, once a fence holds it there. A host only away keeps its own.
 */
export async function isServedBy(
	{ scheduler }: Pick<SandboxBackend, "scheduler">,
	hostId: string,
	sandbox: Served,
): Promise<boolean> {
	if (isNobodys(sandbox)) return false;
	if (scheduler === undefined) return sandbox.hostId === hostId;
	if (sandbox.state !== "starting" && sandbox.hostId !== hostId) return false;
	return (await scheduler.placedOn(sandbox.id)) === hostId;
}

/**
 * Whether `hostId` is heard of what `sandbox` did there: as `isServedBy`, but for one its host no longer has, of which it
 * may have more to say. Where it is placed is asked only of one that is starting or being lost, as hosts report often: a
 * loss begun (`losing`) is one only once a fence holds it there, and every fence has that intent written first.
 */
export async function isHeardOf(
	{ scheduler }: Pick<SandboxBackend, "scheduler">,
	hostId: string,
	sandbox: Served,
): Promise<boolean> {
	if (isNobodys(sandbox)) return false;
	const { id, state, losing } = sandbox;
	// A fenced placement isn't where it is placed.
	if (state === "starting" && scheduler !== undefined) return (await scheduler.placedOn(id)) === hostId;
	if (sandbox.hostId !== hostId) return false;
	return losing === undefined || (await scheduler?.fencedOn(id))?.hostId !== hostId;
}

/**
 * Whether `hostId` is heard of what it signed for `sandbox`: it serves it (`isHeardOf`), or did last. Its record names
 * the host it runs on until it runs on another, through its stop, its loss (as `recreating` has it, while it is made
 * again elsewhere) and its delete, so what a host says late (it was cut off, or the sandbox went soon after) is still told
 * from another's. A host it ran on before that one is heard only of then (`signedBefore`). Only for what a host did, never
 * for what one is given.
 */
export const isHeardOfSigning = async (
	backend: Pick<SandboxBackend, "scheduler">,
	hostId: string,
	sandbox: Served & Pick<StoredSandbox, "recreating">,
): Promise<boolean> => (sandbox.hostId ?? sandbox.recreating?.hostId) === hostId || isHeardOf(backend, hostId, sandbox);

/** How far ahead of this gateway's clock a host's may be for when it says it signed to be taken. */
export const SIGNED_AHEAD_MS = 60_000;

/** The hosts a sandbox ran on before its own that its record keeps: enough for what one says late, a loss or a move on. */
const SERVED_BEFORE = 4;

/** What changes on a sandbox that runs on `hostId` no more: it is kept among those it ran on (`servedBefore`). */
export const ranOnBefore = (
	{ servedBefore = [] }: Pick<StoredSandbox, "servedBefore">,
	hostId: string | undefined,
	until?: number,
): Pick<StoredSandbox, "servedBefore"> =>
	hostId === undefined
		? {}
		: {
				servedBefore: [
					{ hostId, ...(until === undefined ? {} : { until }) },
					...servedBefore.filter((before) => before.hostId !== hostId),
				].slice(0, SERVED_BEFORE),
			};

/**
 * Whether `hostId` ran `sandbox` before the host it is on, and signed for it then, by when it says it did (`at`): a host
 * cut off as the sandbox moved or was lost says so only once it is back.
 */
export const signedBefore = (
	hostId: string,
	{ servedBefore = [] }: Pick<StoredSandbox, "servedBefore">,
	at: number,
): boolean =>
	servedBefore.some(
		(before) => before.hostId === hostId && (before.until === undefined || at <= before.until + SIGNED_AHEAD_MS),
	);
