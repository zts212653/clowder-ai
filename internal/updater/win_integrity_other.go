//go:build !windows

package updater

// EnsureWindowsInstallIntegrity is a no-op on non-Windows platforms.
func EnsureWindowsInstallIntegrity(_ ...string) error {
	return nil
}
