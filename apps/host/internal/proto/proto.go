// Package proto is the protocol between kantel-host and Kantel's control plane. The TypeScript side is
// packages/hosts/src/protocol.ts. Both are tested against testdata/samples.json: a change starts with its sample.
//
// A host registers once (POST /v1/hosts/register with a one-time registration token, kth_…) and gets a host
// credential (khc_…), stored hashed by Kantel. It then keeps one WebSocket open to GET /v1/hosts/connect with
// `Authorization: Bearer khc_…`, dialling out, so a host needs no inbound port.
//
// Text frames are JSON messages (Message). Binary frames carry port streams: 4 bytes of stream ID (big-endian), then
// the payload; an empty payload closes that direction.
//
// This file has the frame, its errors and its events. The calls are in methods.go, and each topic's messages and the
// features that announce them in the file named for it.
package proto

import (
	"encoding/json"
	"errors"
	"fmt"
)

// ProtocolVersion is bumped on any incompatible change; Kantel refuses a host whose version it doesn't speak.
const ProtocolVersion = 1

// MaxMessageBytes is the largest message either end takes: one past it ends the link. Kantel's side is
// HOST_MAX_MESSAGE_BYTES in packages/hosts/src/protocol/link.ts.
const MaxMessageBytes = 64 << 20

// Message is any text frame. Type says which fields are set.
type Message struct {
	Type string `json:"type"`

	// hello (host → Kantel), first frame on every connection.
	Hello *Hello `json:"hello,omitempty"`
	// welcome (Kantel → host), the answer to hello.
	Welcome *Welcome `json:"welcome,omitempty"`
	// heartbeat (host → Kantel) every HeartbeatSeconds.
	Heartbeat *Heartbeat `json:"heartbeat,omitempty"`

	// call and result, matched by ID. Calls go both ways: Kantel's to the host, and the host's to Kantel (such as
	// secrets.fetch), whose IDs start with "h" so they never clash with Kantel's.
	ID     string          `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *Error          `json:"error,omitempty"`
	// OperationID, on a call of Kantel's that changes something (FeatureOperations), names it: the host carries it out
	// once, past the connection it came on, and answers the same ID again with what it did. Run, on one asked again, is
	// the run of the host (Hello.Run) it was first sent to.
	OperationID string `json:"operationId,omitempty"`
	Run         string `json:"run,omitempty"`

	// event (host → Kantel): a sandbox changed state, or a call's progress (Call set).
	Event *Event `json:"event,omitempty"`
	// Call, on an event, is the call it is progress of (a streamed command's output).
	Call string `json:"call,omitempty"`

	// stream.close (either way): a port stream ended; Reason says why.
	Stream uint32 `json:"stream,omitempty"`
	Reason string `json:"reason,omitempty"`
	// stream.ack, on a file stream (FeatureFileStreams) or a port's (FeaturePortAcks): the bytes of it its receiver has
	// taken so far. Host → Kantel on a write or what a port is sent, the sandbox's, sent every FileStreamAckBytes or so
	// and once nothing waits for it; Kantel → host on a read or what a port sends (Acks), its reader's. The sender keeps
	// within FileStreamWindowBytes of it. On a signing.ack (Kantel → host), the SigningBatch of the one batch whose
	// decisions are all stored.
	Acked int64 `json:"acked,omitempty"`

	// usage (host → Kantel): one tick of the host's and its sandboxes' readings. Its answer, on a connection whose
	// welcome had UsageAcks, is a usage.ack (Kantel → host) whose Acked is the Seq of the newest tick Kantel has taken,
	// covering every earlier one (FeatureUsageAcks).
	Usage *UsageSample `json:"usage,omitempty"`

	// mesh.peers (Kantel → host, FeatureMesh): the whole list of the host's mesh peers, sent whenever a member of its
	// pool joins, leaves, is revoked or reports new endpoints. The host makes its WireGuard peers match it; an empty
	// list is no peers.
	Peers []MeshPeer `json:"peers,omitempty"`
}

// Error codes a call can fail with.
const (
	ErrNotFound = "not_found"
	ErrInvalid  = "invalid"
	ErrConflict = "conflict"
	// ErrExists answers a write that was only to be made where nothing is (FileParams.IfAbsent): a file or a link is there.
	ErrExists      = "exists"
	ErrCapacity    = "capacity"
	ErrUnavailable = "unavailable"
	ErrInternal    = "internal"
	ErrUnsupported = "unsupported"
	ErrTimeout     = "timeout"
	// ErrSuspended answers a command with an ID whose call broke as its sandbox was stopped keeping its memory (a
	// pause, or a move to another host that keeps it): the command carries on in that memory, and is followed by its ID
	// (sandbox.exec.get) wherever the sandbox runs next.
	ErrSuspended = "suspended"
	// ErrUnknownOperation answers an operation asked again (Message.OperationID) that this run of the host can't speak
	// for: an earlier run was sent it, or its answer is no longer kept. Whether it was carried out isn't known.
	ErrUnknownOperation = "unknown_operation"
)

type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	// MemoryDropped says a sandbox.start or sandbox.resume failed after the host had let go of the memory the sandbox was
	// stopped with (FeatureStartMemoryDropped): a rebase clears it before it relinks the root filesystem and boots, and a
	// machine that wrote on its disks has left it behind. Absent, the memory is where it was, and a later resume restores
	// it.
	MemoryDropped bool `json:"memoryDropped,omitempty"`
	// Left says a sandbox.stop failed with the sandbox's machine down all the same (LeftStopped, LeftPaused), such as one
	// whose snapshot couldn't be saved: Kantel records what it left rather than guess. Absent, the machine may run, or the
	// host is from before it said.
	Left string `json:"left,omitempty"`
	// NoSnapshot says of a not_found that the host hasn't the snapshot asked for, or has lost its files, and not that a path
	// isn't in it: another host's copy may have it. Absent, it is the path, or the host is from before it said.
	NoSnapshot bool `json:"noSnapshot,omitempty"`
}

// What a failed sandbox.stop left (Error.Left): the sandbox stopped, or stopped with its memory kept, to resume.
const (
	LeftStopped = "stopped"
	LeftPaused  = "paused"
)

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// NoSnapshotError is the answer of a host that hasn't the snapshot id. A control plane from before Error.NoSnapshot knows
// it by these words.
func NoSnapshotError(id string) *Error {
	return &Error{Code: ErrNotFound, Message: fmt.Sprintf("no snapshot %s on this host", id), NoSnapshot: true}
}

// IsNotFound says whether err is the host's answer that it hasn't what was asked for, which Kantel takes as proof: any
// other failure leaves that open.
func IsNotFound(err error) bool {
	var e *Error
	return errors.As(err, &e) && e.Code == ErrNotFound
}

// MemoryDroppedError is a failed start's error once the host has let go of the sandbox's memory: sent as an Error with
// MemoryDropped.
type MemoryDroppedError struct{ Err error }

func (e *MemoryDroppedError) Error() string { return e.Err.Error() }

func (e *MemoryDroppedError) Unwrap() error { return e.Err }

// StoppedError is a stop's error once the sandbox's machine is down, with whether its memory is kept: sent as an Error
// with Left.
type StoppedError struct {
	Err    error
	Memory bool
}

func (e *StoppedError) Error() string { return e.Err.Error() }

func (e *StoppedError) Unwrap() error { return e.Err }

// FeatureOperations (HOST_FEATURES.operations): the host carries out a call with an OperationID once, past the
// connection it came on, and answers the same ID asked again with what it did, on any later connection of the same run
// (Hello.Run). A control plane asks again only a host that reports it.
const FeatureOperations = "operations"

// FeatureMaking (HOST_FEATURES.making): sandbox.get, sandbox.list and the hello name a sandbox a create or fork under
// way is still to make, as starting (and with no tier), before its tier has it. So a host with it that says it has none
// has none coming.
const FeatureMaking = "making"

// FeatureAdmissions (HOST_FEATURES.admissions): a sandbox keeps the placement it was made for (CreateParams.Admission) and
// names it wherever it is said (SandboxInfo.Admission). A delete that names one leaves a sandbox made for another, and a
// create or fork for it is refused from then on, so one that comes late makes nothing.
const FeatureAdmissions = "admissions"

// FeatureReadsTogether (HOST_FEATURES.readsTogether): a sandbox.files.read reads parts of more files too (FileParams.Also).
const FeatureReadsTogether = "reads-together"

// EventTaken is an event of a sandbox.egress, .env or .signing call: the host has the change, an egress's rules are in
// force, and the answer waits only for the sandbox's guest. The host sees to that from then on, though the call fails or
// the host restarts.
const EventTaken = "change.taken"

// Event is a sandbox's change of state, or a streamed command's output.
type Event struct {
	Kind    string       `json:"kind"`
	Sandbox *SandboxInfo `json:"sandbox,omitempty"`
	// Stdout/Stderr (base64) and Exit, for "exec.output" events.
	Stdout string `json:"stdout,omitempty"`
	Stderr string `json:"stderr,omitempty"`
	// For EventExecMore: how much of each stream there is to read now.
	StdoutBytes int64 `json:"stdoutBytes,omitempty"`
	StderrBytes int64 `json:"stderrBytes,omitempty"`
	At          int64 `json:"at"`
	// Egress, for "egress" events: the proxy's decisions, at most 100 to an event.
	Egress []EgressRecord `json:"egress,omitempty"`
	// Signing, for "signing" events: the host's Git signing decisions (FeatureGitSigning), at most 100 to an event.
	Signing []SigningRecord `json:"signing,omitempty"`
	// SigningBatch, on a connection whose welcome had SigningAcks, numbers the event's batch and asks for a signing.ack of
	// it. SigningDropped is how many decisions the host let go of since it last said, for want of room.
	SigningBatch   int64 `json:"signingBatch,omitempty"`
	SigningDropped int64 `json:"signingDropped,omitempty"`
}
