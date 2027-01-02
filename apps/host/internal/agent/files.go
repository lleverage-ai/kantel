package agent

import (
	"context"
	"encoding/base64"
	"path/filepath"
	"slices"
	"sort"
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
	all := p.Length
	for _, each := range p.Also {
		if p.Length == 0 || each.Offset < 0 || each.Length <= 0 || each.Length > proto.FilePartMaxBytes {
			return nil, invalid("parts of files read together each need a length, and no negative offset")
		}
		all += each.Length
	}
	if len(p.Also) > proto.FileReadsMax || len(p.Also) > 0 && (p.Length > proto.FilePartMaxBytes || all > proto.FilePartMaxBytes) {
		return nil, invalid("one read takes at most %d more parts, and %d bytes with them", proto.FileReadsMax, proto.FilePartMaxBytes)
	}
	read, err := t.ReadFile(ctx, p)
	if err != nil {
		return nil, err
	}
	// fileSize, the whole file's, also tells the control plane this host reads ranges: one from before them answers
	// the whole file whatever it was asked.
	answer := map[string]any{
		"data": base64.StdEncoding.EncodeToString(read.Data), "mode": read.Mode, "size": len(read.Data), "fileSize": read.Size,
	}
	if read.Revision != "" {
		answer["revision"] = read.Revision
	}
	if len(p.Also) > 0 {
		also := make([]map[string]any, 0, len(p.Also))
		for _, each := range p.Also {
			read, err := t.ReadFile(ctx, proto.FileParams{SandboxID: p.SandboxID, Path: each.Path, Offset: each.Offset, Length: each.Length})
			if err != nil {
				return nil, err
			}
			also = append(also, map[string]any{"data": base64.StdEncoding.EncodeToString(read.Data), "fileSize": read.Size})
		}
		answer["also"] = also
	}
	return answer, nil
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
		if p.IfAbsent {
			return nil, invalid("a write with a fence can't be for a new file alone")
		}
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
	return extractor.ExtractArchive(ctx, p)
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
// already the page, or all that was asked for, is as it was. A guest agent from before pages answers with names in JSON,
// where bytes that aren't UTF-8 all read alike, so two files can seem to have one name: a page that would end between them
// goes on to the last, as the next starts past the name.
func pageOf(list proto.FileList, page proto.FilePage) proto.FileList {
	if list.Paged || page.Limit <= 0 {
		return list
	}
	return pageOfSorted(slices.SortedFunc(slices.Values(list.Entries), func(a, b proto.FileEntry) int { return strings.Compare(a.Name, b.Name) }), page)
}

// pageOfSorted is pageOf of a whole directory that is in the order of its names already, which is left as it is.
func pageOfSorted(entries []proto.FileEntry, page proto.FilePage) proto.FileList {
	if page.Limit <= 0 {
		return proto.FileList{Entries: entries}
	}
	from := sort.Search(len(entries), func(i int) bool { return entries[i].Name > string(page.After) })
	entries = entries[from:]
	end := min(page.Limit, len(entries))
	for end > 0 && end < len(entries) && entries[end].Name == entries[end-1].Name {
		end++
	}
	if end == len(entries) {
		return proto.FileList{Entries: entries, Paged: true}
	}
	return proto.FileList{Entries: entries[:end], Next: []byte(entries[end-1].Name), Paged: true}
}
