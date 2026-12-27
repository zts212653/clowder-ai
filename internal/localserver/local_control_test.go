package localserver

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestManagedByDesktopStateAndLocalControlEndpoints(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-test",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	})

	st, err := handoff.ReadState(dbPath)
	if err != nil {
		t.Fatalf("ReadState: %v", err)
	}
	if !st.ManagedByDesktop || st.PID == 0 {
		t.Fatalf("expected ManagedByDesktop=true in server.json, got %+v", st)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// /api/v1/system/runtime reports managedByDesktop=true and live PID.
	rt, err := handoff.QueryRuntime(ctx, inst.URL())
	if err != nil {
		t.Fatalf("QueryRuntime: %v", err)
	}
	if !rt.ManagedByDesktop || rt.PID != st.PID {
		t.Fatalf("expected managedByDesktop=true pid=%d, got %+v", st.PID, rt)
	}

	// Desktop-managed servers must report telemetry mode="desktop".
	prevResp, err := http.Get(inst.URL() + "/api/v1/telemetry/preview")
	if err != nil {
		t.Fatalf("GET /api/v1/telemetry/preview: %v", err)
	}
	var prev struct {
		Mode string `json:"mode"`
	}
	_ = json.NewDecoder(prevResp.Body).Decode(&prev)
	_ = prevResp.Body.Close()
	if prevResp.StatusCode != http.StatusOK || prev.Mode != "desktop" {
		t.Fatalf("expected telemetry mode=desktop for ManagedByDesktop server, got status=%d mode=%q", prevResp.StatusCode, prev.Mode)
	}

	// Second non-handover server on the same database must be rejected by the directory lock.
	_, dupErr := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-dup",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
	})
	if !errors.Is(dupErr, handoff.ErrServerLockBusy) {
		t.Fatalf("expected ErrServerLockBusy for second server on same dataPath, got %v", dupErr)
	}

	// Begin + resume factory reset over loopback HTTP.
	beginRes, err := handoff.RequestBeginFactoryReset(ctx, inst.URL(), dbPath)
	if err != nil {
		t.Fatalf("RequestBeginFactoryReset: %v", err)
	}
	if !beginRes.Paused || len(beginRes.WorkingTopics) != 0 {
		t.Fatalf("expected paused=true with 0 working topics, got %+v", beginRes)
	}
	if err := handoff.RequestResumeFactoryReset(ctx, inst.URL()); err != nil {
		t.Fatalf("RequestResumeFactoryReset: %v", err)
	}

	// Local shutdown endpoint closes ShutdownRequested() cleanly.
	if err := handoff.RequestShutdown(ctx, inst.URL(), "test shutdown"); err != nil {
		t.Fatalf("RequestShutdown: %v", err)
	}
	select {
	case <-inst.ShutdownRequested():
	case <-time.After(2 * time.Second):
		t.Fatal("expected ShutdownRequested() to close after POST /api/v1/local/shutdown")
	}
}

func TestIndependentServerRejectsDesktopControlEndpoints(t *testing.T) {
	t.Parallel()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-independent",
		ManagedByDesktop: false,
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	rt, err := handoff.QueryRuntime(ctx, inst.URL())
	if err != nil {
		t.Fatalf("QueryRuntime: %v", err)
	}
	if rt.ManagedByDesktop {
		t.Fatalf("expected managedByDesktop=false for independent server, got %+v", rt)
	}

	if err := handoff.RequestShutdown(ctx, inst.URL(), "misdirected desktop quit"); !errors.Is(err, handoff.ErrDesktopManagedRequired) {
		t.Fatalf("expected ErrDesktopManagedRequired on independent shutdown, got %v", err)
	}
	if _, err := handoff.RequestBeginFactoryReset(ctx, inst.URL(), dbPath); !errors.Is(err, handoff.ErrDesktopManagedRequired) {
		t.Fatalf("expected ErrDesktopManagedRequired on independent reset begin, got %v", err)
	}
	if err := handoff.RequestResumeFactoryReset(ctx, inst.URL()); !errors.Is(err, handoff.ErrDesktopManagedRequired) {
		t.Fatalf("expected ErrDesktopManagedRequired on independent reset resume, got %v", err)
	}

	select {
	case <-inst.ShutdownRequested():
		t.Fatal("independent server must not enter shutdown after rejected desktop shutdown request")
	case <-time.After(100 * time.Millisecond):
	}
	if _, ok := handoff.QueryHealth(inst.URL()); !ok {
		t.Fatal("independent server must remain healthy")
	}
}

func TestFactoryResetPauseLeaseAutoResumesAfterCrash(t *testing.T) {
	origLease := factoryResetPauseLease
	factoryResetPauseLease = 400 * time.Millisecond
	t.Cleanup(func() { factoryResetPauseLease = origLease })

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-lease",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	res, err := handoff.RequestBeginFactoryReset(ctx, inst.URL(), dbPath)
	if err != nil || !res.Paused {
		t.Fatalf("first begin: res=%+v err=%v", res, err)
	}
	// While paused, a second begin is rejected.
	if _, err := handoff.RequestBeginFactoryReset(ctx, inst.URL(), dbPath); err == nil {
		t.Fatal("expected second begin to fail while reset pause is active")
	}

	// Simulate desktop crashing before calling resume/shutdown; lease expires and auto-resumes.
	time.Sleep(600 * time.Millisecond)

	res2, err := handoff.RequestBeginFactoryReset(ctx, inst.URL(), dbPath)
	if err != nil || !res2.Paused {
		t.Fatalf("expected begin to succeed after pause lease auto-resume, res=%+v err=%v", res2, err)
	}
	if err := handoff.RequestResumeFactoryReset(ctx, inst.URL()); err != nil {
		t.Fatalf("resume after second begin: %v", err)
	}
}

func TestStartRejectsFreshFactoryResetTicketAndReleasesLock(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	ticket, _ := json.Marshal(map[string]any{"createdAt": time.Now()})
	if err := os.WriteFile(filepath.Join(dir, handoff.FactoryResetTicketFile), ticket, 0o600); err != nil {
		t.Fatalf("write ticket: %v", err)
	}
	if _, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-reset-guard",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
	}); err == nil {
		t.Fatal("expected Start to fail while a fresh factory-reset ticket exists")
	}
	// Verify server.lock was cleanly released on refusal so the reset runner can acquire it.
	lock, err := handoff.AcquireServerLock(dbPath)
	if err != nil {
		t.Fatalf("expected server.lock released after reset refusal, got %v", err)
	}
	lock.Release()
}

func TestLocalShutdownIgnoredDuringThinDesktopShellRestart(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	inst, err := Start(context.Background(), Options{
		Addr:             "127.0.0.1:0",
		DataPath:         dbPath,
		Version:          "v2.1.0-shell-restart",
		ManagedByDesktop: true,
		SkipHandoverTake: true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = inst.Close(ctx)
	})

	if err := updater.MarkKeepBackendOnQuit(dir); err != nil {
		t.Fatalf("MarkKeepBackendOnQuit: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Outgoing desktop shell (even a pre-fix binary) sending "desktop quit" during a
	// shell-only restart must be rejected with ErrDesktopManagedRequired so it exits
	// immediately without stopping the newly handed-over backend.
	if err := handoff.RequestShutdown(ctx, inst.URL(), "desktop quit"); !errors.Is(err, handoff.ErrDesktopManagedRequired) {
		t.Fatalf("expected ErrDesktopManagedRequired during shell-only restart, got %v", err)
	}
	select {
	case <-inst.ShutdownRequested():
		t.Fatal("server must NOT shut down when keep-backend-on-quit marker is active")
	case <-time.After(100 * time.Millisecond):
	}
	if _, ok := handoff.QueryHealth(inst.URL()); !ok {
		t.Fatal("server must remain healthy after suppressed desktop quit")
	}

	// Once the shell restart clears the marker, a subsequent manual Quit shuts down normally.
	updater.ClearKeepBackendOnQuit(dir)
	if err := handoff.RequestShutdown(ctx, inst.URL(), "desktop quit"); err != nil {
		t.Fatalf("RequestShutdown after ClearKeepBackendOnQuit: %v", err)
	}
	select {
	case <-inst.ShutdownRequested():
	case <-time.After(2 * time.Second):
		t.Fatal("expected ShutdownRequested after manual desktop quit once marker cleared")
	}
}
