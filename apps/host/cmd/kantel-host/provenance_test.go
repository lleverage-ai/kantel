package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/agent"
	"github.com/lleverage-ai/kantel/apps/host/internal/images"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// program is a stand-in kantel-host: it prints version, and leaves a mark when it is run at all.
func program(version, ran string) string {
	return fmt.Sprintf("#!/bin/sh\ntouch '%s'\necho %s\n", ran, version)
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
	// attested has the bundles GitHub answers for a digest; status, when set, is its answer instead.
	attested map[string]string
	status   int
	// cosign says whether a bundle checks out; args are its last call's.
	cosign   func(bundle string) error
	says     string
	args     []string
	fetchErr error
}

func newUpdates(t *testing.T, version string) *updates {
	dir := t.TempDir()
	u := &updates{T: t, dst: filepath.Join(dir, "kantel-host"), ran: filepath.Join(dir, "ran"), attested: map[string]string{}}
	u.binary, u.says = program(version, u.ran), "Error: no matching CertificateIdentity found"
	u.cosign = func(bundle string) error {
		if bundle == `{"built":"by the release workflow"}` {
			return nil
		}
		return errors.New("exit status 1")
	}
	if err := os.WriteFile(u.dst, []byte("installed"), 0o755); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sum, ok := strings.CutPrefix(r.URL.Path, "/attestations/"); ok {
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

const (
	good  = `{"bundle":{"built":"by the release workflow"}}`
	other = `{"bundle":{"built":"by someone else"}}`
)

func (u *updates) updater() binaryUpdater {
	p := provenance{
		cosign: "/opt/cosign", attestations: u.url + "/attestations/",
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
	u.attested[sumOf(u.binary)] = other + "," + good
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
		"an attestation of nil": {func(u *updates) { u.attested[sumOf(u.binary)] = `{"bundle":null}` }, "GitHub has no attestation"},
		"asked too often":       {func(u *updates) { u.status = 403 }, "try again in an hour"},
		"GitHub is down":        {func(u *updates) { u.status = 502 }, "502"},
		"no cosign":             {func(u *updates) { u.attested[sumOf(u.binary)] = good; u.fetchErr = errors.New("offline") }, "fetching cosign: offline"},
	} {
		t.Run(name, func(t *testing.T) {
			u := newUpdates(t, "0.18.0")
			c.set(u)
			// The control plane vouches for the digest, which says nothing about who built it.
			u.refused(u.ask("0.18.0"), c.why)
		})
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
	u.attested[sumOf(u.binary)] = good
	err := u.ask("0.18.0")
	if err == nil || !strings.Contains(err.Error(), "it is kantel-host 0.9.0, not 0.18.0") {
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
	u := binaryUpdater{dst: filepath.Join(dir, "kantel-host"), verify: newProvenance(cosign).verify}
	url := releaseBase("0.17.1") + "/kantel-host-linux-" + images.Arch()
	if err := u.install(ctx, url, "", "0.17.1"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(u.dst)
	if err != nil {
		t.Fatal(err)
	}
	// Its attestation doesn't cover a changed copy, even when asked for by the real one's digest.
	changed := filepath.Join(dir, "changed")
	if err := os.WriteFile(changed, append(slices.Clone(raw), 'x'), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := u.verify(ctx, changed, sumOf(string(raw))); err == nil || !strings.Contains(err.Error(), "doesn't show") {
		t.Errorf("a changed binary: %v", err)
	}
	// What someone else built has none.
	if err := u.verify(ctx, changed, sumOf(string(raw)+"x")); err == nil || !strings.Contains(err.Error(), "no attestation") {
		t.Errorf("another binary: %v", err)
	}
}
