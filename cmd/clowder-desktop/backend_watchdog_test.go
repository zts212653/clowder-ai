package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
)

func TestBackendControllerRecoversDeadAttachedServerOnSamePort(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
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
	t.Parallel()
	var quitting atomic.Bool
	var calls int
	var lastReason string

	attachedCtrl := newDesktopBackendController(&backendTarget{URL: "http://127.0.0.1:49996", Attached: true}, "127.0.0.1:49996", "", "v2.1.0", &quitting)
	attachedCtrl.queryRuntimeFn = func(context.Context, string) (handoff.RuntimeSnapshot, error) {
		return handoff.RuntimeSnapshot{PID: 9999, ManagedByDesktop: false}, nil
	}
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

	synctest.Test(t, func(t *testing.T) {
		managedCtrl := newDesktopBackendController(&backendTarget{URL: "http://127.0.0.1:49997", Attached: false, PID: 1234}, "127.0.0.1:49997", dbPath, "v2.1.0", &quitting)
		managedCtrl.queryRuntimeFn = func(context.Context, string) (handoff.RuntimeSnapshot, error) {
			return handoff.RuntimeSnapshot{PID: 1234, ManagedByDesktop: true}, nil
		}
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
		synctest.Wait()
	})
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

func TestShutdownManagedSkipsIndependentServerReusingSamePortAndReturnsErrorOnTimeout(t *testing.T) {
	t.Parallel()
	// 1. Cached managed target, but port is now served by an independent server (managedByDesktop=false).
	var shutdownCalled atomic.Bool
	indepSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/system/runtime":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":2222,"managedByDesktop":false}`))
		case "/api/v1/local/shutdown":
			shutdownCalled.Store(true)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer indepSrv.Close()

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(&backendTarget{URL: indepSrv.URL, Attached: false, PID: 1111}, "127.0.0.1:0", "", "v2.1.0", &quitting)
	if err := ctrl.ShutdownManaged(context.Background(), "desktop quit"); err != nil {
		t.Fatalf("ShutdownManaged against independent server: %v", err)
	}
	if shutdownCalled.Load() {
		t.Fatal("must NOT send shutdown when live server on same port reports managedByDesktop=false")
	}
	_, attached := ctrl.Current()
	if !attached {
		t.Fatal("expected target Attached to refresh to true after detecting independent server")
	}

	// 2. Managed server accepts shutdown but never exits before ctx deadline -> must return timeout error.
	stubbornCtrl := newDesktopBackendController(&backendTarget{URL: "http://127.0.0.1:49999", Attached: false, PID: 3333}, "127.0.0.1:49999", "", "v2.1.0", &quitting)
	stubbornCtrl.queryRuntimeFn = func(context.Context, string) (handoff.RuntimeSnapshot, error) {
		return handoff.RuntimeSnapshot{PID: 3333, ManagedByDesktop: true}, nil
	}
	stubbornCtrl.queryHealthFn = func(string) (handoff.HealthSnapshot, bool) {
		return handoff.HealthSnapshot{Status: "ok"}, true
	}
	stubbornCtrl.shutdownFn = func(context.Context, string, string) error { return nil }
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	if err := stubbornCtrl.ShutdownManaged(ctx, "desktop quit"); err == nil {
		t.Fatal("expected ShutdownManaged to return timeout error when server does not stop in time")
	}
}

func TestRecoverNowFollowsBackendPortChangeAndBlocksDuplicateWhenStalled(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	// 1. Backend moved to a new healthy port while the same PID is still alive:
	//    RecoverNow must follow server.json to the new URL instead of failing early.
	newSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.1.0"}`))
		case "/api/v1/system/runtime":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":` + strconv.Itoa(os.Getpid()) + `,"managedByDesktop":true,"dataDir":` + strconv.Quote(dir) + `}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer newSrv.Close()
	newAddr := strings.TrimPrefix(newSrv.URL, "http://")
	if err := handoff.WriteState(dbPath, handoff.State{
		Addr:             newAddr,
		PID:              os.Getpid(),
		DataPath:         dbPath,
		ManagedByDesktop: true,
	}); err != nil {
		t.Fatalf("WriteState: %v", err)
	}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(&backendTarget{URL: "http://127.0.0.1:49998", Attached: false, PID: os.Getpid()}, "127.0.0.1:49998", dbPath, "v2.1.0", &quitting)
	res := ctrl.RecoverNow()
	if res.Status != "recovered" || res.URL != newSrv.URL || !res.Navigated || res.Attached {
		t.Fatalf("expected recovery to follow new port %s, got %+v", newSrv.URL, res)
	}

	// 2. When server.json points to an unhealthy port AND its recorded PID is still alive,
	//    RecoverNow must fail without spawning a duplicate companion server.
	newSrv.Close()
	origResolve := resolveCLIBinaryFn
	origSpawn := spawnServeFn
	t.Cleanup(func() {
		resolveCLIBinaryFn = origResolve
		spawnServeFn = origSpawn
	})
	resolveCLIBinaryFn = func() string { return "/fake/clowder" }
	spawnCalls := 0
	spawnServeFn = func(context.Context, handoff.SpawnOptions) (handoff.SpawnedServer, error) {
		spawnCalls++
		return handoff.SpawnedServer{URL: "http://127.0.0.1:55555", PID: 999999}, nil
	}
	res2 := ctrl.RecoverNow()
	if res2.Status != "failed" {
		t.Fatalf("expected failed recovery while recorded PID is alive and unhealthy, got %+v", res2)
	}
	if spawnCalls != 0 {
		t.Fatalf("must not spawn duplicate engine while recorded PID is alive, got %d spawn calls", spawnCalls)
	}
}

func TestAttachedWatchdogAutoRecoversAfterOutage(t *testing.T) {
	t.Parallel()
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
	t.Parallel()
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
