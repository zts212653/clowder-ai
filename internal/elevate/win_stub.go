//go:build !windows

package elevate

import "context"

func defaultLauncher() Launcher { return nil }

// RunHelper is only implemented on Windows.
func RunHelper(_ context.Context, _ string) error {
	return ErrUnsupported
}
