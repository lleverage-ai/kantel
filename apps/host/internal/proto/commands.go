package proto

import "time"

// FeatureExecControl: sandbox.exec takes a CommandID, and with Detached runs the command in the background past any
// call's end (sandbox.exec.get answers it), and sandbox.exec.kill stops a command by its ID, its whole process group.
// Without it a control plane can't stop a host's command, and a detached one runs as a foreground one does. A
// foreground command with a CommandID runs on past its connection to the control plane going too, to its own limit,
// and its result is then kept for sandbox.exec.get (a host from before ended it with the connection).
const FeatureExecControl = "exec-control"

// FeatureExecOutput: sandbox.exec.output reads any part of a command's output as its sandbox keeps it (ExecOutput),
// while it runs and after it ends: a microVM's guest agent keeps each stream of a command with a CommandID on the
// sandbox's disk, past the start of each that ExecResult holds. Without it, a command's output is ExecResult's alone.
const FeatureExecOutput = "exec-output"

// FeatureExecOutputTail: sandbox.exec.output takes Last to read a stream's tail in one call (or all of a shorter
// stream). A host whose sandbox runs an older guest agent falls back to a second guest read. Without it, Kantel reads
// from offset 0 first to learn the size and makes a second host call for long streams.
const FeatureExecOutputTail = "exec-output-tail"

// ExecParams is sandbox.exec. With Stream, output comes as events on the call before its result.
type ExecParams struct {
	SandboxID string            `json:"sandboxId"`
	Command   string            `json:"command,omitempty"`
	Argv      []string          `json:"argv,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	User      string            `json:"user,omitempty"`
	TimeoutMs int64             `json:"timeoutMs,omitempty"`
	Stdin     string            `json:"stdin,omitempty"`
	Stream    bool              `json:"stream,omitempty"`
	// Detached, without a CommandID, starts the command in the background and answers its pid and the log its output
	// goes to. With a CommandID (FeatureExecControl), see CommandID.
	Detached bool `json:"detached,omitempty"`
	// Attribution names the command at the egress proxy (such as an agent's tool call ID).
	Attribution string `json:"attribution,omitempty"`
	// CommandID is Kantel's ID for the command (FeatureExecControl): while it runs, sandbox.exec.kill stops it. With
	// Detached the call is answered at once (ExecStatus, running), the command runs with no limit but its TimeoutMs (an
	// isolate's has its default), and its exit code and output, bounded as a foreground answer's, are
	// sandbox.exec.get's once it ends, for as long as the host keeps them (the newest few dozen of a sandbox's).
	CommandID string `json:"commandId,omitempty"`
	// MachineAt is the run the command was admitted to: the HealthAt Kantel has of it. A microVM booted from its disk since
	// (SandboxInfo.BootedAt) refuses the command (conflict): Kantel ends the commands of the memory that boot replaced.
	MachineAt int64 `json:"machineAt,omitempty"`
	// Admission is FileParams.Admission, for a command.
	Admission string `json:"admission,omitempty"`
	// Configures is a command of the host's own that changes the guest's configuration (guest.ExecRequest.Configures): never
	// Kantel's to say.
	Configures bool `json:"-"`
}

// ExecRef is sandbox.exec.get's and sandbox.exec.kill's params: a command by its CommandID. WaitMs, for a get, holds
// the answer up to that long (at most ExecMaxWaitMs) for a running command to end.
type ExecRef struct {
	SandboxID string `json:"sandboxId"`
	CommandID string `json:"commandId"`
	WaitMs    int64  `json:"waitMs,omitempty"`
	// Tell, on a get that waits, has the call told how much output there is (EventExecMore): at once, and then as more
	// comes, no more often than each ExecMoreEvery. A sandbox that can't say (an isolate, a guest agent from before) has
	// it told nothing, which is how Kantel knows.
	Tell bool `json:"tell,omitempty"`
}

// EventExecMore is the event of a sandbox.exec.get's call (ExecRef.Tell): StdoutBytes and StderrBytes, never the output.
const EventExecMore = "exec.more"

// ExecMoreEvery is how often at most a waiting call is told there is more output: the first at once, and a command that
// writes all the time no more often than Kantel looked at it before it was told.
const ExecMoreEvery = time.Second

// ExecStatus's states.
const (
	ExecRunning = "running"
	ExecEnded   = "exited"
)

// ExecStatus is a command by its CommandID: a detached sandbox.exec's answer, and sandbox.exec.get's. State is
// ExecRunning or ExecEnded; an ended command has its Result.
type ExecStatus struct {
	CommandID string      `json:"commandId"`
	State     string      `json:"state"`
	Pid       int         `json:"pid,omitempty"`
	Result    *ExecResult `json:"result,omitempty"`
	// Stdout, Stderr and Truncated, while it runs in a sandbox that keeps it (the guest's commands with an ID, detached
	// or foreground): its output so far, the start of each stream to its cap, only ever more of the same. Left out where
	// the host has none.
	Stdout    string `json:"stdout,omitempty"`
	Stderr    string `json:"stderr,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	// Unconfirmed, on a detached start: the sandbox didn't answer it, so whether the command started is unknown.
	// Kantel follows it by its ID as any; sandbox.exec.get's not_found then means it never started.
	Unconfirmed bool `json:"unconfirmed,omitempty"`
}

// ExecMaxWaitMs is the longest a sandbox.exec.get waits for a command to end.
const ExecMaxWaitMs = 60_000

// ExecKilled is sandbox.exec.kill's answer: whether the command was running (it has been killed, with its process
// group). A command that ended, or that the host never ran, is not killed.
type ExecKilled struct {
	Killed bool `json:"killed"`
}

type ExecResult struct {
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	Truncated  bool   `json:"truncated,omitempty"`
	TimedOut   bool   `json:"timedOut,omitempty"`
	DurationMs int64  `json:"durationMs"`
	Pid        int    `json:"pid,omitempty"`
	// NeedsMicrovm, from an isolate: the command failed because it ran something an isolate doesn't have (its runtime's
	// say, or the host's reading of the shell's answer for a runtime that doesn't say).
	NeedsMicrovm *NeedsMicrovm `json:"needsMicrovm,omitempty"`
	// Terminated, from an isolate: its runtime stopped the command, for "cpu", "memory" or "wall" time.
	Terminated string `json:"terminated,omitempty"`
}

// NeedsMicrovm is what an isolate's command needed a microVM for: the program, and why in one sentence.
type NeedsMicrovm struct {
	Command string `json:"command"`
	Reason  string `json:"reason"`
	// Inferred: the host read it from the shell's answer (exit 127 and its message), the runtime didn't say it. A hint
	// only: Kantel's autoUpgrade acts on what a runtime says, never on text a command could print.
	Inferred bool `json:"inferred,omitempty"`
}

// ExecOutputParams.Stream's values.
const (
	ExecStdout = "stdout"
	ExecStderr = "stderr"
)

// ExecOutputParams is sandbox.exec.output's (FeatureExecOutput): at most Length bytes (at most ExecOutputMaxRead) of a
// command's Stream (ExecStdout or ExecStderr) from Offset, or when Last > 0 (FeatureExecOutputTail), the stream's last
// Last bytes (at most ExecOutputMaxRead), as its sandbox keeps it.
type ExecOutputParams struct {
	SandboxID string `json:"sandboxId"`
	CommandID string `json:"commandId"`
	Stream    string `json:"stream"`
	Offset    int64  `json:"offset,omitempty"`
	Length    int64  `json:"length,omitempty"`
	Last      int64  `json:"last,omitempty"`
}

// ExecOutputMaxRead is the most of a stream one sandbox.exec.output answers.
const ExecOutputMaxRead = 1 << 20

// ExecOutput is sandbox.exec.output's answer: a part of one of a command's streams, as its sandbox keeps it (a
// microVM's guest agent keeps each stream of a command run with an ID on the sandbox's disk, up to Limit bytes). Data
// is base64, from Offset (the offset asked for, or Size when that is past it). Size is how much of the stream is kept
// now, which only grows while the command runs; Ended says it has ended, so Size is the whole of it; Truncated says
// the rest may be missing: the stream went past Limit, or past what the sandbox keeps in all, its disk refused it, or
// the command ended with its machine before its end was recorded. A command whose output the sandbox doesn't keep is not_found;
// a sandbox that keeps none (an isolate, a guest agent from before) is unsupported.
type ExecOutput struct {
	Data      string `json:"data"`
	Offset    int64  `json:"offset"`
	Size      int64  `json:"size"`
	Ended     bool   `json:"ended,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
	Limit     int64  `json:"limit"`
}

// FeatureProcesses (HOST_FEATURES.processes): the host serves sandbox.processes (ProcessesParams) for the sandboxes of
// a tier that lists its processes (the microVM tier, from its guest agent's GET /processes). A sandbox whose guest
// agent is from before it could, and an isolate, answer ErrUnsupported.
const FeatureProcesses = "processes"

// ProcessesParams is sandbox.processes' (FeatureProcesses): a running sandbox's busiest processes, at most Limit
// (DefaultProcesses when 0, at most MaxProcesses).
type ProcessesParams struct {
	SandboxID string `json:"sandboxId"`
	Limit     int    `json:"limit,omitempty"`
}

// DefaultProcesses and MaxProcesses are how many processes sandbox.processes answers without a limit, and at most.
const (
	DefaultProcesses = 10
	MaxProcesses     = 50
)

// Process is one of a sandbox's processes, as its guest measured it over a short sample.
type Process struct {
	PID int `json:"pid"`
	// Command is its command line (at most 1 KiB of it), or "[name]" where it has none (a kernel thread).
	Command string `json:"command"`
	// CPUPercent is its CPU as a share of one vCPU in percent: 150 is one and a half.
	CPUPercent float64 `json:"cpuPercent"`
	// MemoryBytes is its resident memory.
	MemoryBytes int64 `json:"memoryBytes"`
}

// ProcessList is sandbox.processes' answer: the busiest processes by CPU, then memory, most first; Total how many the
// sandbox has, and SampleMs how long the CPU was measured over.
type ProcessList struct {
	Processes []Process `json:"processes"`
	Total     int       `json:"total"`
	SampleMs  int64     `json:"sampleMs"`
}
