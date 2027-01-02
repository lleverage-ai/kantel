package kantel

import (
	"context"
	"fmt"
	"math"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// How sandboxes read, for a person.

// KindOf is a sandbox's type and machine, as the console has it: `microvm, 4 vCPU, 8 GB`, or `isolate`. One whose machine
// isn't known has the size it was asked for by name, where it was.
func KindOf(s api.Sandbox) string {
	switch {
	case s.Type != api.SandboxTypeMicrovm:
		return string(s.Type)
	case s.Resources != nil && s.Resources.VCPUs > 0:
		return fmt.Sprintf("%s, %d vCPU, %s", s.Type, s.Resources.VCPUs, memoryText(s.Resources.MemoryMb))
	case s.Size != nil && *s.Size != "default":
		return string(s.Type) + ", " + string(*s.Size)
	}
	return string(s.Type)
}

// machineOf is KindOf with a microVM's disk too, for a line about one sandbox: `microvm, 4 vCPU, 8 GB memory, 60 GB disk`.
func machineOf(s api.Sandbox) string {
	if r := s.Resources; s.Type == api.SandboxTypeMicrovm && r != nil && r.VCPUs > 0 {
		return string(s.Type) + ", " + machineText(r.VCPUs, r.MemoryMb, r.DiskGb)
	}
	return KindOf(s)
}

// hostUnreachable is whether a sandbox's state is only its last known one: it may have a machine up, and its host isn't
// connected. Nothing on the host changes the others.
func hostUnreachable(s api.Sandbox) bool {
	if s.HostReachable == nil || *s.HostReachable {
		return false
	}
	switch s.State {
	case api.SandboxStateStarting, api.SandboxStateRunning, api.SandboxStateStopping, api.SandboxStatePaused, api.SandboxStateMoving:
		return true
	}
	return false
}

// StateOf is a sandbox's state with why: `error (the hosts are full): out of memory`, `running (host unreachable)`.
func StateOf(s api.Sandbox) string {
	state := string(s.State)
	if hostUnreachable(s) {
		state += " (host unreachable)"
	}
	if s.Move != nil {
		state += " (" + string(s.Move.Phase) + ")"
	}
	if s.PlacementReason != nil {
		state += " (" + placementText(*s.PlacementReason) + ")"
	}
	if s.Reason != nil {
		state += ": " + *s.Reason
	}
	return state
}

// hostOf is the host a sandbox is on, by name, as far as the caller is shown it.
func hostOf(s api.Sandbox) string {
	if s.HostName != nil {
		return *s.HostName
	}
	return Deref(s.HostID)
}

// SandboxTable is sandboxes in a table; a host column only when the caller is shown any.
func SandboxTable(c *cli.Context, sandboxes []api.Sandbox) string {
	hosts := false
	for _, s := range sandboxes {
		if hostOf(s) != "" {
			hosts = true
		}
	}
	header := []string{"ID", "NAME", "TYPE", "STATE"}
	if hosts {
		header = append(header, "HOST")
	}
	header = append(header, "CREATED", "STOPS")
	var rows [][]string
	for _, s := range sandboxes {
		row := []string{s.ID, s.Name, KindOf(s), c.Style.State(StateOf(s))}
		if hosts {
			row = append(row, hostOf(s))
		}
		stops := ""
		if s.StopsAt != nil {
			stops = cli.Until(*s.StopsAt, now(c))
		}
		row = append(row, cli.Ago(s.CreatedAt, now(c)), stops)
		rows = append(rows, row)
	}
	return cli.Table(c.Style, header, rows)
}

// stopsIn is how long a sandbox has until its auto-stop, to the minute, by what Kantel answered of it: all of its time for
// one still starting, and 0 where it has no auto-stop or doesn't run.
func stopsIn(s api.Sandbox, at time.Time) time.Duration {
	if s.StopsAt != nil {
		return max(time.UnixMilli(*s.StopsAt).Sub(at).Round(time.Minute), time.Minute)
	}
	if m, ok := s.AutoStopMinutes.Get(); ok && s.State == api.SandboxStateStarting {
		return time.Duration(m) * time.Minute
	}
	return 0
}

// stopsText is stopsIn in words: "in 1h 30m", or "1h after it starts".
func stopsText(s api.Sandbox, at time.Time) string {
	left := cli.Duration(stopsIn(s, at).Seconds())
	if s.StopsAt == nil {
		return left + " after it starts"
	}
	return "in " + left
}

// idleStopText is "after 30m unused (stops in 28m unless used)", or "" with no idle stop.
func idleStopText(c *cli.Context, s api.Sandbox) string {
	minutes, ok := s.IdleStopMinutes.Get()
	if !ok {
		return ""
	}
	idle := "after " + cli.Duration(float64(minutes)*60) + " unused"
	if s.IdleStopsAt != nil {
		idle += fmt.Sprintf(" (stops %s unless used)", cli.Until(*s.IdleStopsAt, now(c)))
	}
	return idle
}

func percent(share float64) string { return fmt.Sprintf("%d%%", int(math.Round(share*100))) }

// GuestMemoryText is a guest's memory figures: "pressure 85% (full 41%), 2 processes killed for memory since boot".
func GuestMemoryText(m *api.GuestMemory) string {
	if m == nil {
		return ""
	}
	var parts []string
	if m.PressureSome != nil {
		full := ""
		if m.PressureFull != nil {
			full = " (full " + percent(*m.PressureFull) + ")"
		}
		parts = append(parts, "pressure "+percent(*m.PressureSome)+full)
	}
	if m.OOMKills != nil {
		kills := fmt.Sprintf("%d processes", *m.OOMKills)
		switch *m.OOMKills {
		case 0:
			kills = "none"
		case 1:
			kills = "1 process"
		}
		parts = append(parts, kills+" killed for memory since boot")
	}
	return strings.Join(parts, ", ")
}

var diskMade = map[api.SandboxStartupDisk]string{"reflink": "disk cloned", "copy": "disk copied", "move": "disk moved", "new": "new disk"}

// startupText is how its latest start took its time: `21.4s on its host (22.0s in all): disk copied 18.2s, …`.
func startupText(s api.Sandbox) string {
	st := s.Startup
	if st == nil {
		return ""
	}
	sec := func(ms float64) string { return cli.Tenths(ms / 1000) }
	var phases []string
	if st.SnapshotMs != nil {
		phases = append(phases, "snapshot "+sec(*st.SnapshotMs))
	}
	disk := "disk"
	if st.Disk != nil {
		disk = diskMade[*st.Disk]
	}
	phases = append(phases, disk+" "+sec(st.DiskMs), "boot "+sec(st.BootMs), "guest agent "+sec(st.AgentMs))
	return fmt.Sprintf("%s on its host (%s in all): %s", sec(st.HostMs), sec(st.TotalMs), strings.Join(phases, ", "))
}

// environmentIDsOf is a sandbox's environments, in order; from an older Kantel, the one it was made from.
func environmentIDsOf(s api.Sandbox) []string {
	if len(s.EnvironmentIds) > 0 {
		return s.EnvironmentIds
	}
	if s.EnvironmentID != nil {
		return []string{*s.EnvironmentID}
	}
	return nil
}

// environmentsText is environments in order, each by name with its ID: `backend (env_1), npm (env_2)`, or by its ID
// alone where its name isn't known.
func environmentsText(ids []string, names map[string]string) string {
	var out []string
	for _, id := range ids {
		if name := names[id]; name != "" {
			out = append(out, name+" ("+id+")")
		} else {
			out = append(out, id)
		}
	}
	return strings.Join(out, ", ")
}

// extraWait is how long a command that has what it shows waits for what it can do without (extras).
const extraWait = time.Second

// extras are what a command's text is better with but can do without, asked for while it asks for what it shows: once
// each, with no retries, and waited for extraWait at most once that has come. Nothing is asked for JSON, which shows
// Kantel's answer as it is.
type extras struct {
	// ctx is the calls'; drop ends them, as the command does.
	ctx  context.Context
	drop context.CancelFunc
	json bool
	late <-chan time.Time
}

func extrasOf(c *cli.Context) *extras {
	ctx, drop := context.WithCancel(c.Ctx)
	return &extras{ctx: ctx, drop: drop, json: c.JSON}
}

// extra asks for one of them, and answers it once called, or nothing where it failed or hasn't come in time.
func extra[T any](e *extras, ask func(ctx context.Context) (T, error)) func() T {
	var none T
	if e.json {
		return func() T { return none }
	}
	answer := make(chan T, 1)
	go func() {
		got, err := ask(e.ctx)
		if err != nil {
			got = none
		}
		answer <- got
	}()
	return func() T {
		// One wait for them all, from when the first is wanted.
		if e.late == nil {
			e.late = time.After(extraWait)
		}
		select {
		case got := <-answer:
			return got
		case <-e.late:
			e.drop()
			return <-answer
		}
	}
}

// priced is whether the deployment has set prices of its own. Costs are worked out from placeholder rates where it hasn't,
// so no text shows them then, nor where it can't be told.
func priced(e *extras, client *api.Client) func() bool {
	return extra(e, func(ctx context.Context) (bool, error) {
		shapes, err := client.GetSandboxShapes(ctx, nil, api.NoRetry())
		return err == nil && shapes.Rates != nil, err
	})
}

// costText is a cost so far, or "" where the deployment has set no prices.
func costText(cost api.Cost, priced bool) string {
	if !priced {
		return ""
	}
	return cli.Money(cost.Total, cost.Currency)
}

// DescribeSandbox is one sandbox, field by field, for kantel info; names are its environments' names by ID, as far as
// they are known, and priced whether its cost is shown.
func DescribeSandbox(c *cli.Context, s api.Sandbox, names map[string]string, priced bool) string {
	machine := []string{string(s.Type)}
	// The default size isn't a name to know it by, unless nothing else says what machine it is.
	if s.Size != nil && (*s.Size != "default" || s.Resources == nil) {
		machine = append(machine, string(*s.Size))
	}
	if r := s.Resources; r != nil {
		machine = append(machine, machineText(r.VCPUs, r.MemoryMb, r.DiskGb))
	}
	autoStop := "never"
	if m, ok := s.AutoStopMinutes.Get(); ok {
		autoStop = "after " + cli.Duration(float64(m)*60)
	}
	if s.StopsAt != nil {
		autoStop += " (stops " + cli.Until(*s.StopsAt, now(c)) + ")"
	}
	var labels []string
	for _, k := range sortedKeys(s.Labels) {
		labels = append(labels, k+"="+s.Labels[k])
	}
	host := Deref(s.HostID)
	if s.HostName != nil && s.HostID != nil {
		host = *s.HostName + " (" + *s.HostID + ")"
	}
	health := ""
	if h := s.Health; h != nil && (*h == api.SandboxHealthDegraded || *h == api.SandboxHealthUnresponsive) {
		health = c.Style.State(string(*h))
	}
	cost := costText(s.Cost, priced)
	if cost != "" {
		cost += " (" + cli.Money(s.Cost.RatePerHour, s.Cost.Currency) + " an hour)"
	}
	return cli.Fields(c.Style, []cli.Field{
		{"id", s.ID},
		{"name", s.Name},
		{"type", strings.Join(machine, ", ")},
		{"image", imageText(s)},
		{"state", c.Style.State(StateOf(s))},
		{"health", health},
		{"host", host},
		{"pool", Deref(s.PoolID)},
		{"visibility", string(s.Visibility)},
		{"labels", strings.Join(labels, ", ")},
		{"environments", environmentsText(environmentIDsOf(s), names)},
		{"auto-stop", autoStop},
		{"idle stop", idleStopText(c, s)},
		{"snapshot", Deref(s.LatestSnapshotID)},
		{"created", cli.Timestamp(s.CreatedAt) + " (" + cli.Ago(s.CreatedAt, now(c)) + ")"},
		{"started in", startupText(s)},
		{"running", cli.Duration(s.Usage.RunningSeconds)},
		{"memory", GuestMemoryText(s.Usage.Memory)},
		{"cost", cost},
	})
}

// memoryText is memory as the console has it: `16 GB`, as --memory takes it, or `256 MB` under one.
func memoryText(mb int64) string {
	if mb < 1024 {
		return fmt.Sprintf("%d MB", mb)
	}
	return gbOf(mb) + " GB"
}

// memoryUsedText is bytes of memory used, and of how many where that is known: `3.1 of 8 GB`, `12 of 256 MB`.
func memoryUsedText(used int64, of *int64) string {
	mb := func(bytes int64) int64 { return (bytes + 512*1024) / (1024 * 1024) }
	if of == nil {
		return memoryText(mb(used))
	}
	amount := gbOf(mb(used))
	if mb(*of) < 1024 {
		amount = fmt.Sprint(mb(used))
	}
	return amount + " of " + memoryText(mb(*of))
}

// machineText is a machine's shape: `4 vCPU, 8 GB memory, 60 GB disk`, without what it has none of its own of, as an
// isolate has no vCPU or disk.
func machineText(vcpus, memoryMb, diskGb int64) string {
	var parts []string
	if vcpus > 0 {
		parts = append(parts, fmt.Sprintf("%d vCPU", vcpus))
	}
	parts = append(parts, memoryText(memoryMb)+" memory")
	if diskGb > 0 {
		parts = append(parts, fmt.Sprintf("%d GB disk", diskGb))
	}
	return strings.Join(parts, ", ")
}

// gbOf is GB from MB: `16`, or `0.5`.
func gbOf(mb int64) string {
	v := math.Round(float64(mb)/1024*100) / 100
	return strings.TrimSuffix(strings.TrimRight(fmt.Sprintf("%.2f", v), "0"), ".")
}

// describeShapes is kantel sizes: the named sizes the hosts offer, and the other shapes a microVM may be.
func describeShapes(c *cli.Context, shapes api.SandboxShapes) string {
	m := shapes.Microvm
	if m == nil {
		return "No host this account may use runs microVMs: a new sandbox is an isolate."
	}
	rates := shapes.Rates
	header := []string{"SIZE", "VCPUS", "MEMORY", "DISK"}
	if rates != nil {
		header = append(header, "AN HOUR")
	}
	var rows [][]string
	for _, p := range m.Presets {
		row := []string{string(p.Name), fmt.Sprint(p.VCPUs), gbOf(p.MemoryMb) + " GB", fmt.Sprintf("%d GB", p.DiskGb)}
		if rates != nil {
			row = append(row, cli.Money(float64(p.VCPUs)*rates.MicrovmPerVCPUHour+float64(p.MemoryMb)/1024*rates.MicrovmPerGbHour, rates.Currency))
		}
		rows = append(rows, row)
	}
	lines := []string{"The hosts name no sizes.", ""}
	if len(rows) > 0 {
		lines[0] = cli.Table(c.Style, header, rows)
	}
	if m.Custom {
		lines = append(lines,
			fmt.Sprintf("Other shapes, with --vcpus and --memory: %d to %d vCPUs and %s to %s GB of memory, %s to %s GB a vCPU.",
				int64(m.VCPUs.Min), int64(m.VCPUs.Max), gbOf(int64(m.MemoryMb.Min)), gbOf(int64(m.MemoryMb.Max)),
				gbOf(int64(m.MemoryMbPerVCPU.Min)), gbOf(int64(m.MemoryMbPerVCPU.Max))),
			"  kantel new --vcpus 8 --memory 16")
	} else {
		lines = append(lines, "No other shapes: these hosts make only their named sizes.")
	}
	if m.DiskGb != nil {
		lines = append(lines, fmt.Sprintf("A disk of %d to %d GB with --disk, whatever the shape.", int64(m.DiskGb.Min), int64(m.DiskGb.Max)))
	}
	return strings.Join(lines, "\n")
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sortStrings(keys)
	return keys
}
