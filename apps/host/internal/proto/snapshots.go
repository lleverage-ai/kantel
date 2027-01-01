package proto

// FeatureSnapshotKeep (HOST_FEATURES.snapshotKeep): the host serves snapshot.keep, which makes a saved snapshot of an
// existing one (an automatic one, which the host prunes and removes with its sandbox) without taking it again, so a
// stopped sandbox's state, or a snapshot from its history, can be saved and outlast both.
const FeatureSnapshotKeep = "snapshot-keep"

// FeatureSnapshotMaking (HOST_FEATURES.snapshotMaking): snapshot.delete of a snapshot a save or keep under way here is
// still to make is refused (ErrConflict). So one answered not_found isn't here, and nothing under way will make it.
const FeatureSnapshotMaking = "snapshot-making"

// FeatureSnapshotSizes (HOST_FEATURES.snapshotSizes): snapshot.list answers each snapshot as it is on the host's disk
// now, not at the time it was made: SizeBytes all its files take (allocated blocks, no memory still spooled to RAM and
// no bundle images), UniqueBytes what of that no other snapshot shares, and beside the list, shared: the bytes of files
// several snapshots hold, by set of holders. The control plane counts each shared group once, for the holder its own
// records say keeps it, and reads the list now and then to keep its snapshots' sizes up to date. snapshot.keep's answer
// carries its UniqueBytes and Shared alike.
const FeatureSnapshotSizes = "snapshot-sizes"

// SnapshotInfo is one snapshot of a sandbox's disk (and, for a stop that kept it, its memory).
type SnapshotInfo struct {
	ID        string `json:"id"`
	SandboxID string `json:"sandboxId"`
	// Kind is "auto" (taken at a stop; the newest few are kept) or "saved" (kept until deleted).
	Kind      string `json:"kind"`
	Name      string `json:"name,omitempty"`
	CreatedAt int64  `json:"createdAt"`
	SizeBytes int64  `json:"sizeBytes"`
	Memory    bool   `json:"memory"`
	// MemoryKept, on sandbox.stop's answer only: the sandbox keeps its memory, to resume, though this snapshot couldn't
	// hold it too (Memory is false).
	MemoryKept bool   `json:"memoryKept,omitempty"`
	Tier       string `json:"tier"`
	// Base is the host images version the snapshot's root filesystem is (empty when unknown: images not versioned).
	Base string `json:"base,omitempty"`
	// TakenAt is when the state it holds was taken, where that is before CreatedAt: a kept snapshot's (snapshot.keep)
	// is its source's. 0: CreatedAt.
	TakenAt int64 `json:"takenAt,omitempty"`
	// UniqueBytes, from a host with FeatureSnapshotSizes: what of SizeBytes is in files no other snapshot has. The rest
	// is in SharedBytes groups (snapshot.list's shared, or Shared on a keep's answer).
	UniqueBytes int64 `json:"uniqueBytes,omitempty"`
	// Shared, on snapshot.keep's answer only: the groups of files the new snapshot shares with others.
	Shared []SharedBytes `json:"shared,omitempty"`
	// CPU and Runtime are what a microVM snapshot was made on: its host's CPU (Facts.CPU) and the runtime fingerprint
	// of the machine it was taken of, as that booted or was restored (HostRuntime.Runtime; empty when it can't be told,
	// such as a machine started before it was kept, which matches nothing). Its memory restores only onto a host with
	// both. Absent from an isolate's, and from a host from before they were kept.
	CPU     *CPUFingerprint `json:"cpu,omitempty"`
	Runtime string          `json:"runtime,omitempty"`
}

// TakenAtOrCreated is when the state a snapshot holds was taken: TakenAt, or CreatedAt where it has none.
func (s SnapshotInfo) TakenAtOrCreated() int64 {
	if s.TakenAt != 0 {
		return s.TakenAt
	}
	return s.CreatedAt
}

// SharedBytes is the bytes of the files a set of snapshots (Snapshots, their IDs, sorted) all hold and no other does:
// files linked into several snapshots, such as a kept copy and its source. The control plane counts them once.
type SharedBytes struct {
	Snapshots []string `json:"snapshots"`
	Bytes     int64    `json:"bytes"`
}

// SnapshotReadMaxBytes is the largest file of a snapshot a host reads (snapshot.read): it goes in one message, as base64,
// well inside what one may hold (MaxMessageBytes).
const SnapshotReadMaxBytes = 16 << 20

// SnapshotParams is snapshot.save / snapshot.keep / snapshot.delete / snapshot.tree / snapshot.read.
type SnapshotParams struct {
	SandboxID  string `json:"sandboxId,omitempty"`
	SnapshotID string `json:"snapshotId"`
	Name       string `json:"name,omitempty"`
	Path       string `json:"path,omitempty"`
	// From is the snapshot snapshot.keep keeps: SnapshotID is made a saved snapshot of what it holds.
	From string `json:"from,omitempty"`
	// Memory (snapshot.save) keeps the sandbox's memory beside its disk, so a sandbox made from the snapshot resumes
	// where it was rather than booting, on the same machine size only. Without it a save keeps the disk alone. A host
	// from before it kept memory on every save of a running sandbox.
	Memory bool `json:"memory,omitempty"`
	// MaxBytes (snapshot.read) is the largest file whose bytes are wanted: of a larger one the answer has the size alone.
	// Absent from a Kantel from before it.
	MaxBytes int64 `json:"maxBytes,omitempty"`
	// FilePage is snapshot.tree's.
	FilePage
}
