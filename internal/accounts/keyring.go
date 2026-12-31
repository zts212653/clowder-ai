package accounts

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

var (
	errKeyringUnsupported = errors.New("os keyring not supported on this platform")
	disableHostKeychain   bool
)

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

func hasNonPrintableASCII(b []byte) bool {
	for _, c := range b {
		if c < 0x20 || c >= 0x7f {
			return true
		}
	}
	return false
}

// encodeDarwinSecurityPayload compacts valid JSON into single-line printable ASCII
// (escaping non-ASCII runes as \uXXXX) so macOS `security find-generic-password -w`
// always emits raw JSON instead of hex-encoding it for CLIs like Claude Code.
func encodeDarwinSecurityPayload(raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	var compact bytes.Buffer
	if json.Compact(&compact, trimmed) != nil {
		return trimmed
	}
	compacted := compact.Bytes()
	if !hasNonPrintableASCII(compacted) || !utf8.Valid(compacted) {
		return compacted
	}
	var out bytes.Buffer
	out.Grow(len(compacted) + 16)
	for _, u := range utf16.Encode([]rune(compact.String())) {
		if u >= 0x20 && u < 0x7f {
			out.WriteByte(byte(u))
		} else {
			fmt.Fprintf(&out, `\u%04x`, u)
		}
	}
	return out.Bytes()
}

// decodeDarwinSecurityPassword decodes `security find-generic-password -w` stdout.
// macOS `security -w` emits lowercase hex whenever a secret contains any non-printable
// ASCII byte (\n, \r, \t, or UTF-8); decode it back when it is valid JSON or go-keyring data.
func decodeDarwinSecurityPassword(stdout []byte) ([]byte, bool) {
	out := bytes.TrimSpace(stdout)
	if len(out) < 4 || len(out)%2 != 0 {
		return out, false
	}
	decoded, err := hex.DecodeString(string(out))
	if err != nil || !hasNonPrintableASCII(decoded) || !utf8.Valid(decoded) {
		return out, false
	}
	if trimmed := bytes.TrimSpace(decoded); len(trimmed) > 0 &&
		(((trimmed[0] == '{' || trimmed[0] == '[') && json.Valid(trimmed)) ||
			bytes.HasPrefix(trimmed, []byte("go-keyring-"))) {
		return trimmed, true
	}
	return out, false
}

// readDarwinKeychain is the single macOS Keychain generic-password reader.
func (m *Manager) readDarwinKeychain(ctx context.Context, service, account string) ([]byte, bool, bool) {
	service, account = strings.TrimSpace(service), strings.TrimSpace(account)
	if service == "" {
		return nil, false, false
	}
	args := []string{"find-generic-password", "-s", service}
	if account != "" {
		args = append(args, "-a", account)
	}
	stdout, _, err := m.runDarwinSecurity(ctx, 4*time.Second, append(args, "-w")...)
	if err != nil {
		return nil, false, false
	}
	out, fromHex := decodeDarwinSecurityPassword(stdout)
	return out, fromHex, len(out) > 0
}

// writeDarwinKeychain is the single macOS Keychain generic-password writer.
func (m *Manager) writeDarwinKeychain(ctx context.Context, service, account string, raw []byte) error {
	service, account = strings.TrimSpace(service), strings.TrimSpace(account)
	if service == "" || account == "" {
		return errors.New("keyring service and account are required")
	}
	payload := encodeDarwinSecurityPayload(raw)
	if len(payload) == 0 {
		return errors.New("keyring payload is empty")
	}
	if _, _, err := m.runDarwinSecurity(ctx, 4*time.Second, "add-generic-password", "-U", "-s", service, "-a", account, "-w", string(payload)); err != nil {
		return fmt.Errorf("security add-generic-password %s/%s: %w", service, account, err)
	}
	return nil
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
