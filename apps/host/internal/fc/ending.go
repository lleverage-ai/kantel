package fc

import (
	"bytes"
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// What a VM has (its memory, its network slot, its directory) is another's to be given only once its process has been seen
// to go, never because it was killed: one in the middle of a write to a disk that doesn't answer stays until the write
// ends, and a large one takes seconds to give its memory back. An isolate runtime that runs on the host itself is ended the
// same way, its user ID being what another must not be given (package isolate).

// LeftoverExit is how long a start of the host waits for a killed process to have gone, before it goes on with it counted
// (Ending), and a launch for one noted where it is to work.
// Tests shorten it.
var LeftoverExit = 10 * time.Second

// KilledExit is how long Machine.Kill waits for its process: a stop or a delete fails where it hasn't gone by then, so time
// for a large VM to give its memory back. Tests shorten it.
var KilledExit = 30 * time.Second

// endAgain is how often a process that hasn't gone is looked at, and killed again in case that failed.
const endAgain = time.Second

// Ending are the VMs the host has killed, or tried to, whose processes haven't gone yet. A nil one keeps none.
type Ending struct {
	log *slog.Logger
	mu  sync.Mutex
	vms []*endingVM
}

type endingVM struct {
	dir       string
	procs     []*os.Process
	memoryMiB int64
	// then is what is to follow its end, in order (Ending.mu).
	then []func()
}

func NewEnding(log *slog.Logger) *Ending { return &Ending{log: log} }

// MemoryMiB is the memory they still have.
func (e *Ending) MemoryMiB() (total int64) {
	if e == nil {
		return 0
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, vm := range e.vms {
		total += vm.memoryMiB
	}
	return total
}

// Has says whether one of them is the VM whose directory is dir, or what was to follow its end isn't done.
func (e *Ending) Has(dir string) bool {
	if e == nil {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	return slices.ContainsFunc(e.vms, func(vm *endingVM) bool { return vm.dir == filepath.Clean(dir) })
}

// Follow has then run once the VM whose directory is dir has gone, after all that was to follow its end before. False, and
// then isn't run, where none is among them: what is to follow it may be done now. The caller mustn't hold what then waits
// for while it waits for the VM itself.
func (e *Ending) Follow(dir string, then func()) bool {
	if e == nil {
		return false
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	i := slices.IndexFunc(e.vms, func(vm *endingVM) bool { return vm.dir == filepath.Clean(dir) })
	if i < 0 {
		return false
	}
	e.vms[i].then = append(e.vms[i].then, then)
	return true
}

// follow does what is to follow vm's end, and then no longer counts it.
func (e *Ending) follow(vm *endingVM) {
	for {
		e.mu.Lock()
		next := vm.then
		vm.then = nil
		if len(next) == 0 {
			e.vms = slices.DeleteFunc(e.vms, func(other *endingVM) bool { return other == vm })
			e.mu.Unlock()
			return
		}
		e.mu.Unlock()
		for _, then := range next {
			then()
		}
	}
}

// End ends the processes an earlier run of the host left working in dir (Processes.In), and runs then once they have gone:
// before it answers where that is within LeftoverExit, and otherwise whenever it is, with the VM among e until then is done.
func (e *Ending) End(dir string, left []Left, then func()) {
	vm := &endingVM{dir: filepath.Clean(dir)}
	var failed error
	for _, l := range left {
		vm.procs = append(vm.procs, l.proc)
		vm.memoryMiB += l.has.after(l.proc.Kill(), &failed)
	}
	for deadline := time.Now().Add(LeftoverExit); !vm.gone() && time.Now().Before(deadline); {
		time.Sleep(10 * time.Millisecond)
	}
	if vm.gone() {
		then()
		return
	}
	vm.then = append(vm.then, then)
	e.keep(vm, failed)
}

// KillRuntime ends proc, an isolate runtime's process that this run of the host started in dir, as Machine.Kill ends a VM's.
func (e *Ending) KillRuntime(dir string, proc *os.Process, done <-chan struct{}) (gone bool) {
	return e.kill(dir, proc, done, runtimeMemory)
}

// kill ends proc, a process this run of the host started, which works in dir and has the memory that memory reads, and waits
// until done is closed, for KilledExit at most. It says whether the process has gone: one that hasn't is among e until it
// has. One killed already that hasn't gone isn't waited for again.
func (e *Ending) kill(dir string, proc *os.Process, done <-chan struct{}, memory func(pid int) memory) (gone bool) {
	if e.Has(dir) {
		return false
	}
	has := memory(proc.Pid)
	var failed error
	memoryMiB := has.after(proc.Kill(), &failed)
	select {
	case <-done:
		return true
	case <-time.After(KilledExit):
		e.keep(&endingVM{dir: filepath.Clean(dir), procs: []*os.Process{proc}, memoryMiB: memoryMiB}, failed)
		return false
	}
}

func (vm *endingVM) gone() bool {
	return !slices.ContainsFunc(vm.procs, func(p *os.Process) bool { return !exited(p) })
}

// keep has e count vm until it has gone, and what is to follow that (Follow) is done.
func (e *Ending) keep(vm *endingVM, failed error) {
	if e == nil {
		return
	}
	e.mu.Lock()
	again := slices.ContainsFunc(e.vms, func(other *endingVM) bool { return slices.Equal(other.procs, vm.procs) })
	if !again {
		e.vms = append(e.vms, vm)
	}
	e.mu.Unlock()
	if again {
		return
	}
	var pids []int
	for _, p := range vm.procs {
		pids = append(pids, p.Pid)
	}
	e.log.Error("a VM's or a runtime's process was killed and hasn't gone: what it has stays counted as in use, and it is tried again until it has", "dir", vm.dir, "pids", pids, "memoryMiB", vm.memoryMiB, "error", failed)
	go func() {
		for since := time.Now(); ; time.Sleep(endAgain) {
			if vm.gone() {
				e.follow(vm)
				e.log.Info("a VM's or a runtime's process that was killed has gone", "dir", vm.dir, "pids", pids, "after", time.Since(since).Round(time.Second))
				return
			}
			for _, p := range vm.procs {
				_ = p.Kill()
			}
		}
	}()
}

// memory is what a process has of it, in MiB: in use, and the most it could have without asking for more.
type memory struct{ used, most int64 }

// after is how much of it is the process's until it has gone, once it was killed with the answer err: a killed process
// takes no more than it uses. One that couldn't be killed runs on, and may; failed is given why.
func (m memory) after(err error, failed *error) int64 {
	if err == nil || errors.Is(err, os.ErrProcessDone) {
		return m.used
	}
	*failed = errors.Join(*failed, err)
	return m.most
}

// memoryOf reads what process pid has: nothing, for one that has given it all back.
func memoryOf(pid int) (m memory) {
	raw, _ := os.ReadFile(of(pid, "status"))
	for line := range strings.Lines(string(raw)) {
		name, value, _ := strings.Cut(line, ":")
		kib, _ := strconv.ParseInt(strings.TrimSuffix(strings.TrimSpace(value), " kB"), 10, 64)
		switch name {
		case "VmRSS":
			m.used = (kib + 1023) >> 10
		case "VmSize":
			m.most = (kib + 1023) >> 10
		}
	}
	return m
}

// runtimeMemory reads what process pid, an isolate runtime, has: what it uses. V8 reserves many times the addresses it ever
// fills, so they say nothing of the most it could have.
func runtimeMemory(pid int) memory {
	m := memoryOf(pid)
	m.most = m.used
	return m
}

// Left is a process an earlier run of the host left running: a VM's Firecracker, or an isolate runtime.
type Left struct {
	// Dir is the directory it works in.
	Dir string
	// Taps are the network devices it has open.
	Taps []string
	proc *os.Process
	has  memory
}

// Processes are those that work in a directory under a tier's root, as they were when the host started: a VM of an earlier
// run is found there whatever became of the files that name it.
type Processes struct{ at []workplace }

type workplace struct {
	pid int
	dir string
	// removed: dir has been deleted under it.
	removed bool
}

// ReadProcesses reads them, for root. An error is that they can't be known: a VM may run that can't be seen.
func ReadProcesses(root string) (*Processes, error) {
	root, err := realPath(root)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, fmt.Errorf("looking for VMs left running: %w", err)
	}
	p := &Processes{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		// Only as text, which asks nothing of the file system it is on, nor waits for the process.
		cwd, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
		if errors.Is(err, fs.ErrNotExist) {
			cwd, err = os.Readlink(of(pid, "cwd"))
		}
		if errors.Is(err, fs.ErrPermission) && os.Geteuid() == 0 && vmmID(pid) != 0 {
			return nil, fmt.Errorf("a VM's process may be running that can't be looked at: %w", err)
		}
		dir, removed := strings.CutSuffix(cwd, " (deleted)")
		if err == nil && strings.HasPrefix(dir, root+"/") {
			p.at = append(p.at, workplace{pid, dir, removed})
		}
	}
	return p, nil
}

// In are the Firecrackers that work in dir, a VM's directory: the one noted there (PidFile), and any started as Launch
// starts one. Any other process that works there, such as an operator's shell, is none of the host's.
func (p *Processes) In(dir string) (left []Left) {
	noted, _ := notedPid(dir)
	if proc := processIn(dir, noted); proc != nil {
		left = append(left, leftOf(dir, proc))
	}
	real, err := realPath(dir)
	if err != nil {
		return left
	}
	for _, at := range p.at {
		if at.pid != noted && at.dir == real && !at.removed {
			left = append(left, launchedIn(at)...)
		}
	}
	return left
}

// Strays are the Firecrackers whose directories have been deleted, so that nothing else would find them again.
func (p *Processes) Strays() (left []Left) {
	for _, at := range p.at {
		if at.removed {
			left = append(left, launchedIn(at)...)
		}
	}
	return left
}

// launchedIn is the process found at, where it is still there and was started as Launch starts one.
func launchedIn(at workplace) []Left {
	proc := processIn(at.dir, at.pid)
	if proc == nil {
		return nil
	}
	raw, _ := os.ReadFile(of(at.pid, "cmdline"))
	// The same process still, so what was read is its own.
	if !bytes.Contains(raw, []byte("\x00--api-sock\x00"+APISocket+"\x00")) || !alive(proc) {
		return nil
	}
	return []Left{leftOf(at.dir, proc)}
}

func leftOf(dir string, proc *os.Process) Left {
	l := Left{Dir: dir, proc: proc, has: memoryOf(proc.Pid)}
	fds := of(proc.Pid, "fdinfo")
	entries, _ := os.ReadDir(fds)
	for _, e := range entries {
		raw, _ := os.ReadFile(filepath.Join(fds, e.Name()))
		if _, rest, ok := strings.Cut(string(raw), "\niff:\t"); ok {
			name, _, _ := strings.Cut(rest, "\n")
			l.Taps = append(l.Taps, name)
		}
	}
	return l
}

// ofThisHost says process pid could be one a host started here: it is in the host's own PID namespace, or the first of one
// of its own, as a confined VM's is (Confiner.start). A container's processes are seen here too, with their directories as
// they are called in there, and a kantel-host in one calls them what this one does.
func ofThisHost(pid int) bool {
	inwards := numbersOf(pid)
	return len(inwards) < 2 || len(inwards) == 2 && inwards[1] == "1"
}

// InOwnNamespace says process pid is in the host's own PID namespace, where all it starts without one of their own are: a
// container's processes aren't, though they are seen here.
func InOwnNamespace(pid int) bool { return len(numbersOf(pid)) < 2 }

// numbersOf is process pid's number in each PID namespace it is in, from the host's inwards. None where the kernel doesn't
// say.
func numbersOf(pid int) []string {
	raw, _ := os.ReadFile(of(pid, "status"))
	// The process's own number, whichever of its threads says it.
	_, numbers, _ := strings.Cut(string(raw), "\nNStgid:")
	numbers, _, _ = strings.Cut(numbers, "\n")
	return strings.Fields(numbers)
}

// RunningAs are the processes on the machine, whosever they are, that run as a user from first on, count of them, by user.
// One that has ended and only waits to be reaped isn't among them. An error is that they can't be known.
func RunningAs(first, count uint32) (map[uint32][]int, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, fmt.Errorf("looking for processes by their user: %w", err)
	}
	running := map[uint32][]int{}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		ids, err := usersOf(pid)
		if err != nil {
			return nil, fmt.Errorf("a process whose user can't be read: %w", err)
		}
		for _, id := range ids {
			if id >= first && id-first < count {
				running[id] = append(running[id], pid)
			}
		}
	}
	return running, nil
}

// usersOf are the users process pid acts as or may: its real, effective, saved and file system ones, each once. None once it
// has ended.
func usersOf(pid int) ([]uint32, error) {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if bytes.Contains(raw, []byte("\nState:\tZ")) {
		// Its first thread has ended, and another may not have.
		raw, err = os.ReadFile(of(pid, "status"))
	}
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
		return nil, nil
	}
	if errors.Is(err, fs.ErrPermission) && os.Geteuid() != 0 {
		// Another user's, where /proc is mounted so that it can't be seen: not one this host, which isn't root, started.
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_, line, _ := strings.Cut(string(raw), "\nUid:")
	line, _, _ = strings.Cut(line, "\n")
	var ids []uint32
	for _, field := range strings.Fields(line) {
		id, err := strconv.ParseUint(field, 10, 32)
		if err != nil {
			return nil, err
		}
		if !slices.Contains(ids, uint32(id)) {
			ids = append(ids, uint32(id))
		}
	}
	return ids, nil
}

// LeftAs are the isolate runtimes an earlier run of the host left running as a user from first on, count of them, that it started
// without a PID namespace of their own: those whose arguments dirOf answers the directory of, "" being for a process that
// is none of the host's.
func LeftAs(first, count uint32, dirOf func(args []string) string) (left []Left, err error) {
	running, err := RunningAs(first, count)
	if err != nil {
		return nil, err
	}
	pids := map[int]bool{}
	for _, as := range running {
		for _, pid := range as {
			pids[pid] = true
		}
	}
	for pid := range pids {
		// Taken hold of before it is looked at, and there still after, so what was looked at is what is held.
		proc, err := os.FindProcess(pid)
		if err != nil {
			continue
		}
		ids, _ := usersOf(pid)
		raw, _ := os.ReadFile(of(pid, "cmdline"))
		dir := dirOf(strings.Split(strings.TrimSuffix(string(raw), "\x00"), "\x00"))
		asOneOfThem := slices.ContainsFunc(ids, func(id uint32) bool { return id >= first && id-first < count })
		if dir != "" && asOneOfThem && InOwnNamespace(pid) && alive(proc) {
			left = append(left, Left{Dir: dir, proc: proc, has: runtimeMemory(pid)})
		}
	}
	return left, nil
}

func realPath(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(path)
}

// thread is where /proc describes a thread of process pid that hasn't ended: its first, or another where that one has, as a
// killed process with a thread stuck in the kernel still has its memory though its first thread is a zombie. "" for none.
func thread(pid int) string {
	first := fmt.Sprintf("/proc/%d", pid)
	if !threadEnded(first) {
		return first
	}
	tasks, _ := os.ReadDir(filepath.Join(first, "task"))
	for _, t := range tasks {
		if at := filepath.Join(first, "task", t.Name()); !threadEnded(at) {
			return at
		}
	}
	return ""
}

// of is the file name of what /proc says of process pid (thread).
func of(pid int, name string) string { return filepath.Join(cmp.Or(thread(pid), "/proc/0"), name) }

// threadEnded says the thread /proc describes at dir is gone, or a zombie.
func threadEnded(dir string) bool {
	raw, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ESRCH)
	}
	// pid (comm) state ...: comm may hold spaces and parentheses, so the state follows the last ")".
	_, state, _ := strings.Cut(string(raw[bytes.LastIndexByte(raw, ')')+1:]), " ")
	return strings.HasPrefix(state, "Z") || strings.HasPrefix(state, "X")
}
