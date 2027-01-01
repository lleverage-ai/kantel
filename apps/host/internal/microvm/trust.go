package microvm

import (
	"context"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// SetTrust has a running sandbox's guest trust certPEM and no other certificate of Kantel's (guest.Client.SetTrust). It
// waits for the guest without the sandbox's lock. A guest agent from before POST /trust is unsupported, with nothing done.
func (m *Manager) SetTrust(ctx context.Context, id, certPEM string, trusted func()) error {
	client, err := m.running(id)
	if err != nil {
		return err
	}
	err = client.SetTrust(ctx, certPEM, trusted)
	if guest.IsUnknownRoute(err) {
		return &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox's guest agent predates setting what its guest trusts"}
	}
	return err
}
