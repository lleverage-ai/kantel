package proto

// FeatureMesh: the host runs its pool's WireGuard mesh (docs/design/disk-store.md, "2a. The mesh"): it reports its
// public key, listen port and endpoints in Facts.Mesh, brings up the device kmesh0 with the address Welcome.Mesh gives it
// (taking it down again on a welcome without one), makes its peers match each mesh.peers, and reports each peer's
// health in Capacity.Mesh. While the device is up it serves the disk versions it holds to its peers on TCP 7480 at its
// mesh address (internal/disksync), to a peer with a grant Welcome.GrantKey signed.
const FeatureMesh = "mesh"

// MeshFacts are a host's WireGuard key and where peers can reach it: PublicKey is its Curve25519 public key (base64,
// as WireGuard writes keys; the private key never leaves the host), ListenPort the UDP port it listens on, and
// Endpoints the addresses peers try, "ip:port" (IPv6 in brackets) or "name:port": the operator's own (--mesh-endpoint)
// first, then the host's interface addresses with ListenPort.
type MeshFacts struct {
	PublicKey  string   `json:"publicKey"`
	ListenPort int      `json:"listenPort"`
	Endpoints  []string `json:"endpoints"`
}

// WelcomeMesh is a host's place in its pool's mesh: its own mesh address (an IPv6 ULA, one /128 per host, stable
// across reconnects), the pool's prefix (its /48) and the pool's other hosts.
type WelcomeMesh struct {
	Address string     `json:"address"`
	Prefix  string     `json:"prefix"`
	Peers   []MeshPeer `json:"peers"`
}

// MeshPeer is another host in the pool: its WireGuard public key, its mesh address, and the endpoints it reported.
type MeshPeer struct {
	HostID    string   `json:"hostId"`
	PublicKey string   `json:"publicKey"`
	Address   string   `json:"address"`
	Endpoints []string `json:"endpoints"`
}

// Mesh peer paths (MeshPeerHealth.Path): reached over one of its endpoints, or not reached (no handshake in the last
// 3 minutes, after which WireGuard drops its session keys). NAT traversal and the relay, later, add "punched" and "relayed".
const (
	MeshPathDirect = "direct"
	MeshPathNone   = "none"
)

// MeshHealth is how a host reaches its mesh peers, in each capacity report while its device is up (FeatureMesh).
type MeshHealth struct {
	Address string           `json:"address"`
	Peers   []MeshPeerHealth `json:"peers"`
}

// MeshPeerHealth is one peer as the host reaches it: the path, the endpoint it uses now, its last handshake (Unix ms,
// absent before the first) and the round-trip time of the host's last probe of its mesh address (absent when that
// probe got no answer).
type MeshPeerHealth struct {
	HostID        string  `json:"hostId"`
	Path          string  `json:"path"`
	Endpoint      string  `json:"endpoint,omitempty"`
	LastHandshake int64   `json:"lastHandshake,omitempty"`
	RTTMs         float64 `json:"rttMs,omitempty"`
	// FetchBytesPerSecond is the rate the host's last fetch from this peer ran at (FeatureSandboxMoveMemory): the bytes
	// its blocks took over the time spent fetching them, measured on a fetch of at least 16 MiB from that peer alone,
	// at FetchRateAt (Unix ms). Absent before the host has made one since it started.
	FetchBytesPerSecond int64 `json:"fetchBytesPerSecond,omitempty"`
	FetchRateAt         int64 `json:"fetchRateAt,omitempty"`
}

// GrantKey is a grant key a host accepts fetch grants from (Welcome.GrantKeys).
type GrantKey struct {
	// ID is the key's ID, which a grant names as its kid.
	ID string `json:"id"`
	// PublicKey is its 32 raw bytes, in base64url.
	PublicKey string `json:"publicKey"`
	// Until is when a key rotated out stops being accepted, in milliseconds since the epoch; 0 for the others.
	Until int64 `json:"until,omitempty"`
	// From is when a key a rotation published begins signing, in milliseconds since the epoch; 0 for the others. A host
	// accepts it already.
	From int64 `json:"from,omitempty"`
}
