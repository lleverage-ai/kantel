package microvm

import (
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Since is a timer for step timings.
type timings map[string]float64

func (t timings) step(name string, since *time.Time) {
	now := time.Now()
	t[name] = float64(now.Sub(*since).Microseconds()) / 1000
	*since = now
}

// msSince is the milliseconds since since, as timings has them.
func msSince(since time.Time) float64 { return float64(time.Since(since).Microseconds()) / 1000 }

// booted notes in ph, when set, its machine booted or its snapshot loaded since *since, and starts the agent's wait.
func booted(ph *proto.StartPhases, since *time.Time) {
	if ph != nil {
		ph.BootMs = msSince(*since)
		*since = time.Now()
	}
}

// answered notes in ph, when set, its guest agent answered since *since.
func answered(ph *proto.StartPhases, since *time.Time) {
	if ph != nil {
		ph.AgentMs = msSince(*since)
		*since = time.Now()
	}
}
