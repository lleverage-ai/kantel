/**
 * What a microVM's guest agent says: what it can do, what its image has, and its processes.
 */

/**
 * What a microVM's guest agent can report it does (its health's `features`), for a create's `guestFeatures` to
 * require: an agent from before one reports none.
 */
export const GUEST_FEATURES = {
	/** It extracts with `realTarget` into a real directory only, refusing a link at the target or above it. */
	extractRealTarget: "extract-real-target",
} as const;

/** One thing a microVM's image has or lacks. */
export interface HostGuestFeature {
	readonly available: boolean;
	readonly detail?: string;
	readonly reason?: string;
}

/** A guest agent's report of its image (`GuestCapabilities` in proto.go), passed to the API as it is. */
export interface HostGuest {
	readonly reportedAt: number;
	readonly agent: { readonly version: string; readonly injected: boolean };
	readonly os: { readonly id: string; readonly name: string; readonly version?: string };
	readonly arch: string;
	readonly libc: "glibc" | "musl" | "none";
	readonly shell?: string;
	readonly init: "systemd" | "kantel";
	readonly desktop: HostGuestFeature;
	readonly browser: HostGuestFeature;
	/** The browser alone, on a display of its own with a stream of it; absent from an agent too old to say. */
	readonly browserSurface?: HostGuestFeature;
	readonly docker: HostGuestFeature & { readonly kvm: boolean };
}

/** `sandbox.processes`' params: at most `limit` processes (the host's default 10 without one, at most 50). */
export interface HostProcessesParams {
	readonly limit?: number;
}

/** One of a sandbox's processes, as its guest measured it over a short sample (the Go side's `Process`). */
export interface HostProcess {
	readonly pid: number;
	/** Its command line (at most 1 KiB of it), or `[name]` where it has none (a kernel thread). */
	readonly command: string;
	/** Its CPU over the sample, as a share of one vCPU in percent: 150 is one and a half. */
	readonly cpuPercent: number;
	/** Its resident memory. */
	readonly memoryBytes: number;
}

/**
 * `sandbox.processes`' answer: the busiest processes by CPU, then memory, most first; `total` how many the sandbox has,
 * and `sampleMs` how long the CPU was measured over.
 */
export interface HostProcessList {
	readonly processes: readonly HostProcess[] | null;
	readonly total: number;
	readonly sampleMs: number;
}
