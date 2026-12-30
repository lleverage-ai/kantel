package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/agent"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// program is a stand-in for one of a release's binaries: its help names it and its version, and it leaves a mark when it
// is run at all.
func program(name, version, ran string) string {
	return fmt.Sprintf("#!/bin/sh\ntouch '%s'\necho '%s %s: what it does.'\n", ran, name, version)
}

func sumOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

// updates is a place updates come from, GitHub's attestations and cosign, all stand-ins, and the installed binary.
type updates struct {
	*testing.T
	url, dst, ran string
	binary        string
	// attested has the bundles GitHub answers for a digest; status, when set, is its answer instead. asked counts what it
	// was asked, and released is the attestation beside the binary, when there is one.
	attested map[string]string
	status   int
	asked    int
	released string
	// cosign says whether a bundle checks out; args are its last call's.
	cosign   func(bundle string) error
	says     string
	args     []string
	fetchErr error
}

func newUpdates(t *testing.T, version string) *updates {
	dir := t.TempDir()
	u := &updates{T: t, dst: filepath.Join(dir, "kantel-host"), ran: filepath.Join(dir, "ran"), attested: map[string]string{}}
	u.binary, u.says = program("kantel-host", version, u.ran), "Error: no matching CertificateIdentity found"
	u.cosign = func(bundle string) error {
		if strings.Contains(bundle, `"by the release workflow"`) {
			return nil
		}
		return errors.New("exit status 1")
	}
	if err := os.WriteFile(u.dst, []byte("installed"), 0o755); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/attestation.sigstore.json" {
			if u.released == "" {
				w.WriteHeader(http.StatusNotFound)
			}
			io.WriteString(w, u.released)
			return
		}
		if sum, ok := strings.CutPrefix(r.URL.Path, "/attestations/"); ok {
			u.asked++
			bundles, found := u.attested[sum]
			switch {
			case u.status != 0:
				w.WriteHeader(u.status)
			case !found:
				w.WriteHeader(http.StatusNotFound)
			default:
				fmt.Fprintf(w, `{"attestations":[%s]}`, bundles)
			}
			return
		}
		io.WriteString(w, u.binary)
	}))
	t.Cleanup(srv.Close)
	u.url = srv.URL
	return u
}

const other = `{"bundle":{"built":"by someone else"}}`

// bundle is the release workflow's attestation of the binary, under the names given, and of another file.
func (u *updates) bundle(names ...string) string {
	statement := `{"subject":[{"name":"install.sh","digest":{"sha256":"` + sumOf("install.sh") + `"}}`
	for _, name := range names {
		statement += `,{"name":"` + name + `","digest":{"sha256":"` + sumOf(u.binary) + `"}}`
	}
	return `{"built":"by the release workflow","dsseEnvelope":{"payload":"` + base64.StdEncoding.EncodeToString([]byte(statement+"]}")) + `"}}`
}

// attest has GitHub answer with the release workflow's attestation of the binary as this machine's kantel-host.
func (u *updates) attest() { u.attested[sumOf(u.binary)] = `{"bundle":` + u.bundle(hostAsset()) + `}` }

func (u *updates) updater() binaryUpdater {
	p := provenance{
		asset: hostAsset(), cosign: "/opt/cosign", attestations: u.url + "/attestations/",
		fetch: func(context.Context, string) error { return u.fetchErr },
		run: func(_ context.Context, _ string, args ...string) ([]byte, error) {
			u.args = args
			raw, err := os.ReadFile(args[slices.Index(args, "--bundle")+1])
			if err != nil {
				return nil, err
			}
			return []byte(u.says + "\nerror during command execution"), u.cosign(string(raw))
		},
	}
	return binaryUpdater{dst: u.dst, verify: p.verify}
}

// ask is the control plane asking for version, naming the URL and the digest itself.
func (u *updates) ask(version string) error {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return selfUpdater(u.updater(), log)(context.Background(), proto.UpdateParams{Version: version, URL: u.url + "/bin", SHA256: sumOf(u.binary)})
}

// refused checks that err says why, and that the new binary was neither run nor installed.
func (u *updates) refused(err error, why string) {
	u.Helper()
	if err == nil || !strings.Contains(err.Error(), why) {
		u.Errorf("err = %v, want one that says %q", err, why)
	}
	if raw, _ := os.ReadFile(u.dst); string(raw) != "installed" {
		u.Error("the installed binary was replaced")
	}
	if _, err := os.Stat(u.ran); err == nil {
		u.Error("the new binary was run before it was checked")
	}
	if _, err := os.Stat(u.dst + ".new"); err == nil {
		u.Error("the refused binary was left behind")
	}
}

func TestUpdateInstallsWhatTheReleaseWorkflowBuilt(t *testing.T) {
	u := newUpdates(t, "0.18.0")
	// A release that was run again has two.
	u.attest()
	u.attested[sumOf(u.binary)] = other + "," + u.attested[sumOf(u.binary)]
	if err := u.updater().install(context.Background(), u.url+"/bin", "", "v0.18.0"); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(u.dst); string(raw) != u.binary {
		t.Error("the new binary isn't in place")
	}
	// Exactly the release workflow on main, by GitHub's own token: never a pattern.
	for flag, want := range map[string]string{
		"--certificate-identity":    "https://github.com/lleverage-ai/kantel/.github/workflows/release.yml@refs/heads/main",
		"--certificate-oidc-issuer": "https://token.actions.githubusercontent.com",
		"--type":                    "slsaprovenance1",
	} {
		if i := slices.Index(u.args, flag); i < 0 || u.args[i+1] != want {
			t.Errorf("cosign's %s isn't %s: %q", flag, want, u.args)
		}
	}
	if got := u.args[len(u.args)-1]; got != u.dst+".new" {
		t.Errorf("cosign checked %s", got)
	}
}

func TestUpdateRefusesWhatItCantShowTheReleaseWorkflowBuilt(t *testing.T) {
	for name, c := range map[string]struct {
		set func(*updates)
		why string
	}{
		"no attestation":        {func(*updates) {}, "GitHub has no attestation"},
		"attested by another":   {func(u *updates) { u.attested[sumOf(u.binary)] = other }, "doesn't show that Kantel's release workflow built it"},
		"the user CLI's":        {func(u *updates) { u.released = u.bundle("kantel-linux-" + archName()) }, "GitHub has no attestation"},
		"an attestation of nil": {func(u *updates) { u.attested[sumOf(u.binary)] = `{"bundle":null}` }, "GitHub has no attestation"},
		"asked too often":       {func(u *updates) { u.status = 403 }, "try again in an hour"},
		"GitHub is down":        {func(u *updates) { u.status = 502 }, "502"},
		"no cosign":             {func(u *updates) { u.attest(); u.fetchErr = errors.New("offline") }, "fetching cosign: offline"},
	} {
		t.Run(name, func(t *testing.T) {
			u := newUpdates(t, "0.18.0")
			c.set(u)
			// The control plane vouches for the digest, which says nothing about who built it.
			u.refused(u.ask("0.18.0"), c.why)
		})
	}
}

// The workflow attests every file of a release at once: another of them, genuine and of the right version, isn't this
// machine's kantel-host.
func TestUpdateRefusesAnotherOfTheReleasesFiles(t *testing.T) {
	for _, name := range []string{"kantel-linux-" + archName(), "kantel-host-linux-other"} {
		u := newUpdates(t, "0.18.0")
		u.attested[sumOf(u.binary)] = `{"bundle":` + u.bundle(name) + `}`
		u.refused(u.ask("0.18.0"), `Kantel released it as "`+name+`", not `+hostAsset())
		// The same bytes under both names are the host's too.
		u.attested[sumOf(u.binary)] = `{"bundle":` + u.bundle(name, hostAsset()) + `}`
		if err := u.updater().install(context.Background(), u.url+"/bin", "", "0.18.0"); err != nil {
			t.Error(err)
		}
	}
}

// The release's own copy of the attestation is enough, so GitHub's API, which answers an address only so many an hour,
// is asked only without one that shows it.
func TestUpdateReadsTheAttestationBesideTheBinaryFirst(t *testing.T) {
	u := newUpdates(t, "0.18.0")
	u.status = http.StatusForbidden
	u.released = u.bundle(hostAsset())
	if err := u.updater().install(context.Background(), u.url+"/bin", "", "0.18.0"); err != nil {
		t.Fatal(err)
	}
	if u.asked != 0 {
		t.Errorf("GitHub's API was asked %d times", u.asked)
	}
	for name, released := range map[string]string{"none": "", "someone else's": `{"built":"by someone else"}`, "not one": "<html>"} {
		u := newUpdates(t, "0.18.0")
		u.released = released
		u.attest()
		if err := u.updater().install(context.Background(), u.url+"/bin", "", "0.18.0"); err != nil || u.asked != 1 {
			t.Errorf("%s: err = %v, GitHub's API asked %d times", name, err, u.asked)
		}
	}
}

// What can't be checked says how the operator can go on, and what was checked and refused doesn't invite it.
func TestUpdateSaysHowToGoOnOnlyWhenItCouldntCheck(t *testing.T) {
	u := newUpdates(t, "0.18.0")
	u.refused(u.ask("0.18.0"), "sudo kantel-host update --unverified")
	u.attested[sumOf(u.binary)] = other
	u.says = "Error: setting trusted material: getting trusted root from TUF: no route to host"
	u.refused(u.ask("0.18.0"), "sudo kantel-host update --unverified")
	u.says = "Error: no matching CertificateIdentity found"
	if err := u.ask("0.18.0"); err == nil || strings.Contains(err.Error(), "--unverified") {
		t.Errorf("err = %v", err)
	}
}

func TestUpdateRefusesAnotherVersion(t *testing.T) {
	u := newUpdates(t, "0.9.0")
	u.attest()
	err := u.ask("0.18.0")
	if err == nil || !strings.Contains(err.Error(), "it is kantel-host 0.9.0, not 0.18.0") {
		t.Errorf("err = %v", err)
	}
	if raw, _ := os.ReadFile(u.dst); string(raw) != "installed" {
		t.Error("the installed binary was replaced")
	}
}

// Unchecked, it is still kantel-host or it isn't installed.
func TestUpdateUnverifiedRefusesAnotherProgram(t *testing.T) {
	u := newUpdates(t, "0.18.0")
	u.binary = program("kantel", "0.18.0", u.ran)
	updater := binaryUpdater{dst: u.dst}
	if err := updater.install(context.Background(), u.url+"/bin", "", "0.18.0"); err == nil || !strings.Contains(err.Error(), "it isn't kantel-host") {
		t.Errorf("err = %v", err)
	}
	if raw, _ := os.ReadFile(u.dst); string(raw) != "installed" {
		t.Error("the installed binary was replaced")
	}
}

// The operator can always update a host: their own build, or with nothing to check against.
func TestUpdateUnverified(t *testing.T) {
	u := newUpdates(t, "0.18.0-ours")
	updater := newBinaryUpdater(agent.Config{}, true)
	updater.dst = u.dst
	if err := updater.install(context.Background(), u.url+"/bin", "", ""); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(u.dst); string(raw) != u.binary {
		t.Error("the new binary isn't in place")
	}
	if newBinaryUpdater(agent.Config{}, false).verify == nil {
		t.Error("an update is checked unless the operator says otherwise")
	}
}

// The release about to be published, before it is: its own attestation, by the pinned cosign and the identity this
// version's hosts will hold the next release to. The release workflow runs it on both architectures.
func TestVerifyTheReleaseBeingMade(t *testing.T) {
	dir := os.Getenv("KANTEL_TEST_RELEASE")
	if dir == "" {
		t.Skip("set KANTEL_TEST_RELEASE to a directory with a release's files and " + attestationAsset)
	}
	// Only what is released beside the binary: GitHub's API isn't asked.
	srv := httptest.NewServer(http.FileServer(http.Dir(dir)))
	defer srv.Close()
	p := newProvenance(filepath.Join(t.TempDir(), "cosign"))
	p.attestations = srv.URL + "/none/"
	for _, arch := range []string{"amd64", "arm64"} {
		p.asset = "kantel-host-linux-" + arch
		path := filepath.Join(dir, p.asset)
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		sum := sumOf(string(raw))
		if err := p.verify(context.Background(), srv.URL+"/"+p.asset, path, sum); err != nil {
			// Why the attestation beside it wasn't taken, which verify leaves out once it has asked GitHub too.
			bundle, _ := os.ReadFile(filepath.Join(dir, attestationAsset))
			t.Errorf("a host would refuse %s: %v", p.asset, p.check(context.Background(), bundle, path, sum))
		}
	}
}

// githubAPI passes requests on to GitHub's API as whoever GITHUB_TOKEN is, where it is set: a shared runner's address has
// often used up what GitHub answers an address that says nothing.
func githubAPI(t *testing.T) string {
	token := os.Getenv("GITHUB_TOKEN")
	if token == "" {
		return attestationsURL
	}
	api, err := url.Parse(attestationsURL)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(&httputil.ReverseProxy{Rewrite: func(r *httputil.ProxyRequest) {
		r.Out.URL.Scheme, r.Out.URL.Host, r.Out.Host = api.Scheme, api.Host, api.Host
		r.Out.Header.Set("Authorization", "Bearer "+token)
	}})
	t.Cleanup(srv.Close)
	return srv.URL + api.Path
}

// The real thing: a published release, GitHub's attestation for it and cosign.
func TestVerifyAPublishedRelease(t *testing.T) {
	if os.Getenv("KANTEL_NETWORK_TESTS") == "" {
		t.Skip("downloads a release and cosign from GitHub: set KANTEL_NETWORK_TESTS=1")
	}
	ctx, dir := context.Background(), t.TempDir()
	cosign := os.Getenv("KANTEL_TEST_COSIGN")
	if cosign == "" {
		cosign = filepath.Join(dir, "cosign")
	}
	p := newProvenance(cosign)
	p.attestations = githubAPI(t)
	u := binaryUpdater{dst: filepath.Join(dir, "kantel-host"), verify: p.verify}
	url := releaseBase("0.17.1") + "/kantel-host-linux-" + images.Arch()
	if err := u.install(ctx, url, "", "0.17.1"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(u.dst)
	if err != nil {
		t.Fatal(err)
	}
	// Beside it are the user CLI and the other architecture's: genuine, of the same version, and not it.
	otherArch := map[string]string{"amd64": "arm64", "arm64": "amd64"}[images.Arch()]
	for _, name := range []string{"kantel-linux-" + images.Arch(), "kantel-host-linux-" + otherArch} {
		if err := u.install(ctx, releaseBase("0.17.1")+"/"+name, "", "0.17.1"); err == nil || !strings.Contains(err.Error(), "released it as \""+name) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The same attestation published beside the binary does without GitHub's API.
	bundles, err := p.bundles(ctx, sumOf(string(raw)))
	if err != nil {
		t.Fatal(err)
	}
	mirror := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+attestationAsset {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		w.Write(bundles[0])
	}))
	defer mirror.Close()
	alone := p
	alone.attestations = mirror.URL + "/attestations/"
	if err := alone.verify(ctx, mirror.URL+"/"+hostAsset(), u.dst, sumOf(string(raw))); err != nil {
		t.Errorf("with the attestation beside it: %v", err)
	}
	// Its attestation doesn't cover a changed copy, even when asked for by the real one's digest.
	changed := filepath.Join(dir, "changed")
	if err := os.WriteFile(changed, append(slices.Clone(raw), 'x'), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := u.verify(ctx, url, changed, sumOf(string(raw))); err == nil || !strings.Contains(err.Error(), "doesn't show") {
		t.Errorf("a changed binary: %v", err)
	}
	// What someone else built has none.
	if err := u.verify(ctx, url, changed, sumOf(string(raw)+"x")); err == nil || !strings.Contains(err.Error(), "no attestation") {
		t.Errorf("another binary: %v", err)
	}
}
