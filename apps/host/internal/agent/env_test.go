package agent

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// envTier keeps each sandbox's env as microvm and isolate keep it in meta.json, and runs a guest's commands as a
// shell would (sh -c with stdin) against a directory standing in for the guest's /.
type envTier struct {
	Tier // unimplemented methods panic

	mu      sync.Mutex
	name    string
	env     map[string]map[string]string
	state   map[string]string
	execs   []proto.ExecParams
	root    string
	failRun bool
	files   map[string]string
	fences  proto.SetUpFences
	// full has its record fail to be saved.
	full bool
}

func (f *envTier) SetUpFence(_, path string) proto.SetUpFence { return f.fences[path] }

func (f *envTier) TakeSetUpFence(_, path string, taken proto.SetUpFence, since int64) error {
	if f.full {
		return errors.New("no space left on device")
	}
	f.fences = f.fences.With(path, taken, since)
	return nil
}

func newEnvTier(t *testing.T, name string) *envTier {
	return &envTier{name: name, env: map[string]map[string]string{}, state: map[string]string{}, root: t.TempDir()}
}

func (f *envTier) Get(id string) (proto.SandboxInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	state, ok := f.state[id]
	if !ok {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	return proto.SandboxInfo{ID: id, Tier: f.name, State: state}, nil
}

func (f *envTier) SetEnv(id string, env map[string]string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.state[id]; !ok {
		return &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	f.env[id] = maps.Clone(env)
	return nil
}

func (f *envTier) EnvOf(id string) (map[string]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return maps.Clone(f.env[id]), nil
}

// Exec runs the command with the guest's paths moved under root: what a root shell in the guest would do.
func (f *envTier) Exec(ctx context.Context, p proto.ExecParams, _ func(string, string)) (proto.ExecResult, error) {
	f.mu.Lock()
	f.execs = append(f.execs, p)
	fail := f.failRun
	f.mu.Unlock()
	if fail {
		return proto.ExecResult{ExitCode: 1, Stderr: "mv: read-only file system\n"}, nil
	}
	if len(p.Argv) != 3 || p.Argv[0] != "/bin/sh" || p.Argv[1] != "-c" || p.User != "root" {
		return proto.ExecResult{}, errors.New("not a root sh -c")
	}
	script := strings.ReplaceAll(p.Argv[2], "/etc/kantel", filepath.Join(f.root, "etc/kantel"))
	stdin, err := base64.StdEncoding.DecodeString(p.Stdin)
	if err != nil {
		return proto.ExecResult{}, err
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
	cmd.Stdin = strings.NewReader(string(stdin))
	var stderr strings.Builder
	cmd.Stderr = &stderr
	res := proto.ExecResult{}
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if !errors.As(err, &exit) {
			return proto.ExecResult{}, err
		}
		res.ExitCode = exit.ExitCode()
	}
	res.Stderr = stderr.String()
	return res, nil
}

func (f *envTier) guestFile() string { return filepath.Join(f.root, guest.EnvFile) }

// WriteFile keeps what was written at each path.
func (f *envTier) WriteFile(_ context.Context, p proto.FileParams, data []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.files == nil {
		f.files = map[string]string{}
	}
	f.files[p.Path] = string(data)
	return nil
}

func (f *envTier) execCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.execs)
}

func newEnvHost(t *testing.T, tier *envTier) *Host {
	t.Helper()
	return &Host{
		cfg: Config{Root: t.TempDir()}, log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		tiers: map[string]Tier{tier.name: tier}, order: []string{tier.name}, bySlot: map[int]egress.Rules{},
		// A Kantel from before env.fetch: each sandbox.env applies its own env.
		envFetch: func(context.Context, string) (map[string]string, error) {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "Kantel answers no env.fetch call"}
		},
	}
}

// readEnvFile reads an env file as the guest agent's commandEnv does.
func readEnvFile(t *testing.T, path string) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		if k, v, ok := strings.Cut(line, "="); ok && k != "" {
			unq, err := strconv.Unquote(v)
			if err != nil {
				t.Fatalf("line %q: %v", line, err)
			}
			out[k] = unq
		}
	}
	return out
}

// A running microVM's env is replaced where the host keeps it, and its guest's env file rewritten in place, quoting
// and all: values the shell would expand or split come through exactly, as nothing passes through the shell but the
// file's bytes on stdin. An empty env removes the file, as the guest agent does at boot.
func TestSandboxEnvRewritesARunningMicroVMsEnvFile(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateRunning
	h := newEnvHost(t, tier)
	env := map[string]string{
		"GH_TOKEN": "kph_attached",
		"TRICKY":   "$(touch /tmp/pwned) `id` 'single' \"double\"\nsecond line\\",
		"EMPTY":    "",
	}
	if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: env}); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(tier.env["sbx_1"], env) {
		t.Fatalf("the host keeps %v", tier.env["sbx_1"])
	}
	if got := readEnvFile(t, tier.guestFile()); !maps.Equal(got, env) {
		t.Fatalf("the guest's file holds %q", got)
	}
	last := tier.execs[len(tier.execs)-1]
	if strings.Contains(last.Argv[2], "kph_attached") || slices.ContainsFunc(last.Argv, func(a string) bool { return strings.Contains(a, "pwned") }) {
		t.Fatalf("a value went into the command: %q", last.Argv)
	}
	if info, _ := os.Stat(tier.guestFile()); info.Mode().Perm() != 0o644 {
		t.Fatalf("mode %v", info.Mode().Perm())
	}

	// Detached: the variables it had go, the file is exactly the new env.
	if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: map[string]string{"ONLY": "this"}}); err != nil {
		t.Fatal(err)
	}
	if got := readEnvFile(t, tier.guestFile()); !maps.Equal(got, map[string]string{"ONLY": "this"}) {
		t.Fatalf("the guest's file holds %q", got)
	}
	if _, err := os.Stat(tier.guestFile() + ".new"); !os.IsNotExist(err) {
		t.Fatalf("the temporary file was left: %v", err)
	}

	// None at all: no file, and none to remove again is no error.
	for range 2 {
		if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(tier.guestFile()); !os.IsNotExist(err) {
		t.Fatalf("an empty env left the file: %v", err)
	}
	if len(tier.env["sbx_1"]) != 0 {
		t.Fatalf("the host keeps %v", tier.env["sbx_1"])
	}
}

// Resume is a start of a sandbox that runs already, in which a tier changes nothing.
func (f *envTier) Resume(_ context.Context, p proto.ResumeParams, _ bool) (proto.SandboxInfo, error) {
	return f.Get(p.SandboxID)
}

// A start of a microVM that runs already has its guest's env file hold the env it carries, as sandbox.env does: one whose
// live change never arrived has it from then on. One that says nothing of it leaves the file as it is.
func TestAStartOfARunningMicroVMTakesItsEnv(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateRunning
	h := newEnvHost(t, tier)
	start := func(env map[string]string) error {
		return call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Env: env})
	}
	env := map[string]string{"GH_TOKEN": "kph_attached"}
	for _, sent := range []map[string]string{env, nil} {
		if err := start(sent); err != nil {
			t.Fatal(err)
		}
		if got := readEnvFile(t, tier.guestFile()); !maps.Equal(got, env) || !maps.Equal(tier.env["sbx_1"], env) {
			t.Fatalf("sent %v, the guest's file holds %v and the host keeps %v", sent, got, tier.env["sbx_1"])
		}
	}
	if err := start(map[string]string{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(tier.guestFile()); !os.IsNotExist(err) || len(tier.env["sbx_1"]) != 0 {
		t.Fatalf("an empty env left the file (%v), and the host keeps %v", err, tier.env["sbx_1"])
	}
	tier.failRun = true
	if err := start(env); err == nil {
		t.Fatal("a file that couldn't be written wasn't said")
	}
}

// A stopped microVM, and an isolate (whose commands read the host's record), have only the host's record changed:
// the stopped one's guest gets the env with its identity when it boots.
func TestSandboxEnvOfAStoppedMicroVMOrAnIsolateChangesOnlyTheRecord(t *testing.T) {
	stopped := newEnvTier(t, microvm.Tier)
	stopped.state["sbx_1"] = proto.StateStopped
	iso := newEnvTier(t, isolate.Tier)
	iso.state["iso_1"] = proto.StateRunning
	for id, tier := range map[string]*envTier{"sbx_1": stopped, "iso_1": iso} {
		h := newEnvHost(t, tier)
		if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: id, Env: map[string]string{"A": "1"}}); err != nil {
			t.Fatalf("%s: %v", id, err)
		}
		if !maps.Equal(tier.env[id], map[string]string{"A": "1"}) || tier.execCount() != 0 {
			t.Fatalf("%s: kept %v, %d commands run", id, tier.env[id], tier.execCount())
		}
	}
}

// A sandbox.env applies the env Kantel has now (env.fetch), not its own, so a notification that lands late can't put
// an older env back; a Kantel from before env.fetch leaves the notification's own.
func TestSandboxEnvAppliesTheEnvKantelHasNow(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateStopped
	h := newEnvHost(t, tier)
	h.envFetch = func(context.Context, string) (map[string]string, error) {
		return map[string]string{"NEWEST": "1"}, nil
	}
	if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: map[string]string{"OLD": "1"}}); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(tier.env["sbx_1"], map[string]string{"NEWEST": "1"}) {
		t.Fatalf("kept %v, want Kantel's", tier.env["sbx_1"])
	}
	h.envFetch = func(context.Context, string) (map[string]string, error) {
		return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "Kantel answers no env.fetch call"}
	}
	if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: map[string]string{"GIVEN": "1"}}); err != nil {
		t.Fatal(err)
	}
	if !maps.Equal(tier.env["sbx_1"], map[string]string{"GIVEN": "1"}) {
		t.Fatalf("kept %v, want the notification's own from a Kantel before env.fetch", tier.env["sbx_1"])
	}
	for _, failure := range []error{&proto.Error{Code: proto.ErrUnavailable, Message: "down"}, errDisconnected} {
		h.envFetch = func(context.Context, string) (map[string]string, error) { return nil, failure }
		if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: map[string]string{"X": "1"}}); err == nil {
			t.Fatalf("%v: applied an env while Kantel couldn't say which is newest", failure)
		}
		if !maps.Equal(tier.env["sbx_1"], map[string]string{"GIVEN": "1"}) {
			t.Fatalf("%v: the env became %v", failure, tier.env["sbx_1"])
		}
	}
}

// A fenced write from an older set-up, delivered after a newer one's, is dropped; an unfenced write isn't ordered.
func TestFencedWritesNeverLandOverANewerSetUps(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateRunning
	h := newEnvHost(t, tier)
	writeAt := func(path string, fence int64, content string) {
		t.Helper()
		data := base64.StdEncoding.EncodeToString([]byte(content))
		if err := call(t, h, proto.MethodFileWrite, proto.FileParams{SandboxID: "sbx_1", Path: path, Data: data, Fence: fence}); err != nil {
			t.Fatal(err)
		}
	}
	write := func(fence int64, content string) { t.Helper(); writeAt("/home/user/.npmrc", fence, content) }
	write(5, "newer")
	write(3, "older")
	if got := tier.files["/home/user/.npmrc"]; got != "newer" {
		t.Fatalf("the file is %q, want the newer set-up's", got)
	}
	// Fences are per path: a newer set-up's write of one path doesn't drop an older one's of another.
	writeAt("/home/user/.other", 3, "other")
	if got := tier.files["/home/user/.other"]; got != "other" {
		t.Fatalf("the other path is %q, want it written", got)
	}
	write(5, "newer again")
	write(0, "the user's own")
	if got := tier.files["/home/user/.npmrc"]; got != "the user's own" {
		t.Fatalf("the file is %q, want an unfenced write taken", got)
	}
}

// An agent that has restarted, or a sandbox's new host, still drops an older set-up's write, by the fences kept with the
// sandbox. One taken longer ago than any older write can still come after holds back nothing, and goes.
func TestKeptFencesOutlastTheAgent(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateRunning
	write := func(h *Host, path string, fence int64, content string) {
		t.Helper()
		data := base64.StdEncoding.EncodeToString([]byte(content))
		if err := call(t, h, proto.MethodFileWrite, proto.FileParams{SandboxID: "sbx_1", Path: path, Data: data, Fence: fence}); err != nil {
			t.Fatal(err)
		}
	}
	h := newEnvHost(t, tier)
	write(h, "/a", 5, "newer")
	write(h, "/b", 5, "newer")

	restarted := newEnvHost(t, tier)
	write(restarted, "/a", 4, "older")
	if got := tier.files["/a"]; got != "newer" {
		t.Fatalf("after a restart the file is %q, want the newer set-up's", got)
	}
	long := tier.fences["/b"]
	long.At = time.Now().Add(-fencesKept - time.Minute).UnixMilli()
	tier.fences["/b"] = long
	write(restarted, "/a", 6, "newest")
	if _, ok := tier.fences["/b"]; ok || tier.fences["/a"].Fence != 6 {
		t.Fatalf("the fences kept are %v, want /a's alone", tier.fences)
	}
	tier.fences["/b"] = long
	write(newEnvHost(t, tier), "/b", 1, "a set-up since")
	if got := tier.files["/b"]; got != "a set-up since" {
		t.Fatalf("the file is %q: a fence from too long ago held back a write", got)
	}
}

// A piece of set-up that wrote a file, sent again as whoever sent it couldn't tell, leaves what the sandbox has made of
// the file since: through the agent's restart, and however long after. Another piece's write replaces it, as does one
// that names none, and a sandbox made again under the ID has nothing written yet.
func TestAPieceOfSetUpWritesAFileOnce(t *testing.T) {
	for _, tierName := range []string{microvm.Tier, isolate.Tier} {
		t.Run(tierName, func(t *testing.T) {
			tier := newEnvTier(t, tierName)
			tier.state["sbx_1"] = proto.StateRunning
			h := newEnvHost(t, tier)
			write := func(piece string, fence int64, content, want string) {
				t.Helper()
				data := base64.StdEncoding.EncodeToString([]byte(content))
				p := proto.FileParams{SandboxID: "sbx_1", Path: "/a", Data: data, Fence: fence, Piece: piece}
				if err := call(t, h, proto.MethodFileWrite, p); err != nil {
					t.Fatal(err)
				}
				if got := tier.files["/a"]; got != want {
					t.Fatalf("the file is %q after %s's write, want %q", got, piece, want)
				}
			}
			write("pw_1", 1, "given", "given")
			tier.files["/a"] = "changed since"
			write("pw_1", 2, "given", "changed since")
			// The second try's fence counts, though it wrote nothing.
			write("pw_0", 1, "older", "changed since")

			h = newEnvHost(t, tier)
			long := tier.fences["/a"]
			long.At = time.Now().Add(-fencesKept - time.Minute).UnixMilli()
			tier.fences["/a"] = long
			write("pw_1", 3, "given", "changed since")
			write("pw_2", 4, "another's", "another's")
			write("", 5, "from an older Kantel", "from an older Kantel")
			write("pw_2", 6, "another's", "another's")

			tier.fences, tier.files["/a"] = nil, ""
			write("pw_2", 7, "another's", "another's")
		})
	}
}

// A write whose fence can't be kept fails, so its set-up is done again, and holds back older ones meanwhile.
func TestAFenceThatCannotBeKeptFailsItsWrite(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateRunning
	h := newEnvHost(t, tier)
	write := func(fence int64, content string) error {
		data := base64.StdEncoding.EncodeToString([]byte(content))
		return call(t, h, proto.MethodFileWrite, proto.FileParams{SandboxID: "sbx_1", Path: "/a", Data: data, Fence: fence})
	}
	tier.full = true
	if err := write(5, "newer"); !errors.Is(err, errFenceUnsaved) {
		t.Fatalf("answered %v", err)
	}
	if err := write(4, "older"); err != nil || tier.files["/a"] != "newer" {
		t.Fatalf("the file is %q (%v), want the newer set-up's", tier.files["/a"], err)
	}
	tier.full = false
	if err := write(5, "again"); err != nil || tier.fences["/a"].Fence != 5 {
		t.Fatalf("the fences kept are %v (%v)", tier.fences, err)
	}
}

// A fence is kept while an older write may still come, its sandbox deleted or not, and no longer.
func TestFencesAreLetGoOfOnceNoOlderWriteCanCome(t *testing.T) {
	var fences writeFences
	old, recent := fences.of("sbx_1", "/a"), fences.of("sbx_2", "/a")
	recent.highest = 7
	old.asked = time.Now().Add(-fencesKept - time.Second)
	recent.asked = time.Now().Add(-fencesKept + time.Minute)
	fences.swept = time.Now().Add(-fencesSweptEvery - time.Second)
	if fences.of("sbx_2", "/a") != recent {
		t.Fatal("a fence an older write may still come for was let go of")
	}
	if len(fences.byPath) != 1 {
		t.Fatalf("%d fences are kept, not the one in use", len(fences.byPath))
	}
}

// What a fenced write's fence costs on a host that keeps many.
func BenchmarkFenceOfAPathAmongMany(b *testing.B) {
	for _, kept := range []int{100, 10_000} {
		b.Run(fmt.Sprint(kept), func(b *testing.B) {
			var fences writeFences
			for i := range kept {
				fences.of(fmt.Sprintf("sbx_%d", i), "/home/user/.npmrc")
			}
			b.ResetTimer()
			for range b.N {
				fences.of("sbx_0", "/home/user/.npmrc")
			}
		})
	}
}

// A guest that can't write the file fails the call, saying so, with the host's record changed already (its next boot
// has the env); an unknown sandbox and a call without one are refused.
func TestSandboxEnvFailures(t *testing.T) {
	tier := newEnvTier(t, microvm.Tier)
	tier.state["sbx_1"] = proto.StateRunning
	tier.failRun = true
	h := newEnvHost(t, tier)
	err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_1", Env: map[string]string{"A": "1"}})
	if err == nil || !strings.Contains(err.Error(), "read-only file system") {
		t.Fatalf("a failed rewrite: %v", err)
	}
	if !maps.Equal(tier.env["sbx_1"], map[string]string{"A": "1"}) {
		t.Fatalf("the host keeps %v", tier.env["sbx_1"])
	}
	var perr *proto.Error
	if err := call(t, h, proto.MethodEnv, proto.EnvParams{SandboxID: "sbx_nope"}); !errors.As(err, &perr) || perr.Code != proto.ErrNotFound {
		t.Fatalf("an unknown sandbox: %v", err)
	}
	if err := call(t, h, proto.MethodEnv, proto.EnvParams{}); !errors.As(err, &perr) || perr.Code != proto.ErrInvalid {
		t.Fatalf("no sandbox: %v", err)
	}
}

// Hosts say they take sandbox.env.
func TestFactsAdvertiseSandboxEnv(t *testing.T) {
	h := newEnvHost(t, newEnvTier(t, isolate.Tier))
	if facts := h.makeFacts(); !slices.Contains(facts.Features, proto.FeatureSandboxEnv) {
		t.Fatalf("features %v", facts.Features)
	}
}
