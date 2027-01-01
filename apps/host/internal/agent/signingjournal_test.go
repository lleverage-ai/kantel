package agent

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// journalled is a run of a host named run, whose batcher keeps its decisions at path.
func journalled(t testing.TB, run, path string, acks bool) (*signingWire, *signingBatcher) {
	t.Helper()
	w := newSigningWire(acks)
	b := w.batcher()
	b.named = run
	if err := b.keepIn(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.close)
	return w, b
}

func keptIDs(b *signingBatcher) (out []string) {
	for _, k := range b.buf {
		out = append(out, k.ID)
	}
	return out
}

// onDisk is what a run that began now would be left, b's disk having caught up with it.
func onDisk(t *testing.T, b *signingBatcher, path string) (out []string) {
	t.Helper()
	if !b.writeJournal() {
		t.Fatal("the journal couldn't be written")
	}
	_, left, err := openSigningJournal(path, newSigningWire(true).batcher().log)
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range left {
		out = append(out, r.ID)
	}
	return out
}

// A host that stops, however it does, sends what Kantel hadn't said it stored when it runs again: under the same IDs,
// saying the same, and nothing else.
func TestSigningDecisionsOutliveTheHost(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	w, b := journalled(t, "first", path, true)
	b.add(proto.SigningRecord{At: 1, SandboxID: "sbx_1", Allowed: true, Format: "ssh", KeyID: "k", Fingerprint: "SHA256:f", Committer: "a@b.c", Object: "4b82"})
	b.flush()
	b.add(proto.SigningRecord{At: 2, SandboxID: "sbx_1", Reason: "no"})
	b.flush()
	b.acked(w.sent[1].SigningBatch)
	b.add(proto.SigningRecord{At: 3, SandboxID: "sbx_2", Allowed: true, Committer: strings.Repeat("x", 3*signingText)})
	b.writeJournal()
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("%v, %v", info, err)
	}

	w, b = journalled(t, "second", path, true)
	b.add(proto.SigningRecord{At: 4, Allowed: true})
	b.flush()
	if len(w.sent) != 1 || !slices.Equal(ids(w.sent[0]), []string{"first-1", "first-3", "second-1"}) {
		t.Fatalf("sent %+v", w.sent)
	}
	want := proto.SigningRecord{ID: "first-1", At: 1, SandboxID: "sbx_1", Allowed: true, Format: "ssh", KeyID: "k", Fingerprint: "SHA256:f", Committer: "a@b.c", Object: "4b82"}
	if got := w.sent[0].Signing[0]; got != want {
		t.Fatalf("sent %+v, want %+v", got, want)
	}
	if got := len(w.sent[0].Signing[1].Committer); got != signingText {
		t.Fatalf("kept %d bytes of what a sandbox wrote", got)
	}
	b.acked(w.sent[0].SigningBatch)
	b.writeJournal()
	if info, err := os.Stat(path); err != nil || info.Size() != 0 {
		t.Fatalf("%v, %v once all of it is stored", info, err)
	}
	// Nor is anything left by a Kantel that never acknowledges: what is sent is done with.
	_, b = journalled(t, "third", path, false)
	b.add(proto.SigningRecord{Allowed: true})
	b.flush()
	if got := onDisk(t, b, path); got != nil {
		t.Fatalf("left %v", got)
	}
}

// What is on disk is what is kept in memory, as much of it at most, whatever was dropped or stored in between.
func TestTheSigningJournalIsBounded(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	w, b := journalled(t, "run", path, true)
	for range signingBuffer {
		b.add(proto.SigningRecord{})
	}
	b.writeJournal()
	full, _ := os.Stat(path)
	for range 500 {
		b.add(proto.SigningRecord{})
	}
	b.writeJournal()
	if now, _ := os.Stat(path); now.Size() != full.Size() {
		t.Fatalf("refusals with no room grew it from %d to %d bytes", full.Size(), now.Size())
	}
	for range signingBuffer {
		b.add(proto.SigningRecord{Allowed: true})
	}
	if got := onDisk(t, b, path); len(got) != signingBuffer || !slices.Equal(got, keptIDs(b)) {
		t.Fatalf("%d on disk, %d kept", len(got), len(b.buf))
	}
	// Acknowledged but for one batch, round after round: written anew rather than grown.
	for range 5 {
		w.sent = nil
		w.link = &caller{}
		b.flush()
		for _, e := range w.sent[1:] {
			b.acked(e.SigningBatch)
		}
		for range signingBuffer - signingBatch {
			b.add(proto.SigningRecord{Allowed: true})
		}
		b.writeJournal()
		raw, _ := os.ReadFile(path)
		if lines := bytes.Count(raw, []byte("\n")); lines > signingJournalLines {
			t.Fatalf("%d lines", lines)
		}
	}
	if got := onDisk(t, b, path); !slices.Equal(got, keptIDs(b)) {
		t.Fatalf("%d on disk, %d kept", len(got), len(b.buf))
	}
}

// A line a run ended in the middle of costs that line alone, and a write that failed is made good once one can be.
func TestTheSigningJournalMendsItself(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	line := func(id string) string {
		raw, _ := json.Marshal(signingLine{Kept: &proto.SigningRecord{ID: id}})
		return string(raw)
	}
	for name, raw := range map[string]string{
		"cut short":   line("a") + "\n" + line("b") + "\n" + line("c")[:20],
		"no line end": line("a") + "\n" + line("b") + "\n" + line("c"),
		"not a line":  line("a") + "\n\x00\x00\x00\n" + line("b") + "\n",
	} {
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		_, b := journalled(t, "next", path, true)
		b.add(proto.SigningRecord{})
		if want := []string{"a", "b", "next-1"}; !slices.Equal(keptIDs(b), want) || !slices.Equal(onDisk(t, b, path), want) {
			t.Fatalf("%s: kept %v, on disk %v", name, keptIDs(b), onDisk(t, b, path))
		}
	}

	_, b := journalled(t, "last", path, true)
	b.writeJournal()
	b.journal.writing.Lock()
	_ = b.journal.f.Close()
	b.journal.writing.Unlock()
	b.add(proto.SigningRecord{})
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		b.journal.writing.Lock()
		failed := b.journal.failed
		b.journal.writing.Unlock()
		if failed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("a journal that can't be written wasn't noticed")
		}
	}
	b.add(proto.SigningRecord{})
	if got := onDisk(t, b, path); len(got) != 5 || !slices.Equal(got, keptIDs(b)) {
		t.Fatalf("on disk %v, kept %v", got, keptIDs(b))
	}
}

// What a signature waits for its decision to be kept. Run with TMPDIR on the disk to measure.
func BenchmarkSigningDecisionKept(b *testing.B) {
	for _, on := range []string{"memory", "disk"} {
		b.Run(on, func(b *testing.B) {
			w := newSigningWire(true)
			batcher := w.batcher()
			if on == "disk" {
				w, batcher = journalled(b, "run", filepath.Join(b.TempDir(), "decisions"), true)
			}
			record := proto.SigningRecord{At: 1_800_000_000_000, SandboxID: "sbx_0123456789abcdef", Allowed: true, Format: "ssh", KeyID: "0123456789abcdef", Fingerprint: fmt.Sprintf("SHA256:%043d", 1), ObjectType: "commit", Committer: "someone@example.com", Object: strings.Repeat("a", 40)}
			for i := 0; b.Loop(); i++ {
				batcher.add(record)
				if i%signingBatch == signingBatch-1 {
					batcher.flush()
					batcher.acked(w.sent[len(w.sent)-1].SigningBatch)
				}
			}
		})
	}
}
