package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestDesktopAutoCheck(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	var enabled atomic.Bool
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/update/auto-check" {
			if enabled.Load() {
				_, _ = w.Write([]byte(`{"enabled":true}`))
			} else {
				_, _ = w.Write([]byte(`{"enabled":false}`))
			}
			return
		}
		if r.URL.Path == "/api/v1/update/channel" {
			_, _ = w.Write([]byte(`{"channel":"stable"}`))
			return
		}
		calls.Add(1)
		_, _ = w.Write([]byte(`{"tag_name":"v2.0.0"}`))
	}))
	defer s.Close()
	u := newDesktopUpdater(nil, nil, s.URL, true, nil, nil, nil, "v2.0.0")
	u.SetBuildDate("unknown")
	if got := u.Status().BuildDate; got != "" {
		t.Fatalf("expected placeholder buildDate omitted, got %q", got)
	}
	u.SetBuildDate("2026-12-01T00:00:00Z")
	if got := u.Status().BuildDate; got != "2026-12-01T00:00:00Z" {
		t.Fatalf("expected desktop buildDate preserved, got %q", got)
	}
	u.apiBase = s.URL
	u.checkInBackground()
	if calls.Load() != 0 {
		t.Fatal("disabled desktop check contacted GitHub")
	}
	u.CheckSync(false) // settings button
	if calls.Load() != 1 {
		t.Fatal("manual check blocked")
	}
	enabled.Store(true)
	u.checkInBackground()
	if calls.Load() != 2 {
		t.Fatal("background check did not resume")
	}
	s.Close()
	u.checkInBackground()
	if u.Status().Error != "" {
		t.Fatal("attempted check with backend offline")
	}
}

func TestDesktopQuitForRelaunchWatchdogForcesExitOnStall(t *testing.T) {
	t.Parallel()
	var quitting atomic.Bool
	var quitCalled atomic.Bool
	forced := make(chan int, 1)

	u := newDesktopUpdater(nil, nil, "http://127.0.0.1:0", false, &quitting, nil, nil, "v2.0.9")
	u.supportsHotHandoverFn = func() bool { return false }
	u.preparePlannedRestartFn = func(context.Context, string) error { return nil }
	u.quitWatchdogTimeout = 40 * time.Millisecond
	u.quitAppFn = func() {
		quitCalled.Store(true)
		// Simulate a stalled UI teardown that never exits the process.
	}
	u.forceExitFn = func(code int) {
		forced <- code
	}
	u.scheduleRelaunchFn = func(_ *updater.DesktopInstall, _ time.Duration) error {
		return nil
	}

	u.tryRestartNow(&updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}, "v2.0.10", true)

	if !quitting.Load() {
		t.Fatal("expected quitting flag to be set")
	}
	if !quitCalled.Load() {
		t.Fatal("expected quitAppFn to be invoked")
	}
	select {
	case code := <-forced:
		if code != 0 {
			t.Fatalf("expected watchdog exit code 0, got %d", code)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("expected quit watchdog to force exit when UI teardown stalls")
	}
}

func TestDesktopUpdateChannelSelection(t *testing.T) {
	t.Parallel()
	channel := "stable"
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/update/channel":
			_, _ = w.Write([]byte(`{"channel":"` + channel + `"}`))
		case "/repos/test/clowder/releases/latest":
			_, _ = w.Write([]byte(`{"tag_name":"v2.0.17","name":"Clowder AI v2.0.17"}`))
		case "/repos/test/clowder/releases":
			_, _ = w.Write([]byte(`[
				{"tag_name":"v2.1.0-beta.1","name":"Clowder AI v2.1.0-beta.1","prerelease":true},
				{"tag_name":"v2.0.17","name":"Clowder AI v2.0.17","prerelease":false}
			]`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer s.Close()

	u := newDesktopUpdater(nil, nil, s.URL, true, nil, nil, nil, "v2.0.17")
	u.repo = "test/clowder"
	u.apiBase = s.URL

	st := u.CheckSync(false)
	if st.Available || st.Channel != updater.ChannelStable || st.LatestVersion != "v2.0.17" {
		t.Fatalf("expected stable up-to-date, got %+v", st)
	}

	channel = "beta"
	st = u.CheckSync(false)
	if !st.Available || !st.LatestPrerelease || st.Channel != updater.ChannelBeta || st.LatestVersion != "v2.1.0-beta.1" {
		t.Fatalf("expected beta update available, got %+v", st)
	}
}

func TestDesktopTryRestartNowPreparesPlannedRestartBeforeRelaunchAndClearsOnFailure(t *testing.T) {
	t.Parallel()
	// Case 1: Successful cold relaunch prepares planned restart BEFORE scheduling relaunch and quit.
	var mu sync.Mutex
	var order []string
	var quitting atomic.Bool
	u := newDesktopUpdater(nil, nil, "http://127.0.0.1:4321", false, &quitting, nil, nil, "v2.0.9")
	u.supportsHotHandoverFn = func() bool { return false }
	u.preparePlannedRestartFn = func(_ context.Context, reason string) error {
		mu.Lock()
		order = append(order, "prepare:"+reason)
		mu.Unlock()
		return nil
	}
	u.scheduleRelaunchFn = func(_ *updater.DesktopInstall, _ time.Duration) error {
		mu.Lock()
		order = append(order, "schedule")
		mu.Unlock()
		return nil
	}
	u.quitAppFn = func() {
		mu.Lock()
		order = append(order, "quit")
		mu.Unlock()
	}

	u.tryRestartNow(&updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}, "v2.0.10", true)

	mu.Lock()
	got := append([]string(nil), order...)
	mu.Unlock()
	want := []string{"prepare:desktop update v2.0.10", "schedule", "quit"}
	if len(got) != len(want) || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("unexpected restart sequence: got %v, want %v", got, want)
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.Error(w, "save failed", 500) }))
	defer srv.Close()
	c := &desktopSystemController{scheduleRelaunchFn: func(time.Duration) error { t.Fatal("scheduled after save failure"); return nil }}
	if err := c.executeManagedColdRestart(srv.URL, "test"); err == nil {
		t.Fatal("manual restart ignored save failure")
	}
	u.preparePlannedRestartFn = func(context.Context, string) error { return errors.New("save failed") }
	u.tryRestartNow(&updater.DesktopInstall{Kind: updater.DesktopKindWinDir}, "v2.0.10", true)
	if len(order) != len(want) || u.Status().State != updater.UpdateStateError {
		t.Fatal("save failure must abort relaunch")
	}

	// Case 2: If scheduleRelaunch fails, planned restart manifest is cleared cleanly.
	var cleared atomic.Bool
	u2 := newDesktopUpdater(nil, nil, "http://127.0.0.1:4321", false, &quitting, nil, nil, "v2.0.9")
	u2.supportsHotHandoverFn = func() bool { return false }
	u2.preparePlannedRestartFn = func(_ context.Context, _ string) error { return nil }
	u2.clearPlannedRestartFn = func(_ context.Context) error {
		cleared.Store(true)
		return nil
	}
	u2.scheduleRelaunchFn = func(_ *updater.DesktopInstall, _ time.Duration) error {
		return errors.New("relaunch spawn failed")
	}

	u2.tryRestartNow(&updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}, "v2.0.10", true)

	if !cleared.Load() {
		t.Fatal("expected clearPlannedRestartFn to be called when scheduleRelaunch fails")
	}
	if u2.Status().State != updater.UpdateStateError {
		t.Fatalf("expected error state on schedule failure, got %+v", u2.Status())
	}
}

func TestDesktopIdleAutoRestartTriggersOnceAllTopicsSettle(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")

	var workingMu sync.Mutex
	working := []string{"内网插件改造方案"}
	var quitting atomic.Bool
	relaunched := make(chan string, 1)
	quitCalled := make(chan struct{}, 1)

	u := newDesktopUpdater(nil, nil, "http://127.0.0.1:4321", false, &quitting, nil, nil, "v2.0.38")
	u.supportsHotHandoverFn = func() bool { return false }
	u.SetDataPath(dbPath)
	u.idlePollInterval = 15 * time.Millisecond
	u.idleStableTicks = 2
	u.queryWorkingFn = func(string) ([]string, error) {
		workingMu.Lock()
		defer workingMu.Unlock()
		return append([]string(nil), working...), nil
	}
	u.preparePlannedRestartFn = func(_ context.Context, _ string) error { return nil }
	u.scheduleRelaunchFn = func(in *updater.DesktopInstall, _ time.Duration) error {
		relaunched <- in.Path
		return nil
	}
	u.quitAppFn = func() {
		quitCalled <- struct{}{}
	}
	t.Cleanup(u.StopIdleWatcher)

	target := &updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}
	// While a topic is working, tryRestartNow enters waiting_idle and arms the watcher.
	u.tryRestartNow(target, "v2.0.39", false)
	if st := u.Status(); st.State != updater.UpdateStateWaitingIdle || len(st.WorkingTopics) != 1 {
		t.Fatalf("expected waiting_idle with 1 working topic, got %+v", st)
	}
	select {
	case p := <-relaunched:
		t.Fatalf("must not relaunch while topic is still working (got %q)", p)
	case <-time.After(60 * time.Millisecond):
	}

	// Once all topics settle idle, watcher marks quiet restart and relaunches automatically.
	workingMu.Lock()
	working = nil
	workingMu.Unlock()

	select {
	case p := <-relaunched:
		if p != target.Path {
			t.Fatalf("unexpected relaunch target %q, want %q", p, target.Path)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected idle watcher to trigger desktop relaunch automatically")
	}
	select {
	case <-quitCalled:
	case <-time.After(1 * time.Second):
		t.Fatal("expected quitAppFn called after relaunch scheduled")
	}
	if quiet, _ := updater.TakeQuietRestart(filepath.Dir(dbPath)); !quiet {
		t.Fatal("expected quiet-restart marker written before idle-triggered relaunch")
	}
}

func TestDesktopUpdateRuntimeErrorFailSafeWaitingIdleAndManualOverride(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")

	var quitting atomic.Bool
	prepared := make(chan string, 1)
	relaunched := make(chan string, 1)
	quitCalled := make(chan struct{}, 1)

	u := newDesktopUpdater(nil, nil, "http://127.0.0.1:4321", false, &quitting, nil, nil, "v2.0.40")
	u.supportsHotHandoverFn = func() bool { return false }
	u.SetDataPath(dbPath)
	u.idlePollInterval = 15 * time.Millisecond
	u.idleStableTicks = 2
	// Inject HTTP 503 / runtime query error: updater must NOT assume idle and force restart.
	u.queryWorkingFn = func(string) ([]string, error) {
		return nil, errors.New("system runtime HTTP 503: service unavailable")
	}
	u.preparePlannedRestartFn = func(_ context.Context, reason string) error {
		prepared <- reason
		return nil
	}
	u.scheduleRelaunchFn = func(in *updater.DesktopInstall, _ time.Duration) error {
		relaunched <- in.Path
		return nil
	}
	u.quitAppFn = func() {
		quitCalled <- struct{}{}
	}
	t.Cleanup(u.StopIdleWatcher)

	install := &updater.DesktopInstall{
		Kind: updater.DesktopKindWinDir,
		Path: `C:\Users\test\ClowderAI\clowder-desktop.exe`,
	}
	u.mu.Lock()
	u.pendingRestart = true
	u.pendingTag = "v2.0.41"
	u.pendingInstall = install
	u.mu.Unlock()

	u.tryRestartNow(install, "v2.0.41", false)

	st := u.Status()
	if st.State != updater.UpdateStateWaitingIdle {
		t.Fatalf("expected waiting_idle on runtime 503 error (fail-safe), got %+v", st)
	}
	select {
	case p := <-relaunched:
		t.Fatalf("must not relaunch immediately when runtime query fails, got %q", p)
	case <-time.After(80 * time.Millisecond):
	}

	// Clicking "立即重启" invokes Restart(), which forces planned restart and relaunches.
	snap, err := u.Restart()
	if err != nil {
		t.Fatalf("Restart: %v", err)
	}
	if snap.State != updater.UpdateStateRestarting {
		t.Fatalf("expected restarting state from Restart(), got %+v", snap)
	}
	select {
	case reason := <-prepared:
		if reason != "desktop update v2.0.41" {
			t.Fatalf("unexpected prepare reason %q", reason)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected preparePlannedRestart called on manual Restart()")
	}
	select {
	case p := <-relaunched:
		if p != `C:\Users\test\ClowderAI\clowder-desktop.exe` {
			t.Fatalf("unexpected relaunch target %q", p)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected scheduleRelaunch called on manual Restart()")
	}
	select {
	case <-quitCalled:
	case <-time.After(1 * time.Second):
		t.Fatal("expected quitAppFn called on manual Restart()")
	}
}
