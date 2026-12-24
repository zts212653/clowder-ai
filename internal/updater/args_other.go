//go:build !windows

package updater

// Windows launch scripts are only executed on Windows.
func windowsArgs([]string) string { panic("Windows command line on non-Windows platform") }
