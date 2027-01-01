package protect

import (
	"context"
	"errors"
	"net/http"
	"runtime"
	"sync"
	"testing"
	"time"
	"weak"
)

const versionPlaceholder = "kph_0123456789abcdefghijABCDEFGHIJ0123456789"

// versionedFetch answers the table the control plane has now: version and value set by the test.
type versionedFetch struct {
	mu      sync.Mutex
	version int64
	value   string
	host    string
	calls   int
}

func (f *versionedFetch) fetch(context.Context, string) (Table, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	return Table{Version: f.version, Entries: []Entry{{Placeholder: versionPlaceholder, Name: "TOKEN", Value: f.value, Bindings: []Binding{{Host: f.host}}}}}, nil
}

func (f *versionedFetch) set(version int64, value, host string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.version, f.value, f.host = version, value, host
}

// An advertised newer version makes a cached older table unusable, and a fetch still answering an older one is
// refused rather than used.
func TestRequireDropsOlderTables(t *testing.T) {
	f := &versionedFetch{version: 3, value: "v3", host: "a.example.com"}
	s := NewStore(f.fetch)
	ctx := context.Background()
	a := Destination{Host: "a.example.com", Port: 443, Method: "GET", Path: "/"}
	b := Destination{Host: "b.example.com", Port: 443, Method: "GET", Path: "/"}
	if r, err := s.Resolve(ctx, versionPlaceholder, "sbx", a); err != nil || r.Value != "v3" {
		t.Fatalf("v3: %v %v", r, err)
	}
	// The same version again changes nothing: still cached.
	s.Require("sbx", 3)
	if _, err := s.Resolve(ctx, versionPlaceholder, "sbx", a); err != nil || f.calls != 1 {
		t.Fatalf("same version refetched (%d calls): %v", f.calls, err)
	}

	// Version 4 is advertised (a rotation notice missed), but the control plane still answers 3: refused.
	s.Require("sbx", 4)
	if _, err := s.Resolve(ctx, versionPlaceholder, "sbx", a); !errors.Is(err, ErrUnavailable) || !errors.Is(err, ErrStale) {
		t.Fatalf("a stale table was used: %v", err)
	}

	// Once it answers 4, its values and bindings are used.
	f.set(4, "v4", "b.example.com")
	if r, err := s.Resolve(ctx, versionPlaceholder, "sbx", b); err != nil || r.Value != "v4" {
		t.Fatalf("v4: %v %v", r, err)
	}
	var unbound *UnboundError
	if _, err := s.Resolve(ctx, versionPlaceholder, "sbx", a); !errors.As(err, &unbound) {
		t.Fatalf("v3's binding still applies: %v", err)
	}
	// An older version than required changes nothing.
	calls := f.calls
	s.Require("sbx", 2)
	if _, err := s.Resolve(ctx, versionPlaceholder, "sbx", b); err != nil || f.calls != calls {
		t.Fatalf("an older Require refetched: %v", err)
	}
	// Forget drops what was required with the rest.
	s.Forget("sbx")
	f.set(1, "v1", "a.example.com")
	if r, err := s.Resolve(ctx, versionPlaceholder, "sbx", a); err != nil || r.Value != "v1" {
		t.Fatalf("after Forget: %v %v", r, err)
	}
}

// A request's snapshot answers from its entries alone, whatever the store does meanwhile.
func TestFixedIgnoresInvalidation(t *testing.T) {
	f := &versionedFetch{version: 1, value: "first", host: "a.example.com"}
	s := NewStore(f.fetch)
	ctx := context.Background()
	fixed, err := s.Snapshot(ctx, "sbx")
	if err != nil {
		t.Fatal(err)
	}
	f.set(2, "second", "a.example.com")
	s.Invalidate("sbx")
	a := Destination{Host: "a.example.com", Port: 443, Method: "GET", Path: "/"}
	if r, err := fixed.Resolve(ctx, versionPlaceholder, "sbx", a); err != nil || r.Value != "first" {
		t.Fatalf("fixed: %v %v", r, err)
	}
	if got := fixed.Entries(); len(got) != 1 || got[0].Value != "first" {
		t.Fatalf("entries %+v", got)
	}
	if r, err := s.Resolve(ctx, versionPlaceholder, "sbx", a); err != nil || r.Value != "second" {
		t.Fatalf("store: %v %v", r, err)
	}
	if _, err := fixed.Resolve(ctx, "not-a-placeholder", "sbx", a); !errors.Is(err, ErrUnknown) {
		t.Fatalf("not a placeholder: %v", err)
	}
}

// The requests made while a sandbox's table stays as it is share one scrubber. One made after any change of it is
// scrubbed of the new values, and the old scrubber goes with the old table: nothing else keeps its values in memory.
func TestAScrubberIsItsTables(t *testing.T) {
	for name, change := range map[string]func(*Store){
		"rotated":               func(s *Store) { s.Invalidate("sbx") },
		"a newer one is out":    func(s *Store) { s.Require("sbx", 2) },
		"the sandbox is gone":   func(s *Store) { s.Forget("sbx") },
		"its upstream is other": func(s *Store) { _, _ = s.Upstream(context.Background(), "sbx", "http://other.example.com") },
	} {
		t.Run(name, func(t *testing.T) {
			f := &versionedFetch{version: 1, value: "first-value", host: "a.example.com"}
			s := NewStore(f.fetch)
			snapshot := func() *Fixed {
				t.Helper()
				v, err := s.Snapshot(t.Context(), "sbx")
				if err != nil {
					t.Fatal(err)
				}
				return v
			}
			scrubbed := func(v *Fixed, echo string) string {
				t.Helper()
				resp := &http.Response{Header: http.Header{"X-Echo": {echo}}, Body: http.NoBody}
				if err := v.ScrubResponse(resp); err != nil {
					t.Fatal(err)
				}
				return resp.Header.Get("X-Echo")
			}
			underWay := snapshot()
			if got := scrubbed(underWay, "first-value"); got != versionPlaceholder {
				t.Fatalf("before the change: %q", got)
			}
			old := weak.Make(underWay.ix.scrubber())
			if snapshot().ix.scrubber() != old.Value() {
				t.Fatal("two requests with the same table have a scrubber each")
			}

			f.set(2, "second-value", "a.example.com")
			change(s)
			if got := scrubbed(snapshot(), "second-value"); got != versionPlaceholder {
				t.Fatalf("after the change: %q", got)
			}
			// A request under way may still be answered with the value it sent.
			if got := scrubbed(underWay, "first-value"); got != versionPlaceholder {
				t.Fatalf("under way during the change: %q", got)
			}
			runtime.KeepAlive(underWay)
			underWay = nil
			for deadline := time.Now().Add(5 * time.Second); old.Value() != nil; time.Sleep(time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatal("the old scrubber is still in memory")
				}
				runtime.GC()
			}
		})
	}
}

// Once the host is connected again its values are fetched again, as a change may have been missed. Those held are used only
// where the connection has gone once more: not where the control plane answers that it has none, and not once dropped.
func TestRecheckedValuesAreFetchedAgain(t *testing.T) {
	f := &versionedFetch{version: 3, value: "v3", host: "a.example.com"}
	var fails error
	s := NewStore(func(ctx context.Context, sandboxID string) (Table, error) {
		if fails != nil {
			return Table{}, fails
		}
		return f.fetch(ctx, sandboxID)
	})
	resolve := func() (string, error) {
		r, err := s.Resolve(context.Background(), versionPlaceholder, "sbx", Destination{Host: "a.example.com", Port: 443, Method: "GET", Path: "/"})
		return r.Value, err
	}
	want := func(when, value string) {
		t.Helper()
		if got, err := resolve(); err != nil || got != value {
			t.Fatalf("%s: %q %v, not %q", when, got, err, value)
		}
	}
	want("first", "v3")
	f.set(4, "v4", "a.example.com")
	fails = ErrUnreached
	want("with no connection", "v3")
	s.Recheck(time.Now().Add(time.Hour))
	want("the connection gone again", "v3")
	fails = errors.New("no such sandbox")
	if got, err := resolve(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("refused by the control plane: %q %v", got, err)
	}
	fails = ErrUnreached
	if got, err := resolve(); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("no connection, but refused before it went: %q %v", got, err)
	}
	fails = nil
	want("connected", "v4")
	want("and held since", "v4")
	if f.calls != 2 {
		t.Fatalf("%d fetches answered, not 2", f.calls)
	}

	fails = ErrUnreached
	s.DropAll()
	if got, err := resolve(); !errors.Is(err, ErrUnavailable) || !errors.Is(err, ErrUnreached) {
		t.Fatalf("once dropped: %q %v", got, err)
	}
}
