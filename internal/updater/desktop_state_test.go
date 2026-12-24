package updater

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func withMockDesktopStateOps(t *testing.T) {
	t.Helper()
	withMockDesktopOps(t)
	origAlive := desktopPIDAliveFn
	origTermPID := desktopTermPIDFn
	origKillPID := desktopKillPIDFn
	origLockHeld := desktopLockHeldFn
	t.Cleanup(func() {
		desktopPIDAliveFn = origAlive
		desktopTermPIDFn = origTermPID
		desktopKillPIDFn = origKillPID
		desktopLockHeldFn = origLockHeld
	})
}

func TestDesktopStateRoundTripAndOwnerRemove(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")

	if err := WriteDesktopState(dbPath, 4242, "v2.1.1"); err != nil {
		t.Fatalf("WriteDesktopState: %v", err)
	}
	st, err := ReadDesktopState(dbPath)
	if err != nil {
		t.Fatalf("ReadDesktopState: %v", err)
	}
	if st.PID != 4242 || st.Version != "v2.1.1" || st.DataPath != dbPath {
		t.Fatalf("unexpected DesktopState: %+v", st)
	}

	// Non-owner must not remove state.
	RemoveDesktopStateIfOwner(dbPath, 9999)
	if _, err := ReadDesktopState(dbPath); err != nil {
		t.Fatalf("non-owner unexpectedly removed desktop.json: %v", err)
	}

	// Owner removes cleanly.
	RemoveDesktopStateIfOwner(dbPath, 4242)
	if _, err := ReadDesktopState(dbPath); !os.IsNotExist(err) {
		t.Fatalf("expected desktop.json removed by owner, got err=%v", err)
	}
}

func TestKeepBackendOnQuitMarkerLifecycleAndExpiry(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()

	if IsKeepBackendOnQuitActive(dir) || TakeKeepBackendOnQuit(dir) {
		t.Fatal("expected inactive marker in empty dir")
	}

	if err := MarkKeepBackendOnQuit(dir); err != nil {
		t.Fatalf("MarkKeepBackendOnQuit: %v", err)
	}
	if !IsKeepBackendOnQuitActive(dir) {
		t.Fatal("expected active marker after MarkKeepBackendOnQuit")
	}
	// Non-destructive read must preserve marker for subsequent Take.
	if !TakeKeepBackendOnQuit(dir) {
		t.Fatal("expected TakeKeepBackendOnQuit to consume fresh marker")
	}
	if IsKeepBackendOnQuitActive(dir) || TakeKeepBackendOnQuit(dir) {
		t.Fatal("expected marker consumed after TakeKeepBackendOnQuit")
	}

	// Explicit Clear removes marker.
	if err := MarkKeepBackendOnQuit(dir); err != nil {
		t.Fatalf("MarkKeepBackendOnQuit: %v", err)
	}
	ClearKeepBackendOnQuit(dir)
	if IsKeepBackendOnQuitActive(dir) {
		t.Fatal("expected ClearKeepBackendOnQuit to remove marker")
	}

	// Stale marker must be ignored.
	stale, _ := json.Marshal(keepBackendMarker{At: time.Now().Add(-5 * time.Minute)})
	if err := os.WriteFile(filepath.Join(dir, keepBackendOnQuitFileName), stale, 0o600); err != nil {
		t.Fatalf("write stale marker: %v", err)
	}
	if IsKeepBackendOnQuitActive(dir) {
		t.Fatal("expected expired marker to report inactive")
	}
	if TakeKeepBackendOnQuit(dir) {
		t.Fatal("expected expired marker to return false on Take")
	}
}

// serial: mutates package-level desktop lifecycle hooks via withMockDesktopStateOps
func TestStopRunningDesktopForDataTargetsExactPIDAndNeverCallsGlobalPkill(t *testing.T) {
	withMockDesktopStateOps(t)

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	if err := WriteDesktopState(dbPath, 23176, "v2.1.0-11"); err != nil {
		t.Fatalf("WriteDesktopState: %v", err)
	}

	// Simulate draining legacy clowder-desktop processes still running globally.
	desktopRunningFn = func() bool { return true }
	globalTermCalled := 0
	globalKillCalled := 0
	desktopTermFn = func() { globalTermCalled++ }
	desktopKillFn = func() { globalKillCalled++ }
	desktopGracefulQuitFn = func() {}

	alive := true
	var termedPIDs, killedPIDs []int
	desktopPIDAliveFn = func(pid int) bool {
		return pid == 23176 && alive
	}
	desktopTermPIDFn = func(pid int) {
		termedPIDs = append(termedPIDs, pid)
	}
	desktopKillPIDFn = func(pid int) {
		killedPIDs = append(killedPIDs, pid)
		if pid == 23176 {
			alive = false
		}
	}

	StopRunningDesktopForData(dbPath)

	if globalTermCalled != 0 || globalKillCalled != 0 {
		t.Fatalf("must NEVER call global pkill when targeting exact PID; got globalTerm=%d globalKill=%d", globalTermCalled, globalKillCalled)
	}
	if len(termedPIDs) != 1 || termedPIDs[0] != 23176 {
		t.Fatalf("expected termPID([23176]), got %v", termedPIDs)
	}
	if len(killedPIDs) != 1 || killedPIDs[0] != 23176 {
		t.Fatalf("expected killPID([23176]), got %v", killedPIDs)
	}
}

// serial: mutates package-level desktop lifecycle hooks via withMockDesktopStateOps
func TestStopRunningDesktopForDataLegacyLockFallbackProtectsDrainingPredecessors(t *testing.T) {
	withMockDesktopStateOps(t)

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	// No desktop.json (upgrading from a pre-fix desktop binary), but draining legacy
	// clowder-desktop processes are still running in the background.
	desktopRunningFn = func() bool { return true }
	globalTermCalled := 0
	globalKillCalled := 0
	desktopTermFn = func() { globalTermCalled++ }
	desktopKillFn = func() { globalKillCalled++ }

	// Case 1: desktop.lock is NOT held (only draining predecessors remain) -> no-op.
	gracefulCalled := 0
	desktopGracefulQuitFn = func() { gracefulCalled++ }
	desktopLockHeldFn = func(_ string) (bool, bool) { return false, true }

	if IsDesktopRunningForData(dbPath) {
		t.Fatal("expected IsDesktopRunningForData=false when desktop.lock is unlocked")
	}
	StopRunningDesktopForData(dbPath)
	if gracefulCalled != 0 || globalTermCalled != 0 || globalKillCalled != 0 {
		t.Fatalf("expected no stop calls when only draining predecessors remain; got graceful=%d term=%d kill=%d",
			gracefulCalled, globalTermCalled, globalKillCalled)
	}

	// Case 2: desktop.lock IS held by foreground legacy shell -> graceful quit releases lock,
	// must NEVER escalate to global pkill even while pgrep would still see draining predecessors.
	lockHeld := true
	desktopLockHeldFn = func(_ string) (bool, bool) { return lockHeld, true }
	desktopGracefulQuitFn = func() {
		gracefulCalled++
		lockHeld = false
	}

	StopRunningDesktopForData(dbPath)
	if gracefulCalled != 1 || globalTermCalled != 0 || globalKillCalled != 0 {
		t.Fatalf("expected graceful=1 globalTerm=0 globalKill=0, got graceful=%d term=%d kill=%d",
			gracefulCalled, globalTermCalled, globalKillCalled)
	}
}

// serial: mutates package-level desktop lifecycle hooks via withMockDesktopStateOps
func TestRestartDesktopAppWithOptionsKeepBackendMarkerAndNewPIDVerification(t *testing.T) {
	withMockDesktopStateOps(t)

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	if err := WriteDesktopState(dbPath, 1001, "v2.1.0"); err != nil {
		t.Fatalf("WriteDesktopState: %v", err)
	}

	oldAlive := true
	newAlive := false
	markerActiveDuringStop := false
	markerActiveDuringLaunch := false

	desktopLockHeldFn = func(_ string) (bool, bool) { return false, false }
	desktopRunningFn = func() bool { return true } // draining legacy processes present
	desktopPIDAliveFn = func(pid int) bool {
		if pid == 1001 {
			return oldAlive
		}
		if pid == 2002 {
			return newAlive
		}
		return false
	}
	desktopGracefulQuitFn = func() {
		markerActiveDuringStop = IsKeepBackendOnQuitActive(dir)
		oldAlive = false
		RemoveDesktopStateIfOwner(dbPath, 1001)
	}
	desktopTermPIDFn = func(pid int) {
		if pid == 1001 {
			markerActiveDuringStop = IsKeepBackendOnQuitActive(dir)
			oldAlive = false
			RemoveDesktopStateIfOwner(dbPath, 1001)
		}
	}
	desktopKillPIDFn = func(_ int) {
		t.Fatal("unexpected SIGKILL when targeted PID exited cleanly")
	}
	desktopLaunchFn = func(_ *DesktopInstall) error {
		markerActiveDuringLaunch = IsKeepBackendOnQuitActive(dir)
		newAlive = true
		return WriteDesktopState(dbPath, 2002, "v2.1.1")
	}

	inst := &DesktopInstall{Kind: DesktopKindMacApp, Path: "/Applications/Clowder AI.app"}
	if err := RestartDesktopAppWithOptions(inst, RestartDesktopOptions{
		DataPath:    dbPath,
		KeepBackend: true,
	}); err != nil {
		t.Fatalf("RestartDesktopAppWithOptions: %v", err)
	}
	if !markerActiveDuringStop {
		t.Fatal("expected keep-backend-on-quit marker to be active while stopping outgoing desktop shell")
	}
	if markerActiveDuringLaunch {
		t.Fatal("expected keep-backend-on-quit marker to be cleared before launching replacement shell")
	}
	if IsKeepBackendOnQuitActive(dir) {
		t.Fatal("expected keep-backend-on-quit marker to be absent after restart completes")
	}
	st, err := ReadDesktopState(dbPath)
	if err != nil || st.PID != 2002 {
		t.Fatalf("expected desktop.json updated to new PID 2002, got st=%+v err=%v", st, err)
	}
}
