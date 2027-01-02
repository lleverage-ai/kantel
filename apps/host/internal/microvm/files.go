package microvm

import (
	"context"
	"io"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func (m *Manager) ReadFile(ctx context.Context, p proto.FileParams) (proto.FileRead, error) {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return proto.FileRead{}, err
	}
	read, err := client.ReadFile(ctx, p.Path, p.Offset, p.Length)
	if guest.IsNotFound(err) {
		return proto.FileRead{}, &proto.Error{Code: proto.ErrNotFound, Message: err.Error()}
	}
	return read, err
}

func (m *Manager) WriteFile(ctx context.Context, p proto.FileParams, data []byte) error {
	client, err := m.runningFor(p.SandboxID, p.Admission)
	if err != nil {
		return err
	}
	return writeError(p, client.WriteFile(ctx, p.Path, data, p.Mode, p.IfAbsent))
}

// writeError is a guest agent's refusal of a write only where nothing is (p.IfAbsent) as the host's error.
func writeError(p proto.FileParams, err error) error {
	switch {
	case !p.IfAbsent || err == nil:
		return err
	case guest.IsThere(err):
		return &proto.Error{Code: proto.ErrExists, Message: guest.RefusalMessage(err)}
	case guest.IsConflict(err):
		return &proto.Error{Code: proto.ErrConflict, Message: guest.RefusalMessage(err)}
	case guest.IsNoIfAbsent(err):
		return &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox can't say whether a file is there as it writes one: its image predates it, or the folder's filesystem can't"}
	}
	return err
}

// ReadFileStream opens a running sandbox's file to be streamed whole (sandbox.files.open): its bytes, which the caller
// closes, and its size. A missing file is not_found, as ReadFile's is.
func (m *Manager) ReadFileStream(ctx context.Context, p proto.FileParams) (io.ReadCloser, int64, error) {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return nil, 0, err
	}
	body, size, _, err := client.ReadFileStream(ctx, p.Path)
	if guest.IsNotFound(err) {
		return nil, 0, &proto.Error{Code: proto.ErrNotFound, Message: err.Error()}
	}
	return body, size, err
}

// WriteFileStream writes what r gives to a running sandbox's file, which the guest moves into place only once r has
// ended (io.EOF); a read error from r, or a cancelled ctx, leaves the file as it was. It answers the size written.
func (m *Manager) WriteFileStream(ctx context.Context, p proto.FileParams, r io.Reader) (int64, error) {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return 0, err
	}
	n, err := client.WriteFileStream(ctx, p.Path, r, p.Mode, p.IfAbsent)
	return n, writeError(p, err)
}

// ExtractArchive has a running sandbox's guest agent extract the tar at p.Archive into p.Target with its own code
// (sandbox.files.extract), never the sandbox's tar or shell. An archive it refuses is invalid; a guest image from
// before it, unsupported.
func (m *Manager) ExtractArchive(ctx context.Context, p proto.FileExtractParams) (proto.FileExtracted, error) {
	client, err := m.runningFor(p.SandboxID, p.Admission)
	if err != nil {
		return proto.FileExtracted{}, err
	}
	done, err := client.ExtractArchive(ctx, p)
	switch {
	case guest.IsRefused(err):
		return done, &proto.Error{Code: proto.ErrInvalid, Message: guest.RefusalMessage(err)}
	case guest.IsUnknownRoute(err):
		return done, &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox's image predates archive extraction; make it from a newer image"}
	}
	return done, err
}

// filePartError is a guest agent's refusal of an upload in parts as the host's error.
func filePartError(err error) error {
	switch {
	case err == nil:
		return nil
	case guest.IsUnknownRoute(err):
		return &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox's image predates writing files in parts; make it from a newer image"}
	case guest.IsRefused(err):
		return &proto.Error{Code: proto.ErrInvalid, Message: guest.RefusalMessage(err)}
	case guest.IsConflict(err):
		return &proto.Error{Code: proto.ErrConflict, Message: guest.RefusalMessage(err)}
	case guest.IsFull(err):
		return &proto.Error{Code: proto.ErrCapacity, Message: "the sandbox's disk is full: " + guest.RefusalMessage(err)}
	}
	return err
}

// WriteFilePart writes data at p.Offset into the staged file of upload p.Upload of p.Path (sandbox.files.part).
func (m *Manager) WriteFilePart(ctx context.Context, p proto.FilePartParams, data []byte) (int64, error) {
	client, err := m.runningFor(p.SandboxID, p.Admission)
	if err != nil {
		return 0, err
	}
	n, err := client.WritePart(ctx, p.Path, p.Upload, p.Offset, data)
	return n, filePartError(err)
}

// CompleteFileParts moves upload p.Upload over p.Path once its size and SHA-256 are p's (sandbox.files.complete).
func (m *Manager) CompleteFileParts(ctx context.Context, p proto.FilePartParams) (int64, uint32, error) {
	client, err := m.runningFor(p.SandboxID, p.Admission)
	if err != nil {
		return 0, 0, err
	}
	size, mode, err := client.CompleteUpload(ctx, p.Path, p.Upload, p.Size, p.SHA256, p.Mode)
	return size, mode, filePartError(err)
}

// AbortFileParts discards upload p.Upload of p.Path (sandbox.files.abort).
func (m *Manager) AbortFileParts(ctx context.Context, p proto.FilePartParams) error {
	client, err := m.runningFor(p.SandboxID, p.Admission)
	if err != nil {
		return err
	}
	return filePartError(client.AbortUpload(ctx, p.Path, p.Upload))
}

func (m *Manager) DeleteFile(ctx context.Context, p proto.FileParams) error {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return err
	}
	err = client.DeleteFile(ctx, p.Path, p.Recursive)
	if guest.IsNotFound(err) {
		return &proto.Error{Code: proto.ErrNotFound, Message: err.Error()}
	}
	return err
}

func (m *Manager) ListFiles(ctx context.Context, p proto.FileParams) (proto.FileList, error) {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return proto.FileList{}, err
	}
	list, err := client.ListFiles(ctx, p.Path, p.FilePage)
	if guest.IsNotFound(err) {
		return proto.FileList{}, &proto.Error{Code: proto.ErrNotFound, Message: err.Error()}
	}
	return list, err
}
