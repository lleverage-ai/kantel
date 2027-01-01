package egress

import (
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// wayWait is how long a kept connection to a host is held with nothing on it, and a way for its sandbox's next
	// connection or proxy-form request. It is less than the 5 seconds after which the quickest of common servers
	// (Node, Apache) close an idle connection: a request that can't be sent twice, met by that close, would fail where
	// one on a new connection wouldn't.
	wayWait = 4 * time.Second
	// waysOfOne and waysOfAll bound how many are kept of one sandbox, and of all. Each holds one idle connection at most.
	waysOfOne = 16
	waysOfAll = 256
)

// wayTarget names a destination with its scheme, so an http:// way and an https:// way to the same host and port are
// kept apart.
func wayTarget(scheme, host string, port int) string {
	return strings.ToLower(scheme) + "://" + net.JoinHostPort(strings.ToLower(host), strconv.Itoa(port))
}

// way is the transport one intercepted connection or proxy-form request goes by, with the upstream connection that
// leaves open. One request or intercepted connection has it at a time, and once that has ended the same sandbox's next
// one may: to the same target, with every one of its rules and protected values as they were (so the same upstream,
// credentials, trusted CA and secrets snapshot) and, where an upstream is told it, the same attribution. Nothing is
// shared between sandboxes.
type way struct {
	rules               Rules
	values              uint64
	attribution, target string
	tr                  *http.Transport
	expiry              *time.Timer
}

func (w *way) sameRules(rules Rules, values uint64) bool {
	if !w.rules.hasID() || !rules.hasID() {
		return false
	}
	if rules.Protected && values == 0 {
		return false
	}
	return w.values == values && w.rules.id == rules.id && w.rules.credsID == rules.credsID
}

func (w *way) servesSameRules(rules Rules, attribution, target string) bool {
	return w.target == target && (rules.Upstream == "" || w.attribution == attribution)
}

func (w *way) serves(rules Rules, values uint64, attribution, target string) bool {
	return w.servesSameRules(rules, attribution, target) && w.sameRules(rules, values)
}

func (w *way) close() { w.tr.CloseIdleConnections() }

// ways are those kept between connections and proxy-form requests, by sandbox.
type ways struct {
	mu sync.Mutex
	of map[string][]*way
	n  int
}

// wayFor is a way kept that serves, or a new one.
func (p *Proxy) wayFor(rules Rules, values uint64, attribution, target string) *way {
	if w := p.ways.take(rules, values, attribution, target); w != nil {
		return w
	}
	return &way{rules: rules, values: values, attribution: attribution, target: target, tr: p.wayTransport(rules, attribution)}
}

// take is the way kept last that serves, if any, no longer kept. Those of the sandbox's made by other rules or values
// are closed.
func (k *ways) take(rules Rules, values uint64, attribution, target string) *way {
	var found *way
	var old []*way
	k.mu.Lock()
	id := rules.SandboxID
	list := k.of[id]
	for i := len(list) - 1; i >= 0; i-- {
		w := list[i]
		if !w.sameRules(rules, values) {
			list = k.removeAt(id, list, i)
			old = append(old, w)
		} else if found == nil && w.servesSameRules(rules, attribution, target) {
			list = k.removeAt(id, list, i)
			found = w
		}
	}
	k.mu.Unlock()
	for _, w := range old {
		w.close()
	}
	return found
}

// keep has w wait for another request or connection, for wait at most, or closes it where enough do.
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

// removeAt drops list[i] from k.of[id]. The caller holds mu.
func (k *ways) removeAt(id string, list []*way, i int) []*way {
	list[i].expiry.Stop()
	k.n--
	list = slices.Delete(list, i, i+1)
	if len(list) == 0 {
		delete(k.of, id)
		return nil
	}
	k.of[id] = list
	return list
}

// remove is whether w was kept. The caller holds mu.
func (k *ways) remove(w *way) bool {
	id := w.rules.SandboxID
	list := k.of[id]
	i := slices.Index(list, w)
	if i < 0 {
		return false
	}
	k.removeAt(id, list, i)
	return true
}

// closeAll stops and closes every kept way (when the proxy closes).
func (k *ways) closeAll() {
	k.mu.Lock()
	var all []*way
	for _, list := range k.of {
		for _, w := range list {
			w.expiry.Stop()
			all = append(all, w)
		}
	}
	k.of, k.n = nil, 0
	k.mu.Unlock()
	for _, w := range all {
		w.close()
	}
}
