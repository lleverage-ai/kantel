package guest

import (
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"syscall"
)

// Server is the guest agent's HTTP handler.
type Server struct {
	Version string
	// Injected: Kantel put this agent into the image at boot (kantel-guest init), so the image may be any Linux root
	// filesystem: the agent configures the network itself, serves SSH itself (port 22's stream is its own SSH server,
	// whatever the image has), and runs commands as root where the image has no `user`.
	Injected bool
	// Init is PID 1: "systemd" (the image's) or "kantel" (kantel-guest init's own, for an image without systemd).
	Init string
	// Trampoline, when set, is this agent's own executable: every command starts through its exec-command, which
	// gives it an ordinary OOM score before it becomes the command (see ExecCommandMain).
	Trampoline string
	// Mounts are the sandbox's read-only bucket mounts (POST /mounts); nil refuses them.
	Mounts *Mounts
	// UploadsDir is where uploads in parts are recorded (UploadsStateDir), so a later run of the agent removes their
	// staged files (RestoreUploads); "" records none.
	UploadsDir string
	// Workspace is where extractArchive makes its link; "" is /workspace.
	Workspace string
	// OutputDir is where commands run with an ID keep their whole output (OutputDir, output.go); empty keeps none.
	OutputDir string

	sshOnce    sync.Once
	ssh        *SSHServer
	expectOnce sync.Once
	expect     []string
	demandOnce sync.Once
	demand     *onDemand

	// configuration orders the host's changes of it. identify and sign replace how an identity and a signing key are applied
	// (tests); nil applies them to this guest.
	configuration configuration
	// mounting orders the sets of mounts it is given likewise.
	mounting configuration
	identify func(*Identity) error
	sign     func(*GitSigningConfig) error
	// trust is where the guest keeps what it trusts, and trustTool builds the rest of that from it: a test's, or, left empty,
	// the guest's (Handler).
	trust     trustStore
	trustTool string

	mu       sync.Mutex
	identity *Identity
	// upstream is the host proxy LocalProxyAddr forwards to (a string, host:port or "").
	upstream atomic.Value
	// commands are those run with an ID (commands.go).
	commands commands
	// uploads are files being written in parts (parts.go).
	uploads uploads
	// outputs orders the pruning of their kept output (output.go).
	outputs outputs
	// trimming is held while a trim of the disk runs (trimDisk): one at a time. stickyTrimming is held while a trim of a
	// sticky disk runs (trimSticky), likewise.
	trimming       sync.Mutex
	stickyTrimming sync.Mutex
}

func (s *Server) Handler() http.Handler {
	// Read at start, so a service left running with nothing connected (by an agent before this one) is stopped too.
	s.onDemand()
	// A sticky disk an earlier run of the agent left frozen: its lease ended with that run.
	thawLeftoverFreezes()
	if s.trust == (trustStore{}) {
		s.trust, s.trustTool = trustStore{EgressCAFile, SystemCABundle, EgressCARecord}, "update-ca-certificates"
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", s.health)
	mux.HandleFunc("GET /capabilities", s.capabilities)
	mux.HandleFunc("GET /stats", s.stats)
	mux.HandleFunc("GET /processes", s.processes)
	mux.HandleFunc("POST /identity", s.configuration.takes(identityWaits, s.setIdentity))
	configuring := s.configuration.takes(0, s.exec)
	mux.HandleFunc("POST /exec", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has(configuresQuery) {
			configuring(w, r)
			return
		}
		s.exec(w, r)
	})
	mux.HandleFunc("POST /exec/start", s.startCommand)
	mux.HandleFunc("GET /exec/{id}", s.commandStatus)
	mux.HandleFunc("POST /exec/{id}/kill", s.killCommand)
	mux.HandleFunc("GET /exec/{id}/output", s.commandOutput)
	mux.HandleFunc("POST /sync", s.sync)
	mux.HandleFunc("POST /disk/grow", s.growDisk)
	mux.HandleFunc("POST /disk/trim", s.trimDisk)
	mux.HandleFunc("GET /files", s.readFile)
	mux.HandleFunc("PUT /files", s.writeFile)
	mux.HandleFunc("PUT /files/new", s.writeNewFile)
	mux.HandleFunc("DELETE /files", s.deleteFile)
	mux.HandleFunc("GET /files/list", s.listFiles)
	mux.HandleFunc("POST /files/extract", s.extractArchive)
	mux.HandleFunc("PUT /files/part", s.writePart)
	mux.HandleFunc("DELETE /files/part", s.abortUpload)
	mux.HandleFunc("POST /files/complete", s.completeUpload)
	mux.HandleFunc("GET /ports/{port}", s.port)
	mux.HandleFunc("POST /mounts", s.mounting.takes(0, s.mounts))
	mux.HandleFunc("POST /bundles", s.mountBundles)
	mux.HandleFunc("POST /sticky", s.mountSticky)
	mux.HandleFunc("POST /sticky/freeze", s.freezeSticky)
	mux.HandleFunc("POST /sticky/thaw", s.thawSticky)
	mux.HandleFunc("POST /sticky/trim", s.trimSticky)
	mux.HandleFunc("POST /signing", s.configuration.takes(0, s.setSigning))
	mux.HandleFunc("POST /trust", s.configuration.takes(0, s.setTrust))
	return mux
}

// mounts makes the guest's read-only mounts the ones asked for ([]MountSpec), answering []MountResult.
func (s *Server) mounts(w http.ResponseWriter, r *http.Request) {
	if s.Mounts == nil {
		fail(w, http.StatusNotImplemented, errors.New("this guest agent has no mounts"))
		return
	}
	var specs []MountSpec
	if err := json.NewDecoder(r.Body).Decode(&specs); err != nil {
		fail(w, 400, err)
		return
	}
	writeJSON(w, 200, s.Mounts.Apply(r.Context(), specs))
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func fail(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, map[string]string{"error": err.Error()})
}

func (s *Server) sync(w http.ResponseWriter, _ *http.Request) {
	syscall.Sync()
	writeJSON(w, 200, map[string]bool{"ok": true})
}
