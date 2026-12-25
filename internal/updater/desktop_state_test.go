package updater

import (
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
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
	var gotLaunchArgs []string
	desktopLaunchFn = func(_ *DesktopInstall, args ...string) error {
		gotLaunchArgs = append([]string(nil), args...)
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
	if len(gotLaunchArgs) != 2 || gotLaunchArgs[0] != "--data" || gotLaunchArgs[1] != dbPath {
		t.Fatalf("expected launch args [--data %s], got %v", dbPath, gotLaunchArgs)
	}
	st, err := ReadDesktopState(dbPath)
	if err != nil || st.PID != 2002 {
		t.Fatalf("expected desktop.json updated to new PID 2002, got st=%+v err=%v", st, err)
	}
}

// serial: mutates package-level desktop lifecycle hooks via withMockDesktopStateOps
func TestStopRunningDesktopForDataControlPortAndIsolation(t *testing.T) {
	withMockDesktopStateOps(t)

	// 1. Authenticated 127.0.0.1:<controlPort>/system/quit succeeds without term/kill.
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	alive := true
	quitHits, redirectTargetHits := 0, 0
	var redirectTo string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/redirected" {
			redirectTargetHits++
			w.WriteHeader(http.StatusOK)
			return
		}
		if redirectTo != "" {
			http.Redirect(w, r, redirectTo, http.StatusTemporaryRedirect)
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/system/quit" || r.Header.Get("X-Clowder-Desktop-Token") != "quit-secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		quitHits++
		alive = false
		w.WriteHeader(http.StatusAccepted)
	}))
	defer srv.Close()
	port := srv.Listener.Addr().(*net.TCPAddr).Port

	if err := WriteDesktopStateWithControl(dbPath, 31337, "v2.1.2", port, "quit-secret"); err != nil {
		t.Fatalf("WriteDesktopStateWithControl: %v", err)
	}
	desktopPIDAliveFn = func(pid int) bool { return pid == 31337 && alive }
	desktopGracefulQuitFn = func() { t.Fatal("unexpected global graceful quit") }
	desktopTermPIDFn = func(int) { t.Fatal("unexpected termPID when control quit succeeds") }
	desktopKillPIDFn = func(int) { t.Fatal("unexpected killPID when control quit succeeds") }
	StopRunningDesktopForData(dbPath)
	if quitHits != 1 {
		t.Fatalf("expected 1 authenticated quit hit, got %d", quitHits)
	}

	// 2. 307 redirect must NOT be followed and falls back to single-PID term.
	alive = true
	redirectTo = srv.URL + "/redirected"
	termed := false
	desktopGracefulQuitFn = func() {}
	desktopTermPIDFn = func(pid int) { termed = pid == 31337; alive = false }
	StopRunningDesktopForData(dbPath)
	if redirectTargetHits != 0 || !termed {
		t.Fatalf("expected no redirect follow and fallback term, got redirectHits=%d termed=%v", redirectTargetHits, termed)
	}

	// 3. Missing desktop.json with unknown lock must never match/kill unrelated desktop processes.
	emptyDB := filepath.Join(t.TempDir(), "clowder.db")
	desktopLockHeldFn = func(string) (bool, bool) { return false, false }
	desktopRunningFn = func() bool { return true }
	desktopTermFn = func() { t.Fatal("must not call global term when dataPath has no desktop.json") }
	desktopKillFn = func() { t.Fatal("must not call global kill when dataPath has no desktop.json") }
	if IsDesktopRunningForData(emptyDB) {
		t.Fatal("expected IsDesktopRunningForData=false without desktop.json or lock")
	}
	StopRunningDesktopForData(emptyDB)
}

// serial: mutates package-level desktop lifecycle hooks via withMockDesktopStateOps
func TestRestartDesktopAppWithOptionsMarkerFailureAndOrderedBackendRestart(t *testing.T) {
	withMockDesktopStateOps(t)

	// 1. Failing MarkKeepBackendOnQuit must abort before stopping the outgoing shell.
	dirFail := t.TempDir()
	dbFail := filepath.Join(dirFail, "clowder.db")
	if err := WriteDesktopState(dbFail, 4001, "v2.1.2"); err != nil {
		t.Fatalf("WriteDesktopState: %v", err)
	}
	if err := os.Mkdir(keepBackendMarkerPath(dirFail), 0o755); err != nil {
		t.Fatalf("block marker path: %v", err)
	}
	desktopPIDAliveFn = func(pid int) bool { return pid == 4001 }
	desktopGracefulQuitFn = func() { t.Fatal("must not stop desktop when marker write fails") }
	desktopTermPIDFn = func(int) { t.Fatal("must not term desktop when marker write fails") }
	desktopLaunchFn = func(*DesktopInstall, ...string) error {
		t.Fatal("must not relaunch when marker write fails")
		return nil
	}
	inst := &DesktopInstall{Kind: DesktopKindWinDir, Path: `C:\app\clowder-desktop.exe`}
	if err := RestartDesktopAppWithOptions(inst, RestartDesktopOptions{DataPath: dbFail, KeepBackend: true}); err == nil {
		t.Fatal("expected error when keep-backend marker cannot be written")
	}

	// 2. RestartBackend runs after old shell exits & marker is cleared, and relaunches shell even on backend error.
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	if err := WriteDesktopState(dbPath, 5001, "v2.1.2"); err != nil {
		t.Fatalf("WriteDesktopState: %v", err)
	}
	oldAlive, newAlive := true, false
	var events []string
	desktopPIDAliveFn = func(pid int) bool { return (pid == 5001 && oldAlive) || (pid == 5002 && newAlive) }
	desktopGracefulQuitFn = func() {}
	desktopTermPIDFn = func(pid int) {
		if pid == 5001 {
			events = append(events, "stop_shell")
			oldAlive = false
		}
	}
	desktopLaunchFn = func(_ *DesktopInstall, _ ...string) error {
		events = append(events, "launch_shell")
		newAlive = true
		return WriteDesktopState(dbPath, 5002, "v2.1.2")
	}
	wantBackendErr := errors.New("backend restart boom")
	err := RestartDesktopAppWithOptions(inst, RestartDesktopOptions{
		DataPath:    dbPath,
		KeepBackend: true,
		RestartBackend: func() error {
			if IsKeepBackendOnQuitActive(dir) {
				t.Fatal("keep-backend marker must be cleared before RestartBackend runs")
			}
			events = append(events, "restart_backend")
			return wantBackendErr
		},
	})
	if !errors.Is(err, wantBackendErr) {
		t.Fatalf("expected backend error returned, got %v", err)
	}
	if !slices.Equal(events, []string{"stop_shell", "restart_backend", "launch_shell"}) {
		t.Fatalf("unexpected restart sequence: %v", events)
	}
}
