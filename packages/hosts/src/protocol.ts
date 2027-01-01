/**
 * The protocol between Kantel and `kantel-host`, the agent on a machine that runs sandboxes. The Go side is
 * apps/host/internal/proto/proto.go. Both are tested against testdata/samples.json there: a change starts with its sample.
 *
 * A host registers once (`POST /v1/hosts/register` with a one-time join token, `kth_…`) and gets a host credential
 * (`khc_…`), stored hashed. It then keeps one WebSocket open to `GET /v1/hosts/connect` with
 * `Authorization: Bearer khc_…`, dialling out, so a host needs no inbound port.
 *
 * Text frames are JSON `HostMessage`s. Binary frames carry port streams: 4 bytes of stream ID (big-endian), then the
 * payload; an empty payload closes that direction.
 *
 * Calls go both ways. Kantel calls the host (`HostMethods`); the host calls Kantel for what its sandboxes need
 * (`secrets.fetch`, `env.fetch`, `signing.fetch`, `bucket.fetch`, `disk.locate`), with IDs starting `h` so they never
 * clash with Kantel's, and Kantel answers for that host alone. Every addition since version 1 is optional, so the
 * version stays 1.
 */

/** Bumped on any incompatible change; Kantel refuses a host whose version it doesn't speak. */
export const HOST_PROTOCOL_VERSION = 1;

/** The host's credential was revoked or is unknown: the host stops, and doesn't reconnect. */
export const HOST_CLOSE_REVOKED = 4003;
/** A newer connection for the same host took over. */
export const HOST_CLOSE_REPLACED = 4008;
/** The host spoke out of turn, or a version Kantel doesn't speak. */
export const HOST_CLOSE_PROTOCOL = 4002;
/**
 * Nothing came from the host for longer than the heartbeat deadline (`HostHubOptions.heartbeatDeadlineMs`): the link is
 * taken as lost. The host reconnects, as after any close but a revocation.
 */
export const HOST_CLOSE_SILENT = 4009;

export const HOST_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

export type HostErrorCode =
	| "not_found"
	| "invalid"
	| "conflict"
	| "capacity"
	| "unavailable"
	| "internal"
	| "unsupported"
	| "timeout"
	/**
	 * A command with an ID whose call broke as its sandbox was stopped keeping its memory (a pause, or a move to another
	 * host that keeps it): the command carries on in that memory, and is followed by its ID (`sandbox.exec.get`)
	 * wherever the sandbox runs next. A host from before answers such a call with the error its guest connection broke
	 * with.
	 */
	| "suspended"
	/**
	 * An operation asked again (`HostMessage.operationId`) that this run of the host can't speak for: an earlier run was
	 * sent it, or its answer is no longer kept. Whether it was carried out isn't known.
	 */
	| "unknown_operation";

export interface HostError {
	readonly code: HostErrorCode | string;
	readonly message: string;
	/**
	 * Kantel's own mark, never the host's: the call was sent and no answer came (its link dropped, it timed out or was
	 * aborted, the replica holding the host lost it), so whether the host carried it out is unknown. Absent, the host
	 * answered, or the call never left.
	 */
	readonly unanswered?: boolean;
	/**
	 * A `sandbox.start` or `sandbox.resume` that failed after its host let go of the memory the sandbox was stopped with
	 * (`HOST_FEATURES.startMemoryDropped`): a rebase clears it before it relinks the root filesystem and boots, and a
	 * machine that wrote on its disks before it failed has left it behind. Absent, the memory is where it was.
	 */
	readonly memoryDropped?: boolean;
	/**
	 * A `sandbox.stop` that failed with the sandbox's machine down all the same, such as one whose snapshot couldn't be
	 * saved: `stopped`, or `paused` with its memory kept to resume. Absent, its machine may run, or its host is from before
	 * it said.
	 */
	readonly left?: "stopped" | "paused";
}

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
 * A host's WireGuard key and where its mesh peers can reach it (`MeshFacts` in proto.go): `publicKey` is its Curve25519
 * public key, base64 as WireGuard writes keys (the private key never leaves the host), `listenPort` the UDP port it
 * listens on, and `endpoints` the addresses peers try, `ip:port` (IPv6 in brackets) or `name:port`, passed to its peers
 * as it sent them.
 */
export interface HostMeshFacts {
	readonly publicKey: string;
	readonly listenPort: number;
	readonly endpoints: readonly string[];
}

/**
 * Another host of the pool as a mesh peer (`MeshPeer` in proto.go): its WireGuard public key, its mesh address and the
 * endpoints it reported.
 */
export interface HostMeshPeer {
	readonly hostId: string;
	readonly publicKey: string;
	readonly address: string;
	readonly endpoints: readonly string[];
}

/**
 * A host's place in its pool's mesh (`WelcomeMesh` in proto.go): its own mesh address (an IPv6 ULA, one /128 per host,
 * stable across reconnects), the pool's prefix (its /48) and the pool's other hosts.
 */
export interface HostWelcomeMesh {
	readonly address: string;
	readonly prefix: string;
	readonly peers: readonly HostMeshPeer[];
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

/** Features a host may report in its facts. */
export const HOST_FEATURES = {
	/**
	 * Egress `grants` and `protected` variables: the proxy enforces the grants (methods and paths too), swaps placeholders
	 * only where bound, refuses older `revision`s, and a fork takes its `env`.
	 */
	egressPolicy: "egress-policy",
	/**
	 * Image patching (experimental): the host keeps its host images by version, follows the welcome's `images`, reports
	 * each sandbox's and snapshot's `base`, and restarts a sandbox on its current images when `sandbox.start` has
	 * `rebase`.
	 */
	imagePatching: "image-patching",
	/**
	 * Bundle mounts (`HostMount` of kind `bundle` in a create, start, resume, fork or recover): the host fetches the
	 * bundle's tar (`GET /v1/hosts/bundles/{digest}`), mounts it read-only, and answers each mount's status in the
	 * sandbox it returns (`HostSandbox.mounts`). Without it, Kantel sends no mounts and marks them `failed`.
	 */
	mountsBundle: "mounts-bundle",
	/**
	 * Sticky disks (docs/design/disk-store.md, phase 1): a create's `stickyDisks` are cloned into the microVM's writable
	 * drive slots and mounted; `sticky.commit` and `sticky.delete`; the host's versions in `HostCapacity.stickyDisks`.
	 */
	stickyDisks: "sticky-disks",
	/**
	 * Bucket mounts (`HostMount` of kind `bucket`): the host fetches the bucket source with `bucket.fetch`, mounts the
	 * prefix read-only, and answers its status as for bundles.
	 */
	mountsBucket: "mounts-bucket",
	/**
	 * `sandbox.mounts.refresh` takes `sync` (`HostMountsRefresh`): it answers once the sandbox shows a listing that began
	 * after the call, or fails saying why. A host without it can't promise that, so a refresh isn't asked of it.
	 */
	mountsSync: "mounts-sync",
	/**
	 * Manifest mounts (`HostMount` of kind `manifest`): the host reads the manifest object from the bucket source, checks
	 * it against `digest`, and mounts exactly its files; and it reads bucket sources whose credentials are an
	 * `accessToken` or carry `expiresAt`. A host without it is sent neither.
	 */
	mountsManifest: "mounts-manifest",
	/** `sandbox.files.open`: a file's bytes streamed both ways on a port stream (signed file URLs, archives). */
	fileStreams: "file-streams",
	/**
	 * `sandbox.files.extract`: a tar in the sandbox extracted by the host's own code, never the sandbox's `tar` or shell
	 * (archives).
	 */
	filesExtract: "files-extract",
	/**
	 * `sandbox.files.part`, `.complete` and `.abort` (`HostFilePart`): a file written a part at a time into a staged file
	 * beside it, moved into place only once its size and SHA-256 are checked (microVMs whose image's guest agent takes
	 * them; an older image's answers `unsupported`).
	 */
	fileParts: "file-parts",
	/**
	 * `sandbox.create` takes `vcpus`, `memoryMiB` and `diskGiB` for a microVM off the host's named sizes (it boots from
	 * scratch), and an isolate's `memoryMiB` (enforced where the host's runtime says `memoryEnforced`).
	 */
	customShapes: "custom-shapes",
	/**
	 * The host sends a `usage` message every tick (`HostUsageReport`). Kantel then never reads a sandbox's usage by
	 * running a command in it, which it still does for a host without it.
	 */
	usage: "usage",
	/**
	 * Templates: `template.build` and `template.delete`, and `sandbox.create`'s `template` (a template snapshot restored,
	 * or the template's base image booted fresh with its setup run). Reported only by a host that can make a template's
	 * root filesystem from an image (Docker there, which pulls and exports it). A host without it is never sent a template: one that predates them would drop `template` and boot the
	 * default image as if it had made the sandbox from it.
	 */
	templates: "template-build",
	/**
	 * Acknowledged usage ticks: each tick carries `run` and `seq` (`HostUsageReport`), and on a connection whose welcome
	 * has `usageAcks` the host keeps every tick until a `usage.ack` covers it, sending again on its next connection what
	 * wasn't, so a tick written into a connection that then dies isn't lost. Without the welcome's `usageAcks` (an older
	 * Kantel), a tick is done with once written, as before.
	 */
	usageAcks: "usage-acks",
	/**
	 * Templates' custom images: a `HostTemplateImage` (a Dockerfile, or an image reference) built or pulled in a build
	 * microVM whose only network is the host's egress proxy, never on the host's Docker, and booted through the injected
	 * guest agent. Reported beside `templates` by a host whose settings switch its template builder on. A host without
	 * it is never sent a `HostTemplateImage`, in a build or a create.
	 */
	templateImages: "template-image-build",
	/**
	 * Commands by Kantel's ID (`HostExecParams.commandId`): `sandbox.exec.kill` stops one that is running, with its whole
	 * process group, and a `detached` one is answered at once and runs past any call (and the host's connection),
	 * with no limit but its own `timeoutMs`, its result kept for `sandbox.exec.get`. A later kantel-host also keeps a
	 * foreground one running when its connection goes, to its own limit, with its result for `sandbox.exec.get` (an
	 * earlier one ends it with the connection, and then doesn't know it), and answers a running one's get with its output
	 * so far where its sandbox keeps it (`HostExecStatus.stdout`). A later one still keeps a foreground one past a stop
	 * that keeps its sandbox's memory (a pause, or a move), in that memory, and answers its call `suspended` (the
	 * sandbox's guest keeps it by its ID, for the host it runs on next). Without it Kantel can't stop a
	 * host's command, and a detached one runs as a foreground one, to the guest's default limit (120 s; an isolate's
	 * 30 s).
	 */
	execControl: "exec-control",
	/**
	 * `sandbox.exec.output` (`HostExecOutputParams`): any part of a command's output as its sandbox keeps it, answered
	 * `HostExecOutput`. A microVM's guest agent keeps each stream of a command run with an ID on the sandbox's disk, up to
	 * `limit` bytes. A sandbox that keeps none (an isolate, a guest agent from before) is `unsupported`, and a command
	 * whose output it doesn't keep is `not_found`. Without it, a command's output is its result's alone.
	 */
	execOutput: "exec-output",
	/**
	 * `sandbox.processes` (`HostProcessesParams`): a running microVM's busiest processes, from its guest agent, answered
	 * `HostProcessList`. An isolate's, and a sandbox's whose guest agent is from before it could, are `unsupported`.
	 * Without it Kantel asks no host for processes.
	 */
	processes: "processes",
	/**
	 * `snapshot.keep` (`HostSnapshotKeep`): a saved snapshot made of an existing one (a stop's automatic snapshot, which
	 * the host prunes and removes with its sandbox) without taking it again, answered as `snapshot.save` is. Without it
	 * a save of a stopped sandbox, or of a history entry, shares the automatic snapshot's bytes, which the host may prune.
	 */
	snapshotKeep: "snapshot-keep",
	/**
	 * `snapshot.delete` of a snapshot a save or keep under way there is still to make is refused (`conflict`): so one
	 * answered `not_found` isn't there, and nothing under way will make it. A host without it may have one coming.
	 */
	snapshotMaking: "snapshot-making",
	/**
	 * `snapshot.list` answers each snapshot as it is on the host's disk now, not as it was made: `sizeBytes` all its files
	 * take (allocated blocks, no memory still in RAM), `uniqueBytes` what of that no other snapshot shares, and beside the
	 * list, `shared` (`HostSharedBytes`): the files several hold, by set of holders. Kantel counts each group once, for the
	 * holder its own records say keeps it, reading the list once a connection and every `SNAPSHOT_SIZES_REFRESH_MS`; a
	 * keep's answer carries the same. Without it, a snapshot keeps the size it was made with.
	 */
	snapshotSizes: "snapshot-sizes",
	/**
	 * Guest health: the host asks each running microVM's guest agent for its health, and reports one that stops answering
	 * (`HostSandbox.health` `unresponsive`, with `healthReason`) in a `sandbox` event and its hello, and again once it
	 * answers. A stop doesn't wait on a guest that doesn't answer; a start or resume of a sandbox it has running whose agent
	 * doesn't answer, and a `sandbox.start` with `reset` (a recovery), end its VM (its disk kept, its memory lost) and boot
	 * it cold from its disk rather than answer it as running; a stop of a sandbox it has stopped answers a snapshot of its
	 * disk. Without it a recovery of a sandbox the host has running changes nothing there.
	 */
	guestHealth: "guest-health",
	/**
	 * Exit stamps: every report of a microVM that ended without Kantel asking (`stopped` or `error`, with its `error`)
	 * carries `healthAt`, its machine's last health stamp, kept across restarts of the host (a VM a restart ended is
	 * stamped then), and such exits are sent again once a connection carries events. A running sandbox's `healthAt` in a
	 * call's answer is its machine's. So Kantel records each boot's machine (`Placement.machineAt`) and takes an exit
	 * only for the run whose machine ended (`ComputeService.reportExit`). Without it a boot names no machine.
	 */
	exitStamps: "exit-stamps",
	/**
	 * `sandbox.env` (`HostEnvParams`): a sandbox's whole env replaced where the host keeps it (what its later starts,
	 * resumes and forks there boot with), and a running microVM's env file (`/etc/kantel/env`, which its shells and
	 * commands read) rewritten at once. Without it Kantel doesn't send it, and the sandbox has the new env from its next
	 * boot (`HostResumeParams.env`).
	 */
	sandboxEnv: "sandbox-env",
	/**
	 * `sandbox.upgrade` (`HostMethods.upgrade`): a microVM made from one of the host's isolates, with its sandbox ID, as
	 * `sandbox.create` would make it, the isolate's `/workspace` files put in it at `/home/user/workspace` from the host's
	 * own blob store (with `/workspace` a link to them), and the isolate let go only once the microVM runs with them;
	 * a failure leaves the isolate as it was. Reported by a host that runs both tiers. Without it, an upgrade makes the
	 * microVM on another host and Kantel moves the files.
	 */
	isolateUpgrade: "isolate-upgrade",
	/**
	 * `sandbox.upgrade` takes a create's `from` (one of the host's microVM snapshots) or `template` too: the microVM
	 * starts from it as `sandbox.create` would make it, the snapshot's memory restored, and the isolate's files are laid
	 * over what it has at `/home/user/workspace`, only by a guest agent that reports `GUEST_FEATURES.extractRealTarget`.
	 * Without it, an upgrade from a snapshot on the isolate's own host is refused.
	 */
	isolateUpgradeFrom: "isolate-upgrade-from",
	/**
	 * `sandbox.create` takes `guestFeatures`, refusing (`not_supported`, the microVM deleted) one whose guest agent
	 * doesn't report each before anything is written into it. Reported by a host with the microVM tier; an upgrade from
	 * a snapshot on another host moves its files only to a host that says it.
	 */
	guestFeatures: "guest-features",
	/**
	 * `sandbox.upgrade.freeze` and `sandbox.upgrade.thaw` (`{ sandboxId, operationId, waitMs? }`): one of the host's
	 * isolates held still (what was under way ended, every later command and file write refused) while Kantel copies its
	 * files to a microVM on another host, and let go if that upgrade rolls back.
	 */
	isolateFreeze: "isolate-freeze",
	/**
	 * The pool's WireGuard mesh (docs/design/disk-store.md, "2a. The mesh"): the host reports its public key, listen port
	 * and endpoints in `HostFacts.mesh`, brings its mesh device up with the address `HostWelcome.mesh` gives it (and down
	 * on a welcome without one), and makes its peers match each `mesh.peers`. Kantel sends neither to a host without it,
	 * nor to a host whose pool has sync off. While its mesh is up, the host also serves the disk versions it holds to its
	 * peers, on TCP 7480 at its mesh address, to a peer with a grant `HostWelcome.grantKey` signed.
	 */
	mesh: "mesh",
	/**
	 * Peer sync (docs/design/disk-store.md, "2c. Peer sync"): the host fetches disk versions from its mesh peers. It takes
	 * `disk.fetch` (`HostDiskFetchParams`) for sticky disks, and a create attaching a sticky disk version it doesn't hold
	 * starts on its newest and fetches that one in the background. Reported with `mesh` and `stickyDisks`.
	 */
	diskSync: "disk-sync",
	/**
	 * Templates' root filesystems are disk store objects on the host (docs/design/disk-store.md, "Phase 3 notes"): kind
	 * `rootfs`, each its key (`images/templates/<key>.ext4`, `HostTemplateBuildResult.rootfsKey`) in one version, `1`.
	 * The host makes each one's block map, lists those with a map in `HostCapacity.holdings.rootfs`, serves them to its
	 * mesh peers with their records, and takes `disk.fetch` for them. Reported with `diskSync`.
	 */
	rootfsSync: "rootfs-sync",
	/**
	 * Template snapshots are disk store objects on the host (docs/design/disk-store.md, "Phase 3 notes"), kind
	 * `template`, each its snapshot ID in one version, `1`: its disk and memory are its parts (each block-mapped, its
	 * manifest the version's map) and its state, meta and drive counts go whole. The host lists those with maps in
	 * `HostCapacity.holdings` with what each was made on (`HostObjectVersionHolding.cpu` and `runtime`), serves them to
	 * its mesh peers, and a `template.build` first fetches the snapshot from a peer whose copy restores on its CPU and
	 * runtime (`disk.locate` answers only those), booting it only when none has one. Reported with `rootfsSync`.
	 */
	templateSync: "template-sync",
	/**
	 * A `template.build` of a custom image with `copy` (`HostTemplateBuild.copy`) is a copy of an entry another host
	 * built: its root filesystem is only the one `copy` names, with the digest `copy` names, held on the host or fetched
	 * from a peer, never built or pulled again (which might make another image under the same key), so whatever snapshot
	 * the build fetches or boots is over the entry's image. A host without it would ignore `copy`. Reported with
	 * `templateSync`.
	 */
	templateImageCopies: "template-image-copies",
	/**
	 * Saved snapshots are disk store objects on the host (docs/design/disk-store.md, "Phase 3 notes"): kind `snapshot`,
	 * each its snapshot ID (a ref's), in two versions, one for each block-mapped file: `disk` (`disk.ext4`, with its
	 * record) and `memory` (`mem`, with the machine's state). The host maps each saved snapshot's files, lists those with
	 * maps in `HostCapacity.holdings.snapshot`, serves them to its mesh peers, and takes `disk.fetch` for a snapshot's
	 * `disk`: it makes sure it has the root image the disk is over first, and fetches the memory too only when its CPU and
	 * runtime fingerprints match the snapshot's (else its copy boots on its disk). The files on its machine's drives are
	 * versions too (`sticky<k>`, its sticky disks' clones; `bundle<i>`, the bundle images on its drives when its memory
	 * was taken), which a host with this feature serves when it has them and fetches for its copies, the memory only after
	 * them. Reported with `diskSync`.
	 */
	snapshotSync: "snapshot-sync",
	/**
	 * A stopped microVM sandbox moves to another host in its pool (docs/design/disk-store.md, "Moving a sandbox to another
	 * host"). Its disk and sticky drives are a disk store object, kind `sandbox`, its ID the sandbox's, one version for
	 * each export (the move's operation ID), whose parts are `SANDBOX_PARTS` and whose record goes whole:
	 * `sandbox.export` (`HostSandboxExportParams`) on its host makes that version, clones of its files and their maps,
	 * which the host then serves to its mesh peers; `sandbox.import` (`HostSandboxImportParams`) on the target fetches it,
	 * its root image first, and makes the sandbox there, stopped, with the same ID; `sandbox.export.delete` drops a
	 * version; `sandbox.import.cancel` ends a version's import on the target for good. A delete of the sandbox drops its
	 * exports too, and on the target an import under way. Reported with `snapshotSync`.
	 */
	sandboxMove: "sandbox-move",
	/**
	 * A running microVM sandbox moves too, with a restart (docs/design/disk-store.md, "Moving a sandbox to another host",
	 * with a restart). Its host exports it while it runs (`HostSandboxExportParams.live`: its files cloned at once, a
	 * crash-consistent copy) as a version of its own, which the target fetches and keeps staged
	 * (`HostSandboxImportParams.stage`); the sandbox is then stopped without its memory and exported again over that first
	 * version (`base`: its maps made from the first's, `FIEMAP` telling the blocks written since), and the target fetches
	 * the second version over its staged first (`base`), only the blocks that differ, and makes the sandbox from it. The
	 * move's `sandbox.stop` names the first copy (`{ sandboxId, memory: false, export }`): it is done only while that
	 * export is on the host (`conflict` once a rollback has deleted it), and done already when the sandbox is stopped.
	 * Reported with `sandboxMove`.
	 */
	sandboxMoveRunning: "sandbox-move-running",
	/**
	 * A microVM sandbox moves with its memory, between hosts whose CPU and runtime fingerprints match
	 * (docs/design/disk-store.md, "Moving a sandbox to another host", keeping memory). `sandbox.memory`
	 * (`HostSandboxMemoryParams`) says what a move of it would carry (`HostSandboxMemory`). A running sandbox's move stops
	 * it keeping its memory (`{ sandboxId, memory: true, export }`); then `sandbox.export` with `memory` also makes the
	 * same version of the object `sandbox-memory`/`sandboxId`, whose parts are `SANDBOX_MEMORY_PARTS` (its memory file and
	 * its bundle drives' files, which its guest has mounted) and whose small file is the machine's state; and
	 * `sandbox.import` with `memory` fetches that version first and makes the sandbox stopped with its memory, so its
	 * start restores it. Each host reports the rate its last fetch from each peer ran at
	 * (`HostMeshPeerHealth.fetchBytesPerSecond`). Reported with `sandboxMoveRunning`.
	 */
	sandboxMoveMemory: "sandbox-move-memory",
	/**
	 * Each fetch the host reports (`HostCapacity.fetches`) has the bytes it has read so far (`HostFetchProgress.bytes`),
	 * which move on as a block's bytes arrive, before it is whole. A move's `sandbox.import` on such a host waits while
	 * its fetch moves, and is given up only once it stalls (`MOVE_COPY_STALL_MS`), within `MOVE_COPY_CEILING_MS`; on a
	 * host without it, after `DISK_COPY_TIMEOUT_MS`. Reported with `sandboxMove`.
	 */
	fetchBytes: "fetch-bytes",
	/**
	 * A `sandbox.start` or `sandbox.resume` that fails after its host let go of the memory the sandbox was stopped with,
	 * or ran in (a `reset`), says so in its error (`HostError.memoryDropped`), so Kantel ends the commands that ran in that memory; one that
	 * fails without it kept the memory. A host from before says neither, and its failed boot is taken to have kept it.
	 * The microVM tier.
	 */
	startMemoryDropped: "start-memory-dropped",
	/**
	 * Host-side Git commit and tag signing (`sandbox.signing`, `signing.fetch`, `signing` audit events): private keys
	 * stay in host memory only and sign validated Git commit/tag payloads over a per-VM vsock endpoint.
	 */
	gitSigning: "git-signing",
	/**
	 * A call with an `operationId` (`HostMessage`) is carried out once, past the connection it came on, and the same ID
	 * asked again is answered with what it did, on any later connection of the same run of the host (`HostHello.run`). So
	 * a call that changes something, whose link dropped before its answer came, is asked again rather than failed. A host
	 * without it ignores the ID, and is never asked such a call again.
	 */
	operations: "operations",
	/**
	 * `sandbox.get`, `sandbox.list` and the hello name a sandbox a create or fork under way is still to make, `starting`
	 * and with no tier, before the host has it (a live fork's, while its source's snapshot is taken). So one that says it
	 * has none has none coming, and is believed at once; one without it may have one coming (`HOST_UNASKED_MS`).
	 */
	making: "making",
	/**
	 * A sandbox keeps the placement it was made for (`PlacementRecord.admission`, which its create or fork names) and says
	 * it wherever the host says the sandbox (`HostSandbox.admission`). A delete that names one leaves a sandbox made for
	 * another, and a create or fork for it is refused from then on (`conflict`), so one sent late makes nothing.
	 */
	admissions: "admissions",
	/**
	 * The host acks what a port's sandbox has taken of what Kantel sends it (`stream.ack`), as it does a file write's:
	 * each `FILE_STREAM_ACK_BYTES` or so, and once it has nothing left to hand on. So Kantel keeps within a window of
	 * what the sandbox takes (stream-window.ts), and a slow port holds up none of the host's calls. Without it, a port's
	 * bytes are sent as they come.
	 */
	portAcks: "port-acks",
	/**
	 * Several `sandbox.fork` of one running microVM may be under way at once: the host takes each one's snapshot in turn,
	 * and none drops another's. Without it (a host from before it said, or one that keeps live forks' snapshots,
	 * `keepForkSnapshots`), which may take the memory of all but the newest, Kantel asks for one at a time.
	 */
	liveForks: "live-forks",
	/**
	 * The host fetches the credentials of an egress's upstream (`HostEgress.upstreamCredentials`) with `secrets.fetch`
	 * when traffic needs them, holds them in memory only, and refuses that traffic while it can't have them. Without it
	 * they go in the egress, which the host keeps on its disk.
	 */
	upstreamFetch: "upstream-fetch",
} as const;

/**
 * How long after a gateway was last at a call to a host that call may still be under way there: a host carries one on
 * for ten minutes with no connection asking for it (`operationGrace`, apps/host/internal/agent/operations.go), from when
 * it finds the connection gone.
 */
export const HOST_UNASKED_MS = 12 * 60_000;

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

/**
 * What a microVM's guest agent can report it does (its health's `features`), for a create's `guestFeatures` to
 * require: an agent from before one reports none.
 */
export const GUEST_FEATURES = {
	/** It extracts with `realTarget` into a real directory only, refusing a link at the target or above it. */
	extractRealTarget: "extract-real-target",
} as const;

/**
 * The kinds of disk store object hosts report in `HostCapacity.holdings`: templates' root filesystems, template
 * snapshots, and saved snapshots.
 */
export const HOST_OBJECT_KINDS = ["rootfs", "template", "snapshot"] as const;
export type HostObjectKind = (typeof HOST_OBJECT_KINDS)[number];

/**
 * A saved snapshot's versions as a disk store object (`HOST_FEATURES.snapshotSync`): its disk, and its memory. The files
 * on its machine's drives are versions too, `sticky<k>` and `bundle<i>` (the host's `SnapshotStickyVersion` and
 * `SnapshotBundleVersion`), which hosts fetch from each other by themselves.
 */
export const SNAPSHOT_VERSIONS = { disk: "disk", memory: "memory" } as const;

/** `env.fetch`'s answer: a sandbox's whole env, as Kantel has it now. */
export interface HostEnvAnswer {
	readonly env: { readonly [name: string]: string };
}

/** `sandbox.env`'s params (`HOST_FEATURES.sandboxEnv`): the sandbox's whole env from now (an empty one is none). */
export interface HostEnvParams {
	readonly sandboxId: string;
	readonly env: { readonly [name: string]: string };
}

/**
 * `snapshot.keep`'s params (`HOST_FEATURES.snapshotKeep`): `snapshotId` made a saved snapshot of what `from` holds, which
 * stays as it was. Its memory comes along while `from` still has it; the answer's `memory` says.
 */
export interface HostSnapshotKeep {
	readonly snapshotId: string;
	readonly from: string;
	readonly name?: string;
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

/**
 * `sandbox.exec`'s params (the Go side's `ExecParams`). The host fills in `sandboxId`; `stdin` is base64. With no
 * `timeoutMs` a foreground command has the tier's default limit (the guest's 120 s, an isolate's 30 s).
 */
export interface HostExecParams {
	readonly command: string;
	readonly cwd?: string;
	readonly env?: { readonly [name: string]: string };
	readonly stdin?: string;
	readonly timeoutMs?: number;
	/** Kantel's command ID (`execControl`): what `sandbox.exec.kill` and `sandbox.exec.get` name it by. */
	readonly commandId?: string;
	/**
	 * With `commandId` (`execControl`): answered at once with a `HostExecStatus` (`running`); the command runs with no
	 * limit but `timeoutMs` (an isolate's has its default), and its result is `sandbox.exec.get`'s once it ends.
	 */
	readonly detached?: boolean;
	/**
	 * The guest account it runs as (the Go side's `ExecParams.User`, which every host has passed to the guest agent since
	 * the first): absent, the sandbox's default user, `user` where its image has one, else root.
	 */
	readonly user?: string;
	/**
	 * The run it was admitted to (`Placement.machineAt`): a microVM booted from its disk since (`HostSandbox.bootedAt`)
	 * refuses it (`conflict`), as Kantel ends the commands of the memory that boot replaced. An older host ignores it.
	 */
	readonly machineAt?: number;
}

/** What a command ended with: `sandbox.exec`'s answer, and an ended `HostExecStatus`'s `result`. */
export interface HostExecResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated?: boolean;
	readonly timedOut?: boolean;
	readonly durationMs?: number;
	/**
	 * From an isolate: it failed because it ran something an isolate doesn't have. `inferred`: the host read it from the
	 * shell's answer (exit 127 and its message), the runtime didn't say it; a hint only, never acted on (`autoUpgrade`).
	 */
	readonly needsMicrovm?: { readonly command: string; readonly reason: string; readonly inferred?: boolean };
	/** From an isolate: its runtime stopped it, for `cpu`, `memory` or `wall` time. */
	readonly terminated?: string;
}

/** `sandbox.exec.get`'s and `sandbox.exec.kill`'s params: a command by Kantel's ID. */
export interface HostExecRef {
	readonly commandId: string;
	/** For a get: hold the answer up to this long (at most `HOST_EXEC_MAX_WAIT_MS`) for a running command to end. */
	readonly waitMs?: number;
	/**
	 * For a get that waits: the call is told how much output there is (`HOST_EVENT_EXEC_MORE`), at once and then as more
	 * comes, once a second at most. A host or sandbox that can't say (an isolate, a guest agent from before) tells it
	 * nothing, which is how Kantel knows.
	 */
	readonly tell?: boolean;
}

/** The event of a `sandbox.exec.get`'s call with `tell`: `HostEvent.stdoutBytes` and `stderrBytes`, never the output. */
export const HOST_EVENT_EXEC_MORE = "exec.more";

/** `sandbox.exec.output`'s params: at most `length` bytes (at most `HOST_EXEC_OUTPUT_MAX_READ`) of a stream from `offset`. */
export interface HostExecOutputParams {
	readonly commandId: string;
	readonly stream: "stdout" | "stderr";
	readonly offset?: number;
	readonly length?: number;
}

/** The most of a stream one `sandbox.exec.output` answers (the Go side's `ExecOutputMaxRead`). */
export const HOST_EXEC_OUTPUT_MAX_READ = 1024 * 1024;

/**
 * `sandbox.exec.output`'s answer: `data` (base64) from `offset` (the offset asked for, or `size` when that is past it).
 * `size` is how much of the stream is kept now, which only grows while the command runs; `ended` says it has ended;
 * `truncated` says the stream went past `limit`, and the rest was dropped.
 */
export interface HostExecOutput {
	readonly data: string;
	readonly offset: number;
	readonly size: number;
	readonly ended?: boolean;
	readonly truncated?: boolean;
	readonly limit: number;
}

/** The longest a host holds a `sandbox.exec.get` for its command to end (the Go side's `ExecMaxWaitMs`). */
export const HOST_EXEC_MAX_WAIT_MS = 60_000;

/** A command by its ID: a detached `sandbox.exec`'s answer, and `sandbox.exec.get`'s. */
export interface HostExecStatus {
	readonly commandId: string;
	readonly state: "running" | "exited";
	readonly pid?: number;
	/** Once it has ended. */
	readonly result?: HostExecResult;
	/**
	 * While it runs, from a host whose sandbox keeps it (the guest's start of each stream, to its cap): its output so far.
	 * Only ever more of the same. Absent from an older host, or one that keeps no output until a command ends.
	 */
	readonly stdout?: string;
	readonly stderr?: string;
	/** With `stdout`: the cap cut a stream. */
	readonly truncated?: boolean;
	/**
	 * On a detached start: the sandbox didn't answer it, so whether the command started is unknown. Kantel follows it by
	 * its ID as any; `sandbox.exec.get`'s `not_found` then means it never started.
	 */
	readonly unconfirmed?: boolean;
}

/**
 * How far either end of a file stream may get ahead of the other's `stream.ack`: a write's sender (Kantel) of what
 * the sandbox has taken, a read's sender (the host) of what Kantel's reader has taken. The host's
 * `proto.FileStreamWindowBytes`.
 */
export const FILE_STREAM_WINDOW_BYTES = 4 * 1024 * 1024;
/** How often a file stream's receiver acknowledges what it has taken: each this many bytes. */
export const FILE_STREAM_ACK_BYTES = 1024 * 1024;
/**
 * The largest frame of a file a read's host sends (the host's are at most 256 KiB, `fileFrameBytes`). With the window,
 * what Kantel holds of a read for its reader is bounded however the host behaves: a host is an account's own machine, so
 * a frame past this, or one sent once `FILE_STREAM_WINDOW_BYTES` are unacked, ends the read rather than being kept.
 */
export const FILE_STREAM_FRAME_MAX_BYTES = 1024 * 1024;
/**
 * The most frames of a read kept for its reader. Each costs memory of its own however few bytes it carries, so a window
 * of tiny ones would hold many times its size; a host's window is 16 frames, or 128 from one before it sent larger ones.
 */
export const FILE_STREAM_FRAMES_MAX = 16 * 1024;

/** A file part call's (`sandbox.files.part`) most bytes, decoded: well inside a replica's relayed call (4 MiB). */
export const FILE_PART_CALL_MAX_BYTES = 2 * 1024 * 1024;

/** `sandbox.files.part`'s, `.complete`'s and `.abort`'s params (`HOST_FEATURES.fileParts`). */
export interface HostFilePart {
	readonly sandboxId: string;
	readonly path: string;
	readonly upload: string;
	readonly offset?: number;
	readonly data?: string;
	readonly size?: number;
	readonly sha256?: string;
	readonly mode?: number;
}

/** The largest message a host reads from Kantel (`ws.SetReadLimit` in the host's `conn.go`): it drops the link past it. */
export const HOST_MESSAGE_LIMIT_BYTES = 64 * 1024 * 1024;
/**
 * The largest file `sandbox.files.write` takes, whose bytes go in its message as base64 (four bytes for each three):
 * what fits HOST_MESSAGE_LIMIT_BYTES with a mebibyte to spare for the rest of the message. A larger one needs the host
 * to stream files (`file-streams`).
 */
export const HOST_WRITE_FILE_MAX_BYTES = Math.floor(((HOST_MESSAGE_LIMIT_BYTES - 1024 * 1024) * 3) / 4);

/**
 * A read-only mount, as a create (and every boot after it) carries it in `mounts`. Never a credential: a bucket's
 * settings and credentials are fetched with `bucket.fetch`, and a bundle's tar over HTTP, by the host that needs them.
 */
export type HostMount =
	| { readonly path: string; readonly kind: "bundle"; readonly digest: string }
	| {
			readonly path: string;
			readonly kind: "bucket";
			readonly bucketSourceId: string;
			readonly prefix: string;
			readonly refreshTtlSeconds?: number;
	  }
	| {
			readonly path: string;
			readonly kind: "manifest";
			readonly bucketSourceId: string;
			readonly manifestKey: string;
			readonly digest: string;
	  };

/** A mount's status as the host reports it, by path. */
export interface HostMountStatus {
	readonly path: string;
	readonly status: "pending" | "ready" | "failed";
	readonly error?: string;
	/** A bucket mount's: how many objects its listing holds. */
	readonly objects?: number;
	/** A bucket mount's: when the listing it shows began (ms). It has every object the bucket held then. */
	readonly listedAt?: number;
}

/**
 * `sandbox.mounts.refresh`'s params with `sync` (`HOST_FEATURES.mountsSync`): the host answers, with the sandbox's
 * `HostMountStatus`es, only once each bucket mount `path` names (every one without it) shows the sandbox a listing that
 * began after the call arrived; a listing that fails, or a guest that doesn't take it, is `unavailable`. A bundle at
 * `path` is `invalid`, a path with no mount `not_found`, and a sandbox that isn't running `conflict`.
 */
export interface HostMountsRefresh {
	readonly sandboxId: string;
	readonly path?: string;
	readonly sync: true;
}

/** The answer to a host's `bucket.fetch` `{ sandboxId, bucketSourceId }`: what reads the bucket, in host memory only. */
export interface HostBucketSource {
	readonly id: string;
	readonly provider: "s3" | "gcs";
	readonly bucket: string;
	readonly endpoint?: string;
	readonly region?: string;
	readonly credentials?:
		| {
				readonly accessKeyId: string;
				readonly secretAccessKey: string;
				readonly sessionToken?: string;
				readonly expiresAt?: number;
		  }
		| { readonly serviceAccountKey: string }
		| { readonly accessToken: string; readonly expiresAt: number };
}

/**
 * `sandbox.files.open`'s params: a file of a sandbox on a port stream (`HOST_FEATURES.fileStreams`). `read`: the host
 * answers `{ size }`, sends the file's bytes on the stream and closes it. `write`: Kantel sends the bytes, then an
 * empty frame for the end; the host writes them beside the file, moves them over it once all have arrived, and closes
 * the stream with a reason of `ok <size>`, or `error <code>: <message>` (nothing is moved then).
 *
 * Both ways the receiver sends `stream.ack`s of how much it has taken, and the sender stays within
 * `FILE_STREAM_WINDOW_BYTES` of them, so neither end buffers a file whatever the other's speed.
 */
export interface HostFileOpen {
	readonly sandboxId: string;
	readonly stream: number;
	readonly path: string;
	readonly op: "read" | "write";
	/** For a write: the file's permissions, such as 0o644 (the default). */
	readonly mode?: number;
	/**
	 * For a read: Kantel acks what its reader takes (`stream.ack`), so the host stays within `FILE_STREAM_WINDOW_BYTES`
	 * of it. Absent (an older Kantel), the host sends as fast as it can.
	 */
	readonly acks?: boolean;
}

/** Whether an egress needs the `egress-policy` feature to be enforced: it has grants or protected variables. */
export function needsEgressPolicy(egress: HostEgress | null | undefined): boolean {
	return (
		egress !== undefined && egress !== null && (egress.protected !== undefined || (egress.grants?.length ?? 0) > 0)
	);
}

/** What is free on a host now. */
export interface HostCapacity {
	readonly freeMemoryMiB: number;
	readonly freeDiskGiB: number;
	readonly running: number;
	readonly stopped: number;
	readonly load1: number;
	/**
	 * The template builds (their snapshot IDs) the host has admitted and not yet ended, whose machines' memory and disk
	 * `freeMemoryMiB` and `freeDiskGiB` already leave out. Absent from a host from before it named them.
	 */
	readonly builds?: readonly string[];
	/** What takes the space on its disk, measured every few minutes. Absent until it first is, and from an older host. */
	readonly disk?: HostDiskUsage;
	/** Its memory: what sandboxes were given, use and may soon use, and what the machine has left. Absent from an older host. */
	readonly memory?: HostMemoryReport;
	/**
	 * The sticky disk versions it holds (`HOST_FEATURES.stickyDisks`), [] for none. Absent from a host without them, and
	 * from a report whose inventory the host couldn't read in full: no evidence, so nothing is forgotten on it.
	 */
	readonly stickyDisks?: readonly HostStickyHolding[];
	/**
	 * The disk store objects of other kinds it holds (`HOST_FEATURES.rootfsSync`, `templateSync`, `snapshotSync`), by
	 * kind: a kind's list is every object of that kind it holds, [] for none. A kind left out says nothing of it (a host
	 * without it, or one whose inventory couldn't be read in full), so nothing of that kind is forgotten on it.
	 */
	readonly holdings?: { readonly [kind in HostObjectKind]?: readonly HostObjectHolding[] };
	/**
	 * The disk store versions it is fetching from its peers (`HOST_FEATURES.diskSync`), of any kind: those under way or
	 * waiting their turn, and those that failed and are left to go on. [] for none. Absent from a host that doesn't fetch,
	 * and from one from before it said: nothing is let go on it. A version is listed here or as held, never both.
	 */
	readonly fetches?: readonly HostFetchProgress[];
	/**
	 * How it reaches its mesh peers (`HOST_FEATURES.mesh`), while its mesh device is up: the host's page shows it
	 * (`Host.mesh`). Absent from a host without the feature, or whose mesh is down (its pool's sync off).
	 */
	readonly mesh?: HostMeshHealth;
	/**
	 * How the last kantel-host update asked of it failed, until another begins: checking one can take longer than
	 * `host.update` is waited for. Absent when none has failed since kantel-host started, and from an older host.
	 */
	readonly updateFailed?: HostUpdateFailure;
}

/** A kantel-host update that didn't happen: the version asked for, why, and when (Unix ms, by the host's clock). */
export interface HostUpdateFailure {
	readonly version: string;
	readonly reason: string;
	readonly at: number;
}

/** How a host reaches its mesh peers (`MeshHealth` in proto.go): its own mesh address, and each peer. */
export interface HostMeshHealth {
	readonly address: string;
	readonly peers: readonly HostMeshPeerHealth[];
}

/**
 * One mesh peer as a host reaches it (`MeshPeerHealth` in proto.go): the path (`direct`, or `none` with no handshake in
 * the last 3 minutes), the endpoint it uses now, its last handshake (Unix ms, absent before the first) and the round
 * trip of the host's last probe of its mesh address (absent when that got no answer).
 */
export interface HostMeshPeerHealth {
	readonly hostId: string;
	readonly path: "direct" | "none" | string;
	readonly endpoint?: string;
	readonly lastHandshake?: number;
	readonly rttMs?: number;
	/**
	 * The rate the host's last fetch from this peer ran at (`HOST_FEATURES.sandboxMoveMemory`), in bytes a second: its
	 * blocks' bytes over the time spent fetching them, on a fetch of at least 16 MiB from that peer alone, at
	 * `fetchRateAt` (Unix ms). Absent before the host has made one since it started.
	 */
	readonly fetchBytesPerSecond?: number;
	readonly fetchRateAt?: number;
}

/** A sticky disk to attach at a create: a copy of `version`, else of the host's newest, else a new disk of `sizeGiB`. */
export interface HostStickyDisk {
	readonly diskId: string;
	readonly path: string;
	readonly sizeGiB: number;
	readonly version?: string;
}

/** A sandbox's sticky disk, as its host answers it. */
export interface HostStickyDiskStatus {
	readonly diskId: string;
	readonly path: string;
	/** The version its copy came from; absent for a new disk. */
	readonly version?: string;
	readonly state: "mounted" | "failed";
	readonly reason?: string;
}

/** `sticky.commit`: makes the sandbox's copy of the disk `version`, on its host. */
export interface HostStickyCommitParams {
	readonly sandboxId: string;
	readonly diskId: string;
	readonly version: string;
}

export interface HostStickyCommitResult {
	readonly version: string;
	readonly sizeBytes: number;
	readonly allocatedBytes: number;
	/**
	 * The digest (`sha256:` and hex) of the version's block map (docs/design/disk-store.md, 2b): absent from a host from
	 * before maps, or when the map took too long to wait for (a capacity report gives it later).
	 */
	readonly mapDigest?: string;
}

/** The versions of one sticky disk a host holds. */
export interface HostStickyHolding {
	readonly diskId: string;
	readonly versions: readonly HostStickyVersionHolding[];
}

/** The versions of one disk store object a host holds (`HostCapacity.holdings`). */
export interface HostObjectHolding {
	readonly objectId: string;
	readonly versions: readonly HostObjectVersionHolding[];
}

/**
 * One version a host holds: its block map's digest (it is listed only once it has one), the bytes it takes, and the pool
 * the host made it in (built it, or began fetching it), as `HostWelcome.poolId` said then: a copy made in one pool is
 * offered only there, wherever its host moves. `pool` is absent from a copy made before the host kept it, or while no
 * welcome had named a pool.
 */
export interface HostObjectVersionHolding {
	readonly version: string;
	readonly mapDigest: string;
	readonly allocatedBytes: number;
	readonly pool?: string;
	/**
	 * What a template snapshot's memory was made on (`HOST_FEATURES.templateSync`), as `HostTemplateBuildResult` says it:
	 * its CPU and its portable runtime. Only a host with the same CPU and that runtime among its own restores it.
	 */
	readonly cpu?: HostCpuFingerprint;
	readonly runtime?: string;
	/**
	 * A saved snapshot's version (`HOST_FEATURES.snapshotSync`) the host fetched from a peer, not one it saved: Kantel has
	 * it deleted at once when it knows no such snapshot, where a host's own waits out a save that may be under way.
	 */
	readonly copy?: boolean;
}

/**
 * One version a host is fetching (`HostCapacity.fetches`, `FetchProgress` in proto.go): waiting its turn behind the
 * host's other fetches, or being prepared for (a saved snapshot's disk, while its record is read and its root image got)
 * (`queued`), under way (`running`), or stopped by an error with its partial left to go on when it is asked for again
 * (`failed`); its blocks (every part's, for a kind with parts), 0 until its map has been read; how many of them are in
 * place; the bytes of blocks it has read from its holders (`HOST_FEATURES.fetchBytes`); and the last error it met, while
 * it is tried again or has failed.
 */
export interface HostFetchProgress {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
	readonly state: "queued" | "running" | "failed";
	readonly blocks: number;
	readonly inPlace: number;
	/**
	 * The bytes of blocks it has read from its holders (`HOST_FEATURES.fetchBytes`), counted as they arrive, before their
	 * block is whole, and carried on by a fetch that goes on from a failed one. Absent from a host without the feature,
	 * and while it has read none.
	 */
	readonly bytes?: number;
	readonly error?: string;
}

/** Host to Kantel, `disk.locate`: a version of a disk store object the host wants (docs/design/disk-store.md, 2c). */
export interface HostDiskLocateParams {
	/**
	 * `sticky`, `rootfs` (`HOST_FEATURES.rootfsSync`), `template` (`HOST_FEATURES.templateSync`), for which only holders
	 * whose copy restores on the asking host's CPU and runtime are answered, `snapshot` (`HOST_FEATURES.snapshotSync`),
	 * or `sandbox` (`HOST_FEATURES.sandboxMove`), a move's export, for the move's target alone.
	 */
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
}

/**
 * The answer to `disk.locate`: the version's block map digest, once Kantel has it; the online hosts in the asker's pool
 * that hold it, at their mesh addresses (none, possibly); and, with any, a grant to fetch it from them.
 *
 * The grant is `<payload>.<signature>`: the payload is the JSON of `{ kind, objectId, version, accountId, from, to, exp, kid }`
 * (`from` the holders' host IDs, `to` the asker's, `exp` milliseconds since the epoch, 15 minutes on, `kid` the ID of
 * the key that signed it, one of `HostWelcome.grantKeys`) in base64url, and the signature Ed25519 over the payload's
 * ASCII text by that key (`HostWelcome.grantKey`, the one that signs now), in base64url.
 */
export interface HostDiskLocateResult {
	readonly mapDigest?: string;
	readonly holders: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant?: string;
}

/**
 * Kantel to host, `disk.fetch` (`HOST_FEATURES.diskSync`): fetch a version from the hosts holding it, with what
 * `disk.locate` would answer the host (its grant naming the host as `to`). Answered `{}` once the fetch has started or
 * is queued; the host holds the version once a capacity report lists it. A fetch whose grant expires, or whose holders
 * refuse it, asks `disk.locate` again.
 */
export interface HostDiskFetchParams {
	readonly kind: string;
	readonly objectId: string;
	readonly version: string;
	readonly mapDigest?: string;
	readonly holders?: readonly { readonly hostId: string; readonly address: string }[];
	readonly grant?: string;
}

/** A version a host holds: the bytes it takes, when it was made there, and its block map's digest once it has one. */
export interface HostStickyVersionHolding {
	readonly version: string;
	readonly allocatedBytes: number;
	readonly at: number;
	readonly mapDigest?: string;
}

/**
 * How a host admits sandboxes' memory: by what they were given (`reserved`, against `maxRatio` times its capacity), or,
 * with memory over-commit on (experimental), by what they use (`used`).
 */
export type HostMemoryMode = "reserved" | "used";

/** How short of memory a host is: `tight` reclaims page cache, `refusing` refuses creates, `critical` ends processes. */
export type HostMemoryState = "ok" | "tight" | "refusing" | "critical";

/**
 * A host's memory, in MiB (apps/host/internal/memplan). `committedMiB` counts each microVM as its recent peak plus
 * headroom, at most its size; `reservedMiB` as its size.
 */
export interface HostMemoryReport {
	readonly mode: HostMemoryMode;
	/** The machine's memory (or kantel-host's control group's limit), what is kept for the host, and the rest. */
	readonly totalMiB: number;
	readonly reserveMiB: number;
	readonly capacityMiB: number;
	readonly reservedMiB: number;
	readonly committedMiB: number;
	/** What the microVMs' guests use, and what their processes hold of the host's memory (page cache too). */
	readonly guestUsedMiB: number;
	readonly residentMiB: number;
	readonly availableMiB: number;
	readonly swapUsedMiB: number;
	/** Memory pressure (PSI avg10), in percent. */
	readonly pressureSome: number;
	readonly pressureFull: number;
	readonly maxRatio: number;
	readonly state: HostMemoryState;
	/** When the machine's figures were read (epoch milliseconds); absent before they first were. */
	readonly measuredAt?: number;
	/**
	 * With `mode` `used`: what it admits against. `freeMemoryMiB` is then the largest single microVM it would admit, which
	 * isn't additive, so what is placed on it before its next report is counted against this (`freeMemoryOn`). Absent
	 * from a host that predates it.
	 */
	readonly admission?: HostMemoryAdmission;
}

/**
 * What a host admitting by use has left, in its admission units (apps/host/internal/memplan): `reservableMiB` of sizes
 * before its cap, and `committableMiB` of committed memory. A new microVM of size S costs S of the first and
 * min(S, startMiB + headroom(S)) of the second, headroom(S) = min(S, max(headroomMiB, S × headroomPercent / 100)); a
 * template build costs S of both.
 */
export interface HostMemoryAdmission {
	readonly reservableMiB: number;
	readonly committableMiB: number;
	readonly startMiB: number;
	readonly headroomMiB: number;
	readonly headroomPercent: number;
}

/**
 * What takes the space on the filesystem holding a host's files, in bytes, counting only files on that filesystem. Each
 * file counts once, in the first of these it is in: bundle images, base images, templates, sandboxes, snapshots (memory
 * a stop's snapshot shares with its sandbox counts for the sandbox). Which snapshots are saved isn't the host's to say:
 * the compute plane splits `snapshotsBytes` by its own records. `otherBytes` is the rest of the used space: the
 * operating system, logs, other programs.
 */
export interface HostDiskUsage {
	readonly totalBytes: number;
	readonly usedBytes: number;
	readonly snapshotsBytes: number;
	/**
	 * `snapshotsBytes` by snapshot, the same files: each one's that no other holds, by its ID, and those several hold, by
	 * their holders (`HostSharedBytes`). The compute plane counts for saved what its saved snapshots hold, each group
	 * once.
	 */
	readonly snapshotOwnBytes?: { readonly [snapshotId: string]: number };
	readonly snapshotShared?: readonly { readonly snapshots: readonly string[]; readonly bytes: number }[];
	readonly sandboxesBytes: number;
	readonly imagesBytes: number;
	readonly templatesBytes: number;
	readonly bundlesBytes: number;
	readonly otherBytes: number;
	/** When it was measured (epoch milliseconds). */
	readonly measuredAt: number;
}

export type SandboxState = "starting" | "running" | "stopping" | "stopped" | "error" | "deleted";

/** How a microVM's disk was made for its start: cloned (`reflink`), copied in full, moved (a live fork's), or new. */
export type HostDiskMade = "reflink" | "copy" | "move" | "new";

/** How long a microVM took to start on its host, in milliseconds, by phase (`HostSandbox.phases`). */
export interface HostStartPhases {
	/** How its disk was made; absent when it kept its own (a resume). */
	readonly disk?: HostDiskMade;
	readonly diskMs: number;
	/** A live fork's snapshot of its running source. */
	readonly snapshotMs?: number;
	/** Its Firecracker process started and the machine booted, or its snapshot loaded. */
	readonly bootMs: number;
	/** From then until its guest agent answered (on a cold boot, the guest's kernel and init too). */
	readonly agentMs: number;
	/** The whole operation on the host: these and the rest (its network, identity and mounts). */
	readonly totalMs: number;
}

/** A sandbox as its host sees it. */
export interface HostSandbox {
	readonly id: string;
	/** The placement it was made for, as its create or fork named it (`HOST_FEATURES.admissions`). */
	readonly admission?: string;
	readonly tier: SandboxTier;
	readonly size: string;
	readonly state: SandboxState;
	readonly address?: string;
	/** A stopped sandbox kept its memory, so a resume continues its processes. */
	readonly memory?: boolean;
	readonly error?: string;
	readonly createdAt: number;
	/** The operation's timings in milliseconds, by step. */
	readonly timings?: { readonly [step: string]: number };
	/**
	 * How the machine of the create, fork or resume that answered with this started, by phase (a microVM on a host from
	 * this version on): `timings` in a shape that doesn't change with the path it took.
	 */
	readonly phases?: HostStartPhases;
	/**
	 * How a create was served, or a microVM's resume: `snapshot` (restored) or `boot`; for an isolate, `pool` (one its account's VM had pre-loaded) or
	 * `account` (its account's VM already ran).
	 */
	readonly source?: string;
	/**
	 * The host images version its root file system is; absent when unknown (images not versioned). One older than the
	 * host's `images.version` is outdated until restarted with `rebase`.
	 */
	readonly base?: string;
	/**
	 * When it was put on `base` (unix milliseconds, the host's clock: a create, a rebase or its first pinning), with
	 * `base` only. Reports of a sandbox's base are ordered by it.
	 */
	readonly baseAt?: number;
	/** Its mounts' statuses, from a host with a mounts feature. */
	readonly mounts?: readonly HostMountStatus[];
	/** Its sticky disks (`HOST_FEATURES.stickyDisks`): each with the version its copy came from, and its state. */
	readonly stickyDisks?: readonly HostStickyDiskStatus[];
	/**
	 * With `mounts`: when the host last set them (unix milliseconds, the host's clock, later each time). Reports of a
	 * sandbox's mounts (a call's answer, a `sandbox.mounts` event, the replay after a reconnect) are ordered by it.
	 */
	readonly mountsAt?: number;
	/** What a microVM's image has, as its guest agent found it; absent from a host too old to say. */
	readonly guest?: HostGuest;
	/** For an isolate, what its runtime can do (`HostFacts.isolate`); absent from a host too old to say. */
	readonly isolate?: HostIsolateRuntime;
	/**
	 * `unresponsive` while a running microVM's guest agent doesn't answer (`HOST_FEATURES.guestHealth`), with
	 * `healthReason` saying why in words; absent while it answers, and from a host without the feature.
	 */
	readonly health?: string;
	readonly healthReason?: string;
	/** When its `health` last changed (the host's clock, ms), which orders reports of it; absent: it never has. */
	readonly healthAt?: number;
	/**
	 * When a start or resume last booted a microVM from its disk, in place of the memory it had (`healthAt`'s clock): one
	 * restored from its memory since keeps it. Later than the `healthAt` its last run was recorded with
	 * (`Placement.machineAt`), that run's memory is gone. Absent: never, or a host too old to say.
	 */
	readonly bootedAt?: number;
	/** In `sandbox.upgrade`'s answer: what of the isolate went into the microVM, its entries and its files' bytes. */
	readonly moved?: { readonly files: number; readonly bytes: number };
}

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

export interface HostSnapshot {
	readonly id: string;
	readonly sandboxId: string;
	readonly kind: "auto" | "saved";
	readonly name?: string;
	readonly createdAt: number;
	readonly sizeBytes: number;
	readonly memory: boolean;
	readonly tier: SandboxTier;
	/** The host images version its root file system is; absent when unknown (images not versioned). */
	readonly base?: string;
	/** What of `sizeBytes` is in files no other snapshot has (`HOST_FEATURES.snapshotSizes`). */
	readonly uniqueBytes?: number;
	/** On `snapshot.keep`'s answer: the groups of files it shares with other snapshots (`HostSharedBytes`). */
	readonly shared?: readonly HostSharedBytes[] | null;
	/**
	 * A microVM snapshot's host's CPU and its runtime fingerprint (`HostRuntime.runtime`; empty when it couldn't be told)
	 * when it was made: its memory restores only onto a host with both. Absent from an isolate's, or from a host from
	 * before they were kept.
	 */
	readonly cpu?: HostCpuFingerprint;
	readonly runtime?: string;
}

/**
 * The bytes of the files a set of a host's snapshots (`snapshots`, their IDs) all hold and no other does: files linked
 * into several (a kept copy and its source, say). On `snapshot.list`'s answer beside the snapshots
 * (`HOST_FEATURES.snapshotSizes`), one entry per set of holders. Kantel counts each once, for one holder.
 */
export interface HostSharedBytes {
	readonly snapshots: readonly string[];
	readonly bytes: number;
}

/** A sandbox's way out, sent with create, resume and fork. The host holds the token; the sandbox never sees it. */
export interface HostEgress {
	readonly mode?: "open" | "proxy" | "none";
	/** The proxy the host's egress proxy chains to, such as Kantel's vault proxy. */
	readonly upstream?: string;
	readonly token?: string;
	readonly caCert?: string;
	readonly attributionKey?: string;
	/** Headers for the upstream on every request (an account's upstream settings). Kantel-* ones are the host's. */
	readonly headers?: { readonly [name: string]: string };
	/**
	 * The upstream takes credentials (`headers`, `attributionKey`) that aren't here, which the host fetches
	 * (`HOST_FEATURES.upstreamFetch`).
	 */
	readonly upstreamCredentials?: boolean;
	readonly allow?: readonly string[];
	readonly deny?: readonly string[];
	readonly defaultDeny?: boolean;
	/**
	 * Present only when the sandbox has protected variables: the hosts their bindings name (patterns, never a value),
	 * which the host intercepts with a CA of the sandbox's own, and the version of its protected values, which the host
	 * fetches with `secrets.fetch`.
	 */
	readonly protected?: HostEgressProtected;
	/** The environment's grants, then the sandbox's own, on top of `allow` and `deny`; deny wins. */
	readonly grants?: readonly HostEgressGrant[];
	/**
	 * Orders the control plane's egress for a sandbox (its `egressRevision`): the host ignores a `sandbox.egress` older
	 * than the egress it has, which was read before a later change. Absent: unordered, always taken.
	 */
	readonly revision?: number;
}

export interface HostEgressProtected {
	readonly version: number;
	readonly intercept: readonly string[];
}

/** An egress grant; one naming methods or paths makes its host intercepted. */
export interface HostEgressGrant {
	readonly action: "allow" | "deny";
	readonly host: string;
	readonly methods?: readonly string[];
	/** Glob patterns: `*` one segment, `**` the rest. */
	readonly paths?: readonly string[];
	/** The rule as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
	readonly rule: string;
}

/** Where a protected value may go: port 443 of `host`, under these path prefixes, by these methods (empty: any). */
export interface HostSecretBinding {
	readonly host: string;
	readonly pathPrefixes?: readonly string[];
	readonly methods?: readonly string[];
}

export interface HostSecretEntry {
	readonly placeholder: string;
	readonly name: string;
	readonly value: string;
	readonly bindings: readonly HostSecretBinding[];
}

/** Public metadata of a sandbox's host-side Git signing key. Never holds private key material or passphrases. */
export interface HostGitSigning {
	readonly format: "gpg" | "ssh";
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly version: number;
}

/** `sandbox.signing`'s params (Kantel -> host, `HOST_FEATURES.gitSigning`): updates or clears a sandbox's signing key. */
export interface HostSigningParams {
	readonly sandboxId: string;
	readonly signing: HostGitSigning | null;
	readonly version: number;
}

/** The result of a host's `signing.fetch` `{ sandboxId }`: held in host memory only, never persisted or shown to guests. */
export interface HostSigningKey {
	readonly version: number;
	readonly enabled: boolean;
	readonly format?: "gpg" | "ssh";
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly allowedEmails?: readonly string[];
	readonly privateKey?: string;
	readonly passphrase?: string;
}

/** One host-side Git signing decision, in a `signing` event. Never holds key material or commit bodies. */
export interface HostSigningRecord {
	/** Milliseconds since the epoch. */
	readonly at: number;
	readonly sandboxId: string;
	readonly allowed: boolean;
	readonly format?: string;
	readonly keyId?: string;
	readonly fingerprint?: string;
	readonly objectType?: string;
	readonly committer?: string;
	readonly object?: string;
	readonly reason?: string;
}

/**
 * The result of a host's `secrets.fetch` `{ sandboxId, upstream? }`: the sandbox's protected values and, asked for with
 * `upstream`, its upstream's credentials, in host memory only.
 */
export interface HostSecrets {
	readonly version: number;
	readonly entries: readonly HostSecretEntry[];
	/** For the upstream at `url` alone. Absent when it has none, or they weren't asked for. */
	readonly upstream?: HostUpstreamCredentials;
}

export interface HostUpstreamCredentials {
	readonly url: string;
	readonly headers: { readonly [name: string]: string };
	/** Only for the operator's own hosts, as in an egress. */
	readonly attributionKey?: string;
}

/** One request or connection a host's egress proxy handled, in an `egress` event. Never a value or a query string. */
export interface HostEgressRecord {
	/** Milliseconds since the epoch. */
	readonly at: number;
	readonly sandboxId: string;
	/** `CONNECT` for a tunnel the proxy didn't look inside. */
	readonly method: string;
	readonly host: string;
	readonly port: number;
	readonly path?: string;
	readonly allowed: boolean;
	readonly reason?: string;
	readonly rule?: string;
	/** The `X-Kantel-Proxy-Error` code of a refusal. */
	readonly code?: string;
	/** The protected variables swapped in, by name. */
	readonly swapped: readonly string[];
	readonly inspected: boolean;
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}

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
	 * Where `memUsedBytes` came from: `guest` (the guest's own count) or `rss` (the host process's resident memory). A host
	 * that predates it sends none, and its figures are all `rss`.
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

export interface HostHello {
	readonly hostId: string;
	readonly facts: HostFacts;
	readonly sandboxes: readonly HostSandbox[];
	readonly capacity: HostCapacity;
	/** Names this run of kantel-host (`HOST_FEATURES.operations`): what a call asked again was first sent to. */
	readonly run?: string;
}

export interface HostWelcome {
	readonly hostId: string;
	readonly heartbeatSeconds: number;
	/**
	 * The pool the host is in (`HostRecord.poolId`): it stamps the templates' root filesystems it makes or fetches with it
	 * (`HostObjectVersionHolding.pool`). Absent for a host in no pool yet.
	 */
	readonly poolId?: string;
	readonly desiredVersion?: string;
	/** With `{version}`, `{os}` and `{arch}` for the host to fill in. */
	readonly updateUrl?: string;
	/**
	 * Always empty: hosts keep no warm pools. Sent so a host from before they were removed ends any it still keeps
	 * (it reads `pools` as the warm machines wanted); a current host ignores it.
	 */
	readonly pools?: { readonly [pool: string]: never };
	readonly draining?: boolean;
	/**
	 * The host images Kantel wants hosts on (image patching): a host with automatic image updates on fetches them, checks
	 * their signature, and starts new sandboxes on them. Running and stopped sandboxes stay on theirs until a
	 * `sandbox.start` with `rebase`.
	 */
	readonly images?: HostImageChannel;
	/**
	 * This Kantel acknowledges usage ticks (`HOST_FEATURES.usageAcks`): once the gateway holding the host's connection
	 * has taken a tick into its series it answers `{ "type": "usage.ack", "acked": seq }`, covering that tick and every
	 * earlier one. A connection's first welcome decides it for the connection.
	 */
	readonly usageAcks?: boolean;
	/**
	 * This Kantel carries forward omitted `stickyDisks`, `holdings` and `fetches` on heartbeats from the host's last
	 * report on this connection, so a host may omit unchanged holdings between periodic resyncs.
	 */
	readonly holdingsDelta?: boolean;
	/**
	 * This Kantel answers `secrets.fetch` with upstreams' credentials (`HOST_FEATURES.upstreamFetch`), so the host takes
	 * those an earlier one sent it off its disk.
	 */
	readonly upstreamFetch?: boolean;
	/**
	 * The host's place in its pool's mesh (`HOST_FEATURES.mesh`), sent only to a host with the feature in a pool with sync
	 * on, in every welcome: a welcome without it takes the host's mesh device down.
	 */
	readonly mesh?: HostWelcomeMesh;
	/**
	 * The control plane's Ed25519 public key for fetch grants (docs/design/disk-store.md, 2c), its 32 raw bytes in
	 * base64url: a host serves a peer's fetch only with a grant this key signed (`HostDiskLocateResult.grant`). Absent
	 * while the control plane has no grant key (sticky disks off, or no secrets key to keep one). The key that signs now,
	 * the first of `grantKeys`, for hosts from before rotation.
	 */
	readonly grantKey?: string;
	/**
	 * Every grant key a host accepts grants from now: the one that signs first, then one a rotation published (signing
	 * from its `from`), then those rotated out, each until its `until`. A host that reads it serves a grant signed by any
	 * of them (by the key its `kid` names) and keeps the list until a welcome brings another; one from before rotation
	 * reads only `grantKey`. Absent with `grantKey`.
	 */
	readonly grantKeys?: readonly HostGrantKey[];
}

/** A grant key a host accepts fetch grants from (`HostWelcome.grantKeys`). */
export interface HostGrantKey {
	/** Its ID, which a grant names as its `kid`. */
	readonly id: string;
	/** Its 32 raw bytes, in base64url. */
	readonly publicKey: string;
	/** For a key rotated out, when it stops being accepted, in milliseconds since the epoch. */
	readonly until?: number;
	/**
	 * For a key a rotation published, when it begins signing, in milliseconds since the epoch: a host accepts it already,
	 * and is sent its welcome again then, with it first.
	 */
	readonly from?: number;
}

/**
 * `sandbox.start` and `sandbox.resume`'s params, past the sandbox's ID (the Go side's `ResumeParams`).
 */
export interface HostResumeParams {
	readonly egress?: HostEgress;
	/**
	 * The sandbox's whole env from this boot on, an empty one being none: what its guest's env file holds once it runs. A
	 * host from before it ignores it, and boots the sandbox with the env it was last given.
	 */
	readonly env?: { readonly [name: string]: string };
	/** Public metadata of the sandbox's host-side Git signing key. */
	readonly gitSigning?: HostGitSigning;
	/** Explicitly clears any prior Git signing config on the sandbox when none applies. */
	readonly clearGitSigning?: boolean;
	/** Orders the boot's signing change (including clears) against newer sandbox.signing notifications. */
	readonly signingVersion?: number;
	/** Orders the boot's egress (its `egressRevision`); with one, no `egress` is the host's default, a clear. */
	readonly revision?: number;
	/**
	 * On `sandbox.start` (a cold boot): first move the sandbox onto the host's current images. Its own disk stays, its
	 * memory snapshot is dropped. `sandbox.resume` ignores it.
	 */
	readonly rebase?: boolean;
}

export interface HostEvent {
	readonly kind: string;
	readonly sandbox?: HostSandbox;
	/** Base64, for `exec.output`. */
	readonly stdout?: string;
	readonly stderr?: string;
	/** For `HOST_EVENT_EXEC_MORE`: how much of each stream there is to read now; absent, none. */
	readonly stdoutBytes?: number;
	readonly stderrBytes?: number;
	readonly at: number;
	/** For `egress`: a batch, at most 100 records or 2 seconds' worth. */
	readonly egress?: readonly HostEgressRecord[];
	/** For `signing`: a batch of host-side Git signing audit records. */
	readonly signing?: readonly HostSigningRecord[];
	/** For `sandbox.mounts` (`HOST_EVENT_MOUNTS`): the sandbox, and its mounts' statuses now. */
	readonly sandboxId?: string;
	readonly mounts?: readonly HostMountStatus[];
}

export interface HostMessage {
	readonly type:
		| "hello"
		| "welcome"
		| "heartbeat"
		| "usage"
		| "usage.ack"
		| "call"
		| "result"
		| "event"
		| "stream.close"
		| "stream.ack"
		| "mesh.peers"
		| string;
	readonly hello?: HostHello;
	readonly welcome?: HostWelcome;
	readonly heartbeat?: { readonly capacity: HostCapacity };
	/** For `usage`: one tick of the host's readings. */
	readonly usage?: HostUsageReport;
	readonly id?: string;
	readonly method?: string;
	readonly params?: unknown;
	/** On a call of Kantel's that changes something, its name for it (`HOST_FEATURES.operations`): carried out once. */
	readonly operationId?: string;
	/** On an operation asked again: the run of the host (`HostHello.run`) it was first sent to. */
	readonly run?: string;
	readonly result?: unknown;
	readonly error?: HostError;
	readonly event?: HostEvent;
	/** On an event: the call it is progress of. */
	readonly call?: string;
	readonly stream?: number;
	readonly reason?: string;
	/**
	 * For `stream.ack`: the bytes of a file or port stream its receiver has taken so far, the sandbox's of a write or of
	 * what a port is sent (host → Kantel), Kantel's reader's of a read or of what a port sends (Kantel → host). For `usage.ack` (Kantel → host): the `seq` of the newest
	 * usage tick taken, which covers every earlier one of the run.
	 */
	readonly acked?: number;
	/**
	 * For `mesh.peers` (Kantel to host, `HOST_FEATURES.mesh`): the whole list of the host's mesh peers, sent whenever a
	 * member of its pool joins, leaves, is revoked or reports a new key or endpoints. The host makes its peers match it;
	 * an empty list is no peers.
	 */
	readonly peers?: readonly HostMeshPeer[];
}

export const HostMethods = {
	create: "sandbox.create",
	/**
	 * `{ sandboxId, snapshotId, memory, export?, revision? }`. With `revision`, the sandbox's `egressRevision` as the stop
	 * was begun, a host that has taken a later one, as each boot's is, refuses it (`conflict`): a stop that comes after the
	 * run it was for never ends the next. A host from before ignores it.
	 */
	stop: "sandbox.stop",
	/**
	 * `start` and `resume` carry the boot's own `revision`, later than any before it. A host that has taken a later one
	 * refuses it (`conflict`), and a recovery (`reset`) once it has taken that one: its gateway gave up on it, and the
	 * sandbox has been booted, changed or published since. A host from before boots or resets it all the same.
	 */
	resume: "sandbox.resume",
	start: "sandbox.start",
	/**
	 * With `live`, of the source as it runs: a microVM's fork is refused (`conflict`) once its source has stopped, which
	 * without it (and on a host from before, which ignores it) is made from the source's newest snapshot there.
	 * With no `egress` and no `revision` the fork has its source's egress. With a `revision` alone it has the host's
	 * default, but on a host from before that, its source's: `{ revision }` as its `egress` says none to either.
	 */
	fork: "sandbox.fork",
	/** Replaces a sandbox's egress: `{ sandboxId, egress }` (null for the host's default). */
	egress: "sandbox.egress",
	/**
	 * `{ sandboxId, keepSnapshots?, exported?, tier?, admission?, unnamed?, revision? }`: the sandbox and its automatic snapshots go; with `tier`, only a
	 * sandbox of that tier (`not_found` otherwise, a host from before `sandboxMove` ignoring it). With `keepSnapshots` (the
	 * isolate an upgrade left once its microVM runs on another host, or a microVM moved to another host,
	 * `HOST_FEATURES.sandboxMove`) its snapshots stay, the sandbox's still. With `exported` (a move's operation ID) only
	 * the copy that move exported goes: `not_found` for one another move made since. With `admission` (what its create or
	 * fork was sent as) only the sandbox made for that placement goes, or one that names none: `not_found` for one made
	 * for another since, however late the delete comes or is carried out (`HOST_FEATURES.admissions`; a host from before
	 * ignores it); with `unnamed`, only one that names no placement. With `revision`, the sandbox's `egressRevision` as
	 * the delete was made, it is refused (`conflict`) once the sandbox has been booted since, as a stop is.
	 */
	delete: "sandbox.delete",
	get: "sandbox.get",
	list: "sandbox.list",
	exec: "sandbox.exec",
	/** `HostExecRef` (`execControl`): a command's `HostExecStatus`, or `not_found` once the host no longer knows it. */
	execGet: "sandbox.exec.get",
	/**
	 * `HostExecRef` (`execControl`): kills a running command and its process group; answered `{ killed }`, false for one
	 * that had already ended.
	 */
	execKill: "sandbox.exec.kill",
	/** `HostExecOutputParams` (`HOST_FEATURES.execOutput`): a part of a command's kept output, `HostExecOutput`. */
	execOutput: "sandbox.exec.output",
	fileRead: "sandbox.files.read",
	fileWrite: "sandbox.files.write",
	fileDelete: "sandbox.files.delete",
	/** `{ sandboxId, path, limit?, after? }`: a folder, or a page of it (`FilePage` in proto/files.go). */
	fileList: "sandbox.files.list",
	/** `HostProcessesParams` (`HOST_FEATURES.processes`): a running sandbox's busiest processes, `HostProcessList`. */
	processes: "sandbox.processes",
	snapshotList: "snapshot.list",
	snapshotSave: "snapshot.save",
	/** `HostSnapshotKeep` (`HOST_FEATURES.snapshotKeep`): a saved snapshot of another, answered as `snapshot.save`. */
	snapshotKeep: "snapshot.keep",
	snapshotDelete: "snapshot.delete",
	/** `{ snapshotId, path, limit?, after? }`: as `sandbox.files.list`, in a snapshot. */
	snapshotTree: "snapshot.tree",
	snapshotRead: "snapshot.read",
	/**
	 * `{ sandboxId, port, stream, acks? }`: a sandbox's port on a stream. With `acks`, Kantel's reader acks what it has
	 * taken (`stream.ack`) and the host stays within `FILE_STREAM_WINDOW_BYTES` of it, as for a file's read
	 * (`HostFileOpen.acks`); a host from before it did sends as fast as it can.
	 */
	portOpen: "port.open",
	hostUpdate: "host.update",
	/**
	 * Kantel to host (image patching): `{ sandboxId? }`, answered with the host's `HostImages` as they are now, and with
	 * a `sandboxId` that sandbox's `state` on the host.
	 */
	hostImages: "host.images",
	/**
	 * Kantel to a host from before warm pools were removed, which still reports warm machines: `{}`, the pools it should
	 * keep (none). A current host has no such method.
	 */
	legacyPools: "host.pools",
	/** `HostStickyCommitParams` (`HOST_FEATURES.stickyDisks`), answered `HostStickyCommitResult`. */
	stickyCommit: "sticky.commit",
	/** `{ diskId, version? }`: deletes that version of a sticky disk from the host, or all of them. Result `{}`. */
	stickyDelete: "sticky.delete",
	/** Kantel to host: a sandbox's protected values changed, `{ sandboxId, version }`; it drops its copy. Result `{}`. */
	secrets: "sandbox.secrets",
	/** Kantel to host (`HOST_FEATURES.sandboxEnv`): a sandbox's env replaced, `HostEnvParams`. Result `{ ok: true }`. */
	env: "sandbox.env",
	/** Kantel to host (`HOST_FEATURES.gitSigning`): a sandbox's Git signing config changed, `HostSigningParams`. Result `{}`. */
	signing: "sandbox.signing",
	/** Host to Kantel: `{ sandboxId }`, answered with `HostSecrets`, or `not_found` for a sandbox not on that host. */
	secretsFetch: "secrets.fetch",
	/**
	 * Host to Kantel: `{ sandboxId }`, answered with `HostEnvAnswer` (the sandbox's env as Kantel has it now), or
	 * `not_found` for a sandbox not on that host. A host applies `sandbox.env` from it, so a late notification can't put
	 * an older env back.
	 */
	envFetch: "env.fetch",
	/**
	 * Host to Kantel (`HOST_FEATURES.gitSigning`): `{ sandboxId }`, answered with `HostSigningKey`, or `not_found` for a
	 * sandbox not on that host. Held in host memory only.
	 */
	signingFetch: "signing.fetch",
	/** A file's bytes on a port stream, `HostFileOpen`; answered `{ size? }` once it is open. */
	fileOpen: "sandbox.files.open",
	/**
	 * `HOST_FEATURES.isolateUpgrade`: a create's params (`tier` `microvm`) for one of the host's isolates, which becomes
	 * that microVM with its files; with `HOST_FEATURES.isolateUpgradeFrom` its `from` too, one of the host's microVM
	 * snapshots. Answered with the microVM's `HostSandbox` and its `moved`.
	 */
	upgrade: "sandbox.upgrade",
	/** `HOST_FEATURES.isolateFreeze`: `{ sandboxId, operationId, waitMs? }`, answered `{ ok }`. */
	upgradeFreeze: "sandbox.upgrade.freeze",
	upgradeThaw: "sandbox.upgrade.thaw",
	/**
	 * `HOST_FEATURES.isolateUpgrade`: `{ sandboxId, operationId }`, answered `{ state: "done", sandbox }` or
	 * `{ state: "failed", error }` once any upgrade of it under way has ended; one never finished is rolled back.
	 */
	upgradeSettle: "sandbox.upgrade.settle",
	/**
	 * `{ sandboxId, archive, target, realTarget? }` (`HOST_FEATURES.filesExtract`): the tar at `archive` extracted into
	 * the directory `target` by the host's own code, as the sandbox's root, files owned by its user, then deleted.
	 * Answered `{}`. With `realTarget`, a link at `target` or above it is refused rather than followed, by guest agents
	 * that report `GUEST_FEATURES.extractRealTarget`: an older one, or an older host, ignores it, so whoever needs it
	 * requires that feature first (a create's `guestFeatures`, on a host with `HOST_FEATURES.guestFeatures`).
	 */
	fileExtract: "sandbox.files.extract",
	/** Kantel to host, `HostFilePart` with `offset` and `data` (base64, at most `FILE_PART_CALL_MAX_BYTES`): answered `{ size }`. */
	filePart: "sandbox.files.part",
	/**
	 * Kantel to host, `HostFilePart` with `size`, `sha256` and `mode`: the upload checked and moved over `path`, answered
	 * `{ size, mode }` (mode in octal). A failed check is `invalid` and discards it; one unknown is `conflict` unless `path`
	 * already has that size and SHA-256.
	 */
	fileComplete: "sandbox.files.complete",
	/** Kantel to host, `HostFilePart`: the upload discarded, answered `{}`. */
	fileAbort: "sandbox.files.abort",
	/**
	 * Host to Kantel: `{ sandboxId, bucketSourceId }`, answered with `HostBucketSource`, or `not_found` unless the
	 * sandbox is on that host and mounts that bucket source.
	 */
	bucketFetch: "bucket.fetch",
	/**
	 * Host to Kantel: `HostDiskLocateParams`, answered with `HostDiskLocateResult`; `not_found` for a version Kantel
	 * doesn't have or the host may not have, `not_supported` when Kantel can't sign grants.
	 */
	diskLocate: "disk.locate",
	/** Kantel to host (`HOST_FEATURES.diskSync`): `HostDiskFetchParams`, answered `{}` once the fetch has started. */
	diskFetch: "disk.fetch",
	/** Kantel to host: `HostMountsRefresh`, answered with the sandbox's `HostMountStatus[]`. */
	mountsRefresh: "sandbox.mounts.refresh",
	/** Builds a template snapshot: `HostTemplateBuild`, answered with `HostTemplateBuilt`. */
	templateBuild: "template.build",
	/** Deletes a template snapshot's directory, `{ snapshotId }`, and nothing else. Result `{ ok: true }`. */
	templateDelete: "template.delete",
	/** `HostSandboxExportParams` (`HOST_FEATURES.sandboxMove`), answered `HostSandboxExportResult`. */
	sandboxExport: "sandbox.export",
	/** `HostSandboxExportDeleteParams` (`HOST_FEATURES.sandboxMove`), answered `{}`. */
	sandboxExportDelete: "sandbox.export.delete",
	/** `HostSandboxImportParams` (`HOST_FEATURES.sandboxMove`), answered with the sandbox's `HostSandbox`. */
	sandboxImport: "sandbox.import",
	/**
	 * `HostSandboxExportParams` (`HOST_FEATURES.sandboxMove`), a move rolled back: that version's import of the sandbox
	 * ends on the target for good, a sandbox it made there is deleted, and no `sandbox.import` of it still under way makes
	 * it after. Answered `{}`.
	 */
	sandboxImportCancel: "sandbox.import.cancel",
	/** `HostSandboxMemoryParams` (`HOST_FEATURES.sandboxMoveMemory`), answered `HostSandboxMemory`. */
	sandboxMemory: "sandbox.memory",
} as const;

/**
 * The event of a `sandbox.egress`, `.env` or `.signing` call whose host has the change, an egress's rules in force: its
 * answer waits only for the sandbox's guest. The host sees to that from then on, though the call fails or the host
 * restarts. One from before it says nothing until its answer.
 */
export const HOST_EVENT_TAKEN = "change.taken";

/** An event a host sends when a sandbox's mounts change status after its create answered: `HostSandbox.mounts`. */
export const HOST_EVENT_MOUNTS = "sandbox.mounts";

export type HostMethod = (typeof HostMethods)[keyof typeof HostMethods];

/**
 * A template's image: a Kantel base image, which the host pulls by digest from its operator's registry
 * (`templateRegistry`), never building one.
 */
interface HostTemplateBase {
	/** The base image's name, such as `kantel/sandbox`: a repository path, with no registry, tag or digest. */
	readonly baseImage: string;
	/** Absent while the default base's channel has no published digest: the host's own sandbox image. */
	readonly baseDigest?: string;
}

/**
 * A template's custom image, built or pulled in a build microVM (`HOST_FEATURES.templateImages`). `scope` is the
 * template, its version and its rebuild (`<templateId>@<version>#<epoch>`): a rebuild builds or pulls it again.
 */
export type HostTemplateImage =
	| { readonly kind: "dockerfile"; readonly dockerfile: string; readonly scope: string }
	| { readonly kind: "image"; readonly ref: string; readonly scope: string };

/** How a sandbox made from a template boots, on `sandbox.create` (microVMs only). */
export interface HostTemplateBoot extends HostTemplateBase {
	/**
	 * Its custom image; a fresh boot boots the root filesystem `rootfsKey` names, which a build on the host made (a
	 * create never builds one).
	 */
	readonly image?: HostTemplateImage;
	/** The image's root filesystem on the host (`images/templates/<key>.ext4`); absent, the host works it out. */
	readonly rootfsKey?: string;
	/** Run as root in a sandbox booted fresh (no `snapshot`), once it has its identity. */
	readonly setup?: string;
	/**
	 * A template snapshot on that host (`template.build`'s `ref`) to restore, only when it was built with the create's
	 * vCPUs and memory (its `size`'s, or its custom shape's); absent, or built as another machine, the image boots fresh.
	 */
	readonly snapshot?: string;
}

/**
 * `template.build`: the base image booted once, its setup run as root, snapshotted as `snapshotId`. The host admits it
 * against its memory budget and free disk, refusing it (`capacity`) while its sandboxes and other builds leave too
 * little, and counts it in its reports' free memory and disk, naming it (`HostCapacity.builds`), until its machine has
 * gone.
 */
export interface HostTemplateBuild extends HostTemplateBase {
	readonly snapshotId: string;
	/** Its custom image, built in a build microVM under `egress` and the operator's registries; absent, the base. */
	readonly image?: HostTemplateImage;
	readonly setup?: string;
	readonly env?: { readonly [name: string]: string };
	readonly vcpus: number;
	readonly memoryMiB: number;
	/** The disk a create of the vCPUs and memory gets on the host: its named size's, or its custom shape's (`diskFor`). */
	readonly diskGiB: number;
	readonly keyHash: string;
	/** The build's way out while its setup runs: the template's grants. */
	readonly egress?: HostEgress;
	/** The account the template is of. */
	readonly owner?: string;
	/**
	 * Makes a custom image's build a copy of an entry built on another host (`HOST_FEATURES.templateImageCopies`), over
	 * only that entry's image: the root filesystem its build made (`HostTemplateBuilt.rootfsKey`) and the digest it named.
	 * Absent: a root filesystem no peer holds is built or pulled on the host.
	 */
	readonly copy?: HostTemplateCopy;
}

/** The image a copy of a custom image's template snapshot is over (`HostTemplateBuild.copy`). */
export interface HostTemplateCopy {
	readonly rootfsKey: string;
	readonly imageDigest: string;
}

/** `template.build`'s answer: `ref` names the snapshot on its host. */
export interface HostTemplateBuilt {
	readonly ref: string;
	/** The pulled base's image ID; for a custom image, its resolved digest (a reference's) or built image ID. */
	readonly imageDigest?: string;
	/** A custom image's root filesystem on the host, which a create's fresh boot names (`HostTemplateBoot.rootfsKey`). */
	readonly rootfsKey?: string;
	/** A custom image's provenance: its kind, and the Dockerfile's digest or the reference pulled. */
	readonly source?: "dockerfile" | "image";
	readonly dockerfileDigest?: string;
	readonly imageRef?: string;
	readonly sizeBytes: number;
	readonly timings?: { readonly [step: string]: number };
	/** What it was made on, as a snapshot's are (`HostSnapshot.cpu`, `runtime`); absent from a host from before. */
	readonly cpu?: HostCpuFingerprint;
	readonly runtime?: string;
}

/** A binary frame: the stream ID, then the payload. */
export function encodeStreamFrame(stream: number, payload: Uint8Array): Uint8Array {
	const frame = new Uint8Array(4 + payload.byteLength);
	new DataView(frame.buffer).setUint32(0, stream >>> 0, false);
	frame.set(payload, 4);
	return frame;
}

export function decodeStreamFrame(
	frame: Uint8Array,
): { readonly stream: number; readonly payload: Uint8Array } | undefined {
	if (frame.byteLength < 4) return undefined;
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	return { stream: view.getUint32(0, false), payload: frame.subarray(4) };
}

/** Whether a value read off the socket is a message at all; the fields are the sender's to get right. */
export function parseHostMessage(text: string): HostMessage | undefined {
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
			return undefined;
		}
		return value as HostMessage;
	} catch {
		return undefined;
	}
}
