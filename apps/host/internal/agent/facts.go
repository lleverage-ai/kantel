package agent

import (
	"context"
	"os"
	"runtime"

	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func (h *Host) makeFacts() proto.Facts {
	kvm, _ := hostinfo.KVM()
	nested, _ := hostinfo.Nested()
	name, _ := os.Hostname()
	if h.cfg.Name != "" {
		name = h.cfg.Name
	}
	sizes := h.cfg.Sizes
	if len(sizes) == 0 {
		sizes = microvm.DefaultSizes
	}
	var disk *proto.DiskLimits
	if _, ok := h.tiers[microvm.Tier]; !ok {
		sizes = nil
	} else {
		limits := microvm.DiskLimits(sizes, h.cfg.MicroVM.MinDiskGiB, h.cfg.MicroVM.MaxDiskGiB)
		disk = &limits
	}
	total := hostinfo.MemoryMiB()
	reserve := h.cfg.reserveMemoryMiB(total)
	return proto.Facts{
		Version: h.version, Protocol: proto.ProtocolVersion, OS: runtime.GOOS, Arch: hostinfo.Arch(), Kernel: hostinfo.Kernel(),
		Hostname: name, CPUs: runtime.NumCPU(), MemoryMiB: max(0, total-reserve), DiskGiB: hostinfo.FreeDiskGiB(h.cfg.Root),
		KVM: kvm, Nested: nested && kvm, Tiers: h.Tiers(), Sizes: sizes, Disk: disk, Labels: h.cfg.Labels, Egress: h.cfg.Egress,
		Features: h.features(), VMsConfined: h.confined,
	}
}

// features are what the host does beyond protocol 1 as first released (proto.Facts.Features), but the template builds,
// which come and go with its Docker (Facts).
func (h *Host) features() []string {
	features := []string{proto.FeatureEgressPolicy, proto.FeatureCustomShapes, proto.FeatureExecControl, proto.FeatureExecOutput, proto.FeatureExecOutputTail, proto.FeatureSnapshotKeep, proto.FeatureSnapshotMaking, proto.FeatureSandboxEnv, proto.FeatureOperations, proto.FeatureMaking, proto.FeatureAdmissions, proto.FeaturePortAcks, proto.FeatureUpstreamFetch, proto.FeatureReadsTogether, proto.FeatureFileIfAbsent}
	// File streams are served for a tier's sandboxes only when it streams files (the microVM tier); a call for another's
	// is refused as unsupported.
	if anyTier[FileStreamer](h) {
		features = append(features, proto.FeatureFileStreams)
	}
	if anyTier[ArchiveExtractor](h) {
		features = append(features, proto.FeatureFilesExtract)
	}
	if anyTier[FilePartWriter](h) {
		features = append(features, proto.FeatureFileParts)
	}
	if h.listsProcesses() {
		features = append(features, proto.FeatureProcesses)
	}
	if _, ok := h.tiers[microvm.Tier]; ok {
		features = append(features, proto.FeatureGuestHealth, proto.FeatureExitStamps, proto.FeatureStartMemoryDropped)
	}
	if h.liveForks() {
		features = append(features, proto.FeatureLiveForks)
	}
	if anyTier[GuestReporter](h) {
		features = append(features, proto.FeatureGuestFeatures)
	}
	if h.upgradesIsolates() {
		features = append(features, proto.FeatureIsolateUpgrade, proto.FeatureIsolateUpgradeFrom)
	}
	if _, ok := h.tiers[isolate.Tier].(upgradeSource); ok {
		features = append(features, proto.FeatureIsolateFreeze)
	}
	if anyTier[SnapshotMeasurer](h) {
		features = append(features, proto.FeatureSnapshotSizes)
	}
	if h.cfg.usageInterval() > 0 {
		features = append(features, proto.FeatureUsage, proto.FeatureUsageAcks)
	}
	if h.cfg.ImagePatching {
		features = append(features, proto.FeatureImagePatching)
	}
	if t, ok := h.tiers[microvm.Tier]; ok && supportsMounts(t, proto.Mount{Kind: proto.MountBucket}) {
		features = append(features, proto.FeatureBucketMounts, proto.FeatureMountsSync)
	}
	if t, ok := h.tiers[microvm.Tier]; ok && supportsMounts(t, proto.Mount{Kind: proto.MountManifest}) {
		features = append(features, proto.FeatureManifestMounts)
	}
	if t, ok := h.tiers[microvm.Tier]; ok && supportsMounts(t, proto.Mount{Kind: proto.MountBundle}) {
		features = append(features, proto.FeatureBundleMounts)
	}
	if _, ok := h.tiers[microvm.Tier].(StickyDisks); ok {
		features = append(features, proto.FeatureStickyDisks)
	}
	if _, ok := h.tiers[microvm.Tier].(signingSetter); ok && h.signing != nil {
		features = append(features, proto.FeatureGitSigning)
	}
	if h.mesh != nil {
		features = append(features, proto.FeatureMesh)
	}
	if h.fetchesSticky() {
		features = append(features, proto.FeatureDiskSync)
	}
	if h.fetches(proto.DiskKindRootfs) {
		features = append(features, proto.FeatureRootfsSync)
	}
	if h.fetches(proto.DiskKindTemplate) {
		features = append(features, proto.FeatureTemplateSync, proto.FeatureTemplateImageCopies)
	}
	if h.fetches(proto.DiskKindSnapshot) {
		features = append(features, proto.FeatureSnapshotSync)
	}
	if h.movesSandboxes() {
		features = append(features, proto.FeatureSandboxMove, proto.FeatureSandboxMoveRunning, proto.FeatureFetchBytes)
	}
	if h.movesMemory() {
		features = append(features, proto.FeatureSandboxMoveMemory)
	}
	return features
}

// anyTier says whether one of the host's tiers is a T, too.
func anyTier[T any](h *Host) bool {
	for _, t := range h.tiers {
		if _, ok := t.(T); ok {
			return true
		}
	}
	return false
}

// Facts are what the host tells the control plane it is, with FeatureTemplateBuild while it can build templates, what
// its isolate runtime said it can do once it has (Isolate), and its microVM runtimes for the images it has now.
func (h *Host) Facts() proto.Facts {
	f := h.facts
	if held := h.patching.facts.Load(); held != nil {
		copied := *held
		f.Images = &copied
	}
	if iso, ok := h.tiers[isolate.Tier].(*isolate.Manager); ok {
		f.Isolate = iso.RuntimeInfo()
	}
	if _, ok := h.tiers[microvm.Tier]; ok {
		if k := h.guestKernel(); k != "" {
			f.GuestKernel = k
		}
	}
	f.Runtimes = h.runtimes()
	if h.mesh != nil {
		// Its endpoints as its interfaces are now.
		f.Mesh = h.mesh.Facts()
	}
	if h.canBuildTemplates(context.Background()) == nil {
		f.Features = append(append([]string{}, f.Features...), proto.FeatureTemplateBuild)
		// Custom images only beside template builds: the control plane sends them to a host with both.
		if h.canBuildTemplateImages() == nil {
			f.Features = append(f.Features, proto.FeatureTemplateImageBuild)
		}
	}
	return f
}
