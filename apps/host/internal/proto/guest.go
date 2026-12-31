package proto

// FeatureGuestFeatures (HOST_FEATURES.guestFeatures): sandbox.create takes CreateParams.GuestFeatures, refusing
// (ErrUnsupported, the sandbox deleted) one whose guest agent doesn't report each before anything is written into it,
// so another host's upgrade can ask of the microVM it makes here what this host's own upgrade asks. Reported by a host
// with the microVM tier.
const FeatureGuestFeatures = "guest-features"

// GuestFeatureRealTarget, in a guest agent's health (guest.Health.Features), says it extracts an archive with
// FileExtractParams.RealTarget into a real directory only, refusing a link at the target or above it. An agent from
// before it reports no features, and ignores RealTarget.
const GuestFeatureRealTarget = "extract-real-target"

// GuestFeatureFileParts, in a guest agent's health, says it takes files in parts (PUT /files/part, POST
// /files/complete, DELETE /files/part). One from before it answers those 404 or 405.
const GuestFeatureFileParts = "file-parts"

// GuestCapabilities is a guest agent's report on its image: what it is, and whether it has a desktop, a browser and
// Docker that Kantel can open. The compute API passes it on as a sandbox's capabilities.guest.
type GuestCapabilities struct {
	ReportedAt int64 `json:"reportedAt"`
	Agent      struct {
		Version string `json:"version"`
		// Injected: Kantel put the agent in at boot (any Linux image), rather than the image shipping it.
		Injected bool `json:"injected"`
	} `json:"agent"`
	OS struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Version string `json:"version,omitempty"`
	} `json:"os"`
	// Arch is uname -m's: x86_64 or aarch64.
	Arch string `json:"arch"`
	// Libc is "glibc", "musl" or "none".
	Libc string `json:"libc"`
	// Shell runs a command's string; empty: argv only.
	Shell string `json:"shell,omitempty"`
	// Init is PID 1: "systemd" (the image's) or "kantel" (the agent's own, for an image without systemd).
	Init    string       `json:"init"`
	Desktop GuestFeature `json:"desktop"`
	Browser GuestFeature `json:"browser"`
	// BrowserSurface: the browser alone, on a display of its own with a stream of just that display, apart from the
	// desktop (absent from an agent too old to say: no such surface).
	BrowserSurface GuestFeature `json:"browserSurface"`
	Docker         GuestDocker  `json:"docker"`
}

// GuestFeature is one thing an image has or lacks: what was found, or why it isn't there.
type GuestFeature struct {
	Available bool   `json:"available"`
	Detail    string `json:"detail,omitempty"`
	Reason    string `json:"reason,omitempty"`
}

// GuestDocker is Docker's GuestFeature, with whether /dev/kvm opens inside (nested virtualisation for containers).
type GuestDocker struct {
	GuestFeature
	KVM bool `json:"kvm"`
}
