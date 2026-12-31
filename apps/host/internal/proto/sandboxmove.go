package proto

import "fmt"

// FeatureSandboxMove: a stopped microVM sandbox moves to another host in its pool (docs/design/disk-store.md, "Moving
// a sandbox to another host"). Its disk and sticky drives are a disk store object, kind DiskKindSandbox, its ID the
// sandbox's, one version for each export (the move's operation ID): sandbox.export (SandboxExportParams) on its host
// makes that version, clones of its files under sandbox-exports/<id>/<version>/ and their maps, which the host then
// serves to its mesh peers; sandbox.import (SandboxImportParams) on the target fetches it and makes the sandbox there,
// stopped, with the same ID, to start as any other; sandbox.export.delete drops a version; sandbox.import.cancel
// (SandboxExportParams, a move rolled back) ends a version's import on the target for good, deleting a sandbox it made
// there, and no sandbox.import of that version still under way makes it after. A delete of the sandbox drops its
// exports too, and on the target an import under way. It comes with FeatureSnapshotSync, on the microVM tier.
const FeatureSandboxMove = "sandbox-move"

// FeatureSandboxMoveRunning: a running microVM sandbox moves too, with a restart (docs/design/disk-store.md, "Moving a
// sandbox to another host", with a restart). Its host exports it while it runs (SandboxExportParams.Live: its files
// cloned at once, a crash-consistent copy) as a version of its own, which the target fetches and keeps staged
// (SandboxImportParams.Stage); the sandbox is then stopped without its memory and exported again over that first version
// (SandboxExportParams.Base: its maps made from the first's, FIEMAP telling the blocks written since), and the target
// fetches the second version over its staged first (SandboxImportParams.Base), only the blocks that differ, and makes
// the sandbox from it. It comes with FeatureSandboxMove.
const FeatureSandboxMoveRunning = "sandbox-move-running"

// FeatureSandboxMoveMemory: a microVM sandbox moves with its memory, between hosts whose CPU and runtime fingerprints
// match (docs/design/disk-store.md, "Moving a sandbox to another host", keeping memory). sandbox.memory
// (SandboxMemoryParams) says what a move of it would carry: the portable runtime its memory is of and its size. A
// running sandbox's move stops it keeping its memory (StopParams.Memory with Export); then sandbox.export with Memory
// also makes the same version of the object DiskKindSandboxMemory/SandboxID, whose parts are SandboxMemoryParts (its
// memory file, and the files on its bundle drives, which its guest has mounted) and whose small file is the machine's
// state (SandboxStateFile). sandbox.import with Memory fetches that version before the disk's, and makes the sandbox
// stopped with its memory, so its start restores it. It comes with FeatureSandboxMoveRunning.
const FeatureSandboxMoveMemory = "sandbox-move-memory"

// A moved sandbox's parts (DiskKindSandbox): its disk, and its sticky drives' files, each block-mapped, in this order
// in its manifest. A drive with no disk on it is an empty file.
const (
	SandboxPartDisk    = "disk"
	SandboxPartSticky0 = "sticky0"
	SandboxPartSticky1 = "sticky1"
)

// SandboxPartMemory is a moved sandbox's memory file among its memory's parts (DiskKindSandboxMemory).
const SandboxPartMemory = "mem"

// SandboxMemoryBundles is how many bundle drives a sandbox moved with its memory may have: its memory's parts are
// its memory file and one for each (SandboxMemoryParts), an empty file for a drive with nothing on it.
const SandboxMemoryBundles = 8

// SandboxMemoryParts are a moved sandbox's memory's parts (DiskKindSandboxMemory), in its manifest's order: its
// memory file, then the files on its bundle drives, bundle0 to bundle7.
var SandboxMemoryParts = func() []string {
	out := []string{SandboxPartMemory}
	for i := range SandboxMemoryBundles {
		out = append(out, fmt.Sprintf("bundle%d", i))
	}
	return out
}()

// SandboxStateFile names the machine's state (Firecracker's) among a moved sandbox's memory's small files.
const SandboxStateFile = "state"

// SandboxRecordFile names a moved sandbox's record among its small files: its host's record of it (its size, env,
// egress, mounts, sticky disks and root image), which the target makes its own.
const SandboxRecordFile = "record"

// SandboxExportParams is sandbox.export (FeatureSandboxMove): the stopped sandbox's disk and sticky drives cloned as
// version Version (a valid ID, Kantel's for the move) of the object DiskKindSandbox/SandboxID, and mapped. Sent again,
// it answers the version it made. ErrConflict unless the sandbox is stopped, or with Live running or stopped.
type SandboxExportParams struct {
	SandboxID string `json:"sandboxId"`
	Version   string `json:"version"`
	// Live (FeatureSandboxMoveRunning) exports a running sandbox too: its files cloned at once while it runs, a
	// crash-consistent copy (where the file system has no reflinks, a copy the next version's maps put right).
	Live bool `json:"live,omitempty"`
	// Base (FeatureSandboxMoveRunning) is an earlier version of the sandbox's exports here: each part's map is made from
	// that version's, so only the blocks written since it are read (FIEMAP).
	Base string `json:"base,omitempty"`
	// Memory (FeatureSandboxMoveMemory) exports a sandbox stopped with its memory with that memory too: the same
	// version of DiskKindSandboxMemory/SandboxID. ErrConflict for a sandbox stopped without memory.
	Memory bool `json:"memory,omitempty"`
}

// SandboxExportResult is what sandbox.export made: the version's map digest (its manifest's) and the bytes its files
// take on the host's disk; with Memory, its memory's map digest and the bytes those files take, beside.
type SandboxExportResult struct {
	MapDigest            string `json:"mapDigest"`
	AllocatedBytes       int64  `json:"allocatedBytes"`
	MemoryMapDigest      string `json:"memoryMapDigest,omitempty"`
	MemoryAllocatedBytes int64  `json:"memoryAllocatedBytes,omitempty"`
}

// SandboxMemoryParams is sandbox.memory (FeatureSandboxMoveMemory): what a move of the sandbox with its memory would
// carry, answered with a SandboxMemoryInfo.
type SandboxMemoryParams struct {
	SandboxID string `json:"sandboxId"`
}

// SandboxMemoryInfo is sandbox.memory's answer. Memory says whether the sandbox has memory to move: it runs, or it
// was stopped keeping it. Runtime is the portable runtime its memory is of (HostRuntime.Runtime: only a host with
// that runtime among its own and the same CPU restores it), empty when that can't be told. Bytes is the memory a move
// would copy: a running machine's resident memory (the guest memory it has touched; the rest is zero, and a fetch
// skips zero blocks), else its memory file's allocated bytes. Refused says why its memory can't move even so (more
// bundle drives than SandboxMemoryBundles), empty when it can.
type SandboxMemoryInfo struct {
	Memory  bool   `json:"memory"`
	Runtime string `json:"runtime,omitempty"`
	Bytes   int64  `json:"bytes"`
	Refused string `json:"refused,omitempty"`
}

// SandboxExportDeleteParams is sandbox.export.delete (FeatureSandboxMove): that version of the sandbox's exports, or
// with no Version every one, deleted; the sandbox stays. Answered {}.
type SandboxExportDeleteParams struct {
	SandboxID string `json:"sandboxId"`
	Version   string `json:"version,omitempty"`
}

// SandboxImportParams is sandbox.import (FeatureSandboxMove): version Version of DiskKindSandbox/SandboxID fetched
// from the hosts that hold it (what disk.locate would answer this host: MapDigest, Holders, Grant), its root image put
// in place first (a host image version from its release, a template's root filesystem from a peer), and made a
// stopped sandbox here with the same ID. Answered with its SandboxInfo once it is here: a call that ends first leaves
// the fetch going on, and the same call again waits for it. ErrConflict when a sandbox of that ID is here already, but
// one this version made; a delete of the ID ends it.
type SandboxImportParams struct {
	SandboxID string       `json:"sandboxId"`
	Version   string       `json:"version"`
	MapDigest string       `json:"mapDigest"`
	Holders   []DiskHolder `json:"holders"`
	Grant     string       `json:"grant"`
	// Stage (FeatureSandboxMoveRunning) fetches the version and keeps it staged rather than making the sandbox: a running
	// sandbox's first copy, for a later version to start from (Base). Answered {} once it is here.
	Stage bool `json:"stage,omitempty"`
	// Base (FeatureSandboxMoveRunning) is a version of the sandbox staged here (Stage) that each part's fetch starts
	// from: only the blocks that differ are fetched. It goes once this version is made the sandbox.
	Base string `json:"base,omitempty"`
	// Memory (FeatureSandboxMoveMemory) is where the same version of DiskKindSandboxMemory/SandboxID is (what
	// disk.locate would answer this host for it): fetched first, the sandbox is made stopped with its memory, and its
	// start restores it.
	Memory *SandboxImportMemory `json:"memory,omitempty"`
}

// SandboxImportMemory is where a moved sandbox's memory is, for its import (SandboxImportParams.Memory).
type SandboxImportMemory struct {
	MapDigest string       `json:"mapDigest"`
	Holders   []DiskHolder `json:"holders"`
	Grant     string       `json:"grant"`
}
