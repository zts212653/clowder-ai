//go:build windows

package localserver

import (
	"fmt"
	"testing"

	"golang.org/x/sys/windows"
)

func TestIsAddrInUseWindowsErrors(t *testing.T) {
	t.Parallel()
	for err, want := range map[error]bool{
		windows.WSAEADDRINUSE: true,
		windows.WSAEACCES:     true,
		fmt.Errorf("wrapped: %w", windows.WSAEADDRINUSE): true,
		windows.WSAECONNREFUSED:                          false,
	} {
		if got := isAddrInUse(err); got != want {
			t.Fatalf("isAddrInUse(%v) = %v, want %v", err, got, want)
		}
	}
}
