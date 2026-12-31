package agent

import (
	"context"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
)

// confiner is what starts the host's VMs' Firecrackers confined, tried out in the directory trial.
func confiner(cfg Config, trial string) (*fc.Confiner, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	spool, _ := cfg.spool()
	return fc.NewConfiner(ctx, cfg.Firecracker, trial, spool, filepath.Join(cfg.Root, "snapshot-groups"))
}

// CheckConfinement adds doctor's check that this machine can run each VM's Firecracker confined, once there is one to
// try: advice, unless the config requires it.
func CheckConfinement(cfg Config, checks []hostinfo.Check) []hostinfo.Check {
	if kvm, _ := hostinfo.KVM(); !kvm || !cfg.RunsVMs() || !fileExists(cfg.Firecracker) {
		return checks
	}
	return append(checks, checkConfinement(cfg))
}

// TryConfinement is why this machine can't run each VM's Firecracker confined, or nil when it can: tried beside a
// running host, with the config's Firecracker.
func TryConfinement(cfg Config) error {
	trial, err := os.MkdirTemp(cfg.Root, "vmm-doctor-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(trial)
	// Without the spool, which is the running host's.
	cfg.SpoolMaxMiB = -1
	_, err = confiner(cfg, trial)
	return err
}

func checkConfinement(cfg Config) hostinfo.Check {
	c := hostinfo.Check{Name: "confined VMs", State: hostinfo.StateUnknown, Required: cfg.RequireConfinedVMs}
	if os.Geteuid() != 0 {
		c.Detail = "needs root to try"
		return c
	}
	if err := TryConfinement(cfg); err != nil {
		c.State, c.Detail = hostinfo.StateFail, "each VM's Firecracker runs as kantel-host's own user: "+err.Error()
		if cfg.RequireConfinedVMs {
			c.Detail = "kantel-host won't start, as requireConfinedVMs is set: " + err.Error()
		}
		return c
	}
	c.State, c.OK, c.Detail = hostinfo.StateOK, true, "each VM's Firecracker runs as a user of its own, seeing only its VM's files"
	return c
}
