package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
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
		cmd := exec.Command("sh", append([]string{script, "--allow-unverified"}, args...)...)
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

// standInSource is a stand-in for one of a release's programs, a binary as they are: it says it is what follows the last line
// of its own file, and adds what it was run with to the file $RAN.
const standInSource = `package main

import (
	"bytes"
	"fmt"
	"os"
	"strings"
)

func main() {
	self, _ := os.Executable()
	raw, _ := os.ReadFile(self)
	f, _ := os.OpenFile(os.Getenv("RAN"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	fmt.Fprintln(f, strings.Join(os.Args[1:], " "))
	fmt.Printf("%s: a stand-in.\n", raw[bytes.LastIndexByte(raw, '\n')+1:])
}
`

// What install.sh installs: only the kantel-host of the release asked for, shown by its attestation to be what Kantel's
// release workflow built. With stand-ins for curl and cosign, which it holds to its own SHA-256.
func TestInstallScriptInstallsOnlyWhatIsShownToBeOurs(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("install.sh runs on Linux")
	}
	source := filepath.Join(t.TempDir(), "main.go")
	if err := os.WriteFile(source, []byte(standInSource), 0o644); err != nil {
		t.Fatal(err)
	}
	built := filepath.Join(t.TempDir(), "program")
	if out, err := exec.Command("go", "build", "-o", built, source).CombinedOutput(); err != nil {
		t.Skipf("needs Go: %v: %s", err, out)
	}
	raw, err := os.ReadFile(built)
	if err != nil {
		t.Fatal(err)
	}
	program := func(is string) string { return string(raw) + "\n" + is }
	ours, older := program("kantel-host 1.2.3"), program("kantel-host 1.2.2")
	const (
		release  = ".github/workflows/release.yml@refs/heads/main"
		checked  = "Checked that Kantel's release workflow built it: kantel-host 1.2.3"
		anyway   = "put --allow-unverified right after"
		notOurs  = "isn't what Kantel's release workflow built"
		notAsked = "it isn't kantel-host 1.2.3"
	)
	// What the stand-in cosign takes for an attestation of a file by a workflow.
	signed := func(file, by string) string { return `{"by":"` + by + ` ` + sumOf(file) + `"}` }
	// GitHub's answer, laid out as it is.
	github := func(bundles ...string) string {
		var each []string
		for _, b := range bundles {
			each = append(each, "    {\n      \"repository_id\": 1,\n      \"bundle_url\": \"https://x.invalid/1\",\n      \"bundle\": "+b+"\n    }")
		}
		return "{\n  \"attestations\": [\n" + strings.Join(each, ",\n") + "\n  ]\n}\n"
	}
	// The same, laid out as JSON may be.
	compact := func(answer string) string {
		var out bytes.Buffer
		if err := json.Compact(&out, []byte(answer)); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	pretty := func(answer string) string {
		var out bytes.Buffer
		if err := json.Indent(&out, []byte(answer), "", "  "); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	for name, c := range map[string]struct {
		binary   string // "": ours
		sums     string // what SHA256SUMS is of; "": binary
		beside   string // attestation.sigstore.json
		github   string // its answer; "": 404
		missing  string // the part of the network that isn't there
		cosign   string // added to cosign, whose SHA-256 is then another
		mirror   bool
		args     []string
		installs bool
		says     string
	}{
		"ours, its attestation beside it":       {beside: signed(ours, release), installs: true, says: checked},
		"ours, its attestation at GitHub":       {github: github(signed(ours, release)), installs: true, says: checked},
		"ours, by the second of GitHub's":       {github: github(signed(older, release), signed(ours, release)), installs: true, says: checked},
		"GitHub's answer on one line":           {github: compact(github(signed(older, release), signed(ours, release))), installs: true, says: checked},
		"GitHub's answer indented throughout":   {github: pretty(github(signed(older, release), signed(ours, release))), installs: true, says: checked},
		"GitHub's answer without a bundle":      {github: compact(github("null")), says: "has no attestation this can read"},
		"another's attestation beside it":       {beside: signed(older, release), github: github(signed(ours, release)), installs: true, says: checked},
		"changed":                               {binary: ours + "x", sums: ours, beside: signed(ours, release), says: "but SHA256SUMS says"},
		"changed, and SHA256SUMS too":           {binary: ours + "x", beside: signed(ours, release), says: notOurs},
		"changed, SHA256SUMS too, none beside":  {binary: ours + "x", says: "GitHub has no attestation"},
		"built by another workflow":             {beside: signed(ours, ".github/workflows/ci.yml@refs/heads/main"), says: notOurs},
		"built on another branch":               {github: github(signed(ours, ".github/workflows/release.yml@refs/heads/x")), says: notOurs},
		"an older release of ours":              {binary: older, beside: signed(older, release), says: notAsked},
		"another program of ours":               {binary: program("kantel 1.2.3"), beside: signed(program("kantel 1.2.3"), release), says: notAsked},
		"an installer of ours":                  {binary: "#!/bin/sh\necho x >>$RAN\n", beside: signed("#!/bin/sh\necho x >>$RAN\n", release), says: notAsked},
		"the release asked for":                 {binary: older, beside: signed(older, release), args: []string{"--version", "1.2.2"}, installs: true, says: "kantel-host 1.2.2"},
		"another cosign":                        {beside: signed(ours, release), cosign: "x", says: anyway},
		"no cosign":                             {beside: signed(ours, release), missing: "sigstore/cosign", says: anyway},
		"no Sigstore":                           {beside: signed(ours, release), missing: "keys", says: "couldn't get Sigstore's keys"},
		"no GitHub API":                         {missing: "api.github.com", says: "GitHub couldn't be asked"},
		"no network":                            {missing: "github", says: "couldn't reach"},
		"no network, unchecked":                 {missing: "github", args: []string{"--allow-unverified"}, says: "couldn't reach"},
		"a mirror of ours":                      {mirror: true, beside: signed(ours, release), installs: true, says: checked},
		"a mirror of an older release":          {mirror: true, binary: older, beside: signed(older, release), installs: true, says: "kantel-host 1.2.2"},
		"a mirror of another than asked for":    {mirror: true, binary: older, beside: signed(older, release), args: []string{"--version=1.2.3"}, says: notAsked},
		"a mirror, and no network":              {mirror: true, missing: "github", beside: signed(ours, release), says: anyway},
		"a mirror, no network, unchecked":       {mirror: true, missing: "github", args: []string{"--allow-unverified"}, installs: true, says: "Not checked who built"},
		"one's own build":                       {mirror: true, binary: program("kantel-host dev"), says: anyway},
		"one's own build, unchecked":            {mirror: true, binary: program("kantel-host dev"), args: []string{"--allow-unverified"}, installs: true, says: "Not checked who built"},
		"one's own build, unchecked, changed":   {mirror: true, binary: ours + "x", sums: ours, args: []string{"--allow-unverified"}, says: "but SHA256SUMS says"},
		"ours, with an older command's options": {beside: signed(ours, release), args: []string{"--require-attestation"}, installs: true, says: checked},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			tools, bin, ran := toolsIn(t, dir, "od", "head", "sed", "tr"), filepath.Join(dir, "bin"), filepath.Join(dir, "ran")
			if c.binary == "" {
				c.binary = ours
			}
			if c.sums == "" {
				c.sums = c.binary
			}
			asset := "kantel-host-linux-" + archName()
			writeProgram(t, filepath.Join(dir, "release", asset), c.binary)
			writeProgram(t, filepath.Join(dir, "release", "SHA256SUMS"), sumOf(c.sums)+"  "+asset+"\n")
			if c.beside != "" {
				writeProgram(t, filepath.Join(dir, "release", attestationAsset), c.beside)
			}
			if c.github != "" {
				writeProgram(t, filepath.Join(dir, "github"), c.github)
			}
			// Takes only the release workflow on main, for the very file it is given.
			cosign := `#!/bin/sh
echo cosign >>'` + filepath.Join(dir, "verifier") + `'
[ '` + c.missing + `' != keys ] || { echo 'Error: setting trusted material: no route to host'; exit 1; }
case "$*" in "verify-blob-attestation --bundle "*" --type slsaprovenance1 --certificate-identity https://github.com/lleverage-ai/kantel/` + release + ` --certificate-oidc-issuer https://token.actions.githubusercontent.com "*) ;; *) exit 9 ;; esac
for file; do :; done
case "$(cat "$3")" in *'"` + release + ` '"$(sha256sum "$file" | cut -d ' ' -f 1)"'"'*) echo 'Verified OK'; exit 0 ;; esac
echo 'Error: it was built by someone else'; exit 1
`
			writeProgram(t, filepath.Join(dir, "cosign"), cosign+c.cosign)
			writeProgram(t, filepath.Join(tools, "curl"), `#!/bin/sh
while [ $# -gt 0 ]; do
	case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac
	shift
done
[ -z '`+c.missing+`' ] || case "$url" in *'`+c.missing+`'*) printf 000; exit 6 ;; esac
case "$url" in
https://github.com/lleverage-ai/kantel/releases/latest) printf https://github.com/lleverage-ai/kantel/releases/tag/v1.2.3; exit 0 ;;
https://api.github.com/repos/lleverage-ai/kantel/attestations/sha256:`+sumOf(c.binary)+`)
	[ -f '`+dir+`/github' ] || { printf 404; exit 0; }
	from='`+dir+`/github'; printf 200 ;;
https://github.com/sigstore/cosign/releases/download/v3.1.4/cosign-linux-`+archName()+`) from='`+dir+`/cosign' ;;
https://github.com/lleverage-ai/kantel/releases/download/v1.2.[23]/* | https://mirror.invalid/*) from='`+dir+`/release/'$(basename "$url") ;;
*) exit 3 ;;
esac
[ -f "$from" ] || exit 22
cat "$from" >"$out"
`)
			// The script with this cosign's SHA-256 for the real one's.
			script, err := os.ReadFile("../../install.sh")
			if err != nil {
				t.Fatal(err)
			}
			pinned := regexp.MustCompile(`(?m)^(COSIGN_SHA256_[A-Z0-9]+)="[0-9a-f]{64}"$`).ReplaceAll(script, []byte(`$1="`+sumOf(cosign)+`"`))
			writeProgram(t, filepath.Join(dir, "install.sh"), string(pinned))

			cmd := exec.Command(filepath.Join(tools, "sh"), append(append([]string{filepath.Join(dir, "install.sh")}, c.args...), "--no-join")...)
			cmd.Env = []string{"PATH=" + tools, "HOME=" + dir, "TMPDIR=" + dir, "KANTEL_BIN_DIR=" + bin, "RAN=" + ran}
			if c.mirror {
				cmd.Env = append(cmd.Env, "KANTEL_RELEASE_URL=https://mirror.invalid/kantel")
			}
			out, err := cmd.CombinedOutput()
			if (err == nil) != c.installs || !strings.Contains(string(out), c.says) {
				t.Errorf("err = %v, want installed %v, saying %q:\n%s", err, c.installs, c.says, out)
			}
			got, _ := os.ReadFile(filepath.Join(bin, "kantel-host"))
			if want := map[bool]string{true: c.binary}[c.installs]; string(got) != want {
				t.Errorf("installed %d bytes, want %d", len(got), len(want))
			}
			// Nothing refused is run, but one of ours to ask which it is.
			if raw, _ := os.ReadFile(ran); !c.installs && strings.Trim(string(raw), "help\n") != "" || c.says == notOurs && len(raw) > 0 {
				t.Errorf("ran it: %q", raw)
			}
			if _, err := os.Stat(filepath.Join(dir, "verifier")); err == nil && c.cosign != "" {
				t.Error("ran a cosign that isn't the one pinned")
			}
			if left, _ := filepath.Glob(filepath.Join(dir, "tmp.*")); len(left) > 0 {
				t.Errorf("left %v", left)
			}
		})
	}
}

// The attestations install.sh finds in GitHub's answer, as they are in it, whatever its layout, with each awk that is here:
// a distribution has mawk, gawk or BusyBox's.
func TestInstallScriptReadsEveryAttestation(t *testing.T) {
	script, err := os.ReadFile("../../install.sh")
	if err != nil {
		t.Fatal(err)
	}
	function := regexp.MustCompile(`(?ms)^bundles\(\) \{$.*?^\}$`).Find(script)
	if function == nil {
		t.Fatal("install.sh has no bundles function")
	}
	long := strings.Repeat("MIIG+/=", 20_000)
	first := map[string]any{"mediaType": "application/vnd.dev.sigstore.bundle.v0.3+json", "dsseEnvelope": map[string]any{"payload": long, "signatures": []any{map[string]any{"sig": "x"}}}, "empty": map[string]any{}}
	second := map[string]any{"text": `a "quoted" } { "bundle": {`, "end": `ends in a backslash \`, "bundle": map[string]any{"in": "a bundle"}, "lines": "two\n  lines"}
	answer := map[string]any{"attestations": []any{
		map[string]any{"bundle": first, "bundle_url": "https://x.invalid/?a={b}", "repository_id": 1},
		map[string]any{"bundle": nil, "initiator": "bundle"},
		map[string]any{"repository_id": 1, "bundle": second},
	}}
	compact, _ := json.Marshal(answer)
	pretty, _ := json.MarshalIndent(answer, "", "  ")
	awks := map[string]string{"awk": `awk "$@"`, "mawk": `mawk "$@"`, "gawk": `gawk "$@"`, "busybox": `busybox awk "$@"`}
	for program, call := range awks {
		if _, err := exec.LookPath(program); err != nil {
			continue
		}
		dir := t.TempDir()
		path, _ := exec.LookPath(program)
		writeProgram(t, filepath.Join(dir, "awk"), "#!/bin/sh\nexec "+strings.Replace(call, program, path, 1)+"\n")
		for name, c := range map[string]struct {
			answer string
			want   []any
		}{
			"compact":  {string(compact), []any{first, second}},
			"pretty":   {string(pretty), []any{first, second}},
			"CRLF":     {strings.ReplaceAll(string(pretty), "\n", "\r\n"), []any{first, second}},
			"none":     {`{"attestations":[]}`, nil},
			"cut off":  {string(compact[:len(compact)/2]), nil},
			"not JSON": {"<html>\"bundle\"</html>", nil},
		} {
			cmd := exec.Command("sh", "-c", string(function)+"\nbundles")
			cmd.Env = []string{"PATH=" + dir + ":" + os.Getenv("PATH")}
			cmd.Stdin = strings.NewReader(c.answer)
			out, err := cmd.Output()
			if err != nil {
				t.Errorf("%s, %s: %v", program, name, err)
			}
			var got []any
			for line := range strings.Lines(string(out)) {
				var bundle any
				if err := json.Unmarshal([]byte(line), &bundle); err == nil {
					got = append(got, bundle)
				}
			}
			if !reflect.DeepEqual(got, c.want) {
				t.Errorf("%s, %s: read %.300s", program, name, out)
			}
		}
	}
}

// The real thing: the latest release, by the script as it is.
func TestInstallScriptInstallsThePublishedRelease(t *testing.T) {
	if os.Getenv("KANTEL_NETWORK_TESTS") == "" {
		t.Skip("downloads a release and cosign from GitHub: set KANTEL_NETWORK_TESTS=1")
	}
	bin := t.TempDir()
	cmd := exec.Command("sh", "../../install.sh", "--no-join")
	cmd.Env = append(os.Environ(), "KANTEL_BIN_DIR="+bin)
	if out, err := cmd.CombinedOutput(); err != nil || !strings.Contains(string(out), "Checked that Kantel's release workflow built it: kantel-host ") {
		t.Errorf("%v\n%s", err, out)
	}
}

func writeProgram(t *testing.T, path, text string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(text), 0o755); err != nil {
		t.Fatal(err)
	}
}

// toolsIn is a directory in dir with the programs an installer may count on, and more, for a PATH with no others.
func toolsIn(t *testing.T, dir string, more ...string) string {
	t.Helper()
	tools := filepath.Join(dir, "tools")
	if err := os.MkdirAll(tools, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, tool := range append(more, "sh", "awk", "basename", "cat", "chmod", "cp", "cut", "id", "mkdir", "mktemp", "mv", "rm", "sha256sum", "uname") {
		path, err := exec.LookPath(tool)
		if err != nil {
			t.Skip("needs " + tool)
		}
		if err := os.Symlink(path, filepath.Join(tools, tool)); err != nil {
			t.Fatal(err)
		}
	}
	return tools
}

// What the CLI's installer holds a download to: kantel.dev's checksums for that release, never the ones beside it. With a
// stand-in for curl, the only way out there is.
func TestCLIInstallerHoldsAReleaseToKantelDevsChecksums(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("its stand-ins are Linux's")
	}
	ran := "echo ran >>\"$RAN\"\n"
	ours, older, theirs := "#!/bin/sh\n"+ran, "#!/bin/sh\n# older\n"+ran, "#!/bin/sh\n# theirs\n"+ran
	asset := "kantel-linux-" + archName()
	sums := func(file string) string { return "200" + sumOf(file) + "  " + asset + "\n" }
	const page = "200<html>\n1.2.3\nSign in to the network</html>\n"
	const latest, latestSums, olderSums = "latest.txt", "v1.2.3/SHA256SUMS", "v1.2.2/SHA256SUMS"
	for name, c := range map[string]struct {
		file     string            // what GitHub or the mirror has for this machine, with its SHA256SUMS; "": ours
		site     map[string]string // kantel.dev's answers, a status and a body, where they aren't 1.2.3's; "": no answer
		stamp    string            // the version stamped in the script; "": as kantel.dev serves it
		mirror   string            // the version stamped in the mirror's install-cli.sh, when the files are from one
		args     []string
		installs bool
		says     string
	}{
		"the latest":                       {installs: true, says: "kantel.dev's checksums for Kantel 1.2.3"},
		"replaced, SHA256SUMS too":         {file: theirs, says: "releases/v1.2.3/SHA256SUMS says"},
		"an older release in its place":    {file: older, says: "releases/v1.2.3/SHA256SUMS says"},
		"an older one asked for":           {file: older, args: []string{"--version", "v1.2.2"}, installs: true, says: "checksums for Kantel 1.2.2"},
		"one kantel.dev doesn't have":      {args: []string{"--version=1.2.4"}, says: "kantel.dev has no checksums for Kantel 1.2.4"},
		"not a version":                    {args: []string{"--version", "../x"}, says: "isn't a version"},
		"a release's own copy":             {file: older, stamp: "1.2.2", installs: true, says: "checksums for Kantel 1.2.2"},
		"a release's own copy, too soon":   {stamp: "1.2.4", says: "try again soon"},
		"with an older command's option":   {args: []string{"--require-attestation"}, installs: true, says: "kantel.dev's checksums"},
		"no network":                       {site: map[string]string{latest: ""}, says: "couldn't download https://kantel.dev/releases/latest.txt"},
		"no network for the checksums":     {site: map[string]string{latestSums: ""}, says: "couldn't download https://kantel.dev/releases/v1.2.3/SHA256SUMS"},
		"no latest":                        {site: map[string]string{latest: "404"}, says: "doesn't say which release is the latest"},
		"a page for the latest":            {site: map[string]string{latest: page}, says: "latest.txt isn't a version"},
		"a page for the checksums":         {site: map[string]string{latestSums: page}, says: "isn't a list of checksums"},
		"a redirect to a page":             {site: map[string]string{latestSums: "302"}, says: "answered HTTP 302"},
		"a proxy's error":                  {site: map[string]string{latestSums: "502"}, says: "answered HTTP 502"},
		"no file for this machine":         {site: map[string]string{latestSums: "200" + sumOf(ours) + "  kantel-plan9-mips\n"}, says: "has no kantel for this machine"},
		"a mirror":                         {mirror: "1.2.2", file: older, installs: true, says: "checksums for Kantel 1.2.2"},
		"a mirror, replaced":               {mirror: "1.2.3", file: theirs, says: "--allow-unverified installs it unchecked"},
		"a mirror that doesn't say":        {mirror: "__KANTEL_VERSION__", says: "give --version"},
		"a mirror that doesn't, asked for": {mirror: "__KANTEL_VERSION__", args: []string{"--version", "1.2.3"}, installs: true, says: "checksums for Kantel 1.2.3"},
		"one's own build":                  {mirror: "9.9.9", file: theirs, says: "--allow-unverified installs it unchecked"},
		"one's own build, unchecked":       {mirror: "9.9.9", file: theirs, args: []string{"--allow-unverified"}, installs: true, says: "Not checked who built it"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			dir := t.TempDir()
			release, site, tools, bin := filepath.Join(dir, "release"), filepath.Join(dir, "site"), toolsIn(t, dir), filepath.Join(dir, "bin")
			if c.file == "" {
				c.file = ours
			}
			writeProgram(t, filepath.Join(release, asset), c.file)
			writeProgram(t, filepath.Join(release, "SHA256SUMS"), sums(c.file)[3:])
			writeProgram(t, filepath.Join(release, "install-cli.sh"), "#!/bin/sh\nKANTEL_RELEASE_VERSION=\""+c.mirror+"\"\n")
			for path, answer := range map[string]string{latest: "2001.2.3\n", latestSums: sums(ours), olderSums: sums(older), "v1.2.4/SHA256SUMS": "404", "v9.9.9/SHA256SUMS": "404"} {
				if other, ok := c.site[path]; ok {
					answer = other
				}
				writeProgram(t, filepath.Join(site, path), answer)
			}
			// kantel.dev's answers go with their status, as asked for with -w; GitHub's and the mirror's fail as with -f.
			writeProgram(t, filepath.Join(tools, "curl"), `#!/bin/sh
while [ $# -gt 0 ]; do
	case "$1" in -o) out=$2; shift ;; https://*) url=$1 ;; esac
	shift
done
case "$url" in
https://kantel.dev/releases/*)
	from="`+site+`/${url#https://kantel.dev/releases/}"
	[ -s "$from" ] || { printf 000; exit 6; }
	awk 'NR == 1 { $0 = substr($0, 4) } { print }' "$from" >"$out"
	awk 'NR == 1 { printf "%s", substr($0, 1, 3) }' "$from" ;;
https://github.com/lleverage-ai/kantel/releases/download/v1.2.[234]/* | https://mirror.invalid/*)
	[ -f "`+release+`/$(basename "$url")" ] || exit 22
	cat "`+release+`/$(basename "$url")" >"$out" ;;
*) exit 3 ;;
esac
`)
			script, err := os.ReadFile("../../../cli/install-cli.sh")
			if err != nil {
				t.Fatal(err)
			}
			text := string(script)
			if c.stamp != "" {
				text = strings.Replace(text, `KANTEL_RELEASE_VERSION="__KANTEL_VERSION__"`, `KANTEL_RELEASE_VERSION="`+c.stamp+`"`, 1)
			}
			writeProgram(t, filepath.Join(dir, "install-cli.sh"), text)
			cmd := exec.Command(filepath.Join(tools, "sh"), append([]string{filepath.Join(dir, "install-cli.sh")}, c.args...)...)
			cmd.Env = []string{"PATH=" + tools, "HOME=" + dir, "KANTEL_BIN_DIR=" + bin, "RAN=" + filepath.Join(dir, "ran")}
			if c.mirror != "" {
				cmd.Env = append(cmd.Env, "KANTEL_RELEASE_URL=https://mirror.invalid/kantel")
			}
			out, err := cmd.CombinedOutput()
			if (err == nil) != c.installs || !strings.Contains(string(out), c.says) {
				t.Errorf("err = %v, want installed %v, saying %q:\n%s", err, c.installs, c.says, out)
			}
			got, _ := os.ReadFile(filepath.Join(bin, "kantel"))
			if want := map[bool]string{true: c.file}[c.installs]; string(got) != want {
				t.Errorf("installed %q, want %q", got, want)
			}
			if _, err := os.Stat(filepath.Join(dir, "ran")); err == nil && !c.installs {
				t.Error("it was run before it was checked")
			}
		})
	}
}
