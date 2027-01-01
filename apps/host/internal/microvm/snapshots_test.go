package microvm

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A snapshot whose record is there and can't be read is never said to have gone, nor deleted, nor is a fetch into it
// dropped: Kantel takes not_found as proof that its bytes are gone.
func TestASnapshotWhoseRecordCantBeReadIsNotSaidToHaveGone(t *testing.T) {
	f := newKeepFixture(t)
	f.auto("snap_a", 1, false)
	if has, err := f.m.HasSnapshot("snap_a"); !has || err != nil {
		t.Fatalf("has one that is there: %v %v", has, err)
	}
	for _, id := range []string{"snap_none", "../snap_a"} {
		if has, err := f.m.HasSnapshot(id); has || err != nil {
			t.Fatalf("has %s: %v %v", id, has, err)
		}
	}
	record := filepath.Join(f.m.snapshotDir("snap_a"), "meta.json")
	fetch := f.m.snapshotFetchDir("snap_a")
	if err := os.MkdirAll(fetch, 0o700); err != nil {
		t.Fatal(err)
	}
	for how, spoil := range map[string]func() error{
		"cut short":  func() error { return os.WriteFile(record, []byte("{"), 0o600) },
		"unreadable": func() error { _ = os.Remove(record); return os.Mkdir(record, 0o700) },
	} {
		_ = os.Remove(record)
		if err := spoil(); err != nil {
			t.Fatal(err)
		}
		if has, err := f.m.HasSnapshot("snap_a"); has || err == nil {
			t.Errorf("%s: has %v %v", how, has, err)
		}
		if err := f.m.DeleteSnapshot("snap_a"); err == nil || proto.IsNotFound(err) {
			t.Errorf("%s: deleted: %v", how, err)
		}
		if !fileExists(f.m.snapshotDir("snap_a")) || !fileExists(fetch) {
			t.Errorf("%s: a refused delete took something away", how)
		}
	}
}
