package kantel

import (
	"testing"
	"time"
)

// Memory is in GB, as --memory takes it, and a time as a flag takes one.
func TestInfoAndUsageWriteMemoryAndTimesAsFlagsTakeThem(t *testing.T) {
	const get = "GET /v1/sandboxes/sbx_test1"
	info := func(fields map[string]any) string {
		r := run(t, []string{"info", "sbx_test1"}, opts{routes: routes{get: func(call) any { return sandbox(fields) }}})
		eq(t, "exit", r.Code, 0)
		return r.Stdout
	}
	microvm := info(map[string]any{"type": "microvm", "size": "large", "resources": map[string]any{"vcpus": 4, "memoryMb": 8192, "diskGb": 60},
		"autoStopMinutes": 90, "idleStopMinutes": 120, "stopsAt": time.Now().Add(42 * time.Minute).UnixMilli(), "usage": map[string]any{"runningSeconds": 3600}})
	matches(t, "machine", microvm, `(?m)^type +microvm, large, 4 vCPU, 8 GB memory, 60 GB disk$`)
	matches(t, "auto-stop", microvm, `(?m)^auto-stop +after 1h 30m \(stops in 42m\)$`)
	matches(t, "idle stop", microvm, `(?m)^idle stop +after 2h unused$`)
	matches(t, "running", microvm, `(?m)^running +1h$`)
	isolate := info(map[string]any{"resources": map[string]any{"vcpus": 0, "memoryMb": 256, "diskGb": 0}})
	matches(t, "an isolate's", isolate, `(?m)^type +isolate, 256 MB memory$`)

	const mib = 1024 * 1024
	for want, c := range map[string][2]any{
		`3.1 of 8 GB`:  {3174 * mib, 8192 * mib},
		`12 of 256 MB`: {12 * mib, 256 * mib},
		`0.5 of 8 GB`:  {512 * mib, 8192 * mib},
		`300 MB`:       {300 * mib, nil},
	} {
		usage := map[string]any{"sandboxId": "sbx_test1", "points": []any{}, "peakMemoryBytes": c[0],
			"totals": map[string]any{"runningSeconds": 5400, "cpuSeconds": 12.34, "cost": map[string]any{"currency": "USD", "ratePerHour": 0, "total": 0}}}
		if c[1] != nil {
			usage["memLimitBytes"] = c[1]
		}
		r := run(t, []string{"usage", "sbx_test1"}, opts{routes: routes{get + "/usage": func(call) any { return usage }}})
		matches(t, "peak", r.Stdout, `(?m)^peak memory +`+want+`$`)
		matches(t, "cpu", r.Stdout, `(?m)^cpu +12.3s$`)
	}
}
