package proto

// Methods.
const (
	MethodCreate = "sandbox.create"
	// MethodUpgrade makes an isolate a microVM with the same ID (FeatureIsolateUpgrade).
	MethodUpgrade = "sandbox.upgrade"
	// MethodUpgradeFreeze, MethodUpgradeThaw (FeatureIsolateFreeze) and MethodUpgradeSettle (FeatureIsolateUpgrade):
	// UpgradeRef.
	MethodUpgradeFreeze = "sandbox.upgrade.freeze"
	MethodUpgradeThaw   = "sandbox.upgrade.thaw"
	MethodUpgradeSettle = "sandbox.upgrade.settle"
	MethodStop          = "sandbox.stop"
	MethodResume        = "sandbox.resume"
	MethodStart         = "sandbox.start"
	MethodFork          = "sandbox.fork"
	MethodDelete        = "sandbox.delete"
	MethodGet           = "sandbox.get"
	MethodList          = "sandbox.list"
	MethodExec          = "sandbox.exec"
	// MethodExecGet (Kantel → host, ExecRef; FeatureExecControl) answers a command's ExecStatus by its CommandID.
	MethodExecGet = "sandbox.exec.get"
	// MethodExecKill (Kantel → host, ExecRef; FeatureExecControl) kills a running command by its CommandID, and its
	// process group; answered ExecKilled.
	MethodExecKill = "sandbox.exec.kill"
	// MethodExecOutput (Kantel → host, ExecOutputParams; FeatureExecOutput) answers a part of a command's kept output,
	// ExecOutput.
	MethodExecOutput = "sandbox.exec.output"
	MethodFileRead   = "sandbox.files.read"
	MethodFileWrite  = "sandbox.files.write"
	MethodFileDelete = "sandbox.files.delete"
	MethodFileList   = "sandbox.files.list"
	// MethodProcesses (Kantel → host, ProcessesParams; FeatureProcesses) answers a running sandbox's ProcessList.
	MethodProcesses    = "sandbox.processes"
	MethodSnapshotList = "snapshot.list"
	MethodSnapshotSave = "snapshot.save"
	// MethodSnapshotKeep (Kantel → host, SnapshotParams: snapshotId, from, name; FeatureSnapshotKeep) makes snapshotId
	// a saved snapshot of what snapshot from holds, which stays as it was; answered with the new SnapshotInfo.
	MethodSnapshotKeep = "snapshot.keep"
	MethodSnapshotDel  = "snapshot.delete"
	MethodSnapshotTree = "snapshot.tree"
	MethodSnapshotRead = "snapshot.read"
	MethodPortOpen     = "port.open"
	MethodHostUpdate   = "host.update"
	// MethodHostImages (Kantel → host, HostImagesParams; FeatureImagePatching) answers the host's HostImages as they
	// are now, which a hello's facts can be behind: a restart on latest asks it before stopping the sandbox.
	MethodHostImages = "host.images"
	// MethodEgress replaces a sandbox's egress (ResumeParams: sandboxId, egress; null egress is the host's default). Its
	// rules are in force as soon as the host has it; the answer comes once a running guest trusts the certificates in
	// force too (EventTaken says that only that is left), and an error says that one of the two failed.
	MethodEgress = "sandbox.egress"
	// MethodSecrets (Kantel → host, SecretsParams) says a sandbox's protected variables changed; the result is {}.
	MethodSecrets = "sandbox.secrets"
	// MethodEnv (Kantel → host, EnvParams; FeatureSandboxEnv) replaces a sandbox's env, and a running microVM's env file.
	MethodEnv = "sandbox.env"
	// MethodSecretsFetch (host → Kantel, SecretsFetch) answers a SecretsTable.
	MethodSecretsFetch = "secrets.fetch"
	// MethodEnvFetch (host → Kantel, SandboxRef) answers an EnvAnswer: the sandbox's env as Kantel has it now. A
	// sandbox.env is applied from it, not from its own params, so however late a notification lands, the env applied
	// is the newest. A Kantel from before answers ErrUnsupported, and the params' env is applied.
	MethodEnvFetch = "env.fetch"
	// MethodSigning (Kantel -> host, SigningParams; FeatureGitSigning) updates or clears a sandbox's Git signing key;
	// the result is {"ok": true}.
	MethodSigning = "sandbox.signing"
	// MethodSigningFetch (host -> Kantel, SandboxRef; FeatureGitSigning) answers a SigningKey.
	MethodSigningFetch = "signing.fetch"
	// MethodFileOpen (Kantel → host, FileOpenParams) streams a file's bytes on a port stream (FeatureFileStreams).
	MethodFileOpen = "sandbox.files.open"
	// MethodFileExtract (Kantel → host, FileExtractParams) extracts a tar in a sandbox into a directory with the host's
	// own code (FeatureFilesExtract); the result is {}.
	MethodFileExtract = "sandbox.files.extract"
	// MethodFilePart, MethodFileComplete and MethodFileAbort (Kantel → host, FilePartParams; FeatureFileParts) write a
	// file in parts: see FilePartParams.
	MethodFilePart     = "sandbox.files.part"
	MethodFileComplete = "sandbox.files.complete"
	MethodFileAbort    = "sandbox.files.abort"
	// MethodTemplateBuild (TemplateBuildParams) answers a TemplateBuildResult.
	MethodTemplateBuild = "template.build"
	// MethodTemplateDelete (TemplateDeleteParams) deletes a template snapshot; the result is {"ok": true}.
	MethodTemplateDelete = "template.delete"
	// MethodMountsRefresh (Kantel → host, MountsRefreshParams) lists a sandbox's bucket mounts again now.
	MethodMountsRefresh = "sandbox.mounts.refresh"
	// MethodBucketResolve (host → Kantel, BucketResolveParams) answers a BucketSource (HostMethods.bucketFetch).
	MethodBucketResolve = "bucket.fetch"
	// MethodDiskLocate (host → Kantel, DiskLocateParams) answers a DiskLocateResult.
	MethodDiskLocate = "disk.locate"
	// MethodDiskFetch (Kantel → host, DiskFetchParams; FeatureDiskSync) answers {} once the fetch has started.
	MethodDiskFetch = "disk.fetch"
	// MethodStickyCommit (Kantel → host, StickyCommitParams; FeatureStickyDisks) answers a StickyCommitResult.
	MethodStickyCommit = "sticky.commit"
	// MethodStickyDelete (Kantel → host, StickyDeleteParams; FeatureStickyDisks) answers {}.
	MethodStickyDelete = "sticky.delete"
	// MethodSandboxExport (Kantel → host, SandboxExportParams; FeatureSandboxMove) answers a SandboxExportResult.
	MethodSandboxExport = "sandbox.export"
	// MethodSandboxExportDelete (Kantel → host, SandboxExportDeleteParams; FeatureSandboxMove) answers {}.
	MethodSandboxExportDelete = "sandbox.export.delete"
	// MethodSandboxImport (Kantel → host, SandboxImportParams; FeatureSandboxMove) answers the sandbox's SandboxInfo.
	MethodSandboxImport = "sandbox.import"
	// MethodSandboxImportCancel (Kantel → host, SandboxExportParams; FeatureSandboxMove) answers {}.
	MethodSandboxImportCancel = "sandbox.import.cancel"
	// MethodSandboxMemory (Kantel → host, SandboxMemoryParams; FeatureSandboxMoveMemory) answers a SandboxMemoryInfo.
	MethodSandboxMemory = "sandbox.memory"
)
