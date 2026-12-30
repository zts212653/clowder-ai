//go:build darwin

package accounts

import "context"

func (m *Manager) readKeyringPlatform(ctx context.Context, service, account string) ([]byte, bool) {
	out, _, ok := m.readDarwinKeychain(ctx, service, account)
	return out, ok
}

func (m *Manager) writeKeyringPlatform(ctx context.Context, service, account string, raw []byte) error {
	return m.writeDarwinKeychain(ctx, service, account, raw)
}
