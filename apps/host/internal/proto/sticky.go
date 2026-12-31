package proto

// FeatureStickyDisks (HOST_FEATURES.stickyDisks): sticky disks on one host (docs/design/disk-store.md, "Phase 1: the
// host protocol"). Every microVM has StickyDrives writable drives after its bundle drives; sandbox.create takes
// StickyDisks, each a copy-on-write clone of one of the host's versions of the disk (or a new empty ext4) mounted
// read-write at its path; SandboxInfo.StickyDisks says how each went; sticky.commit makes a sandbox's copy the disk's
// next version and sticky.delete deletes versions; Capacity.StickyDisks lists the versions the host holds in every
// report. Kantel sends sticky disks only to a host that reports it.
const FeatureStickyDisks = "sticky-disks"

// StickyDisksMax is the most sticky disks a sandbox may have: the sticky drives every microVM has.
const StickyDisksMax = 2

// StickyDisk is one sticky disk a create attaches (FeatureStickyDisks): a copy-on-write clone of Version, or with no
// Version of the host's newest version of the disk, or with none of a new empty ext4 of SizeGiB, mounted read-write
// at Path (made if missing).
type StickyDisk struct {
	DiskID  string `json:"diskId"`
	Path    string `json:"path"`
	SizeGiB int    `json:"sizeGiB"`
	Version string `json:"version,omitempty"`
}

// StickyDiskStatus states.
const (
	StickyMounted = "mounted"
	StickyFailed  = "failed"
)

// StickyDiskStatus is how one of a sandbox's sticky disks is doing: Version is the version it was cloned from (absent
// for a new disk), State StickyMounted or StickyFailed, with Reason saying why it failed.
type StickyDiskStatus struct {
	DiskID  string `json:"diskId"`
	Path    string `json:"path"`
	Version string `json:"version,omitempty"`
	State   string `json:"state"`
	Reason  string `json:"reason,omitempty"`
}

// StickyCommitParams is sticky.commit's (Kantel → host, FeatureStickyDisks): the sandbox's copy of the disk becomes
// the disk's version Version on the host. ErrConflict unless the sandbox is running; ErrNotFound when it has no such
// disk.
type StickyCommitParams struct {
	SandboxID string `json:"sandboxId"`
	DiskID    string `json:"diskId"`
	Version   string `json:"version"`
}

// StickyCommitResult is sticky.commit's answer: the version's file's size, and the bytes it takes on the disk.
type StickyCommitResult struct {
	Version        string `json:"version"`
	SizeBytes      int64  `json:"sizeBytes"`
	AllocatedBytes int64  `json:"allocatedBytes"`
	// MapDigest is the digest ("sha256:" and hex) of the version's block map (docs/design/disk-store.md, 2b): absent
	// from a host from before maps, or when the map took too long to wait for (a capacity report gives it later).
	MapDigest string `json:"mapDigest,omitempty"`
	// ThawError, when set, is why the guest couldn't be told to thaw the disk after its copy was made (while frozen,
	// so the version is whole): the guest thaws it by itself once its freeze's lease lapses.
	ThawError string `json:"thawError,omitempty"`
}

// StickyDeleteParams is sticky.delete's (Kantel → host, FeatureStickyDisks): it deletes Version of the disk, or with
// none every version of it. The answer is {}.
type StickyDeleteParams struct {
	DiskID  string `json:"diskId"`
	Version string `json:"version,omitempty"`
}

// StickyDiskHolding is the versions of one sticky disk a host holds (Capacity.StickyDisks), newest first.
type StickyDiskHolding struct {
	DiskID   string                 `json:"diskId"`
	Versions []StickyVersionHolding `json:"versions"`
}

// StickyVersionHolding is one version a host holds: the bytes it takes on the host's disk, when it was made there
// (Unix milliseconds), and its block map's digest (absent while it has none, or from a host from before maps).
type StickyVersionHolding struct {
	Version        string `json:"version"`
	AllocatedBytes int64  `json:"allocatedBytes"`
	At             int64  `json:"at"`
	MapDigest      string `json:"mapDigest,omitempty"`
}
