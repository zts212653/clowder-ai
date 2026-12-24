//go:build windows

package netproxy

import (
	"testing"
	"time"
)

func TestCollectWindowsSystemCertsDER_ReturnsValidCerts(t *testing.T) {
	t.Parallel()
	ders := collectWindowsSystemCertsDER()
	if len(ders) == 0 {
		t.Fatalf("expected at least one certificate from Windows ROOT/CA stores")
	}
	pemBytes, count := filterAndEncodeDERCerts(ders, time.Now())
	if count == 0 || len(pemBytes) == 0 {
		t.Fatalf("expected non-empty filtered PEM bundle from Windows stores")
	}
}
