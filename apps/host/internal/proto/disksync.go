package proto

import "fmt"

// FeatureDiskSync: the host fetches disk versions from its mesh peers (docs/design/disk-store.md, "2c. Peer sync"):
// it takes disk.fetch (DiskFetchParams) for sticky disks, and a create attaching a sticky disk version it doesn't hold
// starts on its newest and fetches that one in the background. It needs FeatureMesh and FeatureStickyDisks.
const FeatureDiskSync = "disk-sync"

// FeatureRootfsSync: templates' root filesystems are disk store objects on the host (docs/design/disk-store.md, "Phase
// 3 notes"), kind DiskKindRootfs, each its key (TemplateBoot.RootfsKey) in one version, "1": the host makes each one's
// block map, lists those with a map in Capacity.Holdings, serves them to its mesh peers with their records, and takes
// disk.fetch for them. It comes with FeatureDiskSync, on the microVM tier.
const FeatureRootfsSync = "rootfs-sync"

// FeatureTemplateSync: template snapshots are disk store objects on the host (docs/design/disk-store.md, "Phase 3
// notes"), kind DiskKindTemplate, each its snapshot ID (TemplateBuildParams.SnapshotID) in one version, "1", whose
// disk and memory are its parts (each block-mapped, its manifest the version's map) and whose state, meta and drive
// counts go whole: the host maps each one's parts, lists those with maps in Capacity.Holdings with what each was made
// on (ObjectVersionHolding.CPU and Runtime), serves them to its mesh peers, and a template.build first fetches the
// snapshot from a peer whose copy restores on this host's CPU and runtime (disk.locate answers only those), booting it
// only when none has one. It comes with FeatureRootfsSync, on the microVM tier.
const FeatureTemplateSync = "template-sync"

// FeatureTemplateImageCopies: a template.build of a custom image with Copy (TemplateBuildParams.Copy) is a copy of an
// entry another host built: its root filesystem is only the one Copy names, with the digest Copy names, held here or
// fetched from a peer, never built or pulled again (which might make another image under the same key), so whatever
// snapshot the build fetches or boots is over the entry's image. It comes with FeatureTemplateSync.
const FeatureTemplateImageCopies = "template-image-copies"

// FeatureSnapshotSync: saved snapshots are disk store objects on the host (docs/design/disk-store.md, "Phase 3
// notes"), kind DiskKindSnapshot, each its snapshot ID (a ref's), in two versions, one for each of its block-mapped
// files: SnapshotDiskVersion (disk.ext4, with its record beside it) and SnapshotMemoryVersion (mem, with the machine's
// state). The host maps each saved snapshot's files, lists those with maps in Capacity.Holdings, serves them to its
// mesh peers, and takes disk.fetch for a snapshot's disk version: it makes sure it has the root image the disk is a
// layer over first, and fetches the memory too only when its CPU and runtime fingerprints match the snapshot's (else
// its copy boots on its disk). The files on its machine's drives are versions too (SnapshotBundleVersion,
// SnapshotStickyVersion), which a host with this feature serves when it has them and fetches for its copies, its
// memory only after them. It comes with FeatureDiskSync, on the microVM tier.
const FeatureSnapshotSync = "snapshot-sync"

// FeatureFetchBytes: each fetch the host reports (Capacity.Fetches) has the bytes it has read so far (FetchProgress.Bytes),
// which move on as a block's bytes arrive, before it is whole. A move's sandbox.import waits while its target's fetch
// moves, and is given up only once it stalls, where without it the import is given up after a fixed time. It comes
// with FeatureSandboxMove.
const FeatureFetchBytes = "fetch-bytes"

// Kinds of disk store object (DiskLocateParams.Kind, Capacity.Holdings): a sticky disk's versions, a template's root
// filesystem, a template snapshot, a saved snapshot, and a sandbox being moved (FeatureSandboxMove).
const (
	DiskKindSticky   = "sticky"
	DiskKindRootfs   = "rootfs"
	DiskKindTemplate = "template"
	DiskKindSnapshot = "snapshot"
	DiskKindSandbox  = "sandbox"
	// DiskKindSandboxMemory is a moved sandbox's memory (FeatureSandboxMoveMemory), a version for each export that
	// keeps it, the same as its disk's.
	DiskKindSandboxMemory = "sandbox-memory"
)

// A saved snapshot's versions as a disk store object (DiskKindSnapshot): its disk, and its memory.
const (
	SnapshotDiskVersion   = "disk"
	SnapshotMemoryVersion = "memory"
)

// A saved snapshot's drives are versions of it too, one for each file on a drive of its machine: SnapshotBundleVersion(i)
// is the bundle image on bundle drive i (bundle0, bundle1, ...), as its machine had it when its memory was taken;
// SnapshotStickyVersion(k) is its clone of the sticky disk on sticky drive k (sticky0, sticky1). A host fetches a
// copy's sticky clones so a sandbox made from it has its sticky disks, and its bundle images when it restores its
// memory, which it fetches only once every drive is here: the guest has those files mounted.
func SnapshotBundleVersion(i int) string { return fmt.Sprintf("bundle%d", i) }

// SnapshotStickyVersion is a saved snapshot's clone of the sticky disk on sticky drive k (SnapshotBundleVersion).
func SnapshotStickyVersion(k int) string { return fmt.Sprintf("sticky%d", k) }

// ObjectHolding is the versions of one disk store object a host holds (Capacity.Holdings).
type ObjectHolding struct {
	ObjectID string                 `json:"objectId"`
	Versions []ObjectVersionHolding `json:"versions"`
}

// ObjectVersionHolding is one version a host holds, with its block map's digest (a version is listed only once it has
// one), the bytes it takes on the host's disk, and the pool the host made it in (built it, or began fetching it), as
// Welcome.PoolID said then: a copy made in one pool is offered only there, wherever its host moves. Absent from a copy
// made before the host kept it, or while no welcome had named a pool.
//
// A template snapshot's (DiskKindTemplate) also says what its memory was made on, as TemplateBuildResult does: its CPU
// and its portable runtime. Only a host with the same CPU and that runtime among its own restores it.
type ObjectVersionHolding struct {
	Version        string          `json:"version"`
	MapDigest      string          `json:"mapDigest"`
	AllocatedBytes int64           `json:"allocatedBytes"`
	Pool           string          `json:"pool,omitempty"`
	CPU            *CPUFingerprint `json:"cpu,omitempty"`
	Runtime        string          `json:"runtime,omitempty"`
	// Copy marks a saved snapshot's version (DiskKindSnapshot) the host fetched from a peer, not one it saved: Kantel
	// has it deleted at once when it knows no such snapshot, where a host's own waits out a save that may be under way.
	Copy bool `json:"copy,omitempty"`
}

// Fetch states (FetchProgress.State): waiting its turn behind the host's other fetches, or being prepared for (a saved
// snapshot's disk, while its record is read and its root image got); under way; or stopped by an error, its partial
// left to go on when it is asked for again.
const (
	FetchQueued  = "queued"
	FetchRunning = "running"
	FetchFailed  = "failed"
)

// FetchProgress is one version a host is fetching (Capacity.Fetches): its state; its blocks (every part's, for a kind
// with parts), 0 until its map has been read; how many of them are in place; the bytes of blocks it has read from its
// holders (FeatureFetchBytes), counted as they arrive, before their block is whole, and carried on by a fetch that
// goes on from a failed one; and the last error it met, while it is tried again or has failed.
type FetchProgress struct {
	Kind     string `json:"kind"`
	ObjectID string `json:"objectId"`
	Version  string `json:"version"`
	State    string `json:"state"`
	Blocks   int64  `json:"blocks"`
	InPlace  int64  `json:"inPlace"`
	Bytes    int64  `json:"bytes,omitempty"`
	Error    string `json:"error,omitempty"`
}

// DiskLocateParams (host → Kantel, MethodDiskLocate) names a version of a disk store object the host wants: Kind is
// DiskKindSticky, DiskKindRootfs (FeatureRootfsSync), DiskKindTemplate (FeatureTemplateSync), for which Kantel
// answers only holders whose copy restores on the asking host's CPU and runtime, or DiskKindSnapshot
// (FeatureSnapshotSync).
type DiskLocateParams struct {
	Kind     string `json:"kind"`
	ObjectID string `json:"objectId"`
	Version  string `json:"version"`
}

// DiskLocateResult is where the version is: its block map digest, once Kantel has it; the online hosts in the asker's
// pool that hold it, at their mesh addresses (none, possibly); and, with any, a grant to fetch it from them. The grant
// is "<payload>.<signature>": the payload is the base64url JSON of {kind, objectId, version, accountId, from, to, exp,
// kid} (from the holders' host IDs, to the asker's, exp milliseconds since the epoch, kid the ID of the key that signed
// it, one of Welcome.GrantKeys), and the signature Ed25519 over the payload's ASCII text by that key (Welcome.GrantKey,
// the one that signs now), in base64url.
type DiskLocateResult struct {
	MapDigest string       `json:"mapDigest,omitempty"`
	Holders   []DiskHolder `json:"holders"`
	Grant     string       `json:"grant,omitempty"`
}

// DiskFetchParams (Kantel → host, MethodDiskFetch; FeatureDiskSync) asks the host to fetch a version from the hosts
// that hold it: what disk.locate would answer the host (MapDigest, Holders and Grant, naming the host as to). It is
// answered {} once the fetch has started, or is queued behind others; the host holds the version once a capacity report
// lists it. A fetch whose grant expires, or whose holders refuse it, asks disk.locate again.
type DiskFetchParams struct {
	Kind      string       `json:"kind"`
	ObjectID  string       `json:"objectId"`
	Version   string       `json:"version"`
	MapDigest string       `json:"mapDigest,omitempty"`
	Holders   []DiskHolder `json:"holders,omitempty"`
	Grant     string       `json:"grant,omitempty"`
}

// DiskHolder is a host holding a version, and its mesh address.
type DiskHolder struct {
	HostID  string `json:"hostId"`
	Address string `json:"address"`
}
