package microvm

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A stand-in for Firecracker and the guest in its VM, a process as they are: this test binary, run by the script
// standInHost makes. It takes any API call; the one that has the VM run (a snapshot's load, or a boot's start) first runs
// standInRuns, a shell command, in the VM's directory, and a guest agent answers from then on.
const standInRuns = "KANTEL_STAND_IN_RUNS"

// standInIdentity is where the stand-in guest writes the identity it was last given, in its VM's directory.
const standInIdentity = "identity"

// standInAsked is where the stand-in guest writes the commands it is asked to run, in its VM's directory.
const standInAsked = "asked"

// standInSilent is a file in the stand-in's VM's directory naming the one path its guest never answers, asked from then on.
const standInSilent = "silent"

func init() {
	runs, ok := os.LookupEnv(standInRuns)
	if !ok {
		return
	}
	api, err := net.Listen("unix", fc.APISocket)
	if err != nil {
		panic(err)
	}
	panic(http.Serve(api, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/snapshot/load" || r.URL.Path == "/actions" {
			if out, err := exec.Command("sh", "-c", runs).CombinedOutput(); err != nil {
				http.Error(w, fmt.Sprintf("%v: %s", err, out), http.StatusBadRequest)
				return
			}
			guest, err := net.Listen("unix", fc.VsockSocket)
			if err != nil {
				panic(err)
			}
			go func() {
				panic(http.Serve(vsockListener{guest}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if silent, _ := os.ReadFile(standInSilent); string(silent) == r.URL.Path {
						_, _ = io.Copy(io.Discard, r.Body)
						<-r.Context().Done()
						return
					}
					if r.URL.Path == "/exec" || r.URL.Path == "/commands" {
						body, _ := io.ReadAll(r.Body)
						log, _ := os.OpenFile(standInAsked, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
						_, _ = log.Write(append(body, '\n'))
						_ = log.Close()
					}
					if r.URL.Path == "/identity" {
						body, _ := io.ReadAll(r.Body)
						_ = os.WriteFile(standInIdentity, body, 0o600)
					}
					_, _ = io.WriteString(w, `{"ok":true}`)
				})))
			}()
		}
		w.WriteHeader(http.StatusNoContent)
	})))
}

// vsockListener takes connections as Firecracker's vsock socket does: a line asking for a port, and its answer.
type vsockListener struct{ net.Listener }

func (l vsockListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	// Nothing follows the line until it is answered.
	if _, err := bufio.NewReader(conn).ReadString('\n'); err == nil {
		_, _ = io.WriteString(conn, "OK 1\n")
	}
	return conn, nil
}

// standInHost is a host whose Firecracker is the stand-in, with a dry-run network. launches is shell run as each starts,
// and runs as each VM does, both in the VM's directory.
func standInHost(t *testing.T, launches, runs string) (*Manager, *network.Manager) {
	t.Helper()
	// A short directory: a Unix socket's path is at most 108 bytes.
	root, err := os.MkdirTemp("", "kh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	firecracker := filepath.Join(root, "firecracker")
	script := fmt.Sprintf("#!/bin/sh\n%s\n%s='%s' exec '%s' \"$@\"\n", launches, standInRuns, runs, self)
	if err := os.WriteFile(firecracker, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	netm, err := network.New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Firecracker: firecracker, Rootfs: filepath.Join(root, "rootfs.ext4"), Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	m.holdGrowth.Store(true)
	t.Cleanup(func() {
		for _, info := range m.List() {
			_ = m.Delete(t.Context(), info.ID)
		}
		m.Close()
	})
	return m, netm
}

// writeFiles writes files, by their paths in dir.
func writeFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, text := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// savedMemory writes a snapshot with memory for m to restore.
func savedMemory(t *testing.T, m *Manager, id string) {
	t.Helper()
	raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: id, SandboxID: "sbx_from", Kind: "saved", Memory: true, Tier: Tier}, Size: "default"})
	writeFiles(t, m.snapshotDir(id), map[string]string{"meta.json": string(raw), "state": "state", "mem": "mem", fc.DiskFile: "disk"})
}

// leavesNoLink checks that the link made for a start that failed was removed since, and that its slot is free.
func leavesNoLink(t *testing.T, netm *network.Manager) {
	t.Helper()
	made := slices.Index(netm.Commands, "ip tuntap add dev kt1 mode tap user 0")
	if made < 0 || !slices.Contains(netm.Commands[made:], "ip link del kt1") {
		t.Errorf("no link made, or it stays: %q", netm.Commands)
	}
	link, err := netm.Add(network.EgressNone)
	if err != nil || link.Slot != 1 {
		t.Errorf("its slot isn't free: %+v %v", link, err)
	}
	netm.Remove(link)
}
