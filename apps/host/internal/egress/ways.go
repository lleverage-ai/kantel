package egress

import (
	"net/http"
	"reflect"
	"slices"
	"sync"
	"time"
)

const (
	// wayWait is how long a connection to an intercepted host is kept with nothing on it, and a way for its sandbox's next
	// connection. It is less than the 5 seconds after which the quickest of common servers (Node, Apache) close an idle
	// connection: a request that can't be sent twice, met by that close, would fail where one on a new connection wouldn't.
	wayWait = 4 * time.Second
	// waysOfOne and waysOfAll bound how many are kept of one sandbox, and of all. Each holds one idle connection at most.
	waysOfOne = 16
	waysOfAll = 256
)

// way is the transport an intercepted connection's requests go by, with the connection that leaves open. One
// intercepted connection has it at a time, and once that has ended the same sandbox's next one may: to the same target,
// with every one of its rules as they were (so the same upstream, credentials and trusted CA) and, where an upstream is
// told it, the same attribution. Nothing is shared between sandboxes.
type way struct {
	rules               Rules
	attribution, target string
	tr                  *http.Transport
	expiry              *time.Timer
}

func (w *way) serves(rules Rules, attribution, target string) bool {
	return w.target == target && (rules.Upstream == "" || w.attribution == attribution) && reflect.DeepEqual(w.rules, rules)
}

func (w *way) close() { w.tr.CloseIdleConnections() }

// ways are those kept between connections, by sandbox.
type ways struct {
	mu sync.Mutex
	of map[string][]*way
	n  int
}

// wayFor is a way kept that serves, or a new one.
func (p *Proxy) wayFor(rules Rules, attribution, target string) *way {
	if w := p.ways.take(rules, attribution, target); w != nil {
		return w
	}
	return &way{rules: rules, attribution: attribution, target: target, tr: p.interceptTransport(rules, attribution)}
}

// take is the way kept last that serves, if any, no longer kept. Those of the sandbox's made by other rules are closed.
func (k *ways) take(rules Rules, attribution, target string) *way {
	var found *way
	var old []*way
	k.mu.Lock()
	for _, w := range slices.Backward(slices.Clone(k.of[rules.SandboxID])) {
		if found == nil && w.serves(rules, attribution, target) {
			k.remove(w)
			found = w
		} else if !reflect.DeepEqual(w.rules, rules) {
			k.remove(w)
			old = append(old, w)
		}
	}
	k.mu.Unlock()
	for _, w := range old {
		w.close()
	}
	return found
}

// keep has w wait for another connection, for wait at most, or closes it where enough do.
func (k *ways) keep(w *way, wait time.Duration) {
	if !k.add(w, wait) {
		w.close()
	}
}

func (k *ways) add(w *way, wait time.Duration) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	id := w.rules.SandboxID
	if k.n >= waysOfAll || len(k.of[id]) >= waysOfOne {
		return false
	}
	if k.of == nil {
		k.of = map[string][]*way{}
	}
	k.of[id] = append(k.of[id], w)
	k.n++
	w.expiry = time.AfterFunc(wait, func() {
		k.mu.Lock()
		kept := k.remove(w)
		k.mu.Unlock()
		// One taken meanwhile is its new connection's.
		if kept {
			w.close()
		}
	})
	return true
}

// remove is whether w was kept. The caller holds mu.
func (k *ways) remove(w *way) bool {
	id := w.rules.SandboxID
	i := slices.Index(k.of[id], w)
	if i < 0 {
		return false
	}
	w.expiry.Stop()
	k.n--
	if k.of[id] = slices.Delete(k.of[id], i, i+1); len(k.of[id]) == 0 {
		delete(k.of, id)
	}
	return true
}
