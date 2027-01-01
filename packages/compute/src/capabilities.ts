/** What a backend may do (`SandboxBackend`'s optional objects), for a caller that needs it: each has its one refusal here. */
import { KantelError } from "@kantel/contracts";
import type { BackendDiskSync, BackendMoves, SandboxBackend } from "./backend.ts";

/** `capability`, or `not_supported` with `refusal` where there is none. */
export function offered<T>(capability: T | undefined, refusal: string): T {
	if (capability === undefined) throw new KantelError("not_supported", refusal);
	return capability;
}

export const movesOf = ({ moves }: Pick<SandboxBackend, "moves">): BackendMoves =>
	offered(moves, "This deployment's hosts don't move sandboxes between them");

export const diskSyncOf = ({ diskSync }: Pick<SandboxBackend, "diskSync">): BackendDiskSync =>
	offered(diskSync, "This deployment's hosts don't fetch disks from each other");
