package agent

// forgetSandbox lets go of what the host keeps of a sandbox it has deleted: its protected values, its signing key, its
// egress CA, its egress revision floor and its commands.
func (h *Host) forgetSandbox(id string) {
	h.forgetSecrets(id)
	h.forgetSigning(id)
	if h.cas != nil {
		_ = h.cas.Forget(id)
	}
	h.forgetFloor(id)
	h.runs.forget(id)
}
