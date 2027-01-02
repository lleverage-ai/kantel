package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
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
	b.keepIn(path)
	t.Cleanup(func() { closed(b) })
	return w, b
}

// closed ends b, and returns once nothing of it writes the journal, or makes it again, any more.
func closed(b *signingBatcher) {
	b.close()
	b.journals.Wait()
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

	// Nothing can be written there for a while; what was to be is once it can.
	_, b := journalled(t, "last", path, true)
	onDisk(t, b, path)
	blocked(t, path, true)
	b.add(proto.SigningRecord{})
	if b.writeJournal() {
		t.Fatal("a journal that couldn't be written was taken for written")
	}
	blocked(t, path, false)
	b.add(proto.SigningRecord{})
	if got := onDisk(t, b, path); len(got) != 5 || !slices.Equal(got, keptIDs(b)) {
		t.Fatalf("on disk %v, kept %v", got, keptIDs(b))
	}
}

// blocked puts a directory in the journal's place, which can be neither read nor written, or takes it away.
func blocked(t *testing.T, path string, on bool) {
	t.Helper()
	err := os.RemoveAll(path)
	if on {
		err = errors.Join(err, os.MkdirAll(filepath.Join(path, "in the way"), 0o700))
	}
	if err != nil {
		t.Fatal(err)
	}
}

// Another file at the journal's path, as a write anew leaves that fails once it has put its own there, is the one written
// from then on, with nothing kept as with something.
func TestTheSigningJournalIsTheFileAtItsPath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	w, b := journalled(t, "run", path, true)
	b.add(proto.SigningRecord{})
	before := onDisk(t, b, path)
	raw, _ := os.ReadFile(path)
	if err := errors.Join(os.WriteFile(path+".new", raw, 0o600), os.Rename(path+".new", path)); err != nil || len(before) != 1 {
		t.Fatal(before, err)
	}
	b.flush()
	b.acked(w.sent[0].SigningBatch)
	if got := onDisk(t, b, path); got != nil {
		t.Fatalf("%v on disk with all of it stored", got)
	}
	b.add(proto.SigningRecord{})
	if got := onDisk(t, b, path); !slices.Equal(got, []string{"run-2"}) {
		t.Fatalf("%v on disk", got)
	}
}

// A journal that can't be read as the host starts is taken on once it can be, before what was made meanwhile.
func TestTheSigningJournalIsReadOnceItCanBe(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	_, earlier := journalled(t, "earlier", path, true)
	earlier.add(proto.SigningRecord{})
	onDisk(t, earlier, path)
	earlier.close()
	raw, _ := os.ReadFile(path)
	// A link to itself can't be read, and a file is put over it in one step, so no try finds nothing there.
	if err := errors.Join(os.Remove(path), os.Symlink(path, path)); err != nil {
		t.Fatal(err)
	}
	b := newSigningWire(true).batcher()
	b.interval = 5 * time.Millisecond
	t.Cleanup(func() { closed(b) })
	b.keepIn(path)
	b.add(proto.SigningRecord{})
	if err := errors.Join(os.WriteFile(path+".new", raw, 0o600), os.Rename(path+".new", path)); err != nil {
		t.Fatal(err)
	}
	want := []string{"earlier-1", "run-1"}
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		b.mu.Lock()
		got := keptIDs(b)
		b.mu.Unlock()
		if slices.Equal(got, want) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("kept %v", got)
		}
	}
	if got := onDisk(t, b, path); !slices.Equal(got, want) {
		t.Fatalf("on disk %v", got)
	}
}

// left is what a run that began now would be left at path, as it is.
func left(t *testing.T, path string) []string {
	t.Helper()
	_, kept, err := openSigningJournal(path, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, r := range kept {
		out = append(out, fmt.Sprintf("%s %t", r.ID, r.Allowed))
	}
	return out
}

// A signature is answered once its decision is on the disk, however many are asked for at once, and its decision is sent
// only then.
func TestASignatureWaitsForItsDecisionToBeOnTheDisk(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	w, b := journalled(t, "run", path, true)
	var signers sync.WaitGroup
	for i := range 40 {
		signers.Go(func() {
			object := fmt.Sprintf("object-%d", i)
			if err := b.record(proto.SigningRecord{Allowed: true, Object: object}); err != nil {
				t.Error(err)
			}
			if raw, err := os.ReadFile(path); err != nil || !bytes.Contains(raw, []byte(object+`"`)) {
				t.Errorf("%s was answered before it was on the disk: %v", object, err)
			}
		})
	}
	signers.Wait()
	b.flush()
	b.acked(w.sent[0].SigningBatch)

	// The disk is at another write.
	w.sent = nil
	b.journal.writing.Lock()
	answered := make(chan error, 1)
	go func() { answered <- b.record(proto.SigningRecord{Allowed: true}) }()
	for kept := 0; kept == 0; time.Sleep(time.Millisecond) {
		b.mu.Lock()
		kept = len(b.buf)
		b.mu.Unlock()
	}
	b.flush()
	select {
	case err := <-answered:
		t.Errorf("answered before it was written: %v", err)
	default:
	}
	if len(w.sent) != 0 {
		t.Errorf("sent %+v before it was written", w.sent)
	}
	b.journal.writing.Unlock()
	if err := <-answered; err != nil {
		t.Fatal(err)
	}
	if b.flush(); len(w.sent) != 1 || !slices.Equal(ids(w.sent[0]), []string{"run-41"}) {
		t.Errorf("sent %+v once it was", w.sent)
	}
}

// Where its decision can't be kept, a signature is refused, and kept and sent as that refusal: with a disk that can't be
// written or read, or as many signatures waiting for Kantel as there is room for. Signing goes on once it can be.
func TestASignatureWhoseDecisionCantBeKeptIsRefused(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	w, b := journalled(t, "run", path, true)
	signed := proto.SigningRecord{Allowed: true}
	if err := b.record(signed); err != nil {
		t.Fatal(err)
	}
	blocked(t, path, true)
	if err := b.record(signed); !errors.Is(err, errSigningUnwritten) {
		t.Fatalf("with a disk that can't be written: %v", err)
	}
	b.flush()
	if got := w.sent[0].Signing; len(got) != 2 || !got[0].Allowed || got[1].Allowed || got[1].Reason != errSigningUnwritten.Error() {
		t.Fatalf("sent %+v", got)
	}
	blocked(t, path, false)
	if err := b.record(signed); err != nil {
		t.Fatalf("with the disk back: %v", err)
	}
	if got, want := left(t, path), []string{"run-1 true", "run-2 false", "run-3 true"}; !slices.Equal(got, want) {
		t.Fatalf("on disk %v, want %v", got, want)
	}

	for i := range signingBuffer - 2 {
		b.add(proto.SigningRecord{SandboxID: fmt.Sprintf("sbx_%d", i%8), Allowed: true})
	}
	if err := b.record(signed); !errors.Is(err, errSigningFull) {
		t.Fatalf("with no room: %v", err)
	}
	if n, _ := b.allowed(""); n != signingBuffer {
		t.Fatalf("%d signatures kept of %d", n, signingBuffer)
	}
	b.acked(w.sent[0].SigningBatch)
	if err := b.record(signed); err != nil {
		t.Fatalf("with room again: %v", err)
	}

	unread := filepath.Join(t.TempDir(), "decisions")
	blocked(t, unread, true)
	_, b = journalled(t, "next", unread, true)
	if err := b.record(signed); !errors.Is(err, errSigningUnwritten) || b.buf[0].Allowed {
		t.Fatalf("with a journal that can't be read: %v", err)
	}
}

// A sandbox that signs over and over while Kantel is away is refused past its share, and after the host starts again too:
// the host's others sign on. It signs again once Kantel has stored some of its own.
func TestOneSandboxDoesntUseUpTheRoomForSignatures(t *testing.T) {
	path := filepath.Join(t.TempDir(), "decisions")
	_, b := journalled(t, "first", path, true)
	sign := func(sandboxID string) error {
		return b.record(proto.SigningRecord{SandboxID: sandboxID, Allowed: true})
	}
	for range signingShare - 1 {
		b.add(proto.SigningRecord{SandboxID: "sbx_busy", Allowed: true})
	}
	if err := sign("sbx_busy"); err != nil {
		t.Fatalf("within its share: %v", err)
	}
	if err := sign("sbx_busy"); !errors.Is(err, errSigningFull) {
		t.Fatalf("past its share: %v", err)
	}
	if err := sign("sbx_other"); err != nil {
		t.Fatalf("another, with room: %v", err)
	}
	b.close()

	w, b := journalled(t, "second", path, true)
	// Refused over and over, it takes nothing from the others either.
	for range signingBuffer {
		if err := sign("sbx_busy"); !errors.Is(err, errSigningFull) {
			t.Fatalf("past its share, the host started again: %v", err)
		}
	}
	if err := sign("sbx_other"); err != nil {
		t.Fatalf("another, the host started again: %v", err)
	}
	b.flush()
	b.acked(w.sent[0].SigningBatch)
	if err := sign("sbx_busy"); err != nil {
		t.Fatalf("with some of its own stored: %v", err)
	}
}

// What a sandbox wrote is cut at a character's end.
func TestASigningRecordsTextIsCutBetweenCharacters(t *testing.T) {
	for text, want := range map[string]int{
		strings.Repeat("x", signingText):                        signingText,
		strings.Repeat("x", signingText+1):                      signingText,
		strings.Repeat("x", signingText-1) + "é":                signingText - 1,
		strings.Repeat("x", signingText-2) + "é!":               signingText,
		strings.Repeat("x", signingText-3) + "🙂":                signingText - 3,
		strings.Repeat("x", signingText-3) + "\x80\x80\x80\x80": signingText,
	} {
		if got := clipped(text); len(got) != want || !strings.HasPrefix(text, got) {
			t.Errorf("…%q cut to %d bytes, want %d", text[signingText-4:], len(got), want)
		}
	}
}

// What a signature waits for its decision to be kept, asked for one at a time and 16 at once. Run with TMPDIR on the disk
// to measure.
func BenchmarkSigningDecisionKept(b *testing.B) {
	for _, signers := range []int{1, 16} {
		b.Run(fmt.Sprintf("%d_at_once", signers), func(b *testing.B) {
			w, batcher := journalled(b, "run", filepath.Join(b.TempDir(), "decisions"), true)
			record := proto.SigningRecord{At: 1_800_000_000_000, SandboxID: "sbx_0123456789abcdef", Allowed: true, Format: "ssh", KeyID: "0123456789abcdef", Fingerprint: fmt.Sprintf("SHA256:%043d", 1), ObjectType: "commit", Committer: "someone@example.com", Object: strings.Repeat("a", 40)}
			var sending sync.Mutex
			var left atomic.Int64
			left.Store(int64(b.N))
			var all sync.WaitGroup
			for range signers {
				all.Go(func() {
					for n := left.Add(-1); n >= 0; n = left.Add(-1) {
						if err := batcher.record(record); err != nil {
							b.Error(err)
						}
						if n%signingBatch == 0 {
							sending.Lock()
							w.sent = nil
							batcher.flush()
							for _, e := range w.sent {
								batcher.acked(e.SigningBatch)
							}
							sending.Unlock()
						}
					}
				})
			}
			all.Wait()
		})
	}
}
