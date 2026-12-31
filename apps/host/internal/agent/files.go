package agent

import (
	"context"
	"encoding/base64"
	"path/filepath"
	"slices"
	"strings"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// readFile is sandbox.files.read.
func (h *Host) readFile(ctx context.Context, p proto.FileParams) (any, error) {
	t, err := h.tierOf(p.SandboxID)
	if err != nil {
		return nil, err
	}
	if p.Offset < 0 || p.Length < 0 {
		return nil, invalid("offset and length can't be negative")
	}
	data, mode, size, err := t.ReadFile(ctx, p)
	if err != nil {
		return nil, err
	}
	// fileSize, the whole file's, also tells the control plane this host reads ranges: one from before them answers
	// the whole file whatever it was asked.
	return map[string]any{
		"data": base64.StdEncoding.EncodeToString(data), "mode": mode, "size": len(data), "fileSize": size,
	}, nil
}

// writeFile is sandbox.files.write.
func (h *Host) writeFile(ctx context.Context, p proto.FileParams) (any, error) {
	t, err := h.tierOf(p.SandboxID)
	if err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(p.Data)
	if err != nil {
		return nil, invalid("data isn't base64")
	}
	if p.Fence > 0 {
		return h.fencedWrite(ctx, t, p, data)
	}
	return done(t.WriteFile(ctx, p, data))
}

// extractArchive is sandbox.files.extract.
func (h *Host) extractArchive(ctx context.Context, p proto.FileExtractParams) (any, error) {
	if !filepath.IsAbs(p.Archive) || !filepath.IsAbs(p.Target) {
		return nil, invalid("sandbox.files.extract needs an absolute archive and target")
	}
	extractor, err := h.archiveExtractor(p.SandboxID)
	if err != nil {
		return nil, err
	}
	return done(extractor.ExtractArchive(ctx, p))
}

// deleteFile is sandbox.files.delete.
func (h *Host) deleteFile(ctx context.Context, p proto.FileParams) (any, error) {
	t, err := h.tierOf(p.SandboxID)
	if err != nil {
		return nil, err
	}
	return done(t.DeleteFile(ctx, p))
}

// listFiles is sandbox.files.list.
func (h *Host) listFiles(ctx context.Context, p proto.FileParams) (any, error) {
	t, err := h.tierOf(p.SandboxID)
	if err != nil {
		return nil, err
	}
	list, err := t.ListFiles(ctx, p)
	return pageOf(list, p.FilePage), err
}

// pageOf cuts a whole directory to the page asked for, so no more than that crosses the link to Kantel. A list that is
// already the page, or all that was asked for, is as it was.
func pageOf(list proto.FileList, page proto.FilePage) proto.FileList {
	if list.Paged || page.Limit <= 0 {
		return list
	}
	byName := func(e proto.FileEntry, name string) int { return strings.Compare(e.Name, name) }
	entries := slices.SortedFunc(slices.Values(list.Entries), func(a, b proto.FileEntry) int { return byName(a, b.Name) })
	from, found := slices.BinarySearchFunc(entries, string(page.After), byName)
	if found {
		from++
	}
	entries = entries[from:]
	if len(entries) <= page.Limit {
		return proto.FileList{Entries: entries, Paged: true}
	}
	entries = entries[:page.Limit]
	return proto.FileList{Entries: entries, Next: []byte(entries[page.Limit-1].Name), Paged: true}
}
