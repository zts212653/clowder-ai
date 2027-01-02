package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
)

func newSystemControlTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	srv, _, _, dbPath := newTestServer(t)
	dir := filepath.Dir(dbPath)
	srv.SetFeedbackDataPath(dbPath)
	srv.SetVersion("v2.0.39")
	srv.SetBrowserEnv("http://127.0.0.1:4200", "")
	srv.lifecycle.handoverMu.Lock()
	srv.lifecycle.startedAt = time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	srv.lifecycle.handoverMu.Unlock()
	return srv, dir
}

func TestSystemRuntimeAndRemoteRestrictions(t *testing.T) {
	t.Parallel()
	srv, dir := newSystemControlTestServer(t)
	srv.SetColdRestartHandler(func(context.Context, string) error { return nil })
	h := srv.Handler()

	// Local request gets paths and local control flags.
	var info SystemRuntimeInfo
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/system/runtime", nil, withLocal), http.StatusOK, &info)
	if info.Version != "v2.0.39" || info.DataDir != dir || info.LogPath != filepath.Join(dir, "server.log") ||
		!info.CanRestart || !info.CanOpenLocalPaths || info.ListenURL != "http://127.0.0.1:4200" {
		t.Fatalf("unexpected local runtime info: %+v", info)
	}

	// Non-loopback LAN request hides local paths and disables local control actions.
	var lanInfo SystemRuntimeInfo
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/system/runtime", nil, withLocal, withRemoteAddr("192.168.1.50:54321")), http.StatusOK, &lanInfo)
	if lanInfo.DataDir != "" || lanInfo.LogPath != "" || lanInfo.CanRestart || lanInfo.CanOpenLocalPaths {
		t.Fatalf("LAN runtime leaked local controls: %+v", lanInfo)
	}

	// Remote tunnel requests to /api/v1/system/* are rejected with 403.
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/system/runtime", ""},
		{http.MethodPost, "/api/v1/system/restart", `{"mode":"auto"}`},
		{http.MethodPost, "/api/v1/system/open", `{"target":"log"}`},
	} {
		if rec := doReq(t, h, tc.method, tc.path, tc.body, withLocal, withRemoteTunnel); rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s over tunnel: expected 403, got %d (%s)", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestSystemRestartHotHandoverAndColdPaths(t *testing.T) {
	t.Parallel()
	// 1. Hot handover path
	srvHot, _ := newSystemControlTestServer(t)
	handoverCh := make(chan HandoverRequest, 1)
	srvHot.SetHandoverHandler(func(_ context.Context, req HandoverRequest) (HandoverResult, error) {
		handoverCh <- req
		return HandoverResult{Status: "ok"}, nil
	})
	var res SystemRestartResult
	mustJSON(t, doReq(t, srvHot.Handler(), http.MethodPost, "/api/v1/system/restart", `{"mode":"auto","reason":"test hot"}`, withLocal), http.StatusAccepted, &res)
	if res.Status != "restarting" || res.Strategy != "hot_handover" {
		t.Fatalf("unexpected hot restart result: %+v", res)
	}
	select {
	case ho := <-handoverCh:
		if ho.Reason != "test hot" {
			t.Fatalf("unexpected handover reason: %+v", ho)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for hot handover dispatch")
	}

	// 2. Cold restart path: when_idle + immediate planned restart
	srvCold, _ := newSystemControlTestServer(t)
	var mu sync.Mutex
	var deferCalled, plannedCalled bool
	coldCh := make(chan string, 1)
	srvCold.SetDeferRestartHandler(func(_ context.Context, _ DeferRestartRequest) (DeferRestartResult, error) {
		mu.Lock()
		deferCalled = true
		mu.Unlock()
		return DeferRestartResult{Armed: true, Mode: "server", WorkingTopics: []string{"Topic A"}}, nil
	})
	srvCold.SetPlannedRestartHandler(func(_ context.Context, req PlannedRestartRequest) (PlannedRestartResult, error) {
		mu.Lock()
		plannedCalled = true
		mu.Unlock()
		return PlannedRestartResult{Status: "prepared", Reason: req.Reason}, nil
	})
	srvCold.SetColdRestartHandler(func(_ context.Context, reason string) error {
		coldCh <- reason
		return nil
	})
	hCold := srvCold.Handler()

	var idleRes SystemRestartResult
	mustJSON(t, doReq(t, hCold, http.MethodPost, "/api/v1/system/restart", `{"mode":"when_idle"}`, withLocal), http.StatusOK, &idleRes)
	if idleRes.Status != "waiting_idle" || idleRes.Strategy != "deferred_idle" || !deferCalled || !srvCold.lifecycle.idleRestartPending.Load() {
		t.Fatalf("unexpected idle restart result: %+v deferCalled=%v", idleRes, deferCalled)
	}
	if rec := doReq(t, hCold, http.MethodPost, "/api/v1/system/restart", `{"mode":"now","reason":"cold now"}`, withLocal); rec.Code != http.StatusAccepted {
		t.Fatalf("cold now code=%d body=%s", rec.Code, rec.Body.String())
	}
	select {
	case reason := <-coldCh:
		if reason != "cold now" || !plannedCalled {
			t.Fatalf("unexpected cold restart dispatch: reason=%q planned=%v", reason, plannedCalled)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for cold restart dispatch")
	}

	// 3. Invalid mode returns 400.
	if rec := doReq(t, hCold, http.MethodPost, "/api/v1/system/restart", `{"mode":"invalid"}`, withLocal); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid mode, got %d", rec.Code)
	}
}

func TestSystemOpenLogAndDataDir(t *testing.T) {
	t.Parallel()
	srv, dir := newSystemControlTestServer(t)
	var opened []string
	srv.osHooks.openFile = func(p string) error {
		opened = append(opened, p)
		return nil
	}
	h := srv.Handler()

	// Log missing -> falls back to dataDir.
	var res1 SystemOpenResult
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/system/open", `{"target":"log"}`, withLocal), http.StatusOK, &res1)
	if !res1.Fallback || res1.Path != dir || len(opened) != 1 || opened[0] != dir {
		t.Fatalf("expected fallback to dataDir, got res=%+v opened=%v", res1, opened)
	}

	// Log exists -> opens server.log directly.
	logPath := filepath.Join(dir, "server.log")
	if err := os.WriteFile(logPath, []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write log: %v", err)
	}
	var res2 SystemOpenResult
	mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/system/open", `{"target":"log"}`, withLocal), http.StatusOK, &res2)
	if res2.Fallback || res2.Path != logPath || len(opened) != 2 || opened[1] != logPath {
		t.Fatalf("expected direct log open, got res=%+v opened=%v", res2, opened)
	}

	// Data dir -> opens dir; invalid target -> 400.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/system/open", `{"target":"data_dir"}`, withLocal); rec.Code != http.StatusOK || len(opened) != 3 || opened[2] != dir {
		t.Fatalf("expected data_dir open, code=%d opened=%v", rec.Code, opened)
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/system/open", `{"target":"etc_passwd"}`, withLocal); rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid target, got %d", rec.Code)
	}
}

func TestLocalClearPlannedRestartEndpointAndColdRestartFailureRollback(t *testing.T) {
	t.Parallel()
	srv, _ := newSystemControlTestServer(t)
	h := srv.Handler()

	// 1. Non-loopback DELETE /api/v1/local/planned-restart -> 403.
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/local/planned-restart", nil, withRemoteAddr("198.51.100.10:54321")); rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback DELETE planned-restart, got %d", rec.Code)
	}

	// 2. Direct loopback POST then DELETE clears persisted planned-restart manifest.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/local/planned-restart", `{"reason":"manual check"}`, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("POST planned-restart code=%d body=%s", rec.Code, rec.Body.String())
	}
	if raw, _ := srv.store.GetSetting(context.Background(), engine.PlannedRestartSettingKey); raw == "" {
		t.Fatal("expected planned-restart manifest persisted after POST")
	}
	if rec := doReq(t, h, http.MethodDelete, "/api/v1/local/planned-restart", nil, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("DELETE planned-restart code=%d body=%s", rec.Code, rec.Body.String())
	}
	if raw, _ := srv.store.GetSetting(context.Background(), engine.PlannedRestartSettingKey); raw != "" {
		t.Fatalf("expected planned-restart manifest cleared after DELETE, got %q", raw)
	}

	// 3. Cold restart failure via POST /api/v1/system/restart rolls back planned-restart state.
	clearedCh := make(chan struct{}, 1)
	srv.SetClearPlannedRestartHandler(func(ctx context.Context) error {
		err := srv.engine.ClearPlannedRestart(ctx)
		select {
		case clearedCh <- struct{}{}:
		default:
		}
		return err
	})
	srv.SetColdRestartHandler(func(context.Context, string) error { return errors.New("simulated cold restart failure") })
	srv.SetPlannedRestartHandler(func(context.Context, PlannedRestartRequest) (PlannedRestartResult, error) {
		return PlannedRestartResult{}, errors.New("save failed")
	})
	if rec := doReq(t, h, http.MethodPost, "/api/v1/system/restart", `{"mode":"now"}`, withLocal); rec.Code != http.StatusInternalServerError {
		t.Fatalf("save failure code=%d", rec.Code)
	}
	srv.SetPlannedRestartHandler(nil)
	if rec := doReq(t, h, http.MethodPost, "/api/v1/system/restart", `{"mode":"now","reason":"fail test"}`, withLocal); rec.Code != http.StatusAccepted {
		t.Fatalf("POST system/restart code=%d body=%s", rec.Code, rec.Body.String())
	}
	select {
	case <-clearedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("expected ClearPlannedRestart rollback on cold restart failure")
	}
	if raw, _ := srv.store.GetSetting(context.Background(), engine.PlannedRestartSettingKey); raw != "" {
		t.Fatalf("expected manifest cleared after failed cold restart, got %q", raw)
	}
}
