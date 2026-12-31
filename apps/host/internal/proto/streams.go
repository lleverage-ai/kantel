package proto

// FeaturePortAcks (HOST_FEATURES.portAcks): the host acks what a port's sandbox has taken of what Kantel sends it
// (stream.ack), as it does a file write's, so Kantel keeps within a window of it and a slow port holds up no call. The
// acks need no asking: a Kantel from before them ignores them.
const FeaturePortAcks = "port-acks"

// PortParams is port.open: binary frames on Stream carry the bytes both ways.
type PortParams struct {
	SandboxID string `json:"sandboxId"`
	// Port is the sandbox's TCP port, 1 to 65535.
	Port   int    `json:"port"`
	Stream uint32 `json:"stream"`
	// Acks says Kantel's reader acks what it has taken (stream.ack), as a file read's does (FileOpenParams.Acks): the
	// host stays within FileStreamWindowBytes of it, so a slow client holds the sandbox back rather than filling the
	// gateway's memory. Absent, the host sends as fast as it can.
	Acks bool `json:"acks,omitempty"`
}

// FileStreamAckBytes is about how often a host sends a stream.ack of what a sandbox has taken.
const FileStreamAckBytes = 512 << 10

// FileStreamWindowBytes is how far a file stream's sender may get ahead of its receiver's stream.ack: a read's host of
// what Kantel's reader has taken, so a slow download holds the host back rather than filling the gateway's memory.
const FileStreamWindowBytes = 4 << 20

// FileStreamFrameMaxBytes is the most of a file a read's host sends in one frame (Kantel's FILE_STREAM_FRAME_MAX_BYTES):
// Kantel ends a read whose host sends a larger frame, or any frame once FileStreamWindowBytes are unacked.
const FileStreamFrameMaxBytes = 1 << 20
