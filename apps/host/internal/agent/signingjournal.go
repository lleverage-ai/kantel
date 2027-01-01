package agent

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// signingJournalLines is the most lines the journal grows to before it is written anew with only what is kept.
const signingJournalLines = 2 * signingBuffer

// signingLine is a line of the journal: a decision kept, the IDs of those let go of since, or both.
type signingLine struct {
	Kept *proto.SigningRecord `json:"kept,omitempty"`
	Gone []string             `json:"gone,omitempty"`
}

// signingJournal is the decisions a signingBatcher keeps, on the host's disk, for the next run of kantel-host to send
// those this one didn't see stored. Each change is a line at its end, written and synced straight after by a goroutine of
// its own (keepJournal), so no signature waits for the disk: a run that ends before then loses what it was writing. It
// holds what Kantel is sent of a decision, so nothing of a key.
type signingJournal struct {
	path string
	log  *slog.Logger
	// changed has keepJournal look again.
	changed chan struct{}

	// The batcher's mu guards these: the lines still to be written, how many there are with those in the file, and
	// whether the file isn't what those add up to (a write failed, or a run ended in one), so it is written anew.
	unwritten []byte
	lines     int
	torn      bool

	// writing is held over the file, by whoever writes it.
	writing sync.Mutex
	f       *os.File
	// failed says the last write did, which is said once.
	failed bool
}

// openSigningJournal opens the journal at path, and answers the decisions kept there, oldest first.
func openSigningJournal(path string, log *slog.Logger) (*signingJournal, []proto.SigningRecord, error) {
	raw, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, nil, err
	}
	j := &signingJournal{path: path, log: log, changed: make(chan struct{}, 1)}
	if j.f, err = os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600); err != nil {
		return nil, nil, err
	}
	var kept []proto.SigningRecord
	gone := map[string]bool{}
	for line := range bytes.Lines(raw) {
		var l signingLine
		if !bytes.HasSuffix(line, []byte("\n")) || json.Unmarshal(line, &l) != nil {
			j.torn = true
			continue
		}
		j.lines++
		if l.Kept != nil && l.Kept.ID != "" {
			kept = append(kept, *l.Kept)
		}
		for _, id := range l.Gone {
			gone[id] = true
		}
	}
	left := kept[:0]
	for _, r := range kept {
		if !gone[r.ID] {
			left = append(left, r)
		}
	}
	return j, left, nil
}

// say adds a line, to be written.
func (j *signingJournal) say(l signingLine) {
	if j == nil {
		return
	}
	// One that is to be written anew has it from what is kept.
	if !j.torn {
		raw, _ := json.Marshal(l)
		j.unwritten = append(append(j.unwritten, raw...), '\n')
		j.lines++
		j.torn = j.lines > signingJournalLines
	}
	j.look()
}

func (j *signingJournal) look() {
	select {
	case j.changed <- struct{}{}:
	default:
	}
}

// keepIn has what is kept be in the file at path too, from now on, and takes on what an earlier run left there. Only the
// run that serves the host's sandboxes does, and once: a second one would write over it.
func (b *signingBatcher) keepIn(path string) error {
	journal, left, err := openSigningJournal(path, b.log)
	if err != nil {
		return err
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.journal = journal
	made := b.buf
	b.buf = make([]keptSigning, 0, len(left)+len(made))
	for _, r := range left {
		b.buf = append(b.buf, keptSigning{SigningRecord: r})
	}
	b.buf = append(b.buf, made...)
	if gone := b.trim(); len(made)+len(gone) > 0 {
		journal.torn = true
	}
	journal.look()
	go b.keepJournal()
	return nil
}

// keepJournal writes the journal as it changes, and where it couldn't be written, again a while after.
func (b *signingBatcher) keepJournal() {
	for {
		changed, again := b.journal.changed, (<-chan time.Time)(nil)
		if !b.writeJournal() {
			changed, again = nil, time.After(b.interval)
		}
		select {
		case <-b.stop:
			return
		case <-changed:
		case <-again:
		}
	}
}

// writeJournal has the file say what is kept: whether it does.
func (b *signingBatcher) writeJournal() bool {
	b.mu.Lock()
	j := b.journal
	b.mu.Unlock()
	if j == nil {
		return true
	}
	j.writing.Lock()
	defer j.writing.Unlock()
	b.mu.Lock()
	if !j.torn && len(j.unwritten) == 0 {
		b.mu.Unlock()
		return true
	}
	raw, anew := j.unwritten, j.torn || len(b.buf) == 0
	if anew {
		raw, j.lines = nil, len(b.buf)
		for _, k := range b.buf {
			line, _ := json.Marshal(signingLine{Kept: &k.SigningRecord})
			raw = append(append(raw, line...), '\n')
		}
	}
	j.unwritten, j.torn = nil, false
	b.mu.Unlock()
	if err := j.write(raw, anew); err != nil {
		if !j.failed {
			j.log.Warn("couldn't keep Git signing decisions on disk: those the control plane hasn't stored are lost if kantel-host stops", "path", j.path, "error", err)
		}
		j.failed = true
		b.mu.Lock()
		j.unwritten, j.torn = nil, true
		b.mu.Unlock()
		return false
	}
	j.failed = false
	return true
}

// write adds raw to the file, or has the file be raw.
func (j *signingJournal) write(raw []byte, anew bool) error {
	switch {
	case anew && len(raw) == 0:
		// Not synced: what comes back of it is only sent again.
		return j.f.Truncate(0)
	case anew:
		if err := fsutil.WriteFileDurably(j.path, raw, 0o600); err != nil {
			return err
		}
		f, err := os.OpenFile(j.path, os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return err
		}
		_ = j.f.Close()
		j.f = f
		return nil
	}
	if _, err := j.f.Write(raw); err != nil {
		return err
	}
	return j.f.Sync()
}
