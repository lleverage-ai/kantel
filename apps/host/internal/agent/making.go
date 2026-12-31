package agent

import (
	"sync"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// making are the sandboxes a create or fork under way is to make here, from its call until it ends (Host.making). A
// tier has one only once it has registered it, which a live fork does after its source's snapshot, minutes for a large
// one. Named until then, it is never taken for one that was never made (proto.FeatureMaking).
type making struct {
	mu   sync.Mutex
	byID map[string]*underWay
}

type underWay struct {
	info  proto.SandboxInfo
	calls int
}

// begin says a call is to make sandbox id, until the func it answers is called. Said before the call waits for anything
// (its sandbox's lock, its source's), so with no tier: which one a fork is on is its source's to say.
func (m *making) begin(id, admission string) func() {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.byID == nil {
		m.byID = map[string]*underWay{}
	}
	u := m.byID[id]
	if u == nil {
		u = &underWay{info: proto.SandboxInfo{ID: id, Admission: admission, State: proto.StateStarting}}
		m.byID[id] = u
	}
	if u.info.Admission != admission {
		// One waits for the other: which of the two it is made for isn't known yet.
		u.info.Admission = ""
	}
	u.calls++
	return func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if u.calls--; u.calls == 0 {
			delete(m.byID, id)
		}
	}
}

// get is sandbox id as it is being made. Read before the tiers are: one registered since is then found there.
func (m *making) get(id string) (proto.SandboxInfo, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if u := m.byID[id]; u != nil {
		return u.info, true
	}
	return proto.SandboxInfo{}, false
}

// list is every one being made, as get answers it, and read before the tiers as it is.
func (m *making) list() []proto.SandboxInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]proto.SandboxInfo, 0, len(m.byID))
	for _, u := range m.byID {
		out = append(out, u.info)
	}
	return out
}
