package isolate

import (
	"context"
	"path"
	"strings"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func (m *Manager) readFrom(account string, man Manifest, p string) ([]byte, uint32, error) {
	key, ok := relPath(p)
	if !ok {
		return nil, 0, badPath(p)
	}
	e, ok := man[key]
	if !ok || e.Kind != "file" {
		return nil, 0, &proto.Error{Code: proto.ErrNotFound, Message: "no file " + p}
	}
	data, err := m.readBlob(account, e.SHA)
	return data, e.Mode, err
}

func (m *Manager) ReadFile(_ context.Context, p proto.FileParams) (proto.FileRead, error) {
	var data []byte
	var mode uint32
	err := m.withManifest(p.SandboxID, false, func(s *sandbox, man Manifest) error {
		var err error
		data, mode, err = m.readFrom(s.meta.Owner, man, p.Path)
		return err
	})
	if err != nil {
		return proto.FileRead{}, err
	}
	size := int64(len(data))
	if p.Length > 0 {
		// An isolate's files are blobs it keeps whole: the range is cut from one.
		start := min(p.Offset, size)
		data = data[start:min(start+p.Length, size)]
	}
	return proto.FileRead{Data: data, Mode: mode, Size: size}, nil
}

func (m *Manager) WriteFile(_ context.Context, p proto.FileParams, data []byte) error {
	return m.withManifest(p.SandboxID, true, func(s *sandbox, man Manifest) error {
		key, ok := relPath(p.Path)
		if !ok || key == "" {
			return badPath(p.Path)
		}
		sha, err := m.putBlob(s.meta.Owner, data)
		if err != nil {
			return err
		}
		mode := p.Mode
		if mode == 0 {
			mode = 0o644
		}
		man[key] = Entry{Kind: "file", SHA: sha, Size: int64(len(data)), Mode: mode}
		for dir := path.Dir(key); dir != "." && dir != "/"; dir = path.Dir(dir) {
			if _, ok := man[dir]; !ok {
				man[dir] = Entry{Kind: "dir"}
			}
		}
		return nil
	})
}

func (m *Manager) DeleteFile(_ context.Context, p proto.FileParams) error {
	return m.withManifest(p.SandboxID, true, func(_ *sandbox, man Manifest) error {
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
		for k := range man {
			if strings.HasPrefix(k, key+"/") {
				delete(man, k)
			}
		}
		return nil
	})
}

func (m *Manager) ListFiles(_ context.Context, p proto.FileParams) (proto.FileList, error) {
	var out proto.FileList
	err := m.withManifest(p.SandboxID, false, func(_ *sandbox, man Manifest) error {
		var err error
		out.Entries, err = listManifest(man, p.Path)
		return err
	})
	return out, err
}
