/**
 * What a host is: its machine, what its sandboxes run on, and its images.
 */
import type { HostMeshFacts } from "./mesh.ts";

export type SandboxTier = "microvm" | "isolate";

export interface HostSize {
	readonly name: string;
	readonly vcpus: number;
	readonly memoryMiB: number;
	readonly diskGiB: number;
}

/**
 * The disk a host gives a microVM off its named sizes (a custom shape), whatever its vCPUs and memory: at least
 * `minGiB`, at most `maxGiB`. Whether it has that much free now is admission's to say.
 */
export interface HostDiskLimits {
	readonly minGiB: number;
	readonly maxGiB: number;
}

/** What a host is: it changes only with its hardware or software. */
export interface HostFacts {
	readonly version: string;
	readonly protocol: number;
	readonly os: string;
	readonly arch: string;
	readonly kernel: string;
	readonly hostname: string;
	readonly cpus: number;
	/** What the host offers sandboxes, not the whole machine. */
	readonly memoryMiB: number;
	readonly diskGiB: number;
	readonly kvm: boolean;
	/** Whether sandboxes get /dev/kvm. */
	readonly nested: boolean;
	readonly tiers: readonly SandboxTier[];
	readonly sizes: readonly HostSize[];
	/** The disk a custom shape may have, with the microVM tier. Absent from a host from before it said (1 to 4096 GiB). */
	readonly disk?: HostDiskLimits;
	readonly labels?: { readonly [key: string]: string };
	/** `open` (NAT), `proxy` (only through the host's egress proxy) or `none`. */
	readonly egress: string;
	/**
	 * What the host can do beyond protocol 1 as first released (`HOST_FEATURES`). An addition a host must enforce, not
	 * merely accept, is gated on one: a host that predates it would ignore the field and report success.
	 */
	readonly features?: readonly string[];
	/**
	 * The microVM tier's Firecracker (`v1.17.0`) and guest kernel (its version and a SHA-256 prefix of the file,
	 * `6.1.102+0123456789ab`): a template snapshot restores only onto the same two. Absent on a host without the tier, or
	 * one from before templates.
	 */
	readonly firecracker?: string;
	readonly guestKernel?: string;
	/** What the host boots new sandboxes on, and its image settings; present with `image-patching`. */
	readonly images?: HostImages;
	/**
	 * What its isolate runtime (kantel-isolate) says it can do, as the host last read it. Absent on a host without the
	 * isolate tier, one that hasn't started its runtime yet, or one from before kantel-isolate.
	 */
	readonly isolate?: HostIsolateRuntime;
	/**
	 * Its CPU as a microVM sees it: a snapshot's memory restores only onto a host whose CPU fingerprint is the same
	 * (`sameCpu`), since Kantel sets no Firecracker CPU template. Absent on a host without the microVM tier, or from before
	 * it said.
	 */
	readonly cpu?: HostCpuFingerprint;
	/**
	 * The microVM runtime fingerprints it restores snapshots with, one for each host image it has: a snapshot's memory
	 * restores only onto a host with its `runtime` among them and the same CPU. Absent on a host without the microVM
	 * tier, or from before it said.
	 */
	readonly runtimes?: readonly HostRuntime[];
	/** Its side of its pool's WireGuard mesh (`HOST_FEATURES.mesh`). Absent from a host without the feature. */
	readonly mesh?: HostMeshFacts;
	/**
	 * Whether each VM it starts has its Firecracker run as a user of its own, seeing only that VM's files, or as the host
	 * agent's own. Absent from a host that runs no VMs, or from before it said.
	 */
	readonly vmsConfined?: boolean;
}

/**
 * What a CPU is to a guest (`CPUFingerprint` in proto.go): its vendor (`AuthenticAMD`), family and model as
 * /proc/cpuinfo has them, and `featuresHash`, a hash of the CPUID feature bits KVM offers a guest (`sha256:` and 16 hex
 * digits). Two match when all four are equal.
 */
export interface HostCpuFingerprint {
	readonly vendor: string;
	readonly family: number;
	readonly model: number;
	readonly featuresHash: string;
}

/**
 * The runtime fingerprint of a microVM booted on one host image (`HostRuntime` in proto.go): its Firecracker, guest
 * kernel, image, sticky drives and balloon, such as
 * `firecracker=v1.17.0;kernel=6.1.102+0123456789ab;image=host-images-20261103;sticky=4`. `image` is the host image
 * version, `sha256:…` for a host image that isn't versioned, or empty for templates' own root filesystems.
 */
export interface HostRuntime {
	readonly image: string;
	readonly runtime: string;
}

/**
 * The isolate runtime's report of itself (`IsolateRuntime` in proto.go): whether its shell runs `node` and `python`, and
 * whether an isolate's `memoryMiB` is a hard limit rather than recorded only.
 */
export interface HostIsolateRuntime {
	/** Such as `deno_core`. */
	readonly runtime?: string;
	readonly version?: string;
	readonly javascript: boolean;
	readonly python: boolean;
	readonly memoryEnforced: boolean;
}

/** A host's images: the version new sandboxes start on, and how it takes new ones. */
export interface HostImages {
	/** The host images version new sandboxes boot on; empty when the images aren't versioned yet. */
	readonly version: string;
	/** The Firecracker version the host runs, such as `v1.17.0`. */
	readonly firecracker: string;
	/** Whether the host follows the welcome's `images`. */
	readonly autoUpdate: boolean;
	/** Its signature policy: `require`, `warn` or `off`. */
	readonly signatures: string;
	/** Asked about a sandbox (`host.images` with `sandboxId`): its state on the host, such as `running`. */
	readonly state?: string;
}

/** The host images Kantel wants hosts on (a welcome's `images`). */
export interface HostImageChannel {
	/** Such as `stable`. */
	readonly channel: string;
	/** The release, such as `host-images-20261103`. */
	readonly version: string;
	/** The release's download base: it holds `manifest.json` and `manifest.json.sigstore.json` (a cosign bundle). */
	readonly url: string;
}
