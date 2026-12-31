package proto

// Capacity is what is free now.
type Capacity struct {
	FreeMemoryMiB int64   `json:"freeMemoryMiB"`
	FreeDiskGiB   int64   `json:"freeDiskGiB"`
	Running       int     `json:"running"`
	Stopped       int     `json:"stopped"`
	Load1         float64 `json:"load1"`
	// Warm is always empty: hosts keep no warm pools. It is sent for control planes from before they were removed,
	// which refuse a capacity without it.
	Warm map[string]int `json:"warm"`
	// Builds are the template builds (their snapshot IDs) the host has admitted and not yet ended, whose machines'
	// memory and disk FreeMemoryMiB and FreeDiskGiB already leave out: a control plane holding room for one of them
	// stops holding it once a report names it, so it is counted once.
	Builds []string `json:"builds,omitempty"`
	// Disk is what takes the space on the host's disk, measured every few minutes; absent until it first is, and from a
	// host from before it said.
	Disk *DiskUsage `json:"disk,omitempty"`
	// StickyDisks are the sticky disk versions the host holds (FeatureStickyDisks): [] when it holds none, absent
	// (nil, which omitzero leaves out, unlike an empty slice) from a host without the feature and from a report whose
	// inventory couldn't be read in full. The control plane forgets versions missing from a report, never on an absent
	// one, so the two must stay distinct.
	StickyDisks []StickyDiskHolding `json:"stickyDisks,omitzero"`
	// Holdings are the disk store objects of other kinds the host holds, by kind (DiskKindRootfs, FeatureRootfsSync;
	// DiskKindTemplate, FeatureTemplateSync; DiskKindSnapshot, FeatureSnapshotSync): a kind's list is every object of
	// that kind it holds, [] for none; a kind left out says nothing of it (a host without it, or an inventory that
	// couldn't be read in full), so the control plane forgets nothing of that kind.
	Holdings map[string][]ObjectHolding `json:"holdings,omitempty"`
	// Fetches are the disk store versions the host is fetching from its peers (FeatureDiskSync), of any kind: those
	// under way or waiting their turn, and those that failed and are left to go on. [] when there are none; absent (nil,
	// which omitzero leaves out) from a host that doesn't fetch, and from one from before it said. A version is listed
	// here or as held, never both. The control plane records each as a copy being fetched, and lets one go that a report
	// no longer lists, never on an absent one.
	Fetches []FetchProgress `json:"fetches,omitzero"`
	// Memory is the host's memory: what its sandboxes were given, what they use and may soon use, and what the machine
	// has left. Absent from a host from before it said.
	Memory *MemoryReport `json:"memory,omitempty"`
	// Mesh is how the host reaches its mesh peers (FeatureMesh), while its mesh device is up.
	Mesh *MeshHealth `json:"mesh,omitempty"`
	// UpdateFailed is how the last kantel-host update Kantel asked for failed, until another begins: a check can take
	// longer than Kantel waits for host.update's answer. Absent when none has failed since kantel-host started.
	UpdateFailed *UpdateFailure `json:"updateFailed,omitempty"`
}

// UpdateFailure is a kantel-host update that didn't happen: the version asked for, why, and when (Unix milliseconds).
type UpdateFailure struct {
	Version string `json:"version"`
	Reason  string `json:"reason"`
	At      int64  `json:"at"`
}

// MemoryModeReserved and MemoryModeUsed are MemoryReport.Mode: the host admits sandboxes by the memory they were
// given (against MaxRatio times its capacity), or, with memory over-commit on (experimental), by what they use.
const (
	MemoryModeReserved = "reserved"
	MemoryModeUsed     = "used"
)

// MemoryReport is a host's memory, in MiB (package memplan says how each is counted).
type MemoryReport struct {
	// Mode is how the host admits sandboxes: MemoryModeReserved or MemoryModeUsed.
	Mode string `json:"mode"`
	// TotalMiB is the machine's memory (or kantel-host's control group's limit); ReserveMiB what is kept for the host
	// itself; CapacityMiB what sandboxes may use, the total less the reserve.
	TotalMiB    int64 `json:"totalMiB"`
	ReserveMiB  int64 `json:"reserveMiB"`
	CapacityMiB int64 `json:"capacityMiB"`
	// ReservedMiB is what the running sandboxes and template builds were given; CommittedMiB what they count as: each
	// microVM its recent peak plus headroom, at most its size.
	ReservedMiB  int64 `json:"reservedMiB"`
	CommittedMiB int64 `json:"committedMiB"`
	// GuestUsedMiB is what the microVMs' guests use now; ResidentMiB what their Firecracker processes hold of the
	// host's memory (their guests' page cache too).
	GuestUsedMiB int64 `json:"guestUsedMiB"`
	ResidentMiB  int64 `json:"residentMiB"`
	// AvailableMiB is what the machine has available now (MemAvailable); SwapUsedMiB the swap in use.
	AvailableMiB int64 `json:"availableMiB"`
	SwapUsedMiB  int64 `json:"swapUsedMiB"`
	// PressureSome and PressureFull are the machine's memory pressure (PSI avg10), in percent.
	PressureSome float64 `json:"pressureSome"`
	PressureFull float64 `json:"pressureFull"`
	// MaxRatio caps ReservedMiB at that many times CapacityMiB.
	MaxRatio float64 `json:"maxRatio"`
	// State is ok, tight (reclaiming), refusing (creates refused) or critical (out-of-memory step).
	State string `json:"state"`
	// MeasuredAt is when the machine's figures were read (Unix ms); 0 before they first were.
	MeasuredAt int64 `json:"measuredAt,omitempty"`
	// Admission, with Mode MemoryModeUsed, is what the host admits against, which the control plane counts what it
	// places before the next report against (Capacity.FreeMemoryMiB is then the largest single microVM, not additive).
	Admission *MemoryAdmission `json:"admission,omitempty"`
}

// MemoryAdmission is what a host admitting by use (memory over-commit) has left, in admission units: ReservableMiB of
// sizes before its cap (maxRatio), and CommittableMiB of committed memory. A new microVM of size S costs S of the
// first and min(S, StartMiB + headroom(S)) of the second, headroom(S) = min(S, max(HeadroomMiB, S * HeadroomPercent /
// 100)); a template build costs S of both (memplan).
type MemoryAdmission struct {
	ReservableMiB   int64   `json:"reservableMiB"`
	CommittableMiB  int64   `json:"committableMiB"`
	StartMiB        int64   `json:"startMiB"`
	HeadroomMiB     int64   `json:"headroomMiB"`
	HeadroomPercent float64 `json:"headroomPercent"`
}

// DiskUsage is what takes the space on the filesystem holding a host's Root, in bytes, counting only files on that
// filesystem. Each file counts once, in the first of these it is in: bundle images, base images, templates,
// sandboxes, snapshots (memory a stop's snapshot shares with its sandbox counts for the sandbox). Which snapshots are
// saved is the control plane's to say, by its own records. Other is the rest of the used space: the operating system,
// logs, other programs, a snapshot being made.
type DiskUsage struct {
	TotalBytes     int64 `json:"totalBytes"`
	UsedBytes      int64 `json:"usedBytes"`
	SnapshotsBytes int64 `json:"snapshotsBytes"`
	// SnapshotOwnBytes and SnapshotShared split SnapshotsBytes by snapshot, counting the same files: each snapshot's
	// that no other holds (by ID), and those several hold, by their holders. The control plane counts for saved what its
	// saved snapshots hold, each group once, and the rest for automatic.
	SnapshotOwnBytes map[string]int64 `json:"snapshotOwnBytes,omitempty"`
	SnapshotShared   []SharedBytes    `json:"snapshotShared,omitempty"`
	SandboxesBytes   int64            `json:"sandboxesBytes"`
	ImagesBytes      int64            `json:"imagesBytes"`
	TemplatesBytes   int64            `json:"templatesBytes"`
	BundlesBytes     int64            `json:"bundlesBytes"`
	OtherBytes       int64            `json:"otherBytes"`
	// MeasuredAt is when it was measured (Unix milliseconds).
	MeasuredAt int64 `json:"measuredAt"`
}
