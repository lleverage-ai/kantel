package isolate

import (
	"context"
	"errors"
	"io/fs"
	"strings"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// readFrom reads the part of a file of man that part answers for the file's size: where it starts, and its length. The
// size is its blob's, and no more of that is read than the part.
func (m *Manager) readFrom(account string, man Manifest, p string, part func(size int64) (at, length int64)) (proto.FileRead, error) {
	key, ok := relPath(p)
	if !ok {
		return proto.FileRead{}, badPath(p)
	}
	e, ok := man[key]
	if !ok || e.Kind != "file" {
		return proto.FileRead{}, &proto.Error{Code: proto.ErrNotFound, Message: "no file " + p}
	}
	data, size, err := m.readBlobPart(account, e.SHA, part)
	if err != nil {
		return proto.FileRead{}, err
	}
	return proto.FileRead{Data: data, Mode: e.Mode, Size: size}, nil
}

func (m *Manager) ReadFile(_ context.Context, p proto.FileParams) (proto.FileRead, error) {
	read := func() (proto.FileRead, error) {
		account, man, _, err := m.readManifestOf(p.SandboxID)
		if err != nil {
			return proto.FileRead{}, err
		}
		return m.readFrom(account, man, p.Path, func(size int64) (int64, int64) {
			if p.Length <= 0 {
				return 0, size
			}
			at := min(max(p.Offset, 0), size)
			return at, min(p.Length, size-at)
		})
	}
	out, err := read()
	if errors.Is(err, fs.ErrNotExist) {
		// Replaced and its blob collected since its manifest was read: as it is now.
		return read()
	}
	return out, err
}

// canWriteFile checks whether key may be written to man under p (no conflicting directory or file/link ancestor, and no
// existing entry when p.IfAbsent is set).
func canWriteFile(man Manifest, key string, p proto.FileParams) error {
	if err := man.takesFile(key); err != nil {
		return err
	}
	if _, there := man[key]; there && p.IfAbsent {
		return &proto.Error{Code: proto.ErrExists, Message: "there is already a file at " + p.Path}
	}
	return nil
}

// preflightWrite checks refusal conditions under s.mu before putBlob hashes, writes and fsyncs the payload, so a
// refused write (frozen, ended run, unreadable manifest, path conflict or IfAbsent) writes nothing to disk. Caller
// holds s.exec.
func (m *Manager) preflightWrite(s *sandbox, run context.Context, key string, p proto.FileParams) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.Frozen != "" {
		return "", beingUpgraded(s.meta.ID)
	}
	if run.Err() != nil {
		return "", conflict("%v", context.Cause(run))
	}
	man, err := s.manifest()
	if err != nil {
		return "", err
	}
	if err := canWriteFile(man, key, p); err != nil {
		return "", err
	}
	return s.meta.Owner, nil
}

func (m *Manager) WriteFile(_ context.Context, p proto.FileParams, data []byte) error {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return err
	}
	key, ok := relPath(p.Path)
	if !ok || key == "" {
		return badPath(p.Path)
	}
	run := s.currentRun()
	// Its turn is taken first, so no later change is made before it and then written over. The sandbox itself is held only
	// briefly to reject refused writes before hashing and syncing the blob, and again once the bytes are on the disk.
	s.exec.Lock()
	defer s.exec.Unlock()
	owner, err := m.preflightWrite(s, run, key, p)
	if err != nil {
		return err
	}
	defer m.uses.begin()()
	sha, err := m.putBlob(owner, data)
	if err == nil {
		err = m.syncBlobs(owner, []string{sha})
	}
	if err != nil {
		return err
	}
	return m.changeManifest(s, run, func(_ *sandbox, man Manifest) error {
		mode := p.Mode
		if mode == 0 {
			mode = 0o644
		}
		if err := canWriteFile(man, key, p); err != nil {
			return err
		}
		man[key] = Entry{Kind: "file", SHA: sha, Size: int64(len(data)), Mode: mode}
		for dir := parentOf(key); dir != ""; dir = parentOf(dir) {
			man[dir] = Entry{Kind: "dir"}
		}
		return nil
	})
}

func (m *Manager) DeleteFile(_ context.Context, p proto.FileParams) error {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return err
	}
	run := s.currentRun()
	s.exec.Lock()
	defer s.exec.Unlock()
	return m.changeManifest(s, run, func(_ *sandbox, man Manifest) error {
		key, ok := relPath(p.Path)
		if !ok || key == "" {
			return badPath(p.Path)
		}
		e, ok := man[key]
		if !ok {
			return &proto.Error{Code: proto.ErrNotFound, Message: "no file " + p.Path}
		}
		if e.Kind == "dir" && !p.Recursive {
			for k := range man {
				if strings.HasPrefix(k, key+"/") {
					return &proto.Error{Code: proto.ErrConflict, Message: p.Path + " is a directory that isn't empty"}
				}
			}
		}
		delete(man, key)
		// Only as asked: what an older host let be written under a file or a link isn't that file's to take along.
		if p.Recursive {
			for k := range man {
				if strings.HasPrefix(k, key+"/") {
					delete(man, k)
				}
			}
		}
		return nil
	})
}

func (m *Manager) ListFiles(_ context.Context, p proto.FileParams) (proto.FileList, error) {
	_, man, children, err := m.readManifestOf(p.SandboxID)
	if err != nil {
		return proto.FileList{}, err
	}
	entries, err := listManifest(man, children, p.Path)
	return proto.FileList{Entries: entries}, err
}
