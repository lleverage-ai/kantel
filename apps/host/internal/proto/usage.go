package proto

// FeatureUsage: the host sends a "usage" message every tick (UsageSample) without being asked, so the control plane
// needn't run a command in a sandbox to read its usage.
const FeatureUsage = "usage"

// FeatureUsageAcks: each usage tick carries Run and Seq, and on a connection whose welcome has UsageAcks the host keeps
// a tick until a usage.ack covers it, sending again on its next connection what none did, so a tick written into a
// connection that then dies isn't lost. Without UsageAcks (an older control plane) a tick is done with once written.
const FeatureUsageAcks = "usage-acks"

// UsageSample is a "usage" message's (host → Kantel, once welcomed, every UsageIntervalSeconds; FeatureUsage): the
// host's and its running sandboxes' CPU and memory over one interval, measured from the host's side, with no command
// run in a sandbox. packages/hosts/src/protocol.ts calls it HostUsageReport. A control plane that predates it ignores
// the message (its hub drops a type it doesn't know).
//
// CPU is utilisation over the interval that ended at At, 0 to 1, as the API's usage.recentCpu: the host's of all its
// CPUs; a microVM's of its vCPUs (its Firecracker process's CPU time over vCPUs × interval); an isolate's of one CPU
// (its JavaScript runs on one thread), as its share of its account's runtime's CPU time.
type UsageSample struct {
	// Seq is the tick's place in Run, from 1 up by one per tick taken (FeatureUsageAcks); one the backlog dropped leaves
	// a gap. Run is chosen when the sampler starts, so a restarted host's Seq starting again isn't taken for ticks Kantel
	// has already had. Kantel takes a tick at most once by them, so one sent again after a reconnect isn't counted twice.
	Seq uint64 `json:"seq,omitempty"`
	Run string `json:"run,omitempty"`
	// At is when it was taken, in milliseconds; IntervalMs is the span its CPU figures cover.
	At         int64          `json:"at"`
	IntervalMs int64          `json:"intervalMs"`
	Host       HostUsage      `json:"host"`
	Sandboxes  []SandboxUsage `json:"sandboxes"`
}

// HostUsage is the whole machine: CPU from /proc/stat, memory from /proc/meminfo (used is MemTotal - MemAvailable)
// and the disk holding the host's data directory.
type HostUsage struct {
	CPU            float64 `json:"cpu"`
	MemUsedBytes   int64   `json:"memUsedBytes"`
	MemTotalBytes  int64   `json:"memTotalBytes"`
	DiskUsedBytes  int64   `json:"diskUsedBytes"`
	DiskTotalBytes int64   `json:"diskTotalBytes"`
}

// SandboxUsage is one running sandbox. A sandbox appears from its second sample on (CPU needs two readings).
type SandboxUsage struct {
	ID string `json:"id"`
	// Kind is the tier: "microvm" or "isolate".
	Kind string  `json:"kind"`
	CPU  float64 `json:"cpu"`
	// MemUsedBytes, for a microVM, is what its guest counts as used, MemTotal - MemAvailable as its virtio_balloon
	// driver reports them to Firecracker (MemSource "guest"): so not its page cache, and it falls when the guest frees
	// memory. A VM without the balloon's statistics (one restored from a snapshot made before them, or a kernel
	// without the driver) gets its Firecracker process's resident memory instead (MemSource "rss"): the guest memory the
	// VM has touched, page cache included, which never falls, and the VMM's own. MemLimitBytes is its size's memory. An
	// isolate gets an even share of its account's runtime's resident memory and memory ("rss"; the runtime reports no
	// isolate's own).
	MemUsedBytes  int64 `json:"memUsedBytes"`
	MemLimitBytes int64 `json:"memLimitBytes"`
	// MemSource is where MemUsedBytes came from, MemSourceGuest or MemSourceRSS. A host that predates it sends none
	// (its figures are all "rss").
	MemSource string `json:"memSource,omitempty"`
	// DiskUsedBytes and DiskTotalBytes are a microVM's own disk as its guest counts it (df's used and size), from its
	// agent; both absent for an isolate, and for a guest whose agent predates them or didn't answer in time.
	DiskUsedBytes  int64 `json:"diskUsedBytes,omitempty"`
	DiskTotalBytes int64 `json:"diskTotalBytes,omitempty"`
	// IOPressure is the share of the interval, 0 to 1, in which at least one of the guest's tasks waited on IO (its
	// kernel's IO pressure, "some"). Absent when the guest has no pressure figures (a kernel booted without psi=1, an
	// agent that predates them) or for its first reading.
	IOPressure *float64 `json:"ioPressure,omitempty"`
	// OOMKills is how many processes a microVM's guest kernel has killed for memory since it booted (its
	// /proc/vmstat oom_kill, its agent's memory watch's kills included): a count that only grows until the VM boots
	// again. MemPressureSome and MemPressureFull are its memory pressure's ten-second averages, 0 to 1: the share of
	// the last ten seconds in which at least one of its tasks (some), or every one that wanted to run (full), was
	// stalled on memory. Each absent where the guest's agent didn't answer in time, predates them, or (pressure) its
	// kernel has no pressure figures.
	OOMKills        *int64   `json:"oomKills,omitempty"`
	MemPressureSome *float64 `json:"memPressureSome,omitempty"`
	MemPressureFull *float64 `json:"memPressureFull,omitempty"`
}

// SandboxUsage.MemSource's values.
const (
	// MemSourceGuest is the guest's own count of its used memory (MemTotal - MemAvailable), read from outside it.
	MemSourceGuest = "guest"
	// MemSourceRSS is the resident memory of the host process that runs the sandbox (or the sandbox's share of it).
	MemSourceRSS = "rss"
)
