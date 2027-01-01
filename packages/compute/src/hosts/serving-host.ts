/**
 * Which host may be given what is one sandbox's (its protected values, its signing key, its env and its mounts' sources),
 * and is heard of what it did (`egress-reports.ts`).
 */
import type { SandboxBackend } from "../backend.ts";
import type { StoredSandbox } from "../store.ts";

/**
 * Whether `hostId` is the host `sandbox` is on or, while it starts, the one the backend's scheduler placed it on: the
 * placement is recorded before the host is asked to boot it, so the host can fetch what the boot needs, and no other
 * host can, whoever's it is. Its stored host may then be the one it ran on before, and has no more part in it.
 *
 * A lost one is nobody's until it is placed again, though its record still names the host it was lost with. A host only
 * away keeps its own: a loss begun (`losing`) is one only once a fence holds it there, and every fence has that intent
 * written first, so only a sandbox with one is asked about.
 */
export async function isServedBy(
	{ scheduler }: Pick<SandboxBackend, "scheduler">,
	hostId: string,
	sandbox: Pick<StoredSandbox, "id" | "state" | "hostId" | "losing" | "deleteOwed">,
): Promise<boolean> {
	const { id, state, losing, deleteOwed } = sandbox;
	if (state === "deleted" || state === "lost" || deleteOwed?.previousState === "lost") return false;
	// A fenced placement isn't where it is placed.
	if (state === "starting" && scheduler !== undefined) return (await scheduler.placedOn(id)) === hostId;
	if (sandbox.hostId !== hostId) return false;
	return losing === undefined || (await scheduler?.fencedOn(id))?.hostId !== hostId;
}

/**
 * Whether `hostId` is heard of what it signed for `sandbox`: it serves it (`isServedBy`), or did last. Its record names
 * the host it runs on until it runs on another, through its stop, its loss (as `recreating` has it, while it is made
 * again elsewhere) and its delete, so what a host says late (it was cut off, or the sandbox went soon after) is still told
 * from another's. A host it ran on before that one is heard only of then (`signedBefore`). Only for what a host did, never
 * for what one is given.
 */
export const isHeardOfSigning = async (
	backend: Pick<SandboxBackend, "scheduler">,
	hostId: string,
	sandbox: Parameters<typeof isServedBy>[2] & Pick<StoredSandbox, "recreating">,
): Promise<boolean> =>
	(sandbox.hostId ?? sandbox.recreating?.hostId) === hostId || isServedBy(backend, hostId, sandbox);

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
