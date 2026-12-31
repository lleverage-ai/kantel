package agent

import (
	"fmt"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// endedAdmissionsKept is how long an ended placement is remembered: past any create's or fork's time limit, so one still
// on its way here when its placement ended has come, or never will.
const endedAdmissionsKept = 2 * time.Hour

// endedAdmissions are the placements whose sandbox Kantel has had deleted here. A create a gateway sent late, after its
// placement had been given up on, would otherwise make a machine under an ID that another placement has by then.
type endedAdmissions struct {
	mu sync.Mutex
	at map[string]time.Time
}

func (e *endedAdmissions) add(admission string) {
	if admission == "" {
		return
	}
	now := time.Now()
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.at == nil {
		e.at = map[string]time.Time{}
	}
	for old, at := range e.at {
		if now.Sub(at) > endedAdmissionsKept {
			delete(e.at, old)
		}
	}
	e.at[admission] = now
}

// refuse is why nothing more is made of sandbox id for admission, if it ended. The caller holds the sandbox's lifecycle
// lock, as the delete that ended it did.
func (e *endedAdmissions) refuse(id, admission string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if _, ended := e.at[admission]; !ended {
		return nil
	}
	return &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s was given up on before it was made here", id)}
}

// admissionOf is the placement a sandbox was made for (proto.SandboxInfo.Admission).
func admissionOf(t Tier, id string) string {
	info, err := t.Get(id)
	if err != nil {
		return ""
	}
	return info.Admission
}
