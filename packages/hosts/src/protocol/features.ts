/**
 * What a host can do beyond version 1 of the protocol as first released, each by the name it reports it with.
 */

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
	 * root filesystem from an image (Docker there, which pulls and exports it). A host without it is never sent a
	 * template: one that predates them would drop `template` and boot the default image as if it had made the sandbox
	 * from it.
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
	 * `sandbox.exec.output` with `last` (`HostExecOutputParams.last`): reads a stream's tail (the last `last` bytes,
	 * or all of a shorter one) in one call. A host whose sandbox runs an older guest agent falls back to a second guest
	 * read. Without it, Kantel reads from offset 0 first to learn the size and makes a second host call for long streams.
	 */
	execOutputTail: "exec-output-tail",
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
	 * A `sandbox.files.read` of a part reads more parts too, of other files (`also`), each answered in its `also`: an
	 * upgrade's copy reads an isolate's small files many to a call. Without it, a call each.
	 */
	readsTogether: "reads-together",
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
	/**
	 * `sandbox.files.write` and a `sandbox.files.open` to write take `ifAbsent`: the file is put in place only where
	 * nothing is, in one step, and refused else (`HostErrorCode` `exists`, or `conflict` for a directory). A sandbox whose
	 * guest agent is from before it is `unsupported`. A host without it would drop `ifAbsent` and replace what is there, so
	 * it is never sent one (`needsOf`).
	 */
	fileIfAbsent: "file-if-absent",
} as const;
