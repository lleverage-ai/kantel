package agent

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// wholeTier lists whole directories: what an isolate's files, a snapshot's, and an older guest agent's come as.
type wholeTier struct {
	*streamTier
	entries []proto.FileEntry
}

func (f *wholeTier) ListFiles(context.Context, proto.FileParams) (proto.FileList, error) {
	return proto.FileList{Entries: f.entries}, nil
}
func (f *wholeTier) HasSnapshot(string) (bool, error) { return true, nil }
func (f *wholeTier) SnapshotFiles(context.Context, string, string) ([]proto.FileEntry, error) {
	return slices.SortedFunc(slices.Values(f.entries), func(a, b proto.FileEntry) int { return strings.Compare(a.Name, b.Name) }), nil
}

// An older guest agent's names come through JSON, where bytes that aren't UTF-8 all read alike: no page ends between two
// such files, which the next would read again, or pass over.
func TestAPageNeverEndsBetweenNamesThatReadAlike(t *testing.T) {
	list := proto.FileList{Entries: []proto.FileEntry{{Name: "b"}, {Name: "\ufffd", Size: 1}, {Name: "a"}, {Name: "\ufffd", Size: 2}, {Name: "\uffff"}}}
	page := proto.FilePage{Limit: 3}
	for _, want := range []struct {
		entries int
		next    string
	}{{4, "\ufffd"}, {1, ""}} {
		got := pageOf(list, page)
		if len(got.Entries) != want.entries || string(got.Next) != want.next || !got.Paged {
			t.Fatalf("after %q: %+v", page.After, got)
		}
		page.After = got.Next
	}
}

// The host cuts a whole directory to the page Kantel asks for, and answers one that asks for none as it always has.
func TestAWholeDirectoryIsCutToItsPage(t *testing.T) {
	entries := []proto.FileEntry{{Name: "a\xff"}, {Name: "B"}, {Name: "c"}, {Name: "b"}}
	h := streamHost(t, &wholeTier{newStreamTier(nil), entries})
	for method, c := range map[string]struct{ params, whole string }{
		proto.MethodFileList:     {`"sandboxId":"sbx_one","path":"/x"`, "a\ufffd B c b "},
		proto.MethodSnapshotTree: {`"snapshotId":"snap_one","path":"/x"`, "B a\ufffd b c "},
	} {
		call := func(page string) string {
			t.Helper()
			out, err := h.Call(context.Background(), method, json.RawMessage("{"+c.params+page+"}"), nil)
			if err != nil {
				t.Fatal(err)
			}
			raw, _ := json.Marshal(out)
			var list struct {
				Entries []struct{ Name string } `json:"entries"`
				Next    string                  `json:"next"`
				Paged   bool                    `json:"paged"`
			}
			if err := json.Unmarshal(raw, &list); err != nil {
				t.Fatal(err)
			}
			got := ""
			for _, e := range list.Entries {
				got += e.Name + " "
			}
			if list.Paged {
				got += "next=" + list.Next
			}
			return got
		}
		// "a\xff" in base64, as its bytes are.
		if got := call(`,"limit":2`); got != "B a\ufffd next=Yf8=" {
			t.Errorf("%s: the first page: %q", method, got)
		}
		if got := call(`,"limit":2,"after":"Yf8="`); got != "b c next=" {
			t.Errorf("%s: the last page: %q", method, got)
		}
		if got := call(""); got != c.whole {
			t.Errorf("%s: all of it: %q", method, got)
		}
	}
}
