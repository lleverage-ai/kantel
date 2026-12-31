/** Which host may be given what is one sandbox's: its protected values, its signing key, its env and its mounts' sources. */
import type { SandboxBackend } from "./backend.ts";
import type { StoredSandbox } from "./store.ts";

/**
 * Whether `hostId` is the host `sandbox` is on or, while it starts, the one the backend's scheduler placed it on: the
 * placement is recorded before the host is asked to boot it, so the host can fetch what the boot needs, and no other
 * host can, whoever's it is. Its stored host may then be the one it ran on before, and has no more part in it.
 */
export async function isServedBy(
	backend: Pick<SandboxBackend, "placedOn">,
	hostId: string,
	sandbox: Pick<StoredSandbox, "id" | "state" | "hostId">,
): Promise<boolean> {
	if (sandbox.state === "deleted") return false;
	if (sandbox.state === "starting" && backend.placedOn !== undefined)
		return (await backend.placedOn(sandbox.id)) === hostId;
	return sandbox.hostId === hostId;
}
