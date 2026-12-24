package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
)

func TestBackendControllerRecoversDeadAttachedServerOnSamePort(t *testing.T) {
	srv := httptest.NewServer(healthHandler())
	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	initial, err := resolveOrStartBackend(addr, dbPath, "v2.0.0-test")
	if err != nil {
		srv.Close()
		t.Fatalf("initial attach failed: %v", err)
	}
	if !initial.Attached {
		srv.Close()
		t.Fatalf("expected attached target, got %+v", initial)
	}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, addr, dbPath, "v2.0.0-test", &quitting)

	// Healthy while external server is up.
	res := ctrl.RecoverNow()
	if res.Status != "healthy" || !res.Attached {
		srv.Close()
		t.Fatalf("expected healthy attached status, got %+v", res)
	}

	// Kill the external server and verify recovery spawns a managed companion backend.
	srv.Close()
	recoveredURL := srv.URL
	ctrl.resolveBackendFn = func(_, _, _ string) (*backendTarget, error) {
		return &backendTarget{URL: recoveredURL, Attached: false, PID: 7777}, nil
	}

	var callbackCalled atomic.Bool
	ctrl.SetOnBackendChanged(func(prevURL string, next *backendTarget) {
		callbackCalled.Store(true)
		if prevURL != srv.URL {
			t.Errorf("unexpected prevURL %q", prevURL)
		}
		if next == nil || next.Attached || next.PID != 7777 {
			t.Errorf("expected managed recovery target, got %+v", next)
		}
	})

	res = ctrl.RecoverNow()
	if res.Status != "recovered" {
		t.Fatalf("expected recovered status, got %+v", res)
	}
	if res.Attached {
		t.Fatalf("expected managed server after recovery, got attached=true: %+v", res)
	}
	if res.URL != srv.URL || res.Navigated {
		t.Fatalf("expected same-port recovery without navigation (%s), got %+v", srv.URL, res)
	}
	if !callbackCalled.Load() {
		t.Fatal("expected onBackendChanged callback to run")
	}
}

func TestBackendControllerReportsNavigatedWhenPortChangesOnRecovery(t *testing.T) {
	deadURL := "http://127.0.0.1:41111"
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	initial := &backendTarget{URL: deadURL, Attached: true}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, "127.0.0.1:41111", dbPath, "v2.0.0-test", &quitting)
	ctrl.resolveBackendFn = func(_, _, _ string) (*backendTarget, error) {
		return &backendTarget{URL: "http://127.0.0.1:51234", Attached: false, PID: 8888}, nil
	}

	res := ctrl.RecoverNow()
	if res.Status != "recovered" || res.Attached {
		t.Fatalf("expected managed recovery, got %+v", res)
	}
	if !res.Navigated || res.URL != "http://127.0.0.1:51234" {
		t.Fatalf("expected ephemeral port fallback with Navigated=true, got %+v", res)
	}
}

func TestBackendControllerSkipsRecoveryDuringHandoverOffer(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	initial := &backendTarget{URL: "http://127.0.0.1:1", Attached: true}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, "127.0.0.1:1", dbPath, "v2.0.0-test", &quitting)
	ctrl.hasHandoverOfferFn = func(string) bool { return true }

	res := ctrl.RecoverNow()
	if res.Status != "failed" {
		t.Fatalf("expected failed/deferred status during handover offer, got %+v", res)
	}
	if _, attached := ctrl.Current(); !attached {
		t.Fatalf("should not replace target while handover offer is active")
	}
}

func TestBackendControllerShutdownManagedOnlyStopsManagedServer(t *testing.T) {
	var quitting atomic.Bool
	var calls int
	var lastReason string

	attachedCtrl := newDesktopBackendController(&backendTarget{URL: "http://127.0.0.1:3030", Attached: true}, "127.0.0.1:3030", "", "v2.1.0", &quitting)
	attachedCtrl.shutdownFn = func(_ context.Context, _, reason string) error {
		calls++
		lastReason = reason
		return nil
	}
	if err := attachedCtrl.ShutdownManaged(context.Background(), "desktop quit"); err != nil {
		t.Fatalf("ShutdownManaged attached: %v", err)
	}
	if calls != 0 {
		t.Fatalf("must not shut down external attached server, got %d calls", calls)
	}

	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	if err := handoff.WriteState(dbPath, handoff.State{
		Addr:             "127.0.0.1:3030",
		PID:              1234,
		DataPath:         dbPath,
		ManagedByDesktop: true,
	}); err != nil {
		t.Fatalf("WriteState: %v", err)
	}
	var alive atomic.Bool
	alive.Store(true)

	managedCtrl := newDesktopBackendController(&backendTarget{URL: "http://127.0.0.1:3030", Attached: false, PID: 1234}, "127.0.0.1:3030", dbPath, "v2.1.0", &quitting)
	managedCtrl.queryHealthFn = func(string) (handoff.HealthSnapshot, bool) {
		return handoff.HealthSnapshot{Status: "ok"}, alive.Load()
	}
	managedCtrl.shutdownFn = func(_ context.Context, _, reason string) error {
		calls++
		lastReason = reason
		go func() {
			time.Sleep(40 * time.Millisecond)
			alive.Store(false)
			time.Sleep(40 * time.Millisecond)
			handoff.RemoveStateIfOwner(dbPath, 1234)
		}()
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := managedCtrl.ShutdownManaged(ctx, "desktop quit"); err != nil {
		t.Fatalf("ShutdownManaged managed: %v", err)
	}
	if calls != 1 || lastReason != "desktop quit" {
		t.Fatalf("expected 1 shutdown call with reason 'desktop quit', got calls=%d reason=%q", calls, lastReason)
	}
	if alive.Load() {
		t.Fatalf("ShutdownManaged returned before backend became unhealthy")
	}
	if st, err := handoff.ReadState(dbPath); err == nil && st != nil && st.PID == 1234 {
		t.Fatalf("ShutdownManaged returned before server.json ownership was released")
	}
}

func TestAttachedWatchdogAutoRecoversAfterOutage(t *testing.T) {
	srv := httptest.NewServer(healthHandler())
	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	initial, err := resolveOrStartBackend(addr, dbPath, "v2.0.0-test")
	if err != nil {
		srv.Close()
		t.Fatalf("initial attach failed: %v", err)
	}

	replacement := httptest.NewServer(healthHandler())
	defer replacement.Close()

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, addr, dbPath, "v2.0.0-test", &quitting)
	ctrl.watchdogInterval = 40 * time.Millisecond
	ctrl.recheckDelay = 20 * time.Millisecond
	ctrl.failureThreshold = 2
	ctrl.resolveBackendFn = func(_, _, _ string) (*backendTarget, error) {
		return &backendTarget{URL: replacement.URL, Attached: false, PID: 5555}, nil
	}

	recoveredCh := make(chan *backendTarget, 1)
	ctrl.SetOnBackendChanged(func(_ string, next *backendTarget) {
		select {
		case recoveredCh <- next:
		default:
		}
	})

	stopCh := make(chan struct{})
	defer close(stopCh)
	ctrl.StartAttachedWatchdog(stopCh)

	srv.Close()

	select {
	case next := <-recoveredCh:
		if next == nil || next.Attached || next.URL != replacement.URL {
			t.Fatalf("expected managed recovery takeover, got %+v", next)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for watchdog auto-recovery")
	}
}

func TestDesktopBridgeBackendRecoverAndOriginUpdate(t *testing.T) {
	br, err := startDesktopBridge("http://127.0.0.1:4242", nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer br.Close()

	br.SetBackendRecoverHandler(func() desktopBackendRecoveryResult {
		return desktopBackendRecoveryResult{
			Status:   "recovered",
			URL:      "http://127.0.0.1:5252",
			Attached: false,
		}
	})

	req, err := http.NewRequest(http.MethodPost, br.baseURL+"/backend/recover", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Origin", "http://127.0.0.1:4242")
	req.Header.Set(desktopBridgeTokenHdr, br.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /backend/recover: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", resp.StatusCode)
	}
	var got desktopBackendRecoveryResult
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got.Status != "recovered" || got.URL != "http://127.0.0.1:5252" {
		t.Fatalf("unexpected recovery payload: %+v", got)
	}

	if err := br.SetAllowedOrigin("http://127.0.0.1:5252"); err != nil {
		t.Fatalf("SetAllowedOrigin: %v", err)
	}
	oldReq, _ := http.NewRequest(http.MethodPost, br.baseURL+"/backend/recover", nil)
	oldReq.Header.Set("Origin", "http://127.0.0.1:4242")
	oldReq.Header.Set(desktopBridgeTokenHdr, br.token)
	oldResp, err := http.DefaultClient.Do(oldReq)
	if err != nil {
		t.Fatalf("old origin request: %v", err)
	}
	oldResp.Body.Close()
	if oldResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for superseded origin, got %d", oldResp.StatusCode)
	}

	newReq, _ := http.NewRequest(http.MethodPost, br.baseURL+"/backend/recover", nil)
	newReq.Header.Set("Origin", "http://127.0.0.1:5252")
	newReq.Header.Set(desktopBridgeTokenHdr, br.token)
	newResp, err := http.DefaultClient.Do(newReq)
	if err != nil {
		t.Fatalf("new origin request: %v", err)
	}
	newResp.Body.Close()
	if newResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for updated origin, got %d", newResp.StatusCode)
	}
}
