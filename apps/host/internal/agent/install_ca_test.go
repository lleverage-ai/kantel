package agent

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A running guest's programs trust a new certificate before its trust store is built again, which takes a second or
// more while the proxy intercepts already; and in an image with nothing to build it with.
func TestARunningGuestTrustsANewCAAtOnce(t *testing.T) {
	const cert = "-----BEGIN CERTIFICATE-----\nbmV3\n-----END CERTIFICATE-----"
	for _, built := range []bool{true, false} {
		dir := t.TempDir()
		file, bundle, tools := filepath.Join(dir, "ca", "kantel.crt"), filepath.Join(dir, "certs", "all.crt"), filepath.Join(dir, "bin")
		seen := filepath.Join(dir, "seen")
		for _, d := range []string{tools, filepath.Dir(bundle)} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(bundle, []byte("-----BEGIN CERTIFICATE-----\nb2xk\n-----END CERTIFICATE-----"), 0o644); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"mkdir", "cat"} {
			at, err := exec.LookPath(name)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(at, filepath.Join(tools, name)); err != nil {
				t.Fatal(err)
			}
		}
		if built {
			// What programs read as it starts.
			if err := os.WriteFile(filepath.Join(tools, "update-ca-certificates"), []byte("#!/bin/sh\ncat "+bundle+" > "+seen+"\n"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		cmd := exec.Command("/bin/sh", "-c", installCAScript(file, bundle))
		cmd.Env = []string{"PATH=" + tools}
		cmd.Stdin = strings.NewReader(cert)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("built %v: %v: %s", built, err, out)
		}
		if got, err := os.ReadFile(file); err != nil || string(got) != cert {
			t.Errorf("built %v: installed %q (%v)", built, got, err)
		}
		read := bundle
		if built {
			read = seen
		}
		got, err := os.ReadFile(read)
		if err != nil || !strings.Contains(string(got), "b2xk\n-----END CERTIFICATE-----\n") || !strings.Contains(string(got), "\n"+cert+"\n") {
			t.Errorf("built %v: programs read %q (%v)", built, got, err)
		}
	}
}
