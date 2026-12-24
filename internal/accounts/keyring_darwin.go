//go:build darwin

package accounts

import (
	"bytes"
	"context"
	"fmt"
	"time"
)

func (m *Manager) readKeyringPlatform(ctx context.Context, service, account string) ([]byte, bool) {
	args := []string{"find-generic-password", "-s", service}
	if account != "" {
		args = append(args, "-a", account)
	}
	args = append(args, "-w")
	stdout, _, err := m.runDarwinSecurity(ctx, 4*time.Second, args...)
	if err != nil {
		return nil, false
	}
	out := bytes.TrimSpace(stdout)
	if len(out) == 0 {
		return nil, false
	}
	return out, true
}

func (m *Manager) writeKeyringPlatform(ctx context.Context, service, account string, raw []byte) error {
	payload := bytes.TrimSpace(raw)
	_, _, err := m.runDarwinSecurity(ctx, 4*time.Second, "add-generic-password", "-U", "-s", service, "-a", account, "-w", string(payload))
	if err != nil {
		return fmt.Errorf("security add-generic-password %s/%s: %w", service, account, err)
	}
	return nil
}
