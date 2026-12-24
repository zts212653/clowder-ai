//go:build windows

package i18n

import (
	"testing"
	"time"
)

func TestDetectOSLocaleWindowsNative(t *testing.T) {
	t.Parallel()
	start := time.Now()
	tag := detectOSLocale()
	elapsed := time.Since(start)
	if tag == "" {
		t.Fatal("detectOSLocale() returned empty string on Windows")
	}
	loc, ok := ParseSystemLocaleTag(tag)
	if !ok {
		t.Fatalf("detectOSLocale() = %q is not a valid locale tag", tag)
	}
	t.Logf("Windows detectOSLocale() = %q -> %q in %v", tag, loc, elapsed)
	if elapsed > 200*time.Millisecond {
		t.Fatalf("native Windows locale detection too slow: %v", elapsed)
	}
}
