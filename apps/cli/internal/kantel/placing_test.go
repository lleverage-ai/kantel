package kantel

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// The last step of an upload in base64 parts is a command the sandbox's shell runs. Here a real shell runs it on real files,
// and it is ended, or a program in it fails, at each of its steps.

// shellSandbox is a sandbox whose files are this machine's and whose commands a shell here runs, with its own PATH where
// it is given one.
func shellSandbox(t *testing.T, path string) *api.Client {
	t.Helper()
	f := newFake(t, routes{
		"PUT /v1/sandboxes/sbx_test1/files": func(c call) any {
			w := bodyOf(c)
			if err := os.WriteFile(w.Path, decoded(w), 0o644); err != nil {
				return kantelError(500, "internal", err.Error())
			}
			return map[string]any{"path": w.Path, "size": len(decoded(w))}
		},
		commands: func(c call) any {
			line, _ := c.Body["command"].(string)
			sh := exec.Command("/bin/sh", "-c", line)
			sh.Env = append(os.Environ(), "PATH="+path+":"+os.Getenv("PATH"))
			var stderr bytes.Buffer
			sh.Stderr = &stderr
			_ = sh.Run()
			if !sh.ProcessState.Exited() {
				return command(map[string]any{"state": "killed", "exitCode": 137})
			}
			return command(map[string]any{"exitCode": sh.ProcessState.ExitCode(), "stderr": stderr.String()})
		},
	})
	return &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client(), RetryDelays: []time.Duration{}}
}

// sendInParts uploads content to target in base64 parts.
func sendInParts(t *testing.T, client *api.Client, target string, content []byte, mode string) error {
	t.Helper()
	local, err := os.Create(filepath.Join(t.TempDir(), "local"))
	if err != nil {
		t.Fatal(err)
	}
	defer local.Close()
	if _, err := local.Write(content); err != nil {
		t.Fatal(err)
	}
	return putFileBase64Parts(context.Background(), client, "sbx_test1", target, local, int64(len(content)), mode)
}

// failing is a directory of the programs the command runs, each of which does its work but at the step asked for: there cat
// writes half of it and rm takes the files away, and then it fails as on a full disk, or the shell that ran it is killed.
func failing(t *testing.T, step int, kills bool) string {
	t.Helper()
	dir := t.TempDir()
	end := `echo "$name: No space left on device" >&2; exit 1`
	if kills {
		end = "kill -9 $PPID; exit 1"
	}
	for _, name := range []string{"cat", "chmod", "mv", "rm"} {
		program, err := exec.LookPath(name)
		if err != nil {
			t.Skip(err)
		}
		cat, _ := exec.LookPath("cat")
		script := fmt.Sprintf("#!/bin/sh\nname=%s\nn=$(%s %s/steps 2>/dev/null); n=$((${n:-0} + 1)); echo $n > %s/steps\n"+
			"if [ $n = %d ]; then case $name in cat) %s \"$@\" | head -c 700000;; rm) %s \"$@\";; esac; %s; fi\nexec %s \"$@\"\n",
			name, cat, dir, dir, step, program, program, end, program)
		if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func TestAnUploadInPartsLeavesTheOldFileOrTheNewWhole(t *testing.T) {
	was, sent := bytes.Repeat([]byte("old\n"), 300_000), bytes.Repeat([]byte("newer\n"), 300_000)
	reached := map[string]int{}
	for _, kills := range []bool{false, true} {
		for step := 1; step <= 8; step++ {
			name := fmt.Sprintf("step %d, killed %v", step, kills)
			target := filepath.Join(t.TempDir(), "big.bin")
			if err := os.WriteFile(target, was, 0o644); err != nil {
				t.Fatal(err)
			}
			dir := failing(t, step, kills)
			err := sendInParts(t, shellSandbox(t, dir), target, sent, "0755")
			now, readErr := os.ReadFile(target)
			switch {
			case readErr != nil:
				t.Errorf("%s: %v", name, readErr)
			case bytes.Equal(now, was):
				reached["old"]++
				if err == nil {
					t.Errorf("%s: it said the file was copied, and it wasn't", name)
				}
			case bytes.Equal(now, sent):
				reached["new"]++
				info, _ := os.Stat(target)
				eq(t, name+": the new file's mode", info.Mode().Perm(), os.FileMode(0o755))
			default:
				t.Errorf("%s: %d bytes are there, neither the old file's %d nor the new one's %d", name, len(now), len(was), len(sent))
			}
			if !kills {
				eq(t, name+": what is beside it", namesIn(t, filepath.Dir(target)), "big.bin")
			}
		}
	}
	if reached["old"] < 4 || reached["new"] < 4 {
		t.Errorf("the steps weren't reached as they should be: %v", reached)
	}
}

// As every other way of sending a file does: what is at the path is replaced, and never written through or into.
func TestAnUploadInPartsReplacesWhatIsThere(t *testing.T) {
	sent := bytes.Repeat([]byte("newer\n"), 300_000)
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }
	for _, err := range []error{
		os.WriteFile(at("shared"), []byte("shared"), 0o600), os.Symlink("shared", at("link")), os.Link(at("shared"), at("other name")),
		os.WriteFile(at("read only"), []byte("old"), 0o400), os.Mkdir(at("folder"), 0o755), os.Symlink("folder", at("to folder")),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	client := shellSandbox(t, "")
	for _, name := range []string{"link", "other name", "read only", "none yet", "it's $HOME; *"} {
		if err := sendInParts(t, client, at(name), sent, ""); err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		info, err := os.Lstat(at(name))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		eq(t, name+": a file of its own", info.Mode(), os.FileMode(0o644))
		got, _ := os.ReadFile(at(name))
		eq(t, name+": what was sent", bytes.Equal(got, sent), true)
	}
	shared, _ := os.ReadFile(at("shared"))
	eq(t, "what the link and the other name were of is as it was", bytes.Equal(shared, []byte("shared")), true)
	for _, name := range []string{"folder", "to folder"} {
		err := sendInParts(t, client, at(name), sent, "")
		if err == nil || !strings.Contains(err.Error(), name+" is a directory") {
			t.Errorf("%s: %v", name, err)
		}
	}
	eq(t, "what is in the folder", namesIn(t, at("folder")), "")
	eq(t, "what is left", namesIn(t, dir), "folder it's $HOME; * link none yet other name read only shared to folder")
}

// A directory that another program makes at the path as the parts are joined is refused too, and nothing is put into it.
func TestAnUploadInPartsGoesIntoNoDirectoryMadeMeanwhile(t *testing.T) {
	target, programs := filepath.Join(t.TempDir(), "big.bin"), t.TempDir()
	chmod, err := exec.LookPath("chmod")
	if err != nil {
		t.Skip(err)
	}
	// It runs between the look at the path and the last step.
	script := "#!/bin/sh\nmkdir " + shellPath(target) + "\nexec " + chmod + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(programs, "chmod"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := sendInParts(t, shellSandbox(t, programs), target, bytes.Repeat([]byte("newer\n"), 300_000), ""); err == nil {
		t.Error("it said the file was copied")
	}
	eq(t, "what is in the directory", namesIn(t, target), "")
	eq(t, "what is beside it", namesIn(t, filepath.Dir(target)), "big.bin")
}

// A file system of its own, in a namespace where this user may mount one: it is full as the parts are joined, or another
// program takes the room as soon as the parts are gone.
func TestAnUploadInPartsOnAFullDisk(t *testing.T) {
	if out, err := exec.Command("unshare", "-rm", "mount", "-t", "tmpfs", "none", t.TempDir()).CombinedOutput(); err != nil {
		t.Skipf("no file system can be made here: %v: %s", err, out)
	}
	was, sent := bytes.Repeat([]byte("old\n"), 300_000), bytes.Repeat([]byte("newer\n"), 300_000)
	for _, c := range []struct {
		name string
		kib  int
		// takes is whether another program takes what room there is once the parts are gone.
		takes bool
		want  []byte
		exit  string
	}{
		{"no room to join them", 4000, false, was, "1"},
		{"the room taken after", 8000, true, sent, "0"},
	} {
		disk, kept, programs := t.TempDir(), t.TempDir(), t.TempDir()
		joining := ""
		f := newFake(t, routes{
			"PUT /v1/sandboxes/sbx_test1/files": func(c call) any {
				w := bodyOf(c)
				if err := os.WriteFile(filepath.Join(kept, filepath.Base(w.Path)), decoded(w), 0o644); err != nil {
					t.Error(err)
				}
				return map[string]any{"path": w.Path, "size": 1}
			},
			commands: func(c call) any { joining, _ = c.Body["command"].(string); return command(nil) },
		})
		client := &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client(), RetryDelays: []time.Duration{}}
		if err := sendInParts(t, client, filepath.Join(disk, "big.bin"), sent, ""); err != nil {
			t.Fatal(err)
		}
		out := t.TempDir()
		if c.takes {
			rm, _ := exec.LookPath("rm")
			script := "#!/bin/sh\n" + rm + " \"$@\"\ncat /dev/zero > " + disk + "/taken 2>/dev/null\nexit 0\n"
			if err := os.WriteFile(filepath.Join(programs, "rm"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.WriteFile(filepath.Join(out, "was"), was, 0o644); err != nil {
			t.Fatal(err)
		}
		sh := exec.Command("unshare", "-rm", "sh", "-ec", fmt.Sprintf("mount -t tmpfs -o size=%dk none %s; cp %s/* %s; cp %s/was %s/big.bin; "+
			"s=0; PATH=%s:$PATH sh -c \"$JOINING\" 2>/dev/null || s=$?; echo $s; cp %s/big.bin %s/now", c.kib, disk, kept, disk, out, disk, programs, disk, out))
		sh.Env = append(os.Environ(), "JOINING="+joining)
		said, err := sh.CombinedOutput()
		if err != nil {
			t.Fatalf("%s: %v: %s", c.name, err, said)
		}
		now, _ := os.ReadFile(filepath.Join(out, "now"))
		eq(t, c.name+": what it exits with", strings.TrimSpace(string(said)), c.exit)
		if !bytes.Equal(now, c.want) {
			t.Errorf("%s: %d bytes are there, and not those expected", c.name, len(now))
		}
	}
}
