package fc

import (
	"os"
	"syscall"
	"testing"
	"time"
)

// What the tests in package fc_test need of the package: they use fctest, which imports it.

func ShortKill(t *testing.T, d time.Duration) {
	was := killedExit
	killedExit = d
	t.Cleanup(func() { killedExit = was })
}

func Exited(proc *os.Process) bool { return exited(proc) }

func UsedMiB(pid int) int64 { return memoryOf(pid).used }

// firstThreadEnds has this test binary end its first thread alone as it starts (TestAProcessWithAThreadLeftHasntGone).
const firstThreadEnds = "KANTEL_FIRST_THREAD_ENDS"

func init() {
	if os.Getenv(firstThreadEnds) != "" {
		go func() { select {} }()
		// On the process's first thread, as every init is.
		_, _, _ = syscall.RawSyscall(syscall.SYS_EXIT, 0, 0, 0)
	}
}
