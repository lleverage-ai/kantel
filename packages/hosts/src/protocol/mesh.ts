/**
 * A pool's WireGuard mesh: a host's side of it, its place in it, and how it reaches its peers.
 */

/**
 * A host's WireGuard key and where its mesh peers can reach it (`MeshFacts` in proto.go): `publicKey` is its Curve25519
 * public key, base64 as WireGuard writes keys (the private key never leaves the host), `listenPort` the UDP port it
 * listens on, and `endpoints` the addresses peers try, `ip:port` (IPv6 in brackets) or `name:port`, passed to its peers
 * as it sent them.
 */
export interface HostMeshFacts {
	readonly publicKey: string;
	readonly listenPort: number;
	readonly endpoints: readonly string[];
}

/**
 * Another host of the pool as a mesh peer (`MeshPeer` in proto.go): its WireGuard public key, its mesh address and the
 * endpoints it reported.
 */
export interface HostMeshPeer {
	readonly hostId: string;
	readonly publicKey: string;
	readonly address: string;
	readonly endpoints: readonly string[];
}

/**
 * A host's place in its pool's mesh (`WelcomeMesh` in proto.go): its own mesh address (an IPv6 ULA, one /128 per host,
 * stable across reconnects), the pool's prefix (its /48) and the pool's other hosts.
 */
export interface HostWelcomeMesh {
	readonly address: string;
	readonly prefix: string;
	readonly peers: readonly HostMeshPeer[];
}

/** How a host reaches its mesh peers (`MeshHealth` in proto.go): its own mesh address, and each peer. */
export interface HostMeshHealth {
	readonly address: string;
	readonly peers: readonly HostMeshPeerHealth[];
}

/**
 * One mesh peer as a host reaches it (`MeshPeerHealth` in proto.go): the path (`direct`, or `none` with no handshake in
 * the last 3 minutes), the endpoint it uses now, its last handshake (Unix ms, absent before the first) and the round
 * trip of the host's last probe of its mesh address (absent when that got no answer).
 */
export interface HostMeshPeerHealth {
	readonly hostId: string;
	readonly path: "direct" | "none" | string;
	readonly endpoint?: string;
	readonly lastHandshake?: number;
	readonly rttMs?: number;
	/**
	 * The rate the host's last fetch from this peer ran at (`HOST_FEATURES.sandboxMoveMemory`), in bytes a second: its
	 * blocks' bytes over the time spent fetching them, on a fetch of at least 16 MiB from that peer alone, at
	 * `fetchRateAt` (Unix ms). Absent before the host has made one since it started.
	 */
	readonly fetchBytesPerSecond?: number;
	readonly fetchRateAt?: number;
}
