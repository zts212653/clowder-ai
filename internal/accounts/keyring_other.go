//go:build !windows && !darwin

package accounts

import "context"

func (m *Manager) readKeyringPlatform(_ context.Context, _, _ string) ([]byte, bool) {
	return nil, false
}

func (m *Manager) writeKeyringPlatform(_ context.Context, _, _ string, _ []byte) error {
	return errKeyringUnsupported
}
