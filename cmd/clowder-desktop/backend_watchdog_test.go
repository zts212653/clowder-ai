package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestBackendControllerRecoversDeadAttachedServerOnSamePort(t *testing.T) {
	// Spin up a temporary external server, attach to it, then shut it down.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.0.0"}`))
			return
		}
		http.NotFound(w, r)
	}))
	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	initial, err := resolveOrStartBackend(addr, dbPath, "v2.0.0-test", nil)
	if err != nil {
		srv.Close()
		t.Fatalf("initial attach failed: %v", err)
	}
	if !initial.Attached || initial.Instance != nil {
		srv.Close()
		t.Fatalf("expected attached target, got %+v", initial)
	}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, addr, dbPath, "v2.0.0-test", nil, &quitting)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = ctrl.CloseEmbedded(ctx)
	}()

	// Healthy while external server is up.
	res := ctrl.RecoverNow()
	if res.Status != "healthy" || !res.Attached {
		srv.Close()
		t.Fatalf("expected healthy attached status, got %+v", res)
	}

	// Kill the external server and verify recovery starts embedded server on the same port.
	srv.Close()

	var callbackCalled atomic.Bool
	ctrl.SetOnBackendChanged(func(prevURL string, next *backendTarget) {
		callbackCalled.Store(true)
		if prevURL != srv.URL {
			t.Errorf("unexpected prevURL %q", prevURL)
		}
		if next == nil || next.Attached || next.Instance == nil {
			t.Errorf("expected embedded recovery target, got %+v", next)
		}
	})

	res = ctrl.RecoverNow()
	if res.Status != "recovered" {
		t.Fatalf("expected recovered status, got %+v", res)
	}
	if res.Attached {
		t.Fatalf("expected embedded server after recovery, got attached=true: %+v", res)
	}
	if res.URL != srv.URL || res.Navigated {
		t.Fatalf("expected same-port recovery without navigation (%s), got %+v", srv.URL, res)
	}
	if !callbackCalled.Load() {
		t.Fatal("expected onBackendChanged callback to run")
	}

	// Confirm the recovered embedded server now serves /api/v1/ui-style on the original URL.
	req, err := http.NewRequest(http.MethodPut, res.URL+"/api/v1/ui-style", strings.NewReader(`{"style":"minimal"}`))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("PUT /api/v1/ui-style failed after recovery: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 OK after recovery, got %d", resp.StatusCode)
	}
	var payload struct {
		Style string `json:"style"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		t.Fatalf("decode ui-style response: %v", err)
	}
	if payload.Style != "minimal" {
		t.Fatalf("expected minimal style after recovery, got %q", payload.Style)
	}
}

func TestBackendControllerFallsBackToEphemeralPortWhenOldPortOccupied(t *testing.T) {
	// Occupy a local port with a non-Clowder TCP listener so same-port bind fails.
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen blocker: %v", err)
	}
	defer blocker.Close()

	deadURL := "http://" + blocker.Addr().String()
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	initial := &backendTarget{URL: deadURL, Attached: true}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, blocker.Addr().String(), dbPath, "v2.0.0-test", nil, &quitting)
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = ctrl.CloseEmbedded(ctx)
	}()

	res := ctrl.RecoverNow()
	if res.Status != "recovered" || res.Attached {
		t.Fatalf("expected embedded recovery, got %+v", res)
	}
	if !res.Navigated || res.URL == deadURL {
		t.Fatalf("expected ephemeral port fallback with Navigated=true, got %+v", res)
	}
}

func TestBackendControllerSkipsRecoveryDuringHandoverOffer(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	initial := &backendTarget{URL: "http://127.0.0.1:1", Attached: true}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, "127.0.0.1:1", dbPath, "v2.0.0-test", nil, &quitting)
	ctrl.hasHandoverOfferFn = func(string) bool { return true }

	res := ctrl.RecoverNow()
	if res.Status != "failed" {
		t.Fatalf("expected failed/deferred status during handover offer, got %+v", res)
	}
	if _, attached, inst := ctrl.Current(); !attached || inst != nil {
		t.Fatalf("should not spawn embedded server while handover offer is active")
	}
}

func TestAttachedWatchdogAutoRecoversAfterOutage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.0.0"}`))
			return
		}
		http.NotFound(w, r)
	}))
	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	initial, err := resolveOrStartBackend(addr, dbPath, "v2.0.0-test", nil)
	if err != nil {
		srv.Close()
		t.Fatalf("initial attach failed: %v", err)
	}

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(initial, addr, dbPath, "v2.0.0-test", nil, &quitting)
	ctrl.watchdogInterval = 40 * time.Millisecond
	ctrl.recheckDelay = 20 * time.Millisecond
	ctrl.failureThreshold = 2
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = ctrl.CloseEmbedded(ctx)
	}()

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

	// Kill attached server and wait for automatic watchdog recovery.
	srv.Close()

	select {
	case next := <-recoveredCh:
		if next == nil || next.Attached || next.Instance == nil {
			t.Fatalf("expected embedded takeover, got %+v", next)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for attached watchdog auto-recovery")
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

	// Updating allowed origin allows the new ephemeral backend origin and rejects the old one.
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
