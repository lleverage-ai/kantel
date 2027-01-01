package guest

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestWriteHostKeyIsOpenSSHs(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ssh_host_ed25519_key")
	if err := writeHostKey(path, "sbx-1"); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	signer, err := ssh.ParsePrivateKey(raw)
	if err != nil {
		t.Fatal(err)
	}
	pub, _ := os.ReadFile(path + ".pub")
	if !strings.HasPrefix(string(pub), strings.TrimSpace(string(ssh.MarshalAuthorizedKey(signer.PublicKey())))) {
		t.Fatalf("public key %q doesn't match the private key", pub)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Fatalf("private key mode %v", info.Mode().Perm())
	}
	// ssh-keygen (what sshd's own checks use) reads it too, where it's installed.
	if _, err := exec.LookPath("ssh-keygen"); err == nil {
		if out, err := exec.Command("ssh-keygen", "-y", "-f", path).CombinedOutput(); err != nil {
			t.Fatalf("ssh-keygen -y: %v: %s", err, out)
		}
	}
}

func TestParseReadySkipsCommentsAndBlanks(t *testing.T) {
	got := parseReady("# what the template waits for\ndocker\n\n  desktop \n# not ssh\nbrowser\nstream\n")
	if strings.Join(got, ",") != "docker,desktop,browser,stream" {
		t.Fatalf("parseReady = %q", got)
	}
	if parseReady("") != nil {
		t.Fatal("an empty file lists nothing")
	}
}

// An identity's Env is the sandbox's whole environment: a fork given an empty one keeps none of its source's.
func TestWriteEnvReplacesTheWholeEnvironment(t *testing.T) {
	path := filepath.Join(t.TempDir(), "env")
	writeEnv(path, map[string]string{"GH_TOKEN": "kph_parent", "PLAIN": "a b"})
	raw, _ := os.ReadFile(path)
	if !strings.Contains(string(raw), `GH_TOKEN="kph_parent"`) || !strings.Contains(string(raw), `PLAIN="a b"`) {
		t.Fatalf("env file = %q", raw)
	}
	writeEnv(path, map[string]string{"GH_TOKEN": "kph_fork"})
	raw, _ = os.ReadFile(path)
	if strings.Contains(string(raw), "kph_parent") || strings.Contains(string(raw), "PLAIN") {
		t.Fatalf("a replacement kept the source's variables: %q", raw)
	}
	writeEnv(path, map[string]string{})
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("an empty environment left the file: %v", err)
	}
	// Already gone: still none, no error.
	writeEnv(path, nil)
}

// The file the host writes into a running guest (sandbox.env) is the guest agent's own format, which commandEnv reads
// back exactly: quoted values with newlines, quotes and $ in them, in a fixed order.
func TestEnvFileContentRoundTrips(t *testing.T) {
	env := map[string]string{"B": "two\nlines", "A": `say "hi" $HOME`, "C": ""}
	content := EnvFileContent(env)
	if content != "A=\"say \\\"hi\\\" $HOME\"\nB=\"two\\nlines\"\nC=\"\"\n" {
		t.Fatalf("content = %q", content)
	}
	if EnvFileContent(nil) != "" {
		t.Fatal("an empty env has no lines")
	}
	got := map[string]string{}
	for _, line := range strings.Split(content, "\n") {
		if k, v, ok := strings.Cut(line, "="); ok {
			unq, err := strconv.Unquote(v)
			if err != nil {
				t.Fatalf("%s: %v", line, err)
			}
			got[k] = unq
		}
	}
	if len(got) != len(env) || got["A"] != env["A"] || got["B"] != env["B"] || got["C"] != "" {
		t.Fatalf("read back %q", got)
	}
}

// Legacy detached exec closes the log file descriptor in the guest agent once Start returns (on both success and
// failure), while the detached child keeps writing to its own inherited descriptor.
func TestLegacyDetachedExecClosesItsLogDescriptor(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("descriptor count reads /proc/self/fd")
	}
	countFDs := func() (total int, detached int) {
		t.Helper()
		entries, err := os.ReadDir("/proc/self/fd")
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			total++
			if target, err := os.Readlink(filepath.Join("/proc/self/fd", e.Name())); err == nil && strings.Contains(target, "kantel-detached-") {
				detached++
			}
		}
		return total, detached
	}

	h := (&Server{}).Handler()
	post := func(reqBody ExecRequest) *httptest.ResponseRecorder {
		raw, err := json.Marshal(reqBody)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, "/exec", bytes.NewReader(raw))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	beforeTotal, beforeDetached := countFDs()
	const runs = 15
	var logs []string
	var pids []int
	t.Cleanup(func() {
		for _, p := range logs {
			_ = os.Remove(p)
		}
	})

	for range runs {
		rec := post(ExecRequest{Detached: true, Cwd: os.TempDir(), Command: "echo detached-ok"})
		if rec.Code != http.StatusOK {
			t.Fatalf("detached start: %d %s", rec.Code, rec.Body.String())
		}
		var res ExecResult
		if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
			t.Fatal(err)
		}
		if res.Pid == 0 || res.Stdout == "" {
			t.Fatalf("unexpected result: %+v", res)
		}
		logs = append(logs, res.Stdout)
		pids = append(pids, res.Pid)
	}
	for range runs {
		rec := post(ExecRequest{Detached: true, Cwd: os.TempDir(), Argv: []string{"/nonexistent-kantel-detached-bin"}})
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected failed detached start to return 500, got %d %s", rec.Code, rec.Body.String())
		}
	}

	for i, pid := range pids {
		waitGone(t, pid)
		// Wait briefly for the child's output flush and verify the child wrote to its inherited log descriptor.
		deadline := time.Now().Add(2 * time.Second)
		for {
			raw, _ := os.ReadFile(logs[i])
			if strings.Contains(string(raw), "detached-ok") {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("detached log %s missing child output: %q", logs[i], raw)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}

	afterTotal, afterDetached := countFDs()
	if afterDetached != beforeDetached {
		t.Fatalf("leaked detached log descriptors: before=%d after=%d (delta=%d)", beforeDetached, afterDetached, afterDetached-beforeDetached)
	}
	if delta := afterTotal - beforeTotal; delta >= runs {
		t.Fatalf("open file descriptors grew by %d after %d detached runs (before=%d after=%d)", delta, 2*runs, beforeTotal, afterTotal)
	}
}
