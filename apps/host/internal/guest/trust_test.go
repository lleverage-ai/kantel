package guest

import (
	"bufio"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
)

// kantelCA is a sandbox's own egress CA, as the host makes it: its name falls anywhere in the certificate's base64.
func kantelCA(t *testing.T, name string) string {
	t.Helper()
	ca, err := egress.NewCA(name, []string{"api.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	return ca.CertPEM()
}

func certOf(body string) string { return pemBegin + "\n" + body + "\n" + pemEnd + "\n" }

// guestImage is an image's trust store: its bundle, the file Kantel installs its certificates in, its record of them and, in an image
// with one, its update-ca-certificates, which writes the bundle from the system's certificates and that file alone.
type guestImage struct {
	trustStore
	t                  *testing.T
	dir, system, tools string
	tool               bool
}

func newImage(t *testing.T, tool bool, bundle string) guestImage {
	t.Helper()
	dir := t.TempDir()
	s := guestImage{
		trustStore{filepath.Join(dir, "local", "kantel.crt"), filepath.Join(dir, "certs", "all.crt"), filepath.Join(dir, "etc", "record")},
		t, dir, filepath.Join(dir, "system"), filepath.Join(dir, "bin"), tool,
	}
	for _, path := range []string{s.file, s.bundle, s.record, filepath.Join(s.tools, "sh")} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	s.write(s.bundle, bundle)
	s.write(s.system, certOf("c3lzdGVt"))
	// All the script uses: an image may have no more.
	for _, name := range []string{"cat", "mkdir", "mv", "rm"} {
		at, err := exec.LookPath(name)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(at, filepath.Join(s.tools, name)); err != nil {
			t.Fatal(err)
		}
	}
	if tool {
		// What programs read as it starts, which takes it a second or more. Once, it fails before it replaces the bundle, or
		// the disk is full by the time it has.
		script := `#!/bin/sh
cd ` + dir + `
cat certs/all.crt > seen
if [ -e broken ]; then rm broken; exit 1; fi
if [ -e slow ]; then read -r _ < slow; fi
cat system > certs/all.crt
if [ -e local/kantel.crt ]; then cat local/kantel.crt >> certs/all.crt; fi
if [ -e filling ]; then mv filling certs/all.crt.kantel; fi
`
		// No process is started as it is written: one that had it open for writing would keep it from being run.
		syscall.ForkLock.RLock()
		err := os.WriteFile(filepath.Join(s.tools, "update-ca-certificates"), []byte(script), 0o755)
		syscall.ForkLock.RUnlock()
		if err != nil {
			t.Fatal(err)
		}
	}
	return s
}

func (s guestImage) write(path, text string) {
	s.t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		s.t.Fatal(err)
	}
}

func (s guestImage) read(path string) string {
	raw, _ := os.ReadFile(path)
	return string(raw)
}

// boot has the guest agent trust want, as at a boot, resume, fork or restore.
func (s guestImage) boot(want string) error {
	rebuild := func() error { return fmt.Errorf("no tool: %w", exec.ErrNotFound) }
	if s.tool {
		rebuild = func() error { return exec.Command(filepath.Join(s.tools, "update-ca-certificates")).Run() }
	}
	_, err := s.set(want, rebuild)
	return err
}

// script is the host's for it, as in a guest that runs.
func (s guestImage) script(want string) *exec.Cmd {
	what := "install"
	if want == "" {
		what = "remove"
	}
	cmd := exec.Command("/bin/sh", "-c", EgressCAScript(), "sh", what, s.file, s.bundle, s.record)
	cmd.Env = []string{"PATH=" + s.tools}
	cmd.Stdin = strings.NewReader(want)
	return cmd
}

// change has the host's script do it.
func (s guestImage) change(want string) error {
	if out, err := s.script(want).CombinedOutput(); err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	return nil
}

// older does what a guest agent from before the record does at a boot.
func (s guestImage) older(want string) error {
	if want == "" {
		return nil
	}
	s.write(s.file, want)
	if s.tool {
		return exec.Command(filepath.Join(s.tools, "update-ca-certificates")).Run()
	}
	s.write(s.bundle, strings.TrimSpace(s.read(s.bundle))+"\n"+want)
	return nil
}

// fail has the next change fail part way: at how.
func (s guestImage) fail(how string) {
	s.t.Helper()
	full := map[string]string{"record": s.record + ".kantel", "bundle": s.bundle + ".kantel", "file": s.file + ".kantel", "rebuilt bundle": filepath.Join(s.dir, "filling")}
	if how == "rebuild" {
		s.write(filepath.Join(s.dir, "broken"), "")
	} else if err := os.Symlink("/dev/full", full[how]); err != nil {
		s.t.Fatal(err)
	}
}

// mend has nothing fail any more.
func (s guestImage) mend() {
	for _, left := range []string{s.record + ".kantel", s.bundle + ".kantel", s.file + ".kantel", s.dir + "/filling", s.dir + "/broken"} {
		_ = os.Remove(left)
	}
}

// A guest trusts the egress certificates in force and no earlier ones of Kantel's, whoever sees to it, whatever its image
// has and whichever step of an earlier change failed. The system's stay, and a user's, also where Kantel used the same.
func TestAGuestTrustsTheEgressCertificatesInForce(t *testing.T) {
	system, user := certOf("c3lzdGVt"), certOf("dXNlcg==")
	upstream, newUpstream := certOf("dXBzdHJlYW0="), certOf("bmV3IHVwc3RyZWFt")
	// Names of each length, as a name's place decides how its base64 reads.
	old, older, oldest := kantelCA(t, "sbx_1"), kantelCA(t, "sbx_12"), kantelCA(t, "sbx_123")
	now := kantelCA(t, "sbx_1")
	for name, c := range map[string]struct {
		bundle string
		// steps are what it is to trust in turn, the last of them what it trusts at the end.
		steps []string
		gone  []string
	}{
		"its first":                                {system + user, []string{now}, nil},
		"none ever":                                {system + user, []string{""}, nil},
		"other hosts intercepted":                  {system + user, []string{old, now}, []string{old}},
		"none any more":                            {system + user, []string{old, ""}, []string{old}},
		"none, and then some again":                {system + user, []string{old, "", now}, []string{old}},
		"another upstream":                         {system + user, []string{upstream + old, newUpstream + now}, []string{upstream, old}},
		"another upstream alone":                   {system + user, []string{upstream + old, newUpstream + old}, []string{upstream}},
		"an upstream alone, then none":             {system + user, []string{upstream, ""}, []string{upstream}},
		"earlier ones from before the record":      {system + old + older + user + "\n" + oldest, []string{now}, []string{old, older, oldest}},
		"earlier ones, and none any more":          {system + old + older + user + "\n" + oldest, []string{""}, []string{old, older, oldest}},
		"a bundle whose last line has no end":      {system + strings.TrimSpace(user), []string{old, now}, []string{old}},
		"comments and blank lines between":         {"# system\n" + system + "\n# mine *\n" + user, []string{old, now}, []string{old}},
		"an upstream the user had, then another":   {system + user, []string{user + old, newUpstream + now}, []string{old}},
		"an upstream the user had, then none":      {system + user, []string{user + old, user, ""}, []string{old}},
		"an upstream the system had, then another": {system + user, []string{system + old, now}, []string{old}},
	} {
		for _, tool := range []bool{true, false} {
			for _, who := range []string{"the guest agent", "the host", "both in turn", "an older agent, then the host", "an older agent, then the guest agent"} {
				failures := []string{"", "record", "bundle", "file"}
				if tool {
					failures = append(failures, "rebuild", "rebuilt bundle")
				}
				wasOlder := strings.HasPrefix(who, "an older")
				if wasOlder {
					failures = failures[:1]
					if len(c.steps) == 1 || strings.Contains(name, "had, then") {
						// It says of none that they were there before.
						continue
					}
				}
				for _, failing := range failures {
					t.Run(fmt.Sprintf("%s, by %s, tool %v, failing at %q", name, who, tool, failing), func(t *testing.T) {
						t.Parallel()
						s := newImage(t, tool, c.bundle)
						set := func(step int, want string) error {
							if strings.HasSuffix(who, "the guest agent") || who == "both in turn" && step%2 == 0 {
								return s.boot(want)
							}
							return s.change(want)
						}
						last := len(c.steps) - 1
						for i, want := range c.steps {
							if wasOlder && i < last {
								if err := s.older(want); err != nil {
									t.Fatal(err)
								}
								continue
							}
							if failing != "" {
								// Each time it is asked for, and for the one before in between, until nothing fails any more.
								for j, asked := range []string{want, c.steps[max(0, i-1)], want} {
									s.fail(failing)
									_ = set(i+j, asked)
									s.mend()
								}
							}
							if err := set(i, want); err != nil {
								t.Fatal(err)
							}
						}

						want, got := c.steps[last], s.read(s.bundle)
						kept := system + user
						if wasOlder && tool {
							// Its own rebuild lets go of what was only in the bundle.
							kept = system
						}
						for _, cert := range append(certificates(want), certificates(kept)...) {
							if n := strings.Count(got, cert+"\n"); n != 1 {
								t.Errorf("%d of\n%s in\n%s", n, cert, got)
							}
						}
						for _, cert := range c.gone {
							if strings.Contains(got, strings.TrimSpace(cert)) {
								t.Errorf("an earlier one is still trusted:\n%s", got)
							}
						}
						if file := s.read(s.file); file != want {
							t.Errorf("installed %q", file)
						}
						if changed, err := s.set(want, func() error { return nil }); changed || err != nil {
							t.Errorf("the next boot does it again (%v), its record\n%s", err, s.read(s.record))
						}
						if seen := s.read(filepath.Join(s.dir, "seen")); tool && want != "" && !strings.Contains(seen, strings.TrimSpace(want)) {
							t.Error("not trusted until the trust store was built again")
						}
					})
				}
			}
		}
	}
}

// What fails says so, and leaves a bundle programs can read: never half of one.
func TestAFailedChangeSaysSo(t *testing.T) {
	system, upstream := certOf("c3lzdGVt"), certOf("dXBzdHJlYW0=")
	for _, failing := range []string{"record", "bundle", "file", "rebuild"} {
		for who, set := range map[string]func(guestImage, string) error{"the guest agent": guestImage.boot, "the host": guestImage.change} {
			s := newImage(t, true, system)
			if err := set(s, upstream); err != nil {
				t.Fatal(err)
			}
			s.fail(failing)
			if err := set(s, kantelCA(t, "sbx_1")); err == nil {
				t.Errorf("by %s: a failure at the %s was taken as done", who, failing)
			}
			got := s.read(s.bundle)
			if !strings.Contains(got, system) || strings.Count(got, pemBegin) != len(certificates(got)) {
				t.Errorf("by %s, failing at the %s: left\n%s", who, failing, got)
			}
		}
	}
}

// A boot leaves the trust store alone only where the record, the file and the bundle all agree on what is asked for.
func TestABootDoesNothingOnlyWhereAllAgree(t *testing.T) {
	system := certOf("c3lzdGVt")
	own, earlier := kantelCA(t, "sbx_1"), kantelCA(t, "sbx_2")
	// The upstream's, then the sandbox's own.
	ca := certOf("dXBzdHJlYW0=") + own
	record := recordOf(certificates(ca), nil)
	// An upstream's that the user had, and what is recorded of it.
	user := certOf("dXNlcg==")
	shared, sharedRecord := user+own, recordOf(certificates(own), certificates(user))
	for name, c := range map[string]struct {
		want, file, bundle, record string
		agree                      bool
	}{
		"installed":                             {ca, ca, system + ca, record, true},
		"installed, with a user's own after it": {ca, ca, system + ca + certOf("b3RoZXI="), record, true},
		"installed, before the record":          {ca, ca, system + ca, "", false},
		"an earlier one left":                   {ca, ca, system + earlier + ca, record, false},
		"an earlier one on its way out":         {ca, ca, system + ca, recordOf(certificates(earlier+ca), nil), false},
		"an image built with another host's":    {ca, earlier, system + earlier, recordOf(certificates(earlier), nil), false},
		"a file replaced, the bundle not":       {ca, earlier, system + ca, record, false},
		"a bundle replaced":                     {ca, ca, system, record, false},
		"a bundle cut short":                    {ca, ca, system + ca[:len(ca)-9], record, false},
		"no bundle":                             {ca, ca, "", record, false},
		"one the user had too":                  {shared, shared, system + shared, sharedRecord, true},
		"one the user had too, gone since":      {shared, shared, system + own, sharedRecord, false},
		"none wanted, and none installed":       {"", "", system, "", true},
		"none wanted, and some installed":       {"", ca, system + ca, record, false},
		"none wanted, and one left unrecorded":  {"", "", system + earlier, "", false},
		"none wanted, and one left recorded":    {"", "", system + certOf("dXBzdHJlYW0="), record, false},
	} {
		s := newImage(t, false, c.bundle)
		if c.file != "" {
			s.write(s.file, c.file)
		}
		if c.record != "" {
			s.write(s.record, c.record)
		}
		if changed, err := s.set(c.want, func() error { return exec.ErrNotFound }); changed == c.agree || err != nil {
			t.Errorf("%s: changed %v (%v)", name, changed, err)
		}
		for _, cert := range append(certificates(c.want), certificates(c.bundle)[:min(1, len(certificates(c.bundle)))]...) {
			if !strings.Contains(s.read(s.bundle), cert) {
				t.Errorf("%s: the bundle lacks\n%s", name, cert)
			}
		}
		if changed, err := s.set(c.want, func() error { return exec.ErrNotFound }); changed || err != nil {
			t.Errorf("%s: changed again (%v)", name, err)
		}
	}
}

// A bundle that is a link stays one: what it names is what changes.
func TestABundleThatIsALinkStaysOne(t *testing.T) {
	for who, set := range map[string]func(guestImage, string) error{"the guest agent": guestImage.boot, "the host": guestImage.change} {
		s := newImage(t, false, certOf("c3lzdGVt"))
		at := filepath.Join(s.dir, "certs", "named.crt")
		if err := os.Rename(s.bundle, at); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(at, s.bundle); err != nil {
			t.Fatal(err)
		}
		if readlink, err := exec.LookPath("readlink"); err == nil {
			_ = os.Symlink(readlink, filepath.Join(s.tools, "readlink"))
		}
		ca := kantelCA(t, "sbx_1")
		if err := set(s, ca); err != nil {
			t.Fatal(err)
		}
		if st, err := os.Lstat(s.bundle); err != nil || st.Mode()&os.ModeSymlink == 0 || !strings.Contains(s.read(at), ca) {
			t.Errorf("by %s: %v, %v", who, st.Mode(), err)
		}
	}
}

// Certificates a later change replaced, whose script was killed with all it ran wherever it had got to, have the next
// script's in the bundle at once, and nothing else of them is left once that one has ended: whoever else's is there stays.
func TestAChangeEndedPartWayIsMadeGoodByTheNext(t *testing.T) {
	other := certOf("b3RoZXI=")
	s := newImage(t, true, certOf("c3lzdGVt")+other)
	slow := filepath.Join(s.dir, "slow")
	killed := func(want string, when func()) {
		t.Helper()
		cmd := s.script(want)
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		when()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
	}
	whole := func(want string, gone ...string) {
		t.Helper()
		if err := s.change(want); err != nil {
			t.Fatal(err)
		}
		got := s.read(s.bundle)
		for _, cert := range []string{certOf("c3lzdGVt"), other, want} {
			if n := strings.Count(got, strings.TrimSpace(cert)); n != 1 {
				t.Fatalf("%d of\n%s in\n%s", n, cert, got)
			}
		}
		for _, cert := range gone {
			if strings.Contains(got, strings.TrimSpace(cert)) {
				t.Fatalf("an earlier one is still trusted:\n%s", got)
			}
		}
		if changed, err := s.set(want, func() error { return nil }); changed || err != nil {
			t.Fatalf("left unfinished (%v), its record\n%s", err, s.read(s.record))
		}
	}

	// Building the trust store again, which is what takes it its time.
	first, second := kantelCA(t, "sbx_1"), kantelCA(t, "sbx_1")
	if err := syscall.Mkfifo(slow, 0o600); err != nil {
		t.Fatal(err)
	}
	killed(first, func() {
		for deadline := time.Now().Add(5 * time.Second); s.read(filepath.Join(s.dir, "seen")) == ""; time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatal("it never got to the trust store")
			}
		}
	})
	if !strings.Contains(s.read(s.bundle), strings.TrimSpace(first)) {
		t.Fatal("the first weren't trusted as the trust store was built")
	}
	if err := os.Remove(slow); err != nil {
		t.Fatal(err)
	}
	whole(second, first)
	if !strings.Contains(s.read(filepath.Join(s.dir, "seen")), strings.TrimSpace(second)) {
		t.Fatal("the second weren't trusted until the trust store was built again")
	}

	// Anywhere: one after another, and then one to its end.
	gone := []string{first, second}
	for i := range 15 {
		cert := kantelCA(t, "sbx_1")
		killed(cert, func() { time.Sleep(time.Duration(i) * 700 * time.Microsecond) })
		gone = append(gone, cert)
		if i%5 == 4 {
			last := kantelCA(t, "sbx_1")
			whole(last, gone...)
			gone = append(gone, last)
		}
	}
}

// The script says once programs trust the certificates, and no earlier ones, before it builds the trust store again.
func TestTheScriptSaysOnceProgramsTrustTheCertificates(t *testing.T) {
	first, second := kantelCA(t, "sbx_1"), kantelCA(t, "sbx_1")
	s := newImage(t, true, certOf("c3lzdGVt"))
	if err := s.change(first); err != nil {
		t.Fatal(err)
	}
	slow := filepath.Join(s.dir, "slow")
	if err := syscall.Mkfifo(slow, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{second, ""} {
		cmd := s.script(want)
		out, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		said, err := bufio.NewReader(out).ReadString('\n')
		if err != nil || strings.TrimSpace(said) != EgressCATrusted {
			t.Fatalf("said %q (%v)", said, err)
		}
		got := s.read(s.bundle)
		if strings.Contains(got, strings.TrimSpace(first)) || !strings.Contains(got, strings.TrimSpace(want)) || s.read(s.file) != want {
			t.Errorf("it isn't so, of\n%s in\n%s", want, got)
		}
		if err := os.WriteFile(slow, []byte("\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := cmd.Wait(); err != nil {
			t.Fatal(err)
		}
		first = second
	}
}
