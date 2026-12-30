package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// fakeTemplateTier is the microVM tier as template calls see it.
type fakeTemplateTier struct {
	fakeTier
	buildMu sync.Mutex
	builds  []proto.TemplateBuildParams
	deleted []string
	// noDocker is why it can't build templates' images, if it can't.
	noDocker error
	// usedMiB is what its sandboxes use.
	usedMiB int64
	// held are the builds it reports admitted (TemplateBuilds).
	held map[string]proto.Size
	// builder: it builds custom images in a build microVM.
	builder bool
	// gate, when set, holds every build until it is closed.
	gate chan struct{}
}

func (f *fakeTemplateTier) CanBuildTemplates(context.Context) error { return f.noDocker }

func (f *fakeTemplateTier) CanBuildTemplateImages() error {
	if !f.builder {
		return &proto.Error{Code: proto.ErrUnsupported, Message: "this host doesn't build templates' custom images"}
	}
	return nil
}

func (f *fakeTemplateTier) TemplateBuildMachine(p proto.TemplateBuildParams) (proto.Size, error) {
	if p.MemoryMiB > 16_384 {
		return proto.Size{}, &proto.Error{Code: proto.ErrInvalid, Message: "too big"}
	}
	return proto.Size{Name: "template", VCPUs: p.VCPUs, MemoryMiB: p.MemoryMiB, DiskGiB: 20}, nil
}

func (f *fakeTemplateTier) BuildTemplate(_ context.Context, p proto.TemplateBuildParams) (proto.TemplateBuildResult, error) {
	if f.gate != nil {
		<-f.gate
	}
	f.buildMu.Lock()
	f.builds = append(f.builds, p)
	f.buildMu.Unlock()
	return proto.TemplateBuildResult{Ref: p.SnapshotID, ImageDigest: "sha256:feed", SizeBytes: 42}, nil
}

func (f *fakeTemplateTier) DeleteTemplate(id string) error {
	f.buildMu.Lock()
	defer f.buildMu.Unlock()
	f.deleted = append(f.deleted, id)
	return nil
}

func (f *fakeTemplateTier) TemplateBuilds() (ids []string, memoryMiB, diskGiB int64) {
	for id, size := range f.held {
		ids = append(ids, id)
		memoryMiB += int64(size.MemoryMiB)
		diskGiB += int64(size.DiskGiB)
	}
	slices.Sort(ids)
	return ids, memoryMiB, diskGiB
}

func (f *fakeTemplateTier) Usage() (int64, int, int) { return f.usedMiB, 0, 0 }

func templateHost(t *testing.T, tiers map[string]Tier, order []string) *Host {
	dir := t.TempDir()
	return &Host{
		cfg: Config{Root: dir, OvercommitMemory: 1}, facts: proto.Facts{MemoryMiB: 32_768}, log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		tiers: tiers, order: order, bySlot: map[int]egress.Rules{}, cas: egress.NewCAStore(dir + "/egress-ca"),
	}
}

func TestTemplateCallsGoToTheMicroVMTier(t *testing.T) {
	tier := &fakeTemplateTier{fakeTier: fakeTier{running: map[string]bool{}}}
	h := templateHost(t, map[string]Tier{microvm.Tier: tier}, []string{microvm.Tier})
	build := proto.TemplateBuildParams{
		SnapshotID: "tsn_1", BaseImage: "kantel/sandbox", BaseDigest: "sha256:" + strings.Repeat("ab", 32),
		Setup: "apt-get install -y jq", Env: map[string]string{"A": "1"}, VCPUs: 2, MemoryMiB: 2048, KeyHash: "k",
		// A grant that names a path is intercepted, so the build gets a CA of its own, as a sandbox would.
		Egress: &proto.Egress{Mode: "proxy", Grants: []proto.Grant{{Action: "allow", Host: "api.github.com", Paths: []string{"/repos/**"}, Rule: "allow api.github.com /repos/**"}}},
	}
	raw, _ := json.Marshal(build)
	got, err := h.Call(context.Background(), proto.MethodTemplateBuild, raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result, ok := got.(proto.TemplateBuildResult); !ok || result.Ref != "tsn_1" || result.SizeBytes != 42 {
		t.Fatalf("result %#v", got)
	}
	if len(tier.builds) != 1 || tier.builds[0].Setup != build.Setup || tier.builds[0].Env["A"] != "1" ||
		tier.builds[0].BaseImage != build.BaseImage || tier.builds[0].BaseDigest != build.BaseDigest {
		t.Fatalf("builds %+v", tier.builds)
	}
	if !strings.Contains(tier.builds[0].Egress.CACert, "BEGIN CERTIFICATE") {
		t.Fatalf("the build's egress has no CA: %+v", tier.builds[0].Egress)
	}
	if _, err := h.cas.Get("tsn_1"); err == nil {
		t.Fatal("the build's CA outlived it")
	}
	raw, _ = json.Marshal(proto.TemplateDeleteParams{SnapshotID: "tsn_1"})
	if _, err := h.Call(context.Background(), proto.MethodTemplateDelete, raw, nil); err != nil {
		t.Fatal(err)
	}
	if len(tier.deleted) != 1 || tier.deleted[0] != "tsn_1" {
		t.Fatalf("deleted %v", tier.deleted)
	}
}

// Facts say the host builds templates only while it can: the microVM tier, with Docker answering. Without Docker,
// template.build is refused and a template snapshot can still be deleted.
func TestTemplateBuildsNeedDocker(t *testing.T) {
	tier := &fakeTemplateTier{fakeTier: fakeTier{running: map[string]bool{}}}
	h := templateHost(t, map[string]Tier{microvm.Tier: tier}, []string{microvm.Tier})
	h.facts.Features = []string{proto.FeatureEgressPolicy}
	if f := h.Facts(); !slices.Equal(f.Features, []string{proto.FeatureEgressPolicy, proto.FeatureTemplateBuild}) {
		t.Fatalf("features %v", f.Features)
	}
	tier.noDocker = &proto.Error{Code: proto.ErrUnsupported, Message: "this host can't build templates' images: Docker isn't installed on this host"}
	if f := h.Facts(); !slices.Equal(f.Features, []string{proto.FeatureEgressPolicy}) {
		t.Fatalf("features without Docker %v", f.Features)
	}
	if !slices.Equal(h.facts.Features, []string{proto.FeatureEgressPolicy}) {
		t.Fatalf("the host's own facts changed: %v", h.facts.Features)
	}
	raw, _ := json.Marshal(proto.TemplateBuildParams{SnapshotID: "tsn_1", BaseImage: "kantel/sandbox", VCPUs: 1, MemoryMiB: 1024})
	var pe *proto.Error
	if _, err := h.Call(context.Background(), proto.MethodTemplateBuild, raw, nil); !errors.As(err, &pe) || pe.Code != proto.ErrUnsupported || !strings.Contains(pe.Message, "Docker") {
		t.Fatalf("got %v", err)
	}
	if len(tier.builds) != 0 {
		t.Fatalf("built %v", tier.builds)
	}
	raw, _ = json.Marshal(proto.TemplateDeleteParams{SnapshotID: "tsn_1"})
	if _, err := h.Call(context.Background(), proto.MethodTemplateDelete, raw, nil); err != nil {
		t.Fatal(err)
	}
	// Isolates only: no template builds.
	iso := templateHost(t, map[string]Tier{isolate.Tier: &fakeTier{running: map[string]bool{}}}, []string{isolate.Tier})
	if f := iso.Facts(); slices.Contains(f.Features, proto.FeatureTemplateBuild) {
		t.Fatalf("features %v", f.Features)
	}
}

// A host reports custom images only beside template builds, while its builder is on; a custom image's build needs the
// builder and never the host's Docker, and one is refused, untried, by a host without the builder.
func TestCustomImagesNeedTheBuilderAndNotTheHostsDocker(t *testing.T) {
	tier := &fakeTemplateTier{fakeTier: fakeTier{running: map[string]bool{}}}
	h := templateHost(t, map[string]Tier{microvm.Tier: tier}, []string{microvm.Tier})
	if f := h.Facts(); slices.Contains(f.Features, proto.FeatureTemplateImageBuild) {
		t.Fatalf("features without the builder %v", f.Features)
	}
	custom, _ := json.Marshal(proto.TemplateBuildParams{SnapshotID: "tsn_1", BaseImage: "kantel/sandbox", VCPUs: 1, MemoryMiB: 1024,
		Image: &proto.TemplateImage{Kind: proto.TemplateImageRef, Ref: "python:3.13-slim", Scope: "tpl_1@1#0"}})
	var pe *proto.Error
	if _, err := h.Call(context.Background(), proto.MethodTemplateBuild, custom, nil); !errors.As(err, &pe) || pe.Code != proto.ErrUnsupported {
		t.Fatalf("a custom image without the builder: %v", err)
	}
	if len(tier.builds) != 0 {
		t.Fatalf("built %v", tier.builds)
	}
	tier.builder = true
	if f := h.Facts(); !slices.Contains(f.Features, proto.FeatureTemplateBuild) || !slices.Contains(f.Features, proto.FeatureTemplateImageBuild) {
		t.Fatalf("features with the builder %v", f.Features)
	}
	// Docker gone: no template builds reported, so no custom images either; but a custom image's build needs none.
	tier.noDocker = &proto.Error{Code: proto.ErrUnsupported, Message: "Docker isn't installed on this host"}
	if f := h.Facts(); slices.Contains(f.Features, proto.FeatureTemplateImageBuild) {
		t.Fatalf("features without Docker %v", f.Features)
	}
	if _, err := h.Call(context.Background(), proto.MethodTemplateBuild, custom, nil); err != nil {
		t.Fatalf("a custom image's build asked for the host's Docker: %v", err)
	}
	if len(tier.builds) != 1 || tier.builds[0].Image == nil || tier.builds[0].Image.Ref != "python:3.13-slim" {
		t.Fatalf("builds %+v", tier.builds)
	}
}

// templateBuilder, read from the settings file, is off unless it is there.
func TestTemplateBuilderIsTheSettingsFiles(t *testing.T) {
	if templateBuilder(nil) != nil {
		t.Fatal("no setting switched the builder on")
	}
	got := templateBuilder(&TemplateBuilderConfig{Registries: []string{" ghcr.io ", "", "*.docker.io"}})
	if got == nil || !slices.Equal(got.Registries, []string{"ghcr.io", "*.docker.io"}) {
		t.Fatalf("builder %+v", got)
	}
	var cfg Config
	if err := json.Unmarshal([]byte(`{"templateBuilder":{"registries":["ghcr.io"]}}`), &cfg); err != nil || cfg.TemplateBuilder == nil || cfg.TemplateBuilder.Registries[0] != "ghcr.io" {
		t.Fatalf("settings %+v %v", cfg.TemplateBuilder, err)
	}
}

func TestTemplatesNeedTheMicroVMTier(t *testing.T) {
	tier := &fakeTier{running: map[string]bool{}}
	h := templateHost(t, map[string]Tier{isolate.Tier: tier}, []string{isolate.Tier})
	raw, _ := json.Marshal(proto.TemplateBuildParams{SnapshotID: "tsn_1"})
	var pe *proto.Error
	if _, err := h.Call(context.Background(), proto.MethodTemplateBuild, raw, nil); !errors.As(err, &pe) || pe.Code != proto.ErrUnsupported {
		t.Fatalf("got %v", err)
	}
	create, _ := json.Marshal(proto.CreateParams{SandboxID: "sbx_1", Template: &proto.TemplateBoot{BaseImage: "kantel/sandbox"}})
	if _, err := h.Call(context.Background(), proto.MethodCreate, create, nil); !errors.As(err, &pe) || pe.Code != proto.ErrInvalid {
		t.Fatalf("an isolate from a template: %v", err)
	}
	if len(tier.created) != 0 {
		t.Fatalf("created %v", tier.created)
	}
}

// Capacity counts the tier's template builds as it counts its sandboxes, the builds' disk too, and names them, so a
// control plane holding room for one stops when a report names it (packages/hosts reservedOn): counted once.
func TestCapacityNamesTheTemplateBuildsItCounts(t *testing.T) {
	tier := &fakeTemplateTier{fakeTier: fakeTier{running: map[string]bool{}}, usedMiB: 2048}
	h := templateHost(t, map[string]Tier{microvm.Tier: tier}, []string{microvm.Tier})
	h.facts.MemoryMiB = 8192
	// Not measured here: the measure reads the tiers in the background, which the test changes below.
	h.disk.measuring = true
	before := h.Capacity()
	if before.FreeMemoryMiB != 6144 || len(before.Builds) != 0 {
		t.Fatalf("capacity %+v", before)
	}
	tier.held = map[string]proto.Size{"tsn_a": {VCPUs: 2, MemoryMiB: 4096, DiskGiB: 1}}
	during := h.Capacity()
	if during.FreeMemoryMiB != 2048 || !slices.Equal(during.Builds, []string{"tsn_a"}) || during.FreeDiskGiB != max(0, before.FreeDiskGiB-1) {
		t.Fatalf("capacity during the build %+v (before %+v)", during, before)
	}
	// What the tier may use (microvm.Config.Budget) is the budget less the other tiers' use, never its own.
	iso := &fakeTier{running: map[string]bool{}}
	h.tiers[isolate.Tier] = &usedTier{fakeTier: iso, usedMiB: 512}
	if memory, _ := h.budgetBeside(microvm.Tier)(); memory != 8192-512 {
		t.Fatalf("budget %d MiB", memory)
	}
}

// usedTier is a tier whose sandboxes use usedMiB.
type usedTier struct {
	*fakeTier
	usedMiB int64
}

func (u *usedTier) Usage() (int64, int, int) { return u.usedMiB, 0, 0 }

// templateRegistry, the operator's registry templates' bases are pulled from, is read from the settings file and has no
// default: unset, the host pulls no base.
func TestTemplateRegistryIsTheSettingsFiles(t *testing.T) {
	dir := t.TempDir()
	for raw, want := range map[string]string{`{"templateRegistry": "ghcr.io/lleverage-ai"}`: "ghcr.io/lleverage-ai", `{}`: ""} {
		path := filepath.Join(dir, "config.json")
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		cfg, err := LoadConfig(path)
		if err != nil || cfg.TemplateRegistry != want {
			t.Fatalf("%s: templateRegistry %q %v, want %q", raw, cfg.TemplateRegistry, err, want)
		}
	}
}

// A template.build call counts as building from its arrival until its answer is sent, so a reconnect to report new
// runtimes (reconnectOnRuntimes) waits for it.
func TestTemplateBuildCallsHoldTheRuntimesReconnect(t *testing.T) {
	tier := &fakeTemplateTier{fakeTier: fakeTier{running: map[string]bool{}}, gate: make(chan struct{})}
	h := templateHost(t, map[string]Tier{microvm.Tier: tier}, []string{microvm.Tier})
	_, c := connectSession(t, h)
	raw, _ := json.Marshal(proto.TemplateBuildParams{SnapshotID: "tsn_1", BaseImage: "kantel/sandbox", VCPUs: 2, MemoryMiB: 2048, KeyHash: "k"})
	c.send(proto.Message{Type: "call", ID: "1", Method: proto.MethodTemplateBuild, Params: raw})
	deadline := time.Now().Add(5 * time.Second)
	for !h.buildingTemplates() {
		if time.Now().After(deadline) {
			t.Fatal("a template.build call under way doesn't count")
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(tier.gate)
	if m := c.result("1"); m.Error != nil {
		t.Fatalf("build: %+v", m.Error)
	}
	for h.buildingTemplates() {
		if time.Now().After(deadline) {
			t.Fatal("an answered template.build call still counts")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// Flipping the kernel symlink (as image patching does on activation) updates Facts().GuestKernel without restarting the
// daemon, so reconnecting hosts advertise the active guest kernel rather than the startup one.
func TestFactsGuestKernelFollowsSymlinkFlip(t *testing.T) {
	dir := t.TempDir()
	k1 := filepath.Join(dir, "vmlinux-1")
	k2 := filepath.Join(dir, "vmlinux-2")
	if err := os.WriteFile(k1, []byte("Linux version 6.1.158 (k1@build) #1 SMP\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(k2, []byte("Linux version 6.1.158 (k2@build) #2 SMP\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "vmlinux")
	if err := os.Symlink(k1, link); err != nil {
		t.Fatal(err)
	}
	tier := &fakeTemplateTier{fakeTier: fakeTier{running: map[string]bool{}}}
	h := templateHost(t, map[string]Tier{microvm.Tier: tier}, []string{microvm.Tier})
	h.cfg.Kernel = link
	h.facts = h.withRuntime(h.facts)
	first := h.Facts().GuestKernel
	if !strings.HasPrefix(first, "6.1.158+") {
		t.Fatalf("initial GuestKernel %q, want 6.1.158+...", first)
	}
	// Flip the symlink atomically as image patching does.
	tmp := filepath.Join(dir, "vmlinux.next")
	if err := os.Symlink(k2, tmp); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, link); err != nil {
		t.Fatal(err)
	}
	second := h.Facts().GuestKernel
	if !strings.HasPrefix(second, "6.1.158+") || second == first {
		t.Fatalf("after symlink flip: GuestKernel %q (was %q)", second, first)
	}
}
