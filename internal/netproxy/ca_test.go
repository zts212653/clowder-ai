package netproxy

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type memEnvStore struct {
	vals map[string]string
}

func newMemEnvStore(init map[string]string) *memEnvStore {
	m := make(map[string]string, len(init))
	for k, v := range init {
		m[k] = v
	}
	return &memEnvStore{vals: m}
}

func (m *memEnvStore) Getenv(k string) string { return m.vals[k] }
func (m *memEnvStore) Setenv(k, v string) error {
	m.vals[k] = v
	return nil
}
func (m *memEnvStore) Unsetenv(k string) error {
	delete(m.vals, k)
	return nil
}

func mustMakeTestCertDER(t *testing.T, cn string, notBefore, notAfter time.Time) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: cn},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatalf("create cert: %v", err)
	}
	return der
}

func TestFilterAndEncodeDERCerts_FiltersExpiredAndDeduplicates(t *testing.T) {
	t.Parallel()
	now := time.Now()
	valid := mustMakeTestCertDER(t, "Valid Corporate CA", now.Add(-time.Hour), now.Add(24*time.Hour))
	expired := mustMakeTestCertDER(t, "Expired Corporate CA", now.Add(-48*time.Hour), now.Add(-time.Hour))

	pemOut, count := filterAndEncodeDERCerts([][]byte{valid, expired, valid, []byte("corrupt")}, now)
	if count != 1 {
		t.Fatalf("expected 1 unique non-expired cert, got %d", count)
	}
	// Round-trip through PEM filter too.
	pemOut2, count2 := filterAndEncodePEMCerts(append(pemOut, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: expired})...), now)
	if count2 != 1 || len(pemOut2) == 0 {
		t.Fatalf("expected 1 cert after PEM round-trip, got %d", count2)
	}
}

func TestSystemCAState_SafeUpgradeDowngradeAndRespectsUserEnv(t *testing.T) {
	env := newMemEnvStore(map[string]string{
		"SSL_CERT_FILE": "/user/custom/ca.pem",
	})
	st := &systemCAState{managedValues: make(map[string]string)}
	resolveCalls := 0
	resolver := func() (string, error) {
		resolveCalls++
		return "/cache/clowder/system-ca-bundle.pem", nil
	}

	// 1. Safe mode: sets NODE_EXTRA_CA_CERTS and UV_NATIVE_TLS only; preserves user SSL_CERT_FILE.
	st.apply(SystemCAModeSafe, env, resolver)
	if env.Getenv("NODE_EXTRA_CA_CERTS") != "/cache/clowder/system-ca-bundle.pem" {
		t.Fatalf("expected NODE_EXTRA_CA_CERTS set, got %q", env.Getenv("NODE_EXTRA_CA_CERTS"))
	}
	if env.Getenv("UV_NATIVE_TLS") != "true" {
		t.Fatalf("expected UV_NATIVE_TLS=true, got %q", env.Getenv("UV_NATIVE_TLS"))
	}
	if env.Getenv("REQUESTS_CA_BUNDLE") != "" || env.Getenv("PIP_CERT") != "" || env.Getenv("CURL_CA_BUNDLE") != "" {
		t.Fatalf("safe mode must not set replacement CA env vars: %+v", env.vals)
	}
	if env.Getenv("SSL_CERT_FILE") != "/user/custom/ca.pem" {
		t.Fatalf("must preserve user SSL_CERT_FILE, got %q", env.Getenv("SSL_CERT_FILE"))
	}

	// 2. Upgrade to All mode: sets remaining replacement vars without clobbering user SSL_CERT_FILE.
	st.apply(SystemCAModeAll, env, resolver)
	if resolveCalls != 1 {
		t.Fatalf("expected resolver cached after first call, got %d", resolveCalls)
	}
	if env.Getenv("SSL_CERT_FILE") != "/user/custom/ca.pem" {
		t.Fatalf("must still preserve user SSL_CERT_FILE, got %q", env.Getenv("SSL_CERT_FILE"))
	}
	for _, k := range []string{"REQUESTS_CA_BUNDLE", "PIP_CERT", "CURL_CA_BUNDLE"} {
		if env.Getenv(k) != "/cache/clowder/system-ca-bundle.pem" {
			t.Fatalf("expected %s set in all mode, got %q", k, env.Getenv(k))
		}
	}

	// 3. Downgrade back to Safe: unsets only Clowder-managed replacement vars, keeps user SSL_CERT_FILE.
	st.apply(SystemCAModeSafe, env, resolver)
	if env.Getenv("SSL_CERT_FILE") != "/user/custom/ca.pem" {
		t.Fatalf("downgrade must not unset user SSL_CERT_FILE, got %q", env.Getenv("SSL_CERT_FILE"))
	}
	for _, k := range []string{"REQUESTS_CA_BUNDLE", "PIP_CERT", "CURL_CA_BUNDLE"} {
		if env.Getenv(k) != "" {
			t.Fatalf("downgrade should clear managed %s, got %q", k, env.Getenv(k))
		}
	}
	if env.Getenv("NODE_EXTRA_CA_CERTS") != "/cache/clowder/system-ca-bundle.pem" {
		t.Fatalf("downgrade must keep NODE_EXTRA_CA_CERTS")
	}

	// 4. Disable switch clears all Clowder-managed keys while keeping user keys intact.
	_ = env.Setenv(envDisableSystemCA, "1")
	st.apply(SystemCAModeAll, env, resolver)
	if env.Getenv("NODE_EXTRA_CA_CERTS") != "" || env.Getenv("UV_NATIVE_TLS") != "" {
		t.Fatalf("disable switch should clear managed env vars: %+v", env.vals)
	}
	if env.Getenv("SSL_CERT_FILE") != "/user/custom/ca.pem" {
		t.Fatalf("disable switch must preserve user SSL_CERT_FILE")
	}
}

func TestSystemCAState_ForceAllEnvOverridesSafeMode(t *testing.T) {
	t.Parallel()
	env := newMemEnvStore(map[string]string{
		envForceAllCA: "true",
	})
	st := &systemCAState{managedValues: make(map[string]string)}
	st.apply(SystemCAModeSafe, env, func() (string, error) { return "/tmp/ca.pem", nil })
	for _, k := range []string{"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "PIP_CERT", "CURL_CA_BUNDLE"} {
		if env.Getenv(k) != "/tmp/ca.pem" {
			t.Fatalf("expected %s=/tmp/ca.pem when %s=true, got %q", k, envForceAllCA, env.Getenv(k))
		}
	}
}

func TestWriteBundleIfChanged_Idempotent(t *testing.T) {
	t.Parallel()
	tmp := filepath.Join(t.TempDir(), "clowder", "system-ca-bundle.pem")
	data := []byte("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n")
	if err := writeBundleIfChanged(tmp, data); err != nil {
		t.Fatalf("first write: %v", err)
	}
	st1, err := os.Stat(tmp)
	if err != nil {
		t.Fatalf("stat after first write: %v", err)
	}
	if err := writeBundleIfChanged(tmp, data); err != nil {
		t.Fatalf("second idempotent write: %v", err)
	}
	st2, err := os.Stat(tmp)
	if err != nil {
		t.Fatalf("stat after second write: %v", err)
	}
	if !st1.ModTime().Equal(st2.ModTime()) {
		t.Fatalf("expected unchanged file not to be rewritten")
	}
}
