package proto

import (
	"cmp"
	"slices"
)

// FeatureFileStreams: the host serves sandbox.files.open (FileOpenParams), a file's bytes on a port stream, for the
// sandboxes of a tier that streams files (the microVM tier), and acks a write's bytes as the sandbox takes them
// (stream.ack).
const FeatureFileStreams = "file-streams"

// FeatureFilesExtract: the host serves sandbox.files.extract (FileExtractParams) for the sandboxes of a tier that
// extracts archives (the microVM tier), with its own code: never the sandbox's tar, shell or environment.
const FeatureFilesExtract = "files-extract"

// FeatureFileParts: the host serves sandbox.files.part, sandbox.files.complete and sandbox.files.abort (FilePartParams)
// for the sandboxes of a tier that takes files in parts (the microVM tier): a large file written a part at a time at
// its offsets into a staged file beside it, moved into place only once its size and SHA-256 are checked.
const FeatureFileParts = "file-parts"

// FeatureFileIfAbsent: a write (sandbox.files.write, and sandbox.files.open's) takes IfAbsent, putting its file in place
// only where nothing is, in one step. A sandbox whose guest agent is from before it refuses such a write (ErrUnsupported)
// with nothing written.
const FeatureFileIfAbsent = "file-if-absent"

// FileParams is sandbox.files.read/write/delete/list. Data is base64. A read with a Length reads at most that many
// bytes from Offset (a ranged read); it answers a FileRead.
type FileParams struct {
	SandboxID string `json:"sandboxId"`
	Path      string `json:"path"`
	Data      string `json:"data,omitempty"`
	Mode      uint32 `json:"mode,omitempty"`
	Recursive bool   `json:"recursive,omitempty"`
	Offset    int64  `json:"offset,omitempty"`
	Length    int64  `json:"length,omitempty"`
	// Also, for a read of a part, are more parts to read in the one call, of this file or others: at most FileReadsMax,
	// and FilePartMaxBytes with this one. The answer's also has each, in order (FeatureReadsTogether).
	Also []FileRange `json:"also,omitempty"`
	// Fence orders a write (sandbox.files.write) among those Kantel's environment set-ups make: one with a fence below
	// the highest the host has taken for the sandbox is from an older set-up, delivered late, and is dropped (answered
	// {ok, fenced}), so it never lands over a newer one. 0 is unfenced.
	Fence int64 `json:"fence,omitempty"`
	// Piece, with a Fence, is the piece of set-up (its ID in Kantel's record of what is pending) the write is part of. Sent
	// again, by whichever gateway, as it couldn't tell whether the first was made, it is answered as written and the file
	// left as it is: the sandbox may have changed it since. A host from before it writes the file again.
	Piece string `json:"piece,omitempty"`
	// IfAbsent, for a write, leaves what is at Path, whatever it is and a link that leads nowhere too, and refuses the write:
	// ErrExists for a file or a link, which a write without it would replace, and ErrConflict for a directory, which none
	// would (FeatureFileIfAbsent). A write with a Fence doesn't take it.
	IfAbsent bool `json:"ifAbsent,omitempty"`
	// Admission, for a write, is the placement it is for (CreateParams.Admission): a microVM made for another, which has
	// the sandbox's ID since, refuses it (conflict). Absent, whichever microVM has the ID takes it.
	Admission string `json:"admission,omitempty"`
	FilePage
}

// FileRange is a part of a file to read (FileParams.Also).
type FileRange struct {
	Path   string `json:"path"`
	Offset int64  `json:"offset,omitempty"`
	Length int64  `json:"length"`
}

// FileReadsMax is the most parts one sandbox.files.read reads beside its own.
const FileReadsMax = 256

// SetUpFences are the fences a sandbox's host has taken of its set-ups' writes (FileParams.Fence), by path, as its tier
// keeps them in the sandbox's record: an agent that restarts has them, and a move takes them to the sandbox's next host.
type SetUpFences map[string]SetUpFence

// SetUpFence is the highest fence taken of a path, when it was (Unix milliseconds), and the piece of set-up that wrote it
// (FileParams.Piece), none from a Kantel or host from before pieces were said.
type SetUpFence struct {
	Fence int64  `json:"fence"`
	At    int64  `json:"at"`
	Piece string `json:"piece,omitempty"`
}

// SetUpPiecesKept is how many paths' pieces are kept past their fences' time: as many as a sandbox may have pending at
// once (MAX_SANDBOX_ENVIRONMENTS environments of MAX_ENVIRONMENT_FILES files, in packages/compute/src/environments).
const SetUpPiecesKept = 200

// With is a copy of f with taken as path's. A fence taken before since holds back nothing any more, but the piece that
// took it may still be sent again, by the sandbox's next start, however long it was stopped: of those, the latest
// SetUpPiecesKept stay.
func (f SetUpFences) With(path string, taken SetUpFence, since int64) SetUpFences {
	out := SetUpFences{path: taken}
	var past []string
	for p, kept := range f {
		switch {
		case p == path:
		case kept.At >= since:
			out[p] = kept
		case kept.Piece != "":
			past = append(past, p)
		}
	}
	slices.SortFunc(past, func(a, b string) int { return cmp.Compare(f[b].At, f[a].At) })
	for _, p := range past[:min(len(past), SetUpPiecesKept)] {
		out[p] = f[p]
	}
	return out
}

// FileRead is what a read of a file found: its bytes, or the range of them asked for, with the whole file's mode and
// size. Kantel gets it as data (base64), mode, size (of data), fileSize and revision.
type FileRead struct {
	Data []byte
	Mode uint32
	Size int64
	// Revision, on a ranged read, is another once the file is replaced or written to, so that a file read in parts isn't
	// put together from two. It means nothing else. Empty from a guest agent from before it.
	Revision string
}

// FilePage is the part of a directory that sandbox.files.list and snapshot.tree are asked for: at most Limit entries,
// by name in byte order, from the first name past After (a name's bytes, whether or not that file is still there).
// Without a Limit, all of it.
type FilePage struct {
	After []byte `json:"after,omitempty"`
	Limit int    `json:"limit,omitempty"`
}

// FileList is a directory's entries. Paged says they are the FilePage asked for, with Next the After of the one that
// follows (absent from the last). An answer without it is the whole directory, for the caller to cut: a guest agent or
// host from before pages answers so whatever it is asked.
type FileList struct {
	Entries []FileEntry `json:"entries"`
	Next    []byte      `json:"next,omitempty"`
	Paged   bool        `json:"paged,omitempty"`
}

// FileEntry is one entry of a directory: Type is file, dir, symlink or other.
type FileEntry struct {
	Name    string `json:"name"`
	Path    string `json:"path"`
	Type    string `json:"type"`
	Size    int64  `json:"size"`
	Mode    uint32 `json:"mode"`
	ModTime int64  `json:"modTimeMs,omitempty"`
	Target  string `json:"target,omitempty"`
}

// FilePartParams is sandbox.files.part's, sandbox.files.complete's and sandbox.files.abort's (FeatureFileParts): the
// upload Upload (8 to 64 of A-Z, a-z, 0-9, - and _, the client's name for it) of the file at Path (absolute).
//
// sandbox.files.part writes Data (base64, at most FilePartMaxBytes decoded) at Offset into the upload's staged file,
// beside Path, making it and Path's directories; answered {"size": n}. Parts may come in any order, at once, and again.
// sandbox.files.complete checks the staged file is Size bytes with SHA256 (hex), then gives it Mode (permissions,
// default 0644) and the sandbox's user, and renames it over Path; answered {"size": n, "mode": "644"}. A failed check
// is invalid and discards the upload; one unknown (none written, discarded, or completed) is conflict unless Path
// already has that size and SHA-256, so a repeat answers as the first. sandbox.files.abort discards the upload;
// answered {}.
type FilePartParams struct {
	SandboxID string `json:"sandboxId"`
	Path      string `json:"path"`
	Upload    string `json:"upload"`
	Offset    int64  `json:"offset,omitempty"`
	Data      string `json:"data,omitempty"`
	Size      int64  `json:"size,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Mode      uint32 `json:"mode,omitempty"`
	// Admission is FileParams.Admission.
	Admission string `json:"admission,omitempty"`
}

// FilePartMaxBytes is the most one sandbox.files.part carries, decoded: its message stays well inside what a gateway
// replica relays to another (4 MiB) and keeps the host's link free for its other sandboxes' calls.
const FilePartMaxBytes = 2 << 20

// FileExtractParams is sandbox.files.extract's: the tar at Archive (absolute, already checked by Kantel) extracted
// into the directory Target (absolute, made if missing), its entries owned by the sandbox's user, then deleted. With
// RealTarget, a link at Target or above it is refused rather than followed (an upgrade's), by guest agents that report
// GuestFeatureRealTarget: an older one ignores it, so whoever needs it requires that feature first (GuestFeatures).
// Admission is FileParams.Admission. With LinkWorkspace, /workspace is then made a link to Target (an upgrade's), by guest
// agents that do: the answer says whether it was (FileExtracted).
type FileExtractParams struct {
	SandboxID  string `json:"sandboxId"`
	Archive    string `json:"archive"`
	Target     string `json:"target"`
	RealTarget bool   `json:"realTarget,omitempty"`
	Admission  string `json:"admission,omitempty"`

	LinkWorkspace bool `json:"linkWorkspace,omitempty"`
}

// FileExtracted is sandbox.files.extract's answer, and the guest agent's. Linked says /workspace is a link to the target
// now: absent where it wasn't asked for, and from a host or guest agent from before LinkWorkspace, which ignored it.
type FileExtracted struct {
	OK     bool `json:"ok"`
	Linked bool `json:"linked,omitempty"`
}

// FileOpenParams' ops.
const (
	FileOpRead  = "read"
	FileOpWrite = "write"
)

// FileOpenParams is sandbox.files.open: a file's bytes on Stream, in binary frames as port.open's.
//
// Op "read": the call is answered {"size": n}, the file's bytes follow on the stream, and a stream.close ends it with
// the reason "ok <size>", or "error <code>: <message>". Op "write": the call is answered {} once the host is ready;
// Kantel sends the bytes, then an empty frame for the end; the host writes them beside the file, moves them over it once
// all have arrived, and ends the stream with a stream.close as for a read. A stream.close from Kantel aborts either
// (for a write, nothing is moved into place).
type FileOpenParams struct {
	SandboxID string `json:"sandboxId"`
	Stream    uint32 `json:"stream"`
	Path      string `json:"path"`
	Op        string `json:"op"`
	// Mode is a write's permissions, such as 0o644 (the default).
	Mode uint32 `json:"mode,omitempty"`
	// IfAbsent, on a write, is FileParams.IfAbsent: asked before any of the file is taken, and again as it is put in place.
	IfAbsent bool `json:"ifAbsent,omitempty"`
	// Acks, on a read, is Kantel acking what its reader takes (stream.ack): the host keeps within FileStreamWindowBytes
	// of it. False (an older Kantel), the host sends as fast as it can.
	Acks bool `json:"acks,omitempty"`
}
