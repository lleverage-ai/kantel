package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/images"
)

// Who may build a kantel-host an update installs: Kantel's release workflow, on main. GitHub attests every file that
// workflow releases (.github/workflows/release.yml), in Sigstore's public log, with a certificate only a run of that
// workflow can get. SHA256SUMS is beside the binary, so whoever can replace one can replace both; this they can't.
const (
	releaseWorkflow = "https://github.com/lleverage-ai/kantel/.github/workflows/release.yml@refs/heads/main"
	attestationsURL = "https://api.github.com/repos/lleverage-ai/kantel/attestations/sha256:"
	// attestationAsset is the release's own copy of its attestation, one for all its files, beside them.
	attestationAsset = "attestation.sigstore.json"
	// verifyTimeout bounds the whole check, a first download of cosign included, and besideTimeout reading that copy.
	verifyTimeout = 10 * time.Minute
	besideTimeout = 30 * time.Second
)

// anyway is how the host's operator installs a binary that can't be checked, so a host can always be updated.
const anyway = `to install it anyway, run "sudo kantel-host update --unverified" on the host (with --version or --url), ` +
	`or set "allowUnverifiedUpdates": true in /etc/kantel-host/config.json for updates Kantel asks for`

// provenance checks who built a file and as what, by its GitHub attestation. The attestation has the log's own signed
// proof, so the log isn't asked and it may come from anywhere; cosign asks Sigstore for its current keys, so they can be
// rotated.
type provenance struct {
	// asset is the release file it must be: the workflow attests the CLIs and the other architecture's binary too.
	asset string
	// cosign is where the cosign binary is; fetch puts the pinned one there when it isn't.
	cosign string
	fetch  func(ctx context.Context, dst string) error
	// attestations is attestationsURL, and run runs cosign: tests stand in for both.
	attestations string
	run          func(ctx context.Context, name string, args ...string) ([]byte, error)
}

func newProvenance(cosign string) provenance {
	return provenance{
		asset: hostAsset(), cosign: cosign, fetch: images.FetchCosign, attestations: attestationsURL,
		run: func(ctx context.Context, name string, args ...string) ([]byte, error) {
			return exec.CommandContext(ctx, name, args...).CombinedOutput()
		},
	}
}

// verify refuses the file at path, downloaded from url and whose SHA-256 is sum, unless Kantel's release workflow built it
// as p.asset. The attestation is read from beside url first: GitHub's API answers an address only so many an hour.
func (p provenance) verify(ctx context.Context, url, path, sum string) error {
	ctx, cancel := context.WithTimeout(ctx, verifyTimeout)
	defer cancel()
	if err := p.fetch(ctx, p.cosign); err != nil {
		return fmt.Errorf("can't check who built it: fetching cosign: %w; %s", err, anyway)
	}
	if raw, err := beside(ctx, url); err == nil && p.check(ctx, raw, path, sum) == nil {
		return nil
	}
	bundles, err := p.bundles(ctx, sum)
	if err != nil {
		return fmt.Errorf("can't check who built it: %w; %s", err, anyway)
	}
	// More than one when a release was run again: any of them will do.
	var refused error
	for _, raw := range bundles {
		if refused = p.check(ctx, raw, path, sum); refused == nil {
			return nil
		}
	}
	return refused
}

// beside reads the attestation published in the same place as the file at url.
func beside(ctx context.Context, url string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, besideTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url[:strings.LastIndex(url, "/")+1]+attestationAsset, nil)
	if err != nil {
		return nil, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s: %s", req.URL, res.Status)
	}
	return io.ReadAll(io.LimitReader(res.Body, 16<<20))
}

// check refuses the file at path unless the attestation raw shows the release workflow built it as p.asset.
func (p provenance) check(ctx context.Context, raw []byte, path, sum string) error {
	dir, err := os.MkdirTemp("", "kantel-host-attestation-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	bundle := filepath.Join(dir, "bundle.json")
	if err := os.WriteFile(bundle, raw, 0o600); err != nil {
		return err
	}
	out, err := p.run(ctx, p.cosign, "verify-blob-attestation", "--bundle", bundle, "--type", "slsaprovenance1",
		"--certificate-identity", releaseWorkflow, "--certificate-oidc-issuer", images.DefaultIssuer, path)
	if err != nil {
		why, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
		if strings.Contains(why, "trusted material") {
			return fmt.Errorf("can't check who built it: cosign couldn't get Sigstore's keys: %s; %s", why, anyway)
		}
		return fmt.Errorf("its attestation doesn't show that Kantel's release workflow built it: %v: %s", err, why)
	}
	// Signed, so what it says can be read: cosign has checked that it covers the file, not under which name.
	var signed struct {
		Envelope struct {
			Payload []byte `json:"payload"`
		} `json:"dsseEnvelope"`
	}
	var statement struct {
		Subject []struct {
			Name   string            `json:"name"`
			Digest map[string]string `json:"digest"`
		} `json:"subject"`
	}
	if err := json.Unmarshal(raw, &signed); err != nil {
		return fmt.Errorf("its attestation can't be read: %w", err)
	}
	if err := json.Unmarshal(signed.Envelope.Payload, &statement); err != nil {
		return fmt.Errorf("its attestation can't be read: %w", err)
	}
	var names []string
	for _, subject := range statement.Subject {
		if subject.Digest["sha256"] != sum {
			continue
		}
		if subject.Name == p.asset {
			return nil
		}
		names = append(names, subject.Name)
	}
	return fmt.Errorf("Kantel released it as %q, not %s", strings.Join(names, ", "), p.asset)
}

// bundles are GitHub's attestations for the file whose SHA-256 is sum. The request names no API version: a host may
// run this for longer than GitHub keeps one, and a version it has dropped is refused.
func (p provenance) bundles(ctx context.Context, sum string) ([]json.RawMessage, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.attestations+sum, nil)
	if err != nil {
		return nil, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusNotFound:
		return nil, errors.New("GitHub has no attestation for it from Kantel's releases")
	case http.StatusForbidden, http.StatusTooManyRequests:
		return nil, fmt.Errorf("GitHub answered %s: this address may have asked it too often, so try again in an hour", res.Status)
	default:
		return nil, fmt.Errorf("asking GitHub for its attestation: %s", res.Status)
	}
	var body struct {
		Attestations []struct {
			Bundle json.RawMessage `json:"bundle"`
		} `json:"attestations"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(&body); err != nil {
		return nil, fmt.Errorf("GitHub's answer about its attestation: %w", err)
	}
	var bundles []json.RawMessage
	for _, a := range body.Attestations {
		if len(a.Bundle) > 0 && string(a.Bundle) != "null" {
			bundles = append(bundles, a.Bundle)
		}
	}
	if len(bundles) == 0 {
		return nil, errors.New("GitHub has no attestation for it from Kantel's releases")
	}
	return bundles, nil
}
