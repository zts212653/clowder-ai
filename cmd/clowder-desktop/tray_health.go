package main

// resolveEffectiveStartHidden decides whether the main window may start hidden.
// A hidden launch only makes sense when the system tray is actually usable:
// hiding a window that has no reachable tray icon leaves the user with no way
// to bring it back. When startHidden was requested but the tray check fails,
// the window must start visible instead.
func resolveEffectiveStartHidden(requested bool, checkTray func() (bool, string)) (startHidden bool, unavailableReason string) {
	if !requested {
		return false, ""
	}
	if checkTray == nil {
		return true, ""
	}
	if ok, reason := checkTray(); !ok {
		if reason == "" {
			reason = "system tray unavailable"
		}
		return false, reason
	}
	return true, ""
}
