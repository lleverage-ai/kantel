/**
 * What else a running machine answers: its processes, SSH, and what it uses now.
 */

/** One of a running sandbox's processes, as its machine measured it over a short sample. */
export interface BackendProcess {
	readonly pid: number;
	/** Its command line, its arguments joined by spaces, or `[name]` where it has none (a kernel thread). */
	readonly command: string;
	/** Its CPU, as a share of one vCPU in percent: 150 is one and a half. */
	readonly cpuPercent: number;
	/** Its resident memory, in bytes. */
	readonly memoryBytes: number;
}

/** A running sandbox's busiest processes, by CPU, most first, and how many it has. */
export interface BackendProcessList {
	readonly processes: readonly BackendProcess[];
	readonly total: number;
}

export interface SshGrant {
	readonly host: string;
	readonly port: number;
	readonly user: string;
	readonly privateKey?: string;
	readonly hostKeyFingerprint?: string;
	/** The command that connects, when it isn't `ssh -p {port} {user}@{host}` (a ProxyCommand through a tunnel). */
	readonly command?: string;
	/** A WebSocket URL carrying the sandbox's sshd as binary frames, when SSH goes through a tunnel, not a gateway. */
	readonly proxyUrl?: string;
}

/** A CPU and memory reading of one running sandbox. */
export interface UsageSample {
	/** CPU utilisation, 0 to 1. */
	readonly cpu: number;
	readonly memoryBytes: number;
}
