//go:build windows

package netproxy

import (
	"net/url"
	"testing"
)

func TestDetectSystemProxyWindowsDoesNotPanic(t *testing.T) {
	t.Parallel()
	u, _ := url.Parse("https://api.github.com/repos/meow-club/clowder-ai-air/releases/latest")
	got, err := DetectSystemProxy(u)
	if err != nil {
		t.Fatalf("DetectSystemProxy returned unexpected error: %v", err)
	}
	t.Logf("Windows detected system proxy for github: %v", got)
}
