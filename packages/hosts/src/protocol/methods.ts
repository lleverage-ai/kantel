/**
 * Every call either side makes of the other, with its params and its answer.
 */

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
	 * `{ sandboxId, keepSnapshots?, exported?, tier?, admission?, unnamed?, revision? }`: the sandbox and its automatic
	 * snapshots go; with `tier`, only a sandbox of that tier (`not_found` otherwise, a host from before `sandboxMove`
	 * ignoring it). With `keepSnapshots` (the isolate an upgrade left once its microVM runs on another host, or a
	 * microVM moved to another host, `HOST_FEATURES.sandboxMove`) its snapshots stay, the sandbox's still. With
	 * `exported` (a move's operation ID) only the copy that move exported goes: `not_found` for one another move made
	 * since. With `admission` (what its create or fork was sent as) only the sandbox made for that placement goes, or
	 * one that names none: `not_found` for one made for another since, however late the delete comes or is carried out
	 * (`HOST_FEATURES.admissions`; a host from before ignores it); with `unnamed`, only one that names no placement.
	 * With `revision`, the sandbox's `egressRevision` as the delete was made, it is refused (`conflict`) once the
	 * sandbox has been booted since, as a stop is.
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
	/**
	 * `{ sandboxId, path, offset?, length?, also? }`. With a `length`, `also` (`HOST_FEATURES.readsTogether`) is up to 256
	 * more parts to read in the one call (`{ path, offset, length }`, of other files too), 2 MiB with the first; its
	 * answer's `also` has each's `data` and `fileSize`, in order.
	 */
	fileRead: "sandbox.files.read",
	/**
	 * With `admission`, as `sandbox.files.extract` and `sandbox.exec` take it: the placement it is for
	 * (`PlacementRecord.admission`), refused (`conflict`) by a microVM made for another under the same ID since. An older
	 * host ignores it. With `ifAbsent` (`HOST_FEATURES.fileIfAbsent`), only where nothing is.
	 */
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
	/**
	 * `HOST_FEATURES.isolateFreeze`: `{ sandboxId, operationId, waitMs? }`, answered `{ ok }`. An operation thawed is over:
	 * its freeze, come late, is refused (`conflict`) from then on, but by an older host, which it holds.
	 */
	upgradeFreeze: "sandbox.upgrade.freeze",
	upgradeThaw: "sandbox.upgrade.thaw",
	/**
	 * `HOST_FEATURES.isolateUpgrade`: `{ sandboxId, operationId }`, answered `{ state: "done", sandbox }` or
	 * `{ state: "failed", error }` once any upgrade of it under way has ended; one never finished is rolled back.
	 */
	upgradeSettle: "sandbox.upgrade.settle",
	/**
	 * `{ sandboxId, archive, target, realTarget?, admission?, linkWorkspace? }` (`HOST_FEATURES.filesExtract`): the tar
	 * at `archive` extracted into the directory `target` by the host's own code, as the sandbox's root, files owned by
	 * its user, then deleted. Answered `{ ok, linked? }`. With `realTarget`, a link at `target` or above it is refused
	 * rather than followed, by guest agents that report `GUEST_FEATURES.extractRealTarget`: an older one, or an older
	 * host, ignores it, so whoever needs it requires that feature first (a create's `guestFeatures`, on a host with
	 * `HOST_FEATURES.guestFeatures`). With `linkWorkspace`, the guest agent then makes `/workspace` a link to `target`,
	 * and `linked` says it did: an older one, or an older host, ignores it, and answers without.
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

export type HostMethod = (typeof HostMethods)[keyof typeof HostMethods];
