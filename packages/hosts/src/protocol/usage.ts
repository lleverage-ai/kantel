/**
 * What a host's sandboxes, and the host itself, use, a tick at a time.
 */
import type { SandboxTier } from "./hosts.ts";

/**
 * One tick of a host's usage: `{ "type": "usage", "usage": HostUsageReport }`, sent every `intervalMs` (5000) once
 * welcomed. A control plane that predates it ignores the message.
 *
 * `cpu` is utilisation over the interval that ended at `at`, 0 to 1 (as the API's `recentCpu`): a sandbox's of its own
 * vCPUs (a microVM's vCPU time over vcpus × interval; an isolate's process CPU time over the interval, of one CPU), the
 * host's of all its CPUs. Above 1 is taken as 1.
 */
export interface HostUsageReport {
	/**
	 * From a host with `usage-acks`: the tick's place in its `run`, from 1 up by one per tick taken (a tick the host's
	 * bounded backlog dropped leaves a gap). Kantel acknowledges a tick by it (`usage.ack`), and takes a tick at most once
	 * by it: a tick sent again after a reconnect whose `seq` it has taken already is acknowledged and not taken again.
	 */
	readonly seq?: number;
	/**
	 * With `seq`: which run of the host's sampler it counts in, chosen when kantel-host starts, so a restarted host's
	 * `seq` starting again at 1 isn't taken for ticks Kantel has already had.
	 */
	readonly run?: string;
	/** When the readings were taken, epoch milliseconds. */
	readonly at: number;
	/** The tick, 1000 to 300000; 5000 by default. */
	readonly intervalMs: number;
	readonly host: HostUsageTotals;
	/** Every sandbox running at the tick. Go's nil slice (`null`) is none. */
	readonly sandboxes: readonly HostSandboxUsage[] | null;
}

export interface HostUsageTotals {
	readonly cpu: number;
	readonly memUsedBytes: number;
	readonly memTotalBytes: number;
	/** The filesystem sandboxes' disks and snapshots are on. */
	readonly diskUsedBytes: number;
	readonly diskTotalBytes: number;
}

export interface HostSandboxUsage {
	readonly id: string;
	readonly kind: SandboxTier;
	readonly cpu: number;
	/**
	 * As kantel-host measures it, with nothing run in the sandbox (`SandboxUsage` in apps/host/internal/proto/proto.go): a
	 * microVM's guest's own count of its used memory, MemTotal - MemAvailable as its balloon driver reports them to
	 * Firecracker (`memSource` `guest`: page cache not counted, and it falls when the guest frees memory); else, for a VM
	 * without those figures, its Firecracker process's resident memory (`rss`: the guest memory it has touched, page cache
	 * included, and the VMM's own; it never falls). An isolate's even share of its account's runtime's resident memory.
	 */
	readonly memUsedBytes: number;
	/** A microVM's size's memory; an isolate's even share of its account's runtime's memory limit. */
	readonly memLimitBytes: number;
	/**
	 * Where `memUsedBytes` came from. A host that predates it sends none, and its figures are all `rss`.
	 */
	readonly memSource?: HostMemorySource;
	/**
	 * A microVM's own disk as its guest counts it (df's used and size), from its agent: both or neither. Neither for an
	 * isolate, or from a host or guest agent that predates them.
	 */
	readonly diskUsedBytes?: number;
	readonly diskTotalBytes?: number;
	/**
	 * The share of the interval, 0 to 1, in which at least one of a microVM's guest tasks waited on IO (its kernel's IO
	 * pressure, "some"). None from a guest without pressure figures (booted without psi=1) or for its first reading.
	 */
	readonly ioPressure?: number;
	/**
	 * How many processes a microVM's guest kernel has killed for memory since it booted (its `/proc/vmstat` `oom_kill`):
	 * a count that grows until the VM boots again. None from a guest agent that predates it or didn't answer in time.
	 */
	readonly oomKills?: number;
	/**
	 * A microVM's guest memory pressure, its kernel's ten-second averages as shares, 0 to 1: of the last ten seconds, how
	 * much at least one task (`some`), or every task that wanted to run (`full`), was stalled on memory. None from a
	 * guest without pressure figures, or one whose agent predates them or didn't answer in time.
	 */
	readonly memPressureSome?: number;
	readonly memPressureFull?: number;
}

/** `HostSandboxUsage.memSource`. */
export type HostMemorySource = "guest" | "rss";
