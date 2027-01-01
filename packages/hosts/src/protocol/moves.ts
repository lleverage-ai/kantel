/**
 * Moving a microVM to another host: its disk, and its memory, exported on one and imported on the other.
 */

/** A moved sandbox's parts (`HOST_FEATURES.sandboxMove`), in its manifest's order: its disk and its two sticky drives. */
export const SANDBOX_PARTS = ["disk", "sticky0", "sticky1"] as const;

/**
 * A moved sandbox's memory's parts (`HOST_FEATURES.sandboxMoveMemory`), in its manifest's order: its memory file, then
 * its eight bundle drives' files (an empty file for a drive with nothing on it).
 */
export const SANDBOX_MEMORY_PARTS = ["mem", ...Array.from({ length: 8 }, (_, i) => `bundle${i}`)] as const;

/** The disk store object kind of a moved sandbox's memory (`HOST_FEATURES.sandboxMoveMemory`). */
export const SANDBOX_MEMORY_KIND = "sandbox-memory";

/** Kantel to host, `sandbox.memory` (`HOST_FEATURES.sandboxMoveMemory`): answered with `HostSandboxMemory`. */
export interface HostSandboxMemoryParams {
	readonly sandboxId: string;
}

/**
 * What a move of a sandbox with its memory would carry (`sandbox.memory`): whether it has memory to move (it runs, or
 * was stopped keeping it); the portable runtime that memory is of (only a host with that runtime among its own and the
 * same CPU restores it; absent when it can't be told); the bytes a move would copy (a running machine's resident
 * memory, else its memory file's allocated bytes; zero blocks cost nothing to fetch); and why its memory can't move even
 * so (`refused`, absent when it can).
 */
export interface HostSandboxMemory {
	readonly memory: boolean;
	readonly runtime?: string;
	readonly bytes: number;
	readonly refused?: string;
}
/**
 * Kantel to host, `sandbox.export` (`HOST_FEATURES.sandboxMove`): the stopped sandbox's disk and sticky drives cloned as
 * `version` (a valid ID, Kantel's for the move) of the object `sandbox`/`sandboxId`, and mapped. Sent again, it answers
 * the version it made; `conflict` unless the sandbox is stopped, or with `live` running or stopped.
 */
export interface HostSandboxExportParams {
	readonly sandboxId: string;
	readonly version: string;
	/**
	 * A running sandbox exported too (`HOST_FEATURES.sandboxMoveRunning`): its files cloned at once as it runs, a
	 * crash-consistent copy.
	 */
	readonly live?: boolean;
	/**
	 * An earlier version of the sandbox's exports on the host (`HOST_FEATURES.sandboxMoveRunning`): each part's map is
	 * made from that version's, so only the blocks written since it are read.
	 */
	readonly base?: string;
	/**
	 * A sandbox stopped with its memory exported with it (`HOST_FEATURES.sandboxMoveMemory`): the same version of the
	 * object `sandbox-memory`/`sandboxId`. `conflict` for one stopped without memory.
	 */
	readonly memory?: boolean;
}

/**
 * What `sandbox.export` made: the version's map digest (its manifest's) and the bytes its files take on the host; with
 * `memory`, its memory's map digest and the bytes those files take.
 */
export interface HostSandboxExportResult {
	readonly mapDigest: string;
	readonly allocatedBytes: number;
	readonly memoryMapDigest?: string;
	readonly memoryAllocatedBytes?: number;
}

/** `sandbox.export.delete`: that version of the sandbox's exports, or every one without `version`, deleted. `{}`. */
export interface HostSandboxExportDeleteParams {
	readonly sandboxId: string;
	readonly version?: string;
}

/**
 * Kantel to host, `sandbox.import` (`HOST_FEATURES.sandboxMove`): version `version` of the object `sandbox`/`sandboxId`
 * fetched from the hosts that hold it (what `disk.locate` would answer the host), its root image put in place first,
 * and made a stopped sandbox there with the same ID. Answered with its `HostSandbox` once it is there; a call that ends
 * first leaves the fetch going on, and the same call again waits for it. `conflict` when a sandbox of that ID is there,
 * but the one this version made; a `sandbox.delete` of the ID ends it.
 */
export interface HostSandboxImportParams {
	readonly sandboxId: string;
	readonly version: string;
	readonly mapDigest: string;
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant: string;
	/**
	 * Fetched and kept staged rather than made the sandbox (`HOST_FEATURES.sandboxMoveRunning`): a running sandbox's
	 * first copy, for a later version to start from (`base`). Answered `{}` once it is there.
	 */
	readonly stage?: boolean;
	/**
	 * A version of the sandbox staged on the host (`stage`) that each part's fetch starts from
	 * (`HOST_FEATURES.sandboxMoveRunning`): only the blocks that differ are fetched. It goes once this version is made
	 * the sandbox.
	 */
	readonly base?: string;
	/**
	 * Where the same version of the object `sandbox-memory`/`sandboxId` is (`HOST_FEATURES.sandboxMoveMemory`: what
	 * `disk.locate` would answer the host for it): fetched first, the sandbox is made stopped with its memory, and its
	 * start restores it.
	 */
	readonly memory?: {
		readonly mapDigest: string;
		readonly holders: readonly { readonly hostId: string; readonly address: string }[];
		readonly grant: string;
	};
}
