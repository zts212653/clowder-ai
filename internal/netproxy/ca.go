package netproxy

import (
	"bytes"
	"crypto/sha256"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// SystemCAMode controls how broadly Clowder propagates the OS system CA trust
// bundle to spawned child processes (plugins, agent CLIs, MCP servers, terminals).
type SystemCAMode string

const (
	// SystemCAModeSafe sets only additive / native-TLS variables
	// (NODE_EXTRA_CA_CERTS and UV_NATIVE_TLS=true), which never narrow public
	// root CA trust on any OS.
	SystemCAModeSafe SystemCAMode = "safe"

	// SystemCAModeAll additionally sets replacement-style CA bundle variables
	// (SSL_CERT_FILE, REQUESTS_CA_BUNDLE, PIP_CERT, CURL_CA_BUNDLE) so Python,
	// pip, httpx, requests, and OpenSSL CLIs also trust corporate/enterprise CAs.
	SystemCAModeAll SystemCAMode = "all"
)

const (
	envDisableSystemCA = "CLOWDER_DISABLE_SYSTEM_CA"
	envForceAllCA      = "CLOWDER_SYSTEM_CA_ALL"
)

var replacementCAEnvKeys = []string{
	"SSL_CERT_FILE",
	"REQUESTS_CA_BUNDLE",
	"PIP_CERT",
	"CURL_CA_BUNDLE",
}

type systemCAEnvStore interface {
	Getenv(key string) string
	Setenv(key, value string) error
	Unsetenv(key string) error
}

type osEnvStore struct{}

func (osEnvStore) Getenv(key string) string       { return os.Getenv(key) }
func (osEnvStore) Setenv(key, value string) error { return os.Setenv(key, value) }
func (osEnvStore) Unsetenv(key string) error      { return os.Unsetenv(key) }

type systemCAState struct {
	mu            sync.Mutex
	cachedPath    string
	cachedReady   bool
	managedValues map[string]string
}

var defaultSystemCA = &systemCAState{
	managedValues: make(map[string]string),
}

// InstallSystemCAEnv ensures the host process environment exposes the OS system
// CA trust bundle to child processes according to mode without ever overwriting
// variables explicitly configured by the user.
//
// Safe to call multiple times (e.g. Safe on startup, upgraded to All once an
// extension plugin requests full system CA propagation, or downgraded back to
// Safe if that plugin is disabled).
func InstallSystemCAEnv(mode SystemCAMode) {
	defaultSystemCA.apply(mode, osEnvStore{}, resolveSystemCABundlePath)
}

func (s *systemCAState) apply(mode SystemCAMode, env systemCAEnvStore, resolveBundle func() (string, error)) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if isEnvTruthy(env.Getenv(envDisableSystemCA)) {
		s.clearManagedLocked(env, nil)
		return
	}

	effective := normalizeSystemCAMode(mode)
	if isEnvTruthy(env.Getenv(envForceAllCA)) {
		effective = SystemCAModeAll
	}

	// Ensure UV_NATIVE_TLS=true (additive native OS trust store for uv/uvx).
	s.setIfUnmanagedOrEmptyLocked(env, "UV_NATIVE_TLS", "true")

	if !s.cachedReady {
		if resolveBundle != nil {
			if p, err := resolveBundle(); err == nil && strings.TrimSpace(p) != "" {
				s.cachedPath = strings.TrimSpace(p)
			}
		}
		s.cachedReady = true
	}

	if s.cachedPath == "" {
		return
	}

	// Always inject NODE_EXTRA_CA_CERTS (purely additive in all Node.js versions).
	s.setIfUnmanagedOrEmptyLocked(env, "NODE_EXTRA_CA_CERTS", s.cachedPath)

	if effective == SystemCAModeAll {
		for _, k := range replacementCAEnvKeys {
			s.setIfUnmanagedOrEmptyLocked(env, k, s.cachedPath)
		}
	} else {
		// Downgrade cleanly if previously elevated to SystemCAModeAll.
		s.clearManagedLocked(env, replacementCAEnvKeys)
	}
}

func (s *systemCAState) setIfUnmanagedOrEmptyLocked(env systemCAEnvStore, key, value string) {
	cur := strings.TrimSpace(env.Getenv(key))
	if cur != "" {
		// Only update if we own the current value; never clobber user config.
		managed, owned := s.managedValues[key]
		if !owned || cur != managed {
			return
		}
		if cur == value {
			return
		}
	}
	if err := env.Setenv(key, value); err == nil {
		s.managedValues[key] = value
	}
}

func (s *systemCAState) clearManagedLocked(env systemCAEnvStore, subset []string) {
	keys := subset
	if keys == nil {
		keys = make([]string, 0, len(s.managedValues))
		for k := range s.managedValues {
			keys = append(keys, k)
		}
	}
	for _, k := range keys {
		managed, owned := s.managedValues[k]
		if !owned {
			continue
		}
		if strings.TrimSpace(env.Getenv(k)) == managed {
			_ = env.Unsetenv(k)
		}
		delete(s.managedValues, k)
	}
}

func normalizeSystemCAMode(mode SystemCAMode) SystemCAMode {
	switch strings.ToLower(strings.TrimSpace(string(mode))) {
	case string(SystemCAModeAll):
		return SystemCAModeAll
	default:
		return SystemCAModeSafe
	}
}

func isEnvTruthy(raw string) bool {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// filterAndEncodeDERCerts validates DER-encoded certificates, drops expired ones,
// deduplicates by SHA-256 fingerprint, and encodes them as a single PEM bundle.
func filterAndEncodeDERCerts(ders [][]byte, now time.Time) ([]byte, int) {
	seen := make(map[[32]byte]struct{}, len(ders))
	var buf bytes.Buffer
	count := 0
	for _, der := range ders {
		if len(der) == 0 {
			continue
		}
		cert, err := x509.ParseCertificate(der)
		if err != nil {
			continue
		}
		if !now.IsZero() && now.After(cert.NotAfter) {
			continue
		}
		sum := sha256.Sum256(cert.Raw)
		if _, dup := seen[sum]; dup {
			continue
		}
		seen[sum] = struct{}{}
		_ = pem.Encode(&buf, &pem.Block{
			Type:  "CERTIFICATE",
			Bytes: cert.Raw,
		})
		count++
	}
	return buf.Bytes(), count
}

// filterAndEncodePEMCerts parses a multi-certificate PEM stream, filters expired
// entries, deduplicates by fingerprint, and returns a normalized PEM bundle.
func filterAndEncodePEMCerts(raw []byte, now time.Time) ([]byte, int) {
	var ders [][]byte
	rest := raw
	for len(rest) > 0 {
		var blk *pem.Block
		blk, rest = pem.Decode(rest)
		if blk == nil {
			break
		}
		if blk.Type == "CERTIFICATE" && len(blk.Bytes) > 0 {
			ders = append(ders, blk.Bytes)
		}
	}
	return filterAndEncodeDERCerts(ders, now)
}

func defaultCABundleCachePath() string {
	base, err := os.UserCacheDir()
	if err != nil || strings.TrimSpace(base) == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "clowder", "system-ca-bundle.pem")
}

// writeBundleIfChanged atomically writes data to target only when the on-disk
// contents differ, avoiding unnecessary disk writes on startup.
func writeBundleIfChanged(target string, data []byte) error {
	if len(data) == 0 {
		return fmt.Errorf("empty CA bundle")
	}
	if existing, err := os.ReadFile(target); err == nil && bytes.Equal(existing, data) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp.%d.%d", target, os.Getpid(), time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	if err := procutil.RenameWithRetry(tmp, target); err != nil {
		_ = procutil.Remove(target)
		if err2 := procutil.RenameWithRetry(tmp, target); err2 != nil {
			_ = procutil.Remove(tmp)
			return err2
		}
	}
	return nil
}
