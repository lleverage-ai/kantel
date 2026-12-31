package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/agent"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

const (
	binPath  = "/usr/local/bin/kantel-host"
	unitPath = "/etc/systemd/system/kantel-host.service"
	// FirecrackerVersion is the Firecracker release the host runs (its snapshot format is tied to the version).
	FirecrackerVersion = "v1.17.0"
)

// The service: VMs are in their own process groups and KillMode=process leaves them running across a restart or an
// update; the next run adopts them. Their Firecrackers are in the unit's control group, so OOMPolicy=continue keeps the
// unit running when the kernel's out-of-memory killer ends one of them: by default (stop) systemd fails the unit and
// restarts kantel-host, dropping its connection, for the loss of one VM.
const unit = `[Unit]
Description=Kantel host: runs Kantel sandboxes (microVMs and isolates)
Documentation=https://kantel.dev/docs/hosts
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/kantel-host run
Restart=always
RestartSec=2
KillMode=process
OOMPolicy=continue
LimitNOFILE=1048576
TasksMax=infinity

[Install]
WantedBy=multi-user.target
`

// previousUnits are the unit texts earlier releases installed, exactly: a run finding one of them brings it up to
// `unit` (upgradeUnit), since an update replaces only the binary. A unit an operator changed is never one of them.
var previousUnits = []string{unitBeforeOOMPolicy}

// unitBeforeOOMPolicy is the unit every release installed until OOMPolicy=continue.
const unitBeforeOOMPolicy = `[Unit]
Description=Kantel host: runs Kantel sandboxes (microVMs and isolates)
Documentation=https://kantel.dev/docs/hosts
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/kantel-host run
Restart=always
RestartSec=2
KillMode=process
LimitNOFILE=1048576
TasksMax=infinity

[Install]
WantedBy=multi-user.target
`

// upgradeUnit rewrites the systemd unit at path to `unit` when it is one an earlier release installed
// (previousUnits), and has systemd read it again (reload): the running service takes the new settings without a
// restart. Answers whether it did.
func upgradeUnit(path string, reload func() error) (bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if !slices.Contains(previousUnits, string(raw)) {
		return false, nil
	}
	if err := os.WriteFile(path, []byte(unit), 0o644); err != nil {
		return false, err
	}
	return true, reload()
}

type labelFlag map[string]string

func (l labelFlag) String() string { return fmt.Sprint(map[string]string(l)) }
func (l labelFlag) Set(v string) error {
	for _, kv := range strings.Split(v, ",") {
		k, val, ok := strings.Cut(kv, "=")
		if !ok || k == "" {
			return fmt.Errorf("label %q: want key=value", kv)
		}
		l[k] = val
	}
	return nil
}

// listFlag is a repeatable flag whose values may also be comma-separated.
type listFlag []string

func (l *listFlag) String() string { return strings.Join(*l, ",") }

func (l *listFlag) Set(v string) error {
	for _, item := range strings.Split(v, ",") {
		if item = strings.TrimSpace(item); item != "" {
			*l = append(*l, item)
		}
	}
	return nil
}

// parseInstall reads install's options.
func parseInstall(args []string) (installOptions, error) {
	return parseInstallAs("install", args)
}

// parseInstallAs reads the options of install, or of plan (then help and usage errors are plan's).
func parseInstallAs(cmd string, args []string) (installOptions, error) {
	fs := newFlags(cmd)
	// Not the environment as the flags' defaults: help would print a token that's set.
	controlPlane := fs.String("url", "", "Kantel's `URL` (default: $KANTEL_URL)")
	token := fs.String("token", "", "A kth_ registration `token` from Kantel's Hosts page (default: $KANTEL_HOST_TOKEN)")
	name := fs.String("name", "", "The host's `name` in Kantel (default: its hostname)")
	labels := labelFlag{}
	fs.Var(labels, "label", "A label, `key=value` (repeatable, or comma-separated)")
	images := fs.String("images", "", "The `source` of the kernel and images: a URL or a directory (default: Kantel's)")
	root := fs.String("root", agent.DefaultRoot, "Where sandboxes live, a `directory`")
	configPath := fs.String("config", defaultConfigPath, "The settings `file`")
	tiers := fs.String("tiers", "", "The `tiers` to run: microvm, isolate or both, comma-separated (default: what the machine can)")
	isolateRuntime := fs.String("isolate-runtime", "", "The isolate `runtime`: native runs isolates with kantel-isolate on the host itself (no KVM; trusted code only)")
	proxyDataPath := fs.Bool("proxy-data-path", false, "Turn on the egress data path (experimental): sandboxes' traffic goes through the control plane's proxy settings")
	injectGuestAgent := fs.Bool("inject-guest-agent", false, "Boot microVMs through Kantel's initramfs, which puts the guest agent into any Linux image (experimental)")
	meshPort := fs.Int("mesh-port", 0, "The UDP `port` of the WireGuard mesh with the other hosts of this host's pool (default 51820; -1: no mesh)")
	meshEndpoints := &listFlag{}
	fs.Var(meshEndpoints, "mesh-endpoint", "Where the host's mesh peers reach it besides its own addresses, `host:port`, such as a forwarded port (repeatable, or comma-separated)")
	syncRate := fs.Int("sync-rate", 0, "The most peer sync moves over the mesh each way, in `Mbit/s` (default half the link the host detects; -1: no limit)")
	allowUnconfined := fs.Bool("allow-unconfined-vms", false, "Run VMs even where each one's process can't be given a user of its own: as kantel-host's own user, for sandboxes you trust")
	noStart := fs.Bool("no-start", false, "Install and register, but don't start the service")
	dryRun := fs.Bool("dry-run", false, "Print every download, file, directory, unit, command and registration install would make, and change nothing (the token isn't used)")
	if err := fs.parse(args); err != nil {
		return installOptions{}, err
	}
	// install takes no operands. Go's flags stop at the first one, so anything after it (`--no-start false
	// --dry-run`) would go unread: a dry run that was asked for must never become an install.
	if fs.NArg() > 0 {
		// Not echoed: what's left may hold the token, still unused.
		return installOptions{}, usageErrorf(cmd, "%s takes options only, and stopped reading at an argument that isn't one (such as false after --no-start), so nothing from there on was read and nothing was done: give a true or false flag its value with =, as in --no-start=false", cmd)
	}
	// The environment only for a flag that wasn't given: --token= (empty) on purpose keeps the registration, whatever
	// KANTEL_HOST_TOKEN says.
	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	if !given["url"] {
		*controlPlane = os.Getenv("KANTEL_URL")
	}
	if !given["token"] {
		*token = os.Getenv("KANTEL_HOST_TOKEN")
	}
	return installOptions{
		controlPlane: *controlPlane, token: *token, name: *name, images: *images, root: *root, configPath: *configPath,
		tiers: *tiers, isolateRuntime: *isolateRuntime, labels: labels, proxyDataPath: *proxyDataPath,
		injectGuestAgent: *injectGuestAgent, noStart: *noStart, dryRun: *dryRun, meshPort: *meshPort, meshEndpoints: *meshEndpoints,
		syncRate: *syncRate, allowUnconfined: *allowUnconfined,
	}, nil
}

// install is `install`, or with planOnly `plan`: install's options, but only ever the dry run, whatever they say.
// install.sh --dry-run runs `plan`, so an option that takes "--dry-run" as its value (`--name --dry-run`) can't turn
// its preview into an install.
func install(args []string, planOnly bool) error {
	return runInstall(thisMachine(), args, planOnly)
}

// runInstall is `install`: its options read in full before anything else, then the plan, printed (--dry-run, or
// planOnly) or done.
func runInstall(in *installer, args []string, planOnly bool) error {
	cmd := "install"
	if planOnly {
		cmd = "plan"
	}
	o, err := parseInstallAs(cmd, args)
	if err != nil {
		return err
	}
	if planOnly {
		o.dryRun = true
	}
	plan, err := in.planInstall(o)
	var usage *usageError
	if errors.As(err, &usage) {
		// A missing --url or --token is a usage error of the command that was run.
		usage.cmd = cmd
	}
	if err != nil {
		return err
	}
	if o.dryRun {
		printPlan(in.out, plan)
		return nil
	}
	return in.doPlan(plan)
}

func runOutput(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return string(out), err
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := dst + ".new"
	out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, dst)
}

// ImageManifest is <images>/manifest.json: the files a host needs, by name, for this architecture (package images,
// which the daemon's image updates share).
type ImageManifest = images.Manifest

type ImageFile = images.File

func archName() string { return images.Arch() }

// open reads a file from a URL or a directory.
func open(base, rel string) (io.ReadCloser, error) {
	return images.Open(context.Background(), base, rel)
}

// fetch writes one file, checking its digest; a file already there with the right digest is kept.
func fetch(base string, f ImageFile, dst string, mode os.FileMode) error {
	return images.Fetch(context.Background(), base, f, dst, mode)
}

// fileSHA256 hashes a file as it is on disk.
func fileSHA256(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// custom is a configured image path when it isn't the installer's own (images/<name> under root), else "".
func custom(root, configured, name string) string {
	if root == "" {
		root = agent.DefaultRoot
	}
	if configured == "" || filepath.Clean(configured) == filepath.Join(root, "images", name) {
		return ""
	}
	return configured
}

// kept is which of the operator's own files install keeps (custom): fetchImages fetches none of them.
type kept struct{ image, agent bool }

// keptFiles is the operator's own sandbox image and guest agent in loaded (settings read with their root), which an
// install to newRoot keeps. Who owns a file is where it is: the installer owns <root>/images/sandbox.ext4 and
// <root>/images/kantel-guest, and nothing else. So an operator's file can't be kept at one of those under newRoot,
// where the next run would take it for the installer's: that's an error, not a guess.
func keptFiles(loaded agent.Config, newRoot string) (image, agentBin string, keep kept, err error) {
	image, agentBin = custom(loaded.Root, loaded.SandboxImage, "sandbox.ext4"), custom(loaded.Root, loaded.GuestAgent, "kantel-guest")
	for _, own := range []struct{ path, name, setting string }{{image, "sandbox.ext4", "sandboxImage"}, {agentBin, "kantel-guest", "guestAgent"}} {
		if own.path != "" && custom(newRoot, own.path, own.name) == "" {
			return "", "", kept{}, fmt.Errorf("%s %s is the installer's own path for its %s under --root %s: move your file elsewhere (any other name will do) and set %s to it", own.setting, own.path, own.name, newRoot, own.setting)
		}
	}
	return image, agentBin, kept{image: image != "", agent: agentBin != ""}, nil
}

// checkArch says, before anything is downloaded, when the images are for other architectures only: one release holds
// each architecture's kernel and sandbox image side by side (vmlinux-<arch>, sandbox-<arch>.ext4), and a host takes
// its own.
func checkArch(manifest ImageManifest, arch string) error {
	var missing []string
	for _, name := range []string{"vmlinux-" + arch, "sandbox-" + arch + ".ext4"} {
		if _, ok := manifest.Files[name]; !ok {
			missing = append(missing, name)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	var others []string
	for _, other := range []string{"amd64", "arm64"} {
		if _, ok := manifest.Files["sandbox-"+other+".ext4"]; ok && other != arch {
			others = append(others, other)
		}
	}
	if len(others) > 0 {
		return fmt.Errorf("no %s images (%s), only %s: use a release with %s images, or --images with your own build (ARCHES=%s apps/host/guest/release.sh)",
			arch, strings.Join(missing, ", "), strings.Join(others, ", "), arch, arch)
	}
	return fmt.Errorf("the images manifest has no %s", strings.Join(missing, " or "))
}

func untar(r io.Reader, dir string) error {
	gz, err := gzip.NewReader(r)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		target := filepath.Join(dir, filepath.Clean("/"+h.Name))
		switch h.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, os.FileMode(h.Mode)&0o755)
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, tr); err != nil {
				out.Close()
				return err
			}
			out.Close()
		}
	}
}

// register trades a kth_ token for the host's ID and credential.
func register(cfg agent.Config, token string) (string, string, error) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	facts := proto.Facts{Version: version, Protocol: proto.ProtocolVersion, OS: runtime.GOOS, Arch: hostinfo.Arch(), Kernel: hostinfo.Kernel(), CPUs: runtime.NumCPU(), MemoryMiB: hostinfo.MemoryMiB()}
	if h, err := agent.New(cfg, version, log); err == nil {
		facts = h.Facts()
		h.Close()
	}
	name := cfg.Name
	if name == "" {
		name, _ = os.Hostname()
	}
	req := map[string]any{"token": token, "name": name, "facts": facts}
	if len(cfg.Labels) > 0 {
		req["labels"] = cfg.Labels // a nil map would be null, which Kantel refuses
	}
	body, _ := json.Marshal(req)
	res, err := http.Post(cfg.ControlPlane+"/v1/hosts/register", "application/json", bytes.NewReader(body))
	if err != nil {
		return "", "", err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 && res.StatusCode != 201 {
		var e struct {
			Error   any    `json:"error"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &e)
		msg := e.Message
		if msg == "" {
			msg = strings.TrimSpace(string(raw))
		}
		return "", "", fmt.Errorf("registering: %s: %s", res.Status, msg)
	}
	var out struct {
		HostID     string `json:"hostId"`
		Credential string `json:"credential"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.Credential == "" {
		return "", "", fmt.Errorf("registering: unexpected answer %s", strings.TrimSpace(string(raw)))
	}
	return out.HostID, out.Credential, nil
}

// binaryUpdater replaces the kantel-host at dst with one Kantel's release workflow built.
type binaryUpdater struct {
	dst string
	// verify refuses a binary (at path, from url, whose SHA-256 is sum) that isn't one; nil checks nothing, as the
	// operator chose.
	verify func(ctx context.Context, url, path, sum string) error
}

func newBinaryUpdater(cfg agent.Config, unverified bool) binaryUpdater {
	u := binaryUpdater{dst: binPath}
	if !unverified {
		// Kantel's own copy, kept at the pinned version: never the one an operator named for images (cfg.Cosign), which
		// fetching would replace.
		u.verify = newProvenance(cfg.OwnCosign()).verify
	}
	return u
}

// selfUpdater replaces the binary and exits; systemd starts the new one, which adopts the running VMs. The control
// plane names the URL and maybe the digest, so neither says anything about who built the binary: updater checks that.
func selfUpdater(updater binaryUpdater, log *slog.Logger) agent.Updater {
	return func(ctx context.Context, p proto.UpdateParams) error {
		u := strings.NewReplacer("{version}", p.Version, "{os}", runtime.GOOS, "{arch}", archName()).Replace(p.URL)
		want := p.SHA256
		// A binary from one of Kantel's GitHub Releases is checked against the release's SHA256SUMS.
		if i := strings.LastIndex(u, "/"); want == "" && strings.HasPrefix(u, releaseRepo+"/") && i > 0 {
			sum, err := releaseSum(ctx, u[:i], u[i+1:])
			if err != nil {
				return err
			}
			want = sum
		}
		if err := updater.install(ctx, u, want, p.Version); err != nil {
			return err
		}
		log.Info("updated; restarting", "version", p.Version)
		go func() {
			time.Sleep(500 * time.Millisecond)
			os.Exit(0)
		}()
		return nil
	}
}

// releaseRepo is where Kantel's releases are: each carries kantel-host-linux-{amd64,arm64} and SHA256SUMS.
const releaseRepo = "https://github.com/lleverage-ai/kantel/releases"

// hostAsset is this machine's kantel-host in a release.
func hostAsset() string { return "kantel-host-linux-" + archName() }

// releaseBase is the download URL of a release's files: "latest" or a version such as 0.2.0.
func releaseBase(version string) string {
	if version == "" || version == "latest" {
		return releaseRepo + "/latest/download"
	}
	return releaseRepo + "/download/v" + strings.TrimPrefix(version, "v")
}

// releaseSum reads asset's SHA-256 from the release's SHA256SUMS.
func releaseSum(ctx context.Context, base, asset string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/SHA256SUMS", nil)
	if err != nil {
		return "", err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return "", fmt.Errorf("GET %s/SHA256SUMS: %s", base, res.Status)
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return "", err
	}
	if sum := parseSums(string(raw))[asset]; sum != "" {
		return sum, nil
	}
	return "", fmt.Errorf("%s/SHA256SUMS has no line for %s", base, asset)
}

// parseSums reads sha256sum's output: "<hex>  <name>" a line ("*<name>" in binary mode).
func parseSums(text string) map[string]string {
	sums := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && len(fields[0]) == 64 {
			sums[strings.TrimPrefix(fields[1], "*")] = strings.ToLower(fields[0])
		}
	}
	return sums
}

// install puts the binary at u in place, once it has checked its digest (want, unless empty), who built it, and that
// it runs and is version (unless empty): a genuine binary of another release isn't what was asked for.
func (b binaryUpdater) install(ctx context.Context, u, want, version string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return fmt.Errorf("GET %s: %s", u, res.Status)
	}
	var reader io.Reader = res.Body
	if strings.HasSuffix(u, ".gz") {
		gz, err := gzip.NewReader(res.Body)
		if err != nil {
			return err
		}
		reader = gz
	}
	raw, err := io.ReadAll(io.LimitReader(reader, 256<<20))
	if err != nil {
		return err
	}
	digest := sha256.Sum256(raw)
	sum := hex.EncodeToString(digest[:])
	if want != "" && sum != want {
		return errors.New("the update's digest doesn't match")
	}
	tmp := b.dst + ".new"
	defer os.Remove(tmp) // Gone already once it is in place.
	if err := os.WriteFile(tmp, raw, 0o755); err != nil {
		return err
	}
	if b.verify != nil {
		if err := b.verify(ctx, u, tmp, sum); err != nil {
			return fmt.Errorf("not installing %s: %w", u, err)
		}
	}
	// Its help begins "kantel-host <version>:", as every release's has: the CLIs print the same bare version.
	out, err := exec.Command(tmp, "help").Output()
	if err != nil {
		return fmt.Errorf("the new binary doesn't run: %v", err)
	}
	is, _, _ := strings.Cut(string(out), ":")
	got, ok := strings.CutPrefix(is, "kantel-host ")
	if !ok {
		return fmt.Errorf("not installing %s: it isn't kantel-host", u)
	}
	if version != "" && got != strings.TrimPrefix(version, "v") {
		return fmt.Errorf("not installing %s: it is kantel-host %s, not %s", u, got, version)
	}
	fmt.Fprintf(os.Stderr, "new binary: %s\n", is)
	return os.Rename(tmp, b.dst)
}

func updateCmd(args []string) error {
	fs := newFlags("update")
	configPath := fs.String("config", defaultConfigPath, "The settings `file`")
	from := fs.String("url", "", "The binary's `URL` (default: Kantel's GitHub Release for --version, checked against its SHA256SUMS)")
	unverified := fs.Bool("unverified", false, "Install it without checking that Kantel's release workflow built it")
	ver := fs.String("version", "latest", "The `release`, such as 0.2.0, or latest")
	if err := fs.parse(args); err != nil {
		return err
	}
	if err := fs.noArgs(); err != nil {
		return err
	}
	if os.Geteuid() != 0 {
		return errors.New("update needs root")
	}
	cfg, err := agent.LoadConfig(*configPath)
	if err != nil {
		return err
	}
	ctx := context.Background()
	u, want, wantVersion := *from, "", ""
	if u == "" {
		if *ver != "latest" {
			wantVersion = *ver
		}
		base := releaseBase(*ver)
		asset := hostAsset()
		sum, err := releaseSum(ctx, base, asset)
		if err != nil {
			return err
		}
		u, want = base+"/"+asset, sum
	}
	if err := newBinaryUpdater(cfg, *unverified || cfg.AllowUnverifiedUpdates).install(ctx, u, want, wantVersion); err != nil {
		return err
	}
	if out, err := runOutput("systemctl", "restart", "kantel-host"); err != nil {
		return fmt.Errorf("systemctl restart: %v: %s", err, out)
	}
	fmt.Println("updated and restarted")
	return nil
}

func uninstall(args []string) error {
	fs := newFlags("uninstall")
	configPath := fs.String("config", defaultConfigPath, "The settings `file`")
	purge := fs.Bool("purge", false, "Also delete the sandboxes, snapshots, images, settings and the binary")
	yes := fs.Bool("yes", false, "Confirm --purge")
	if err := fs.parse(args); err != nil {
		return err
	}
	if err := fs.noArgs(); err != nil {
		return err
	}
	// The root comes only from settings that were read (or that don't exist, which LoadConfig takes as the defaults):
	// a file it can't read never turns into a guessed directory to delete.
	cfg, loadErr := agent.LoadConfig(*configPath)
	if *purge && !*yes {
		again := "sudo kantel-host uninstall --purge --yes"
		if *configPath != defaultConfigPath {
			again = fmt.Sprintf("sudo kantel-host uninstall --config %s --purge --yes", *configPath)
		}
		root := cfg.Root
		if loadErr != nil {
			root = "the directory " + *configPath + " names, which can't be read now"
		}
		return usageErrorf("uninstall", "--purge deletes every sandbox and snapshot on this host and its images (%s), its settings (%s) and %s, and that can't be undone. To do it, run: %s",
			root, *configPath, binPath, again)
	}
	if *purge && loadErr != nil {
		return fmt.Errorf("can't read the settings, so --purge doesn't know what to delete, and did nothing: %w. Fix or remove %s first (without it, uninstall --purge deletes %s)", loadErr, *configPath, agent.DefaultRoot)
	}
	if os.Geteuid() != 0 {
		return errors.New("uninstall needs root")
	}
	_, _ = runOutput("systemctl", "disable", "--now", "kantel-host")
	// The VMs outlive the service (KillMode=process): stop them too.
	_, _ = runOutput("pkill", "-f", filepath.Join(cfg.Root, "bin", "firecracker"))
	_ = os.Remove(unitPath)
	_, _ = runOutput("systemctl", "daemon-reload")
	if *purge {
		if err := os.RemoveAll(cfg.Root); err != nil {
			return err
		}
		_ = os.Remove(*configPath)
		_ = os.Remove(binPath)
	}
	fmt.Println("uninstalled")
	return nil
}
