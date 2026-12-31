package guest

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func touch(t testing.TB, dir string, names ...string) {
	t.Helper()
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func names(list proto.FileList) []string {
	out := []string{}
	for _, e := range list.Entries {
		out = append(out, e.Name)
	}
	return out
}

// Pages go by name, so files added or removed between two of them neither repeat an entry nor leave one out.
func TestListFilesInPages(t *testing.T) {
	dir := t.TempDir()
	touch(t, dir, "B", "a", "b", "c", "d", "é")
	client := clientFor(t, (&Server{}).Handler())
	page := func(after []byte, limit int) proto.FileList {
		t.Helper()
		list, err := client.ListFiles(context.Background(), dir, proto.FilePage{After: after, Limit: limit})
		if err != nil || !list.Paged {
			t.Fatalf("a page after %q: %+v, %v", after, list, err)
		}
		return list
	}

	first := page(nil, 3)
	if got := names(first); !slices.Equal(got, []string{"B", "a", "b"}) || string(first.Next) != "b" {
		t.Fatalf("the first page: %v, next %q", got, first.Next)
	}
	// The one the next page starts after is gone, one was added before it, and one after.
	if err := os.Remove(filepath.Join(dir, "b")); err != nil {
		t.Fatal(err)
	}
	touch(t, dir, "A", "bb")
	rest := page(first.Next, 4)
	if got := names(rest); !slices.Equal(got, []string{"bb", "c", "d", "é"}) || rest.Next != nil {
		t.Fatalf("the last page, exactly full: %v, next %q", got, rest.Next)
	}
	if past := page([]byte("é"), 4); len(past.Entries) != 0 || past.Next != nil {
		t.Fatalf("past the end: %+v", past)
	}

	whole, err := client.ListFiles(context.Background(), dir, proto.FilePage{})
	if err != nil || whole.Paged || len(whole.Entries) != 7 {
		t.Fatalf("without a limit, all of it: %+v, %v", whole, err)
	}
}

// JSON can't hold a name that isn't UTF-8 as it is, but Next's bytes do: pages go on past such names.
func TestListFilesInPagesPastNamesThatAreNotUTF8(t *testing.T) {
	dir := t.TempDir()
	touch(t, dir, "a\xfe", "a\xff", "b")
	client := clientFor(t, (&Server{}).Handler())
	var next []byte
	for i, want := range []string{"a\xfe", "a\xff", ""} {
		list, err := client.ListFiles(context.Background(), dir, proto.FilePage{After: next, Limit: 1})
		if err != nil || len(list.Entries) != 1 || string(list.Next) != want {
			t.Fatalf("page %d: %+v, %v", i, list, err)
		}
		next = list.Next
	}
}

func BenchmarkListFiles(b *testing.B) {
	for _, size := range []int{100, 1000, 10000} {
		dir := b.TempDir()
		for i := range size {
			touch(b, dir, fmt.Sprintf("file-%05d.txt", i))
		}
		for _, limit := range []int{0, 50, 500} {
			b.Run(fmt.Sprintf("%d/limit=%d", size, limit), func(b *testing.B) {
				client := clientFor(b, (&Server{}).Handler())
				for b.Loop() {
					if _, err := client.ListFiles(b.Context(), dir, proto.FilePage{Limit: limit}); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}
