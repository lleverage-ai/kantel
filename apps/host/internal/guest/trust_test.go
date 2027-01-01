package guest

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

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

// trustStore is an image's: its bundle, the file Kantel installs its certificates in and, in an image with one, its
// update-ca-certificates, which writes the bundle from the system's certificates and that file alone.
type trustStore struct {
	t                                *testing.T
	dir, file, bundle, system, tools string
}

func newTrustStore(t *testing.T, tool bool, bundle string) trustStore {
	t.Helper()
	dir := t.TempDir()
	s := trustStore{t, dir, filepath.Join(dir, "local", "kantel.crt"), filepath.Join(dir, "certs", "all.crt"), filepath.Join(dir, "system"), filepath.Join(dir, "bin")}
	for _, d := range []string{s.tools, filepath.Dir(s.bundle)} {
		if err := os.MkdirAll(d, 0o755); err != nil {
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
		// What programs read as it starts, which takes it a second or more.
		script := "#!/bin/sh\ncat " + s.bundle + " > " + dir + "/seen\ncat " + s.system + " > " + s.bundle + "\nif [ -e " + s.file + " ]; then cat " + s.file + " >> " + s.bundle + "; fi\n"
		if err := os.WriteFile(filepath.Join(s.tools, "update-ca-certificates"), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return s
}

func (s trustStore) write(path, text string) {
	s.t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		s.t.Fatal(err)
	}
}

func (s trustStore) read(path string) string {
	raw, _ := os.ReadFile(path)
	return string(raw)
}

// boot has the guest agent trust want, as at a boot, resume, fork or restore.
func (s trustStore) boot(want string) {
	s.t.Helper()
	tool := filepath.Join(s.tools, "update-ca-certificates")
	if err := setEgressCA(s.file, s.bundle, want, func() error { return exec.Command(tool).Run() }); err != nil {
		s.t.Fatal(err)
	}
}

// change has the host's script do it, as in a guest that runs.
func (s trustStore) change(want string) {
	s.t.Helper()
	what := "install"
	if want == "" {
		what = "remove"
	}
	cmd := exec.Command("/bin/sh", "-c", EgressCAScript(), "sh", what, s.file, s.bundle)
	cmd.Env = []string{"PATH=" + s.tools}
	cmd.Stdin = strings.NewReader(want)
	if out, err := cmd.CombinedOutput(); err != nil {
		s.t.Fatalf("%v: %s", err, out)
	}
}

// A guest trusts the egress certificates in force and no earlier ones of Kantel's, whoever sees to it and whatever its
// image has; the system's stay, and a user's.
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
		"its first":                           {system + user, []string{now}, nil},
		"other hosts intercepted":             {system + user, []string{old, now}, []string{old}},
		"none any more":                       {system + user, []string{old, ""}, []string{old}},
		"none, and then some again":           {system + user, []string{old, "", now}, []string{old}},
		"another upstream":                    {system + user, []string{upstream + old, newUpstream + now}, []string{upstream, old}},
		"an upstream alone, then none":        {system + user, []string{upstream, ""}, []string{upstream}},
		"earlier ones from before the mark":   {system + old + older + user + "\n" + oldest, []string{now}, []string{old, older, oldest}},
		"earlier ones, and none any more":     {system + old + older + user + "\n" + oldest, []string{now, ""}, []string{old, older, oldest, now}},
		"a bundle whose last line has no end": {system + strings.TrimSpace(user), []string{old, now}, []string{old}},
		"a user's that is the upstream's too": {system + user + upstream, []string{upstream + old, now}, []string{old}},
		"comments and blank lines between":    {"# system\n" + system + "\n# mine *\n" + user, []string{old, now}, []string{old}},
	} {
		for _, tool := range []bool{true, false} {
			for _, who := range []string{"the guest agent", "the host", "both in turn"} {
				s := newTrustStore(t, tool, c.bundle)
				for i, want := range c.steps {
					if who == "the guest agent" || who == "both in turn" && i%2 == 0 {
						s.boot(want)
					} else {
						s.change(want)
					}
				}
				want := c.steps[len(c.steps)-1]
				got := s.read(s.bundle)
				at := name + ", by " + who + ", with the tool " + map[bool]string{true: "there", false: "missing"}[tool]
				for _, cert := range append(certificates(want), certificates(system+user)...) {
					if strings.Count(got, cert+"\n") != 1 {
						t.Errorf("%s: %d of\n%s in\n%s", at, strings.Count(got, cert+"\n"), cert, got)
					}
				}
				for _, cert := range c.gone {
					if strings.Contains(got, strings.TrimSpace(cert)) {
						t.Errorf("%s: an earlier one is still trusted:\n%s", at, got)
					}
				}
				if strings.Contains(c.bundle, upstream) && !tool && !strings.Contains(got, upstream) {
					t.Errorf("%s: the user's own went:\n%s", at, got)
				}
				if file := s.read(s.file); file != want {
					t.Errorf("%s: installed %q", at, file)
				}
				if !egressCAHolds(s.file, s.bundle, want) {
					t.Errorf("%s: the next boot would do it again:\n%s", at, got)
				}
				if tool && want != "" && !strings.Contains(s.read(filepath.Join(s.dir, "seen")), strings.TrimSpace(want)) {
					t.Errorf("%s: not trusted until the trust store was built again", at)
				}
			}
		}
	}
}

// A resume leaves the trust store alone only when it trusts what is asked for, and nothing else of Kantel's.
func TestEgressCAHolds(t *testing.T) {
	system, other := certOf("c3lzdGVt"), certOf("b3RoZXI=")
	own, earlier := kantelCA(t, "sbx_1"), kantelCA(t, "sbx_2")
	// The upstream's, then the sandbox's own.
	ca := certOf("dXBzdHJlYW0=") + own
	for name, c := range map[string]struct {
		want, file, bundle string
		holds              bool
	}{
		"installed":                             {ca, ca, system + ca, true},
		"installed, with a user's own after it": {ca, ca, system + ca + other, true},
		"installed, and marked":                 {ca, ca, system + markedCA(system, ca), true},
		"an earlier one left":                   {ca, ca, system + earlier + ca, false},
		"nothing installed":                     {ca, "", system, false},
		"an image built with another host's":    {ca, earlier, system + earlier, false},
		"a file replaced, the bundle not":       {ca, other, system + ca, false},
		"a bundle replaced":                     {ca, ca, system, false},
		"a bundle with only the upstream's":     {ca, ca, system + certOf("dXBzdHJlYW0="), false},
		"a bundle cut short":                    {ca, ca, system + ca[:len(ca)-9], false},
		"a bundle run into the one before":      {ca, ca, strings.TrimSpace(system) + ca, false},
		"no bundle":                             {ca, ca, "", false},
		"none wanted, and none installed":       {"", "", system, true},
		"none wanted, and some installed":       {"", ca, system + ca, false},
	} {
		dir := t.TempDir()
		file, bundle := filepath.Join(dir, "ca.crt"), filepath.Join(dir, "bundle.crt")
		for path, content := range map[string]string{file: c.file, bundle: c.bundle} {
			if content == "" {
				continue
			}
			if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if got := egressCAHolds(file, bundle, c.want); got != c.holds {
			t.Errorf("%s: %v, want %v", name, got, c.holds)
		}
	}
}

// A bundle that is a link stays one: what it names is what changes.
func TestABundleThatIsALinkStaysOne(t *testing.T) {
	for _, who := range []string{"the guest agent", "the host"} {
		s := newTrustStore(t, false, certOf("c3lzdGVt"))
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
		if who == "the host" {
			s.change(ca)
		} else {
			s.boot(ca)
		}
		if st, err := os.Lstat(s.bundle); err != nil || st.Mode()&os.ModeSymlink == 0 || !strings.Contains(s.read(at), ca) {
			t.Errorf("by %s: %v, %v", who, st.Mode(), err)
		}
	}
}
