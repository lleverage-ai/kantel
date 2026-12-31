package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// install.sh's --dry-run and --check, against a release in a directory (curl reads file:// URLs) holding a stand-in
// kantel-host that records how it was run, with an `id` that says root. Neither installs anything.
func TestInstallScriptDryRunAndCheck(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("install.sh runs on Linux")
	}
	for _, tool := range []string{"sh", "curl", "awk"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("needs " + tool)
		}
	}
	script, err := filepath.Abs(filepath.Join("..", "..", "install.sh"))
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	release, shim, bin := filepath.Join(dir, "release"), filepath.Join(dir, "shim"), filepath.Join(dir, "bin")
	for _, d := range []string{release, shim, bin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	asset := "kantel-host-linux-" + archName()
	calls := filepath.Join(dir, "calls")
	stand := "#!/bin/sh\n" +
		"[ \"$1\" = version ] && { echo fake; exit 0; }\n" +
		"echo \"$*\" >>" + calls + "\n" +
		"[ \"$1\" = doctor ] && { echo 'FAIL    kvm'; exit 3; }\n" +
		"echo '==> the plan'\n"
	if err := os.WriteFile(filepath.Join(release, asset), []byte(stand), 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(stand))
	digest := hex.EncodeToString(sum[:])
	if err := os.WriteFile(filepath.Join(release, "SHA256SUMS"), []byte(digest+"  "+asset+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shim, "id"), []byte("#!/bin/sh\necho 0\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	run := func(root bool, args ...string) (string, int) {
		t.Helper()
		_ = os.Remove(calls)
		cmd := exec.Command("sh", append([]string{script}, args...)...)
		path := os.Getenv("PATH")
		if root {
			path = shim + ":" + path
		}
		cmd.Env = append(os.Environ(), "PATH="+path, "KANTEL_RELEASE_URL=file://"+release, "KANTEL_BIN_DIR="+bin)
		out, err := cmd.CombinedOutput()
		code := 0
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = exit.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		return string(out), code
	}
	recorded := func() string {
		raw, _ := os.ReadFile(calls)
		return strings.TrimSpace(string(raw))
	}
	nothingInstalled := func(what string) {
		t.Helper()
		if entries, _ := os.ReadDir(bin); len(entries) != 0 {
			t.Errorf("%s put %d files in the bin directory", what, len(entries))
		}
	}

	// --dry-run, anywhere in the options: the binary's digest, then its install --dry-run with every option.
	out, code := run(true, "--url", "https://kantel.invalid", "--dry-run", "--token", "kth_x")
	if code != 0 || !strings.Contains(out, "get    file://"+release+"/"+asset+" (sha256 "+digest+", from file://"+release+"/SHA256SUMS)") || !strings.Contains(out, "==> the plan") {
		t.Errorf("--dry-run: exit %d\n%s", code, out)
	}
	if got := recorded(); got != "plan --url https://kantel.invalid --dry-run --token kth_x" {
		t.Errorf("--dry-run ran: %q", got)
	}
	nothingInstalled("--dry-run")
	// Another way Go's flags spell true: still a dry run, with nothing installed first.
	if out, code := run(true, "--url", "https://kantel.invalid", "--token", "kth_x", "--dry-run=1"); code != 0 || recorded() != "plan --url https://kantel.invalid --token kth_x --dry-run=1" {
		t.Errorf("--dry-run=1: exit %d, ran %q\n%s", code, recorded(), out)
	}
	nothingInstalled("--dry-run=1")
	// An option that takes "--dry-run" as its value: still plan, which is only ever a dry run.
	if out, code := run(true, "--name", "--dry-run", "--url", "https://kantel.invalid", "--token", "kth_x"); code != 0 || recorded() != "plan --name --dry-run --url https://kantel.invalid --token kth_x" {
		t.Errorf("--name --dry-run: exit %d, ran %q\n%s", code, recorded(), out)
	}
	nothingInstalled("--name --dry-run")

	// --no-join --dry-run: says where the binary would go, and runs nothing.
	out, code = run(false, "--no-join", "--dry-run")
	if code != 0 || !strings.Contains(out, "write  "+bin+"/kantel-host (mode 0755)") || recorded() != "" {
		t.Errorf("--no-join --dry-run: exit %d, ran %q\n%s", code, recorded(), out)
	}
	nothingInstalled("--no-join --dry-run")

	// --check: doctor, with the options it takes, and its exit status.
	out, code = run(true, "--check", "--url", "https://kantel.invalid", "--token", "kth_x", "--isolate-runtime", "native", "--root=/srv/kh")
	if code != 3 || !strings.Contains(out, "FAIL    kvm") {
		t.Errorf("--check: exit %d\n%s", code, out)
	}
	if got := recorded(); got != "doctor --isolate-runtime native --root=/srv/kh" {
		t.Errorf("--check ran: %q", got)
	}
	nothingInstalled("--check")

	// Both need root, as the install does.
	if os.Geteuid() == 0 {
		return
	}
	for _, args := range [][]string{{"--check"}, {"--dry-run", "--url", "https://kantel.invalid", "--token", "kth_x"}} {
		if out, code := run(false, args...); code == 0 || !strings.Contains(out, "needs root") || recorded() != "" {
			t.Errorf("%v as a user: exit %d, ran %q\n%s", args, code, recorded(), out)
		}
	}
}

// Who built what an installer downloads: both installers, over a release in a directory, with stand-ins for curl, gh and
// cosign as the only ones there are.
func TestInstallersCheckWhoBuiltIt(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("install.sh runs on Linux")
	}
	const (
		yes     = "exit 0"
		no      = "echo 'it was built by someone else'; exit 1"
		noKeysG = "echo 'error creating Sigstore verifier: no valid Sigstore verifiers could be initialized'; exit 1"
		noKeysC = "echo 'Error: setting trusted material: no route to host'; exit 1"
		beside  = "attestation.sigstore.json"
		listed  = "but not checked: its signature"
	)
	attested, none := `{"attestations":[{"bundle":{}}]}`, `{"message":"Not Found","status":"404"}`
	for name, c := range map[string]struct {
		gh, cosign, cosignVersion string
		beside                    bool
		github                    string // GitHub's answer about the SHA-256: "" when it can't be reached.
		mirror                    bool
		args                      []string
		installs                  bool
		says                      string
	}{
		"gh says yes":                      {gh: yes, beside: true, github: none, installs: true, says: "Checked with gh"},
		"gh says no":                       {gh: no, beside: true, github: attested, says: "someone else"},
		"cosign says yes":                  {cosign: yes, beside: true, github: none, installs: true, says: "Checked with cosign"},
		"cosign says no":                   {cosign: no, beside: true, github: attested, says: "someone else"},
		"gh can't tell, cosign says no":    {gh: noKeysG, cosign: no, beside: true, github: attested, says: "someone else"},
		"neither can tell, GitHub knows":   {gh: noKeysG, cosign: noKeysC, beside: true, github: attested, installs: true, says: listed},
		"a cosign too old to ask":          {cosign: no, cosignVersion: "v2.4.1", beside: true, github: attested, installs: true, says: listed},
		"no verifier, GitHub knows":        {beside: true, github: attested, installs: true, says: listed},
		"no verifier, GitHub has none":     {beside: true, github: none, says: "GitHub has no attestation"},
		"no attestation beside it":         {gh: yes, github: attested, installs: true, says: listed},
		"nothing can tell":                 {installs: true, says: "Not checked who built"},
		"nothing can tell, and it must":    {args: []string{"--require-attestation"}, says: "couldn't check who built"},
		"it must, and GitHub knows":        {args: []string{"--require-attestation"}, beside: true, github: attested, says: "no gh or cosign 3 here"},
		"it must, gh, none beside it":      {args: []string{"--require-attestation"}, gh: yes, github: attested, says: "no attestation.sigstore.json beside it"},
		"it must, and gh says yes":         {args: []string{"--require-attestation"}, gh: yes, beside: true, installs: true, says: "Checked with gh"},
		"a mirror, nothing beside it":      {mirror: true, gh: yes, github: none, installs: true, says: "Not checked who built"},
		"a mirror, and it must":            {mirror: true, github: attested, args: []string{"--require-attestation"}, says: "couldn't check who built"},
		"a mirror with it, gh says no":     {mirror: true, gh: no, beside: true, says: "someone else"},
		"a mirror with it, cosign says so": {mirror: true, cosign: yes, beside: true, installs: true, says: "Checked with cosign"},
	} {
		for script, command := range map[string]string{"../../install.sh": "kantel-host", "../../../cli/install-cli.sh": "kantel"} {
			t.Run(name+"/"+command, func(t *testing.T) {
				dir := t.TempDir()
				release, tools, bin := filepath.Join(dir, "release"), filepath.Join(dir, "tools"), filepath.Join(dir, "bin")
				write := func(path, text string) {
					t.Helper()
					if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
						t.Fatal(err)
					}
				}
				for _, tool := range []string{"sh", "awk", "basename", "cat", "chmod", "cp", "cut", "id", "mkdir", "mktemp", "mv", "rm", "sha256sum", "uname"} {
					path, err := exec.LookPath(tool)
					if err != nil {
						t.Skip("needs " + tool)
					}
					if err := os.MkdirAll(tools, 0o755); err != nil {
						t.Fatal(err)
					}
					if err := os.Symlink(path, filepath.Join(tools, tool)); err != nil {
						t.Fatal(err)
					}
				}
				asset := command + "-linux-" + archName()
				ran := filepath.Join(dir, "ran")
				stand := "#!/bin/sh\necho ran >>" + ran + "\n"
				write(filepath.Join(release, asset), stand)
				write(filepath.Join(release, "SHA256SUMS"), sumOf(stand)+"  "+asset+"\n")
				if c.beside {
					write(filepath.Join(release, beside), "{}")
				}
				if c.github != "" {
					write(filepath.Join(dir, "github"), c.github)
				}
				// Reads the last URL's file: GitHub's API by the SHA-256 it is asked about, anything else from the release.
				write(filepath.Join(tools, "curl"), `#!/bin/sh
while [ $# -gt 0 ]; do
	case "$1" in -o) out=$2; shift ;; https://* | http://*) url=$1 ;; esac
	shift
done
case "$url" in
https://api.github.com/repos/lleverage-ai/kantel/attestations/sha256:`+sumOf(stand)+`)
	[ -f '`+dir+`/github' ] || { printf 000; exit 6; }
	cat '`+dir+`/github' >"$out"
	case "$(cat "$out")" in *404*) printf 404 ;; *) printf 200 ;; esac ;;
https://github.com/lleverage-ai/kantel/releases/* | https://mirror.invalid/*)
	[ -f "`+release+`/$(basename "$url")" ] || exit 22
	cat "`+release+`/$(basename "$url")" >"$out" ;;
*) exit 3 ;;
esac
`)
				// Each answers only when asked for exactly the release workflow on main.
				const signer = "https://github.com/lleverage-ai/kantel/.github/workflows/release.yml@refs/heads/main"
				if c.gh != "" {
					write(filepath.Join(tools, "gh"), "#!/bin/sh\ncase \"$*\" in *--help) echo '--cert-identity'; exit 0 ;; *'--cert-identity "+signer+"') "+c.gh+" ;; esac\nexit 9\n")
				}
				if c.cosign != "" {
					version := c.cosignVersion
					if version == "" {
						version = "v3.1.4"
					}
					write(filepath.Join(tools, "cosign"), "#!/bin/sh\ncase \"$*\" in version) echo 'GitVersion:    "+version+"'; exit 0 ;; *'--certificate-identity "+signer+" '*) "+c.cosign+" ;; esac\nexit 9\n")
				}
				args := append([]string{script}, c.args...)
				if command == "kantel-host" {
					args = append(args, "--no-join")
				}
				cmd := exec.Command(filepath.Join(tools, "sh"), args...)
				cmd.Env = []string{"PATH=" + tools, "HOME=" + dir, "KANTEL_BIN_DIR=" + bin}
				if c.mirror {
					cmd.Env = append(cmd.Env, "KANTEL_RELEASE_URL=https://mirror.invalid/kantel")
				}
				out, err := cmd.CombinedOutput()
				if (err == nil) != c.installs || !strings.Contains(string(out), c.says) {
					t.Errorf("err = %v, want installed %v, saying %q:\n%s", err, c.installs, c.says, out)
				}
				if verified := c.installs && (c.gh == yes || c.cosign == yes) && c.beside; strings.Contains(string(out), "release workflow built") && !verified && c.installs {
					t.Errorf("claims who built it, which nothing checked:\n%s", out)
				}
				if _, err := os.Stat(filepath.Join(bin, command)); (err == nil) != c.installs {
					t.Errorf("installed: %v, want %v", err == nil, c.installs)
				}
				if _, err := os.Stat(ran); err == nil && !c.installs {
					t.Error("it was run before it was checked")
				}
			})
		}
	}
}
