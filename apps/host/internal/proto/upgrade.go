package proto

// FeatureIsolateUpgrade (HOST_FEATURES.isolateUpgrade): the host takes sandbox.upgrade (CreateParams, Tier "microvm"):
// it makes a microVM with an isolate's sandbox ID, as sandbox.create would make it, puts the isolate's /workspace files
// in it at UpgradeWorkspace (from its own blob store, never through Kantel) with /workspace a link to them, and lets the
// isolate go only once the microVM runs with them. A failure leaves the isolate as it was. Answered with the microVM's
// SandboxInfo and Moved. Reported by a host that runs both tiers.
const FeatureIsolateUpgrade = "isolate-upgrade"

// FeatureIsolateUpgradeFrom (HOST_FEATURES.isolateUpgradeFrom): sandbox.upgrade also takes From, one of the host's
// microVM snapshots, or Template, and starts the microVM from it as sandbox.create would (a snapshot's memory
// restored), the isolate's files laid over what it has at UpgradeWorkspace, only by a guest agent that reports
// GuestFeatureRealTarget. Reported with FeatureIsolateUpgrade.
const FeatureIsolateUpgradeFrom = "isolate-upgrade-from"

// FeatureIsolateFreeze (HOST_FEATURES.isolateFreeze): the host takes sandbox.upgrade.freeze and sandbox.upgrade.thaw
// (UpgradeRef) for its isolates, so Kantel can copy one version of an isolate's files to a microVM on another host
// while nothing writes to them. Reported by a host with the isolate tier.
const FeatureIsolateFreeze = "isolate-freeze"

// UpgradeParams is sandbox.upgrade's: the microVM's create params (Tier "microvm"), and Kantel's ID for the upgrade.
// The host does one upgrade per OperationID: sent again (an answer lost), it answers the first's outcome.
type UpgradeParams struct {
	CreateParams
	OperationID string `json:"operationId"`
}

// UpgradeRef is sandbox.upgrade.freeze's, .thaw's and .settle's params: an upgrade of a sandbox by its operation ID.
// WaitMs, for a freeze, is how long it waits for a command or write under way to end (default 2 minutes).
type UpgradeRef struct {
	SandboxID   string `json:"sandboxId"`
	OperationID string `json:"operationId"`
	WaitMs      int64  `json:"waitMs,omitempty"`
}

// UpgradeOutcome is sandbox.upgrade.settle's answer: "done" with the microVM, or "failed" (rolled back: the isolate
// as it was, any microVM made for it deleted), with why. Settling waits for the upgrade if it is under way, and an
// upgrade the host never saw is settled failed, so it can't start after.
type UpgradeOutcome struct {
	State   string       `json:"state"`
	Sandbox *SandboxInfo `json:"sandbox,omitempty"`
	Error   string       `json:"error,omitempty"`
}

// UpgradeWorkspace is where an upgraded isolate's /workspace files are in its microVM.
const UpgradeWorkspace = "/home/user/workspace"

// Moved is what an upgrade (sandbox.upgrade) moved into the microVM: its entries (files, links and directories) and
// its files' bytes.
type Moved struct {
	Files int   `json:"files"`
	Bytes int64 `json:"bytes"`
}
