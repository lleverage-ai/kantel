package microvm

import (
	"fmt"
	"runtime"
	"strconv"
	"strings"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// DefaultSizes are the shapes a host offers unless configured otherwise. Every microVM runs the desktop, whose
// stream (Selkies, H.264 on the CPU) takes about a core while the screen changes and saturates 2 vCPUs at 1080p, so
// the default has 4. vCPUs aren't reserved (the scheduler counts memory and disk), so this costs no density.
var DefaultSizes = []proto.Size{
	{Name: "small", VCPUs: 1, MemoryMiB: 1024, DiskGiB: 10},
	{Name: "default", VCPUs: 4, MemoryMiB: 2048, DiskGiB: 20},
	{Name: "large", VCPUs: 4, MemoryMiB: 8192, DiskGiB: 50},
}

// A custom size is a shape off the named sizes, named custom-<vcpus>c-<memoryMiB>m-<diskGiB>g (such as
// custom-5c-8192m-60g); names starting custom- are kept for them. It cold-boots: the host keeps no template or warm
// pool for it.
const (
	customPrefix       = "custom-"
	maxCustomVCPUs     = 32
	minCustomMemoryMiB = 128
	maxCustomDiskGiB   = 4096
	// DefaultMaxDiskGiB is the most disk a create may ask for unless the operator sets MaxDiskGiB.
	DefaultMaxDiskGiB = 1024
)

// DiskLimits are the disk a create may ask for a custom shape: minGiB and maxGiB where set, else at least the
// smallest named size's (the disk the shared templates are made with, so a smaller one would cold-boot) and at most
// DefaultMaxDiskGiB, both within 1 to 4096 GiB and the least never above the most.
func DiskLimits(sizes []proto.Size, minGiB, maxGiB int) proto.DiskLimits {
	if minGiB <= 0 {
		for _, s := range sizes {
			if s.DiskGiB > 0 && (minGiB <= 0 || s.DiskGiB < minGiB) {
				minGiB = s.DiskGiB
			}
		}
	}
	if maxGiB <= 0 {
		maxGiB = DefaultMaxDiskGiB
	}
	maxGiB = min(max(maxGiB, 1), maxCustomDiskGiB)
	minGiB = min(max(minGiB, 1), maxGiB)
	return proto.DiskLimits{MinGiB: minGiB, MaxGiB: maxGiB}
}

// CustomSizeName is the size name of a custom shape.
func CustomSizeName(vcpus, memoryMiB, diskGiB int) string {
	return fmt.Sprintf("%s%dc-%dm-%dg", customPrefix, vcpus, memoryMiB, diskGiB)
}

// isCustom says a size name is a custom shape's, not one of the host's named sizes.
func isCustom(name string) bool {
	return strings.HasPrefix(name, customPrefix)
}

// parseCustomSize reads a name as CustomSizeName writes it; ok is false for anything else (signs, leading zeros,
// other units).
func parseCustomSize(name string) (vcpus, memoryMiB, diskGiB int, ok bool) {
	rest, found := strings.CutPrefix(name, customPrefix)
	if !found {
		return 0, 0, 0, false
	}
	parts := strings.Split(rest, "-")
	if len(parts) != 3 {
		return 0, 0, 0, false
	}
	var n [3]int
	for i, unit := range []string{"c", "m", "g"} {
		digits, found := strings.CutSuffix(parts[i], unit)
		if !found || digits == "" || len(digits) > 9 {
			return 0, 0, 0, false
		}
		for _, r := range digits {
			if r < '0' || r > '9' {
				return 0, 0, 0, false
			}
		}
		v, err := strconv.Atoi(digits)
		if err != nil {
			return 0, 0, 0, false
		}
		n[i] = v
	}
	// One name per shape: custom-05c-... isn't custom-5c-....
	if CustomSizeName(n[0], n[1], n[2]) != name {
		return 0, 0, 0, false
	}
	return n[0], n[1], n[2], true
}

func (m *Manager) size(name string) (proto.Size, error) {
	if name == "" {
		name = "default"
	}
	for _, s := range m.cfg.Sizes {
		if s.Name == name {
			return s, nil
		}
	}
	if vcpus, memoryMiB, diskGiB, ok := parseCustomSize(name); ok {
		maxVCPUs := min(maxCustomVCPUs, runtime.NumCPU())
		maxMemoryMiB := 1 << 20
		if m.hostMemoryMiB > 0 {
			maxMemoryMiB = int(min(m.hostMemoryMiB, 1<<20))
		}
		if vcpus < 1 || vcpus > maxVCPUs || memoryMiB < minCustomMemoryMiB || memoryMiB > maxMemoryMiB || diskGiB < 1 || diskGiB > maxCustomDiskGiB {
			return proto.Size{}, &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("a custom size on this host is 1 to %d vCPUs, %d to %d MiB of memory and 1 to %d GiB of disk", maxVCPUs, minCustomMemoryMiB, maxMemoryMiB, maxCustomDiskGiB)}
		}
		return proto.Size{Name: name, VCPUs: vcpus, MemoryMiB: memoryMiB, DiskGiB: diskGiB}, nil
	}
	return proto.Size{}, &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("no size %q on this host", name)}
}

// createSize is the size a create asks for: a named one (p.Size), or a custom shape, whose disk must be within the
// host's DiskLimits unless it is a named size's.
func (m *Manager) createSize(p proto.CreateParams) (proto.Size, error) {
	sizeName := p.Size
	if sizeName == "" && (p.VCPUs != 0 || p.MemoryMiB != 0 || p.DiskGiB != 0) {
		if p.VCPUs <= 0 || p.MemoryMiB <= 0 || p.DiskGiB <= 0 {
			return proto.Size{}, &proto.Error{Code: proto.ErrInvalid, Message: "a custom size needs vcpus, memoryMiB and diskGiB"}
		}
		if err := m.checkDisk(p.DiskGiB); err != nil {
			return proto.Size{}, err
		}
		sizeName = CustomSizeName(p.VCPUs, p.MemoryMiB, p.DiskGiB)
	}
	size, err := m.size(sizeName)
	if err != nil || p.From == "" {
		return size, err
	}
	return m.restoreSize(p.From, size), nil
}

// restoreSize is the size a sandbox made from snapshot from is: a snapshot holding memory restores only into the
// machine it was taken of, so a size of that machine's vCPUs and memory is the snapshot's own, under its own name,
// whatever name the control plane gave it (another size of the same numbers, or a custom shape whose disk differs). Any
// other size stays as asked, for startOf to refuse.
func (m *Manager) restoreSize(from string, size proto.Size) proto.Size {
	unhold := m.holdBases()
	snap, err := m.readSnapshot(from)
	unhold()
	if err != nil || !snap.Memory || snap.Size == size.Name {
		return size
	}
	own, err := m.size(snap.Size)
	if err != nil || own.VCPUs != size.VCPUs || own.MemoryMiB != size.MemoryMiB {
		return size
	}
	return own
}

// DiskLimits are the disk a create may ask for a custom shape on this host.
func (m *Manager) DiskLimits() proto.DiskLimits {
	return DiskLimits(m.cfg.Sizes, m.cfg.MinDiskGiB, m.cfg.MaxDiskGiB)
}

// checkDisk refuses a custom shape's disk outside the host's DiskLimits, unless a named size has it (a control plane
// from before disks were chosen asks for a named size's disk with a custom vCPU count and memory).
func (m *Manager) checkDisk(diskGiB int) error {
	for _, s := range m.cfg.Sizes {
		if s.DiskGiB == diskGiB {
			return nil
		}
	}
	if l := m.DiskLimits(); diskGiB < l.MinGiB || diskGiB > l.MaxGiB {
		return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("a microVM's disk on this host is %d to %d GiB", l.MinGiB, l.MaxGiB)}
	}
	return nil
}
