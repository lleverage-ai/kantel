package proto

// FeatureBundleMounts (HOST_FEATURES.mountsBundle): the host mounts CreateParams' bundle Mounts read-only in microVM
// sandboxes. It fetches a bundle's tar from the control plane (GET /v1/hosts/bundles/{digest}?sandboxId=, with its
// credential) the first time any sandbox on the host mounts it, checks it against the digest, makes it an erofs image
// kept on the host under that digest, and attaches that one image as a read-only drive to every sandbox that mounts
// it. It answers each mount's status in SandboxInfo.Mounts, and a later change as an EventMounts. Experimental: the
// control plane sends mounts only behind its switch.
const FeatureBundleMounts = "mounts-bundle"

// FeatureBucketMounts (HOST_FEATURES.mountsBucket): the host mounts CreateParams' bucket Mounts read-only in microVM
// sandboxes (a lazy FUSE view over a host-wide read cache), fetches each bucket source's location and credentials with
// bucket.fetch, answers each mount's status in SandboxInfo.Mounts (and later changes as a sandbox.mounts event), and
// answers sandbox.mounts.refresh. Experimental: the control plane sends mounts only behind its switch.
const FeatureBucketMounts = "mounts-bucket"

// FeatureMountsSync (HOST_FEATURES.mountsSync): sandbox.mounts.refresh takes Sync, and then answers only once each
// mount it names shows a listing that began after the call arrived (MountStatus.ListedAt), or fails saying which
// couldn't: a listing error, or a guest that didn't take the new listing.
const FeatureMountsSync = "mounts-sync"

// FeatureManifestMounts (HOST_FEATURES.mountsManifest): the host mounts CreateParams' manifest Mounts read-only in
// microVM sandboxes, as it does bucket mounts but from the manifest object the mount names (checked against its
// digest) rather than a listing, and reads bucket sources whose credentials are an access token, or expire
// (BucketCredentials.AccessToken, ExpiresAt). Experimental, as bucket mounts are.
const FeatureManifestMounts = "mounts-manifest"

// Mount kinds.
const (
	MountBundle   = "bundle"
	MountBucket   = "bucket"
	MountManifest = "manifest"
)

// Mount is one read-only mount a sandbox is created with (HostMount): the sandbox sees it at Path and can't write to
// it (EROFS). A bundle mount is a tar the account uploaded, named by its digest: the host makes it an erofs image
// once and attaches it as a read-only drive. A bucket mount is a prefix of an account's bucket source. The host lists
// it once when it mounts (the manifest: every object's path, size, mtime and ETag), so listing and stat in the sandbox
// are local, and fetches an object's bytes only when the sandbox reads them, through the host's read cache.
//
// A manifest mount (FeatureManifestMounts) is the same, except that nothing is listed: its files are the entries of
// a manifest the account wrote to its own bucket (the object at ManifestKey, which must hash to Digest), each naming
// the object that holds its bytes and that object's generation or ETag. It never changes: another set of files is
// another manifest, so another mount.
type Mount struct {
	// Path is where it appears in the sandbox: absolute, and not one of the system's own directories.
	Path string `json:"path"`
	// Kind is "bundle", "bucket" or "manifest".
	Kind string `json:"kind"`
	// Digest is a bundle's (kind "bundle"), or a manifest's object's (kind "manifest"): sha256:<64 hex digits>.
	Digest string `json:"digest,omitempty"`
	// ManifestKey is the object holding a manifest mount's manifest, in its bucket source.
	ManifestKey string `json:"manifestKey,omitempty"`
	// BucketSourceID is the account's bucket source: the host asks Kantel for its location and credentials
	// (bucket.fetch) and keeps them in memory only. They never reach the sandbox.
	BucketSourceID string `json:"bucketSourceId,omitempty"`
	// Prefix is the part of the bucket mounted ("" the whole bucket); "reports" and "reports/" are the same.
	Prefix string `json:"prefix,omitempty"`
	// RefreshTTLSeconds is how old the manifest may be when the sandbox looks at the mount before the host lists the
	// prefix again, in the background. Nil: the host's default (60); 0: never again (sandbox.mounts.refresh still does).
	RefreshTTLSeconds *int `json:"refreshTtlSeconds,omitempty"`
}

// Mount states.
const (
	MountReady   = "ready"
	MountPending = "pending"
	MountFailed  = "failed"
)

// MountStatus is how one of a sandbox's mounts is doing (HostMountStatus, with a bucket manifest's figures besides).
type MountStatus struct {
	Path  string `json:"path"`
	Kind  string `json:"kind,omitempty"`
	State string `json:"status"`
	// Error says why a failed mount failed (never a credential).
	Error string `json:"error,omitempty"`
	// Objects and Bytes are what the manifest holds; RefreshedAt (ms) is when the prefix was last listed, and ListedAt
	// (ms) when the listing the mount shows began: it has every object the bucket held then.
	Objects     int   `json:"objects,omitempty"`
	Bytes       int64 `json:"bytes,omitempty"`
	RefreshedAt int64 `json:"refreshedAt,omitempty"`
	ListedAt    int64 `json:"listedAt,omitempty"`
	// ListCalls is how many list requests (pages) the host has made for this mount since it was mounted.
	ListCalls int64 `json:"listCalls,omitempty"`
}

// MountsRefreshParams is sandbox.mounts.refresh: list the sandbox's bucket mounts again now (Path empty: all of
// them), and retry a failed one. The result is the sandbox's []MountStatus.
//
// With Sync (FeatureMountsSync) it answers only once each mount Path names (all its bucket mounts when empty) shows
// the sandbox a listing that began after the call arrived, with no MinTTL holding it off, so whatever was in the
// bucket before the call is there for the next open in the sandbox. A listing that fails, or a guest that doesn't
// take it, fails the call (ErrUnavailable) rather than leaving an older listing looking current; a bundle mount at
// Path is ErrInvalid, since it never changes.
type MountsRefreshParams struct {
	SandboxID string `json:"sandboxId"`
	Path      string `json:"path,omitempty"`
	Sync      bool   `json:"sync,omitempty"`
}

// EventMounts is the event a host sends when a sandbox's mounts change status after its create answered
// (HOST_EVENT_MOUNTS); the event's Sandbox carries them.
const EventMounts = "sandbox.mounts"

// BucketResolveParams is bucket.fetch (host → Kantel): a bucket source a sandbox on this host mounts.
type BucketResolveParams struct {
	SandboxID string `json:"sandboxId"`
	SourceID  string `json:"bucketSourceId"`
}

// BucketSource is bucket.fetch's answer (HostBucketSource). Its credentials live only in the host's memory: never in
// meta.json, a log, an error or anything the sandbox is sent.
type BucketSource struct {
	ID string `json:"id,omitempty"`
	// Provider is "s3" (any S3-compatible store) or "gcs" (Google Cloud Storage: its XML API, with an HMAC key or a
	// service account's key).
	Provider string `json:"provider"`
	Bucket   string `json:"bucket"`
	// Endpoint is the store's origin, such as http://minio:9000; empty is the provider's own (AWS S3 in Region, or
	// https://storage.googleapis.com).
	Endpoint string `json:"endpoint,omitempty"`
	Region   string `json:"region,omitempty"`
	// Credentials: nil for a public bucket.
	Credentials *BucketCredentials `json:"credentials,omitempty"`
}

// BucketCredentials is an access key (an S3 key or a GCS HMAC key), a GCS service account's JSON key, or (from a host
// with FeatureManifestMounts) a short-lived OAuth access token sent as a bearer.
type BucketCredentials struct {
	AccessKeyID       string `json:"accessKeyId,omitempty"`
	SecretAccessKey   string `json:"secretAccessKey,omitempty"`
	SessionToken      string `json:"sessionToken,omitempty"`
	ServiceAccountKey string `json:"serviceAccountKey,omitempty"`
	AccessToken       string `json:"accessToken,omitempty"`
	// ExpiresAt (unix milliseconds) is when short-lived credentials stop working: the host uses them no later, and
	// asks for the source again shortly before. 0: they don't expire.
	ExpiresAt int64 `json:"expiresAt,omitempty"`
}
