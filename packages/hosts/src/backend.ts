/**
 * The compute API's `SandboxBackend` over the hosts that joined: each call is placed by the scheduler or relayed to the
 * sandbox's host over its WebSocket. The compute API keeps every record; this keeps only placements (the registry's).
 *
 * A snapshot's `ref` is `{hostId}/{snapshotId}`, or a saved snapshot's ID alone (`snapshot-refs.ts`). A sandbox made
 * from one goes on a host holding it with room (`SandboxSpec.snapshotCopies`), else on another eligible host that
 * fetches it first; a sandbox forked or upgraded from one goes on the host its ref names. A template snapshot's `ref`
 * is `{hostId}/{snapshotId}`, and a sandbox made from it goes on its host, or any other with a copy of it
 * (`SandboxTemplateBoot.snapshotHosts`), or boots the template fresh elsewhere when those are full. Desktops, browsers
 * and SSH are reached through tunnel URLs with tickets (`tunnel.ts`): the desktop's Selkies stream at a page on the
 * gateway (`desktop.ts`), view-only enforced there when the ticket says so, Chromium's DevTools WebSocket passed
 * through for `connectOverCDP`, and sshd as raw TCP for an `ssh -o ProxyCommand=…`. Exposed ports are offered when the
 * gateway has a wildcard name for them (`ports.ts`), token-gated unless exposed `public`.
 *
 * Mounts go to a host with every create, start, resume, fork and recover, but only those its features say it can do
 * (`mountHandoff`); the others are answered `failed`. Large files stream over `sandbox.files.open` on a host that
 * reports `file-streams` (`BackendFileStreams`).
 *
 * This module puts the backend together from its parts, each a subject's calls: `backend-hosts.ts` (the hosts),
 * `backend-creates.ts`, `backend-boots.ts` and `backend-moves.ts` (a sandbox's machine), `backend-settings.ts` (what it
 * runs with), `backend-commands.ts`, `backend-files.ts` and `backend-access.ts` (its use), `backend-snapshots.ts`,
 * `backend-templates.ts` and `backend-disks.ts`. They ask hosts through `backend-calls.ts` and answer placements through
 * `backend-placements.ts`.
 */
import type { SandboxBackend } from "@kantel/compute";
import { createBackendAccess } from "./backend-access.ts";
import { createBackendBoots } from "./backend-boots.ts";
import { createBackendCalls } from "./backend-calls.ts";
import { createBackendCommands } from "./backend-commands.ts";
import { createBackendCreates } from "./backend-creates.ts";
import { createBackendDisks } from "./backend-disks.ts";
import { createBackendFiles, type FileTransferLimits } from "./backend-files.ts";
import { createBackendHosts } from "./backend-hosts.ts";
import { createBackendMoves } from "./backend-moves.ts";
import { createBackendPlacements } from "./backend-placements.ts";
import { createBackendSettings } from "./backend-settings.ts";
import { createSnapshotFetches } from "./backend-snapshot-fetches.ts";
import { createBackendSnapshots } from "./backend-snapshots.ts";
import { createBackendTemplates } from "./backend-templates.ts";
import type { PortRouter } from "./ports.ts";
import type { HostsService } from "./service.ts";
import type { TunnelTickets } from "./tunnel.ts";

export { BROWSER_DISPLAY_RECORD, BROWSER_PORT, BROWSER_SURFACE_MARK, SSH_PORT } from "./backend-access.ts";
export { START_ENDED, STOP_RECONNECT_WAIT_MS } from "./backend-boots.ts";
export { hostOfPlacement } from "./backend-calls.ts";
export {
	EXEC_WAIT_MS,
	FOREGROUND_RECONNECT_GRACE_MS,
	OLD_HOST_DETACHED,
	OLD_HOST_KILL,
	OLD_HOST_RECONNECT,
	SUSPENDED_COMMAND,
	SUSPENDED_COMMAND_LOST,
} from "./backend-commands.ts";
export { CREATE_LOST } from "./backend-creates.ts";
export type { FileHeld, FileTransferLimits } from "./backend-files.ts";
export { capabilitiesOf } from "./backend-placements.ts";
export { hostEgress, hostMount } from "./backend-settings.ts";
export { SNAPSHOT_FETCH_TIMEOUT_MS } from "./backend-snapshot-fetches.ts";
export { BROWSER_STREAM_PORT, DESKTOP_PORT } from "./desktop.ts";
export { fileStreamEnd } from "./file-reads.ts";

export interface HostBackendOptions {
	readonly hosts: HostsService;
	/** Where clients reach the gateway, for tunnel URLs: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/** Issues tunnel tickets, kept where every gateway replica's upgrade handler checks them (`createTunnelTickets`). */
	readonly tickets: TunnelTickets;
	/**
	 * Signs the Kantel-Sandbox and Kantel-Account headers hosts add for an account whose proxy settings ask for
	 * attribution, so its upstream can trust them. Absent, they go unsigned.
	 */
	readonly attributionKey?: string;
	/** Serves exposed ports on the gateway's wildcard name; without it, microVMs expose none. */
	readonly ports?: PortRouter;
	readonly now?: () => number;
	/** Where it warns of what it works around (a host too old for a call); default `console.warn`. */
	readonly log?: (message: string) => void;
	/** How long a create waits for its snapshot to be fetched, in all (default `SNAPSHOT_FETCH_TIMEOUT_MS`). */
	readonly snapshotFetchTimeoutMs?: number;
	/** How long one host's fetch may stand still before another is asked too (default `SNAPSHOT_FETCH_STALL_MS`). */
	readonly snapshotFetchStallMs?: number;
	/** What bounds the files streamed through this deployment. */
	readonly files?: FileTransferLimits;
}

/** What hosts do: everything a backend may but `usageReports`, as they send their own ticks. */
export type HostBackend = Required<Omit<SandboxBackend, "usageReports">>;

export function createHostBackend(options: HostBackendOptions): HostBackend {
	const { hosts, publicUrl, tickets, attributionKey, snapshotFetchTimeoutMs, snapshotFetchStallMs } = options;
	const now = options.now ?? Date.now;
	const warn = options.log ?? ((message: string) => console.warn(message));
	const ports = options.ports === undefined ? {} : { ports: options.ports };

	const calls = createBackendCalls({ hosts });
	const settings = createBackendSettings({ ...(attributionKey === undefined ? {} : { attributionKey }), calls });
	const placements = createBackendPlacements({ hosts, ...ports });

	const fetches = createSnapshotFetches({
		hosts,
		now,
		warn,
		...(snapshotFetchTimeoutMs === undefined ? {} : { timeoutMs: snapshotFetchTimeoutMs }),
		...(snapshotFetchStallMs === undefined ? {} : { stallMs: snapshotFetchStallMs }),
	});
	const { settleCreate, ...creates } = createBackendCreates({
		hosts,
		now,
		fetches,
		calls,
		settings,
		placements,
		...ports,
	});
	const { settleStart, ...boots } = createBackendBoots({ hosts, now, ...ports, calls, settings, placements });

	const { scheduler, diskSync, ...known } = createBackendHosts({ hosts });
	const { placedOn, ...moves } = createBackendMoves({ hosts, ...ports, calls, settings, placements });
	const { fetchDisk, ...disks } = createBackendDisks({ hosts, calls, warn });

	return {
		...known,
		scheduler: { ...scheduler, placedOn },
		diskSync: { ...diskSync, fetch: fetchDisk },
		...creates,
		...boots,
		settling: { create: settleCreate, start: settleStart },
		...moves,
		...settings.methods,
		...createBackendCommands({ calls }),
		...createBackendFiles({ hosts, now, calls, ...(options.files === undefined ? {} : { limits: options.files }) }),
		...createBackendAccess({ hosts, now, publicUrl, tickets, ...ports, calls }),
		...createBackendSnapshots({ hosts, calls, warn }),
		...createBackendTemplates({ hosts, settings }),
		...disks,
	};
}
