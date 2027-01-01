package microvm

import (
	"context"
	"io"
	"log/slog"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/bundles"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/memplan"
	"github.com/lleverage-ai/kantel/apps/host/internal/mounts"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/signing"
)

// Config is the tier's setup.
type Config struct {
	Root        string
	Firecracker string
	// Confine starts every VM's Firecracker confined (fc.Confiner); nil, as the host's own user.
	Confine *fc.Confiner
	Kernel  string
	Rootfs  string
	Sizes   []proto.Size
	Network *network.Manager
	// ProxyPort is the host egress proxy's port on each sandbox's gateway address.
	ProxyPort int
	// DNS is unused: no sandbox has a route to a DNS server since the proxy became the only way out. Kept so old
	// configs load.
	DNS []string
	// AutoSnapshots is how many automatic snapshots each sandbox keeps (default 5).
	AutoSnapshots int
	// KeepForkSnapshots keeps a live fork's snapshot (its disk copied into the fork) rather than giving the fork its
	// disk and deleting it (Fork).
	KeepForkSnapshots bool
	Log               *slog.Logger
	// Events receives state changes.
	Events func(proto.SandboxInfo)
	// Attach tells the host's egress proxy which sandbox (and account, and egress) a network slot is now; Detach that
	// it is no one's.
	Attach func(slot int, sandboxID, owner string, egress *proto.Egress)
	Detach func(slot int)
	// SpoolDir is a RAM file system (tmpfs) memory snapshots are written to first, so a stop or a fork doesn't wait
	// for the disk; SpoolMaxMiB caps it. Empty: straight to disk.
	SpoolDir    string
	SpoolMaxMiB int64
	// PinBase (image patching): each sandbox, snapshot and template links the file Rootfs resolves to when it is made,
	// so an update that repoints Rootfs changes only what new ones start on (base.go).
	PinBase bool
	// BackgroundTemplates (image patching): a template made with other images is still used while its replacement
	// builds in the background, rather than every create waiting for it.
	BackgroundTemplates bool
	// Initrd is Kantel's initramfs (guestinit.Build): when set, every cold boot goes through it, which puts the guest
	// agent into the image, so Rootfs may be any Linux root filesystem (injectGuestAgent, experimental). Empty boots
	// the image's own kantel-init and agent.
	Initrd string
	// SharedTemplate: a template snapshot per vCPU count, each serving every memory and disk of that count (named
	// sizes and custom shapes alike), instead of one per named size, so any shape the sliders pick restores in a
	// fraction of a second (shared.go). After a restore the sandbox's extra memory is plugged (virtio-mem) and its
	// disk grown. The named sizes' counts are made in the background when the tier starts; a create of a count with
	// no template yet cold-boots while its template is made. A shape that doesn't fit (more vCPUs than
	// TemplateVCPUs, less memory than its count boots with or more than it grows to, a smaller disk) cold-boots.
	// Unset, the Template fields default as sharedShape says. Off: a template per named size, and custom shapes
	// cold-boot.
	SharedTemplate       bool
	TemplateVCPUs        int
	TemplateMemoryMiB    int
	TemplateMaxMemoryMiB int
	TemplateDiskGiB      int
	// MinDiskGiB and MaxDiskGiB bound the disk a create may ask for a custom shape (DiskLimits says their defaults).
	// A sandbox made before keeps its disk whatever they say.
	MinDiskGiB int
	MaxDiskGiB int
	// TemplateRegistry is the operator's registry templates' Kantel base images are pulled from by digest, such as
	// ghcr.io/lleverage-ai (rootfs.go). Empty: templates are made only from Rootfs, the host's own image.
	TemplateRegistry string
	// TemplateBuilder switches on templates' custom images, built in a build microVM (builder.go); nil: off. It
	// needs Initrd too, which boots an image that isn't Kantel's with the guest agent put in.
	TemplateBuilder *TemplateBuilderConfig
	// Budget is what the tier may use now: the host's memory budget less what its other tiers use, and its free disk.
	// Each create, start or resume and template build is admitted against it (admit), beside what the tier holds. It is
	// called with the tier's lock held, so it mustn't call the tier. Nil admits everything.
	Budget func() (memoryMiB, diskGiB int64)
	// AdmitMemory, when set (memory over-commit on, experimental), admits each create, start or resume and template
	// build's memory instead of Budget's memory: vm beside held, what the tier holds now (heldVMsLocked). Called with
	// the tier's lock held, so it mustn't call the tier.
	AdmitMemory func(vm memplan.VM, held []memplan.VM) error
	// FreePageReporting boots every microVM's balloon with free page reporting: the guest hands the pages it frees
	// back to the host, so a VM's resident memory falls after a peak. In the templates' fingerprint.
	FreePageReporting bool
	// CPU is the host's CPU fingerprint, which snapshots record (fingerprint.go); nil reads it (hostinfo.CPU) once,
	// when first asked.
	CPU *proto.CPUFingerprint
	// ExitCause, when set, says why a VM exited that the host didn't end itself ("": not known), such as the kernel's
	// out-of-memory killer at the host's memory limit: the error its exit is reported with. Called with the sandbox's
	// lock held, so it mustn't call the tier.
	ExitCause func() string
	// OOMKilled says whether the kernel's out-of-memory killer ended a VM's Firecracker, by its PID (the kernel's log,
	// hostinfo.OOMKilled), whatever limit it hit: its exit, or a VM a restart of the host finds gone, is reported as that
	// (OOMExit) rather than as an exit or a restart. Nil asks the kernel's log; a test sets its own.
	OOMKilled func(pid int) bool
	// Mounts serves sandboxes' read-only bucket mounts; nil refuses a create with mounts.
	Mounts *mounts.Manager
	// Signing serves each running sandbox's Git signing (guest.SignPort) with its key in the host's memory; nil serves
	// none, and a guest's kantel-sign finds no host to sign.
	Signing *signing.Manager
	// Bundles is the host's cache of bundle images, for bundle mounts (bundles.go); nil, or BundleDrives 0, refuses
	// them. BundleDrives is how many every microVM has. FetchBundle opens a bundle's tar from the control plane for a
	// sandbox that mounts it. BundleWait is how long a call waits for an image being built (default DefaultBundleWait).
	Bundles      *bundles.Cache
	BundleDrives int
	FetchBundle  func(ctx context.Context, sandboxID, digest string) (io.ReadCloser, error)
	BundleWait   time.Duration
	// MountEvents receives a sandbox whose mounts changed status after its call answered.
	MountEvents func(proto.SandboxInfo)
	// FetchSticky, when set, fetches a sticky disk version from the host's peers in the background: a create attaching
	// a version the host doesn't hold starts on the host's newest, and asks for that one for the next.
	FetchSticky func(diskID, version string)
	// FetchRootfs, when set, fetches a template's root filesystem (images/templates/<key>.ext4) from a host in the pool
	// that holds it, and answers once it is in place: ErrNoPeerRootfs when none holds it, or why the fetch failed. A
	// template build asks it before it builds one.
	FetchRootfs func(ctx context.Context, key string) error
	// FetchTemplate, when set, fetches a template snapshot (template-snapshots/<id>) from a host in the pool whose copy
	// of it restores on this host's CPU and runtime, and answers once it is in place: ErrNoPeerTemplate when none holds
	// one, or why the fetch failed. A template build asks it once the template's root filesystem is on the host, before
	// it boots the template (templatesync.go).
	FetchTemplate func(ctx context.Context, snapshotID string) error
	// Pool, when set, is the pool the host is in now, as the last welcome said ("" while none has): a template's root
	// filesystem built or fetched is stamped with it, so it is offered only in that pool (rootfssync.go).
	Pool func() string
	// HostImage, when set, is the microVMs' root filesystem of a host image version (images/v/<version>/sandbox.ext4),
	// downloaded from its release first when the host hasn't it: a snapshot fetched from a peer is a layer over the
	// image its sandbox booted (snapshotsync.go).
	HostImage func(ctx context.Context, version string) (string, error)
	// Discard boots every microVM with discard on its writable disk (fc.BootConfig.Discard), for a Firecracker that
	// can (fc.DiscardSupported): blocks the guest frees, and those a trim before a save frees (trimGuestDisk), are holes in
	// disk.ext4 again, so a snapshot's copy doesn't keep deleted files' bytes. Its sticky drives have it too, and a
	// commit trims the disk first (trimSticky), so a version keeps none of the blocks its file system freed. It is in
	// the templates' fingerprint.
	Discard bool
}
