//go:build !windows

package updater

// NotifyWindowsShellIconUpdated is a no-op outside Windows.
func NotifyWindowsShellIconUpdated(string) {}

func notifyWindowsShellIconUpdated(string) {}
