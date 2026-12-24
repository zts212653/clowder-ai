//go:build !darwin && !linux && !windows

package updater

func isDesktopPIDAliveOS(_ int) bool            { return false }
func termDesktopPIDOS(_ int)                    {}
func killDesktopPIDOS(_ int)                    {}
func isDesktopLockHeldOS(_ string) (bool, bool) { return false, false }
