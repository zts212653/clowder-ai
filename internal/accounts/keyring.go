package accounts

import (
	"context"
	"errors"
	"runtime"
	"strings"
	"time"
)

var errKeyringUnsupported = errors.New("os keyring not supported on this platform")

// readKeyring retrieves a secret stored in the host OS credential store for (service, account).
// It is strictly gated by m.allowKeychain so unit tests never leak into the developer's host store.
func (m *Manager) readKeyring(ctx context.Context, service, account string) ([]byte, bool) {
	service = strings.TrimSpace(service)
	account = strings.TrimSpace(account)
	if service == "" || !m.allowKeychain {
		return nil, false
	}
	if m.keyringReadFn != nil {
		return m.keyringReadFn(ctx, service, account)
	}
	return m.readKeyringPlatform(ctx, service, account)
}

// writeKeyring saves a secret into the host OS credential store for (service, account).
func (m *Manager) writeKeyring(ctx context.Context, service, account string, raw []byte) error {
	service = strings.TrimSpace(service)
	account = strings.TrimSpace(account)
	if service == "" || account == "" {
		return errors.New("keyring service and account are required")
	}
	if !m.allowKeychain {
		return errKeyringUnsupported
	}
	if m.keyringWriteFn != nil {
		return m.keyringWriteFn(ctx, service, account, raw)
	}
	return m.writeKeyringPlatform(ctx, service, account, raw)
}

// runDarwinSecurity invokes macOS `security` strictly gated by m.allowKeychain so
// no driver (Codex, Claude, Antigravity, or future CLIs) can bypass the test guard.
func (m *Manager) runDarwinSecurity(ctx context.Context, timeout time.Duration, args ...string) ([]byte, []byte, error) {
	if runtime.GOOS != "darwin" || !m.allowKeychain {
		return nil, nil, errKeyringUnsupported
	}
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	return m.runCmdFn(tctx, "", nil, "security", args...)
}

// isolatedHomeEnv returns an environment override map that isolates user home directories
// across both Unix (HOME) and Windows (USERPROFILE + HOME) for Go/Node CLIs.
func isolatedHomeEnv(dir string, extra map[string]string) map[string]string {
	env := make(map[string]string, len(extra)+2)
	env["HOME"] = dir
	if runtime.GOOS == "windows" {
		env["USERPROFILE"] = dir
	}
	for k, v := range extra {
		env[k] = v
	}
	return env
}
