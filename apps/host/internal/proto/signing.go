package proto

// FeatureGitSigning (HOST_FEATURES.gitSigning): the host signs a microVM's Git commits and annotated tags with the
// sandbox's signing key, which it fetches from Kantel (signing.fetch) and holds in memory only. It takes
// sandbox.signing (SigningParams) and CreateParams', ResumeParams' and ForkParams' GitSigning, and reports its
// decisions in "signing" events. Reported by a host with the microVM tier.
const FeatureGitSigning = "git-signing"

// GitSigning is the public metadata of a sandbox's host-side Git signing key.
// Never holds private key material or passphrases.
type GitSigning struct {
	Format      string `json:"format"`
	KeyID       string `json:"keyId"`
	Fingerprint string `json:"fingerprint"`
	PublicKey   string `json:"publicKey"`
	Version     int64  `json:"version"`
}

// SigningParams is sandbox.signing (Kantel -> host, FeatureGitSigning): updates or clears a sandbox's Git signing config.
type SigningParams struct {
	SandboxID string      `json:"sandboxId"`
	Signing   *GitSigning `json:"signing"`
	Version   int64       `json:"version"`
}

// SigningKey is signing.fetch's answer (host -> Kantel, params SandboxRef): held in host memory only.
type SigningKey struct {
	Version       int64    `json:"version"`
	Enabled       bool     `json:"enabled"`
	Format        string   `json:"format,omitempty"`
	KeyID         string   `json:"keyId,omitempty"`
	Fingerprint   string   `json:"fingerprint,omitempty"`
	AllowedEmails []string `json:"allowedEmails,omitempty"`
	PrivateKey    string   `json:"privateKey,omitempty"`
	Passphrase    string   `json:"passphrase,omitempty"`
}

// SigningRecord is one host-side Git signing decision, in a "signing" event. Never holds key material or commit bodies.
type SigningRecord struct {
	// ID names the decision, the same however often it is sent, so Kantel keeps one sent twice once. Empty from a host
	// from before acknowledgements.
	ID          string `json:"id,omitempty"`
	At          int64  `json:"at"`
	SandboxID   string `json:"sandboxId"`
	Allowed     bool   `json:"allowed"`
	Format      string `json:"format,omitempty"`
	KeyID       string `json:"keyId,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
	ObjectType  string `json:"objectType,omitempty"`
	Committer   string `json:"committer,omitempty"`
	Object      string `json:"object,omitempty"`
	Reason      string `json:"reason,omitempty"`
}
