package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/relay"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func newSystemControlTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	srv := New(st, nil, nil)
	srv.SetFeedbackDataPath(dbPath)
	srv.SetVersion("v2.0.39")
	srv.SetBrowserEnv("http://127.0.0.1:4200", "")
	srv.lifecycle.handoverMu.Lock()
	srv.lifecycle.startedAt = time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)
	srv.lifecycle.handoverMu.Unlock()
	return srv, dir
}

func newLocalReq(method, target, body string) *http.Request {
	var r *http.Request
	if body != "" {
		r = httptest.NewRequest(method, target, strings.NewReader(body))
	} else {
		r = httptest.NewRequest(method, target, nil)
	}
	r.Host = "127.0.0.1:4200"
	r.RemoteAddr = "127.0.0.1:54321"
	return r
}

func TestSystemRuntimeAndRemoteRestrictions(t *testing.T) {
	t.Parallel()
	srv, dir := newSystemControlTestServer(t)
	srv.SetColdRestartHandler(func(context.Context, string) error { return nil })

	// Local request gets paths and local control flags.
	req := newLocalReq(http.MethodGet, "/api/v1/system/runtime", "")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/system/runtime code=%d body=%s", rec.Code, rec.Body.String())
	}
	var info SystemRuntimeInfo
	if err := json.Unmarshal(rec.Body.Bytes(), &info); err != nil {
		t.Fatalf("decode runtime: %v", err)
	}
	if info.Version != "v2.0.39" || info.DataDir != dir || info.LogPath != filepath.Join(dir, "server.log") {
		t.Fatalf("unexpected local runtime info: %+v", info)
	}
	if !info.CanRestart || !info.CanOpenLocalPaths || info.ListenURL != "http://127.0.0.1:4200" {
		t.Fatalf("expected local control flags enabled: %+v", info)
	}

	// Non-loopback LAN request hides local paths and disables local control actions.
	lanReq := newLocalReq(http.MethodGet, "/api/v1/system/runtime", "")
	lanReq.RemoteAddr = "192.168.1.50:54321"
	lanRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(lanRec, lanReq)
	if lanRec.Code != http.StatusOK {
		t.Fatalf("LAN GET /api/v1/system/runtime code=%d body=%s", lanRec.Code, lanRec.Body.String())
	}
	var lanInfo SystemRuntimeInfo
	if err := json.Unmarshal(lanRec.Body.Bytes(), &lanInfo); err != nil {
		t.Fatalf("decode LAN runtime: %v", err)
	}
	if lanInfo.DataDir != "" || lanInfo.LogPath != "" || lanInfo.CanRestart || lanInfo.CanOpenLocalPaths {
		t.Fatalf("LAN runtime leaked local controls: %+v", lanInfo)
	}

	// Remote tunnel requests to /api/v1/system/* are rejected with 403.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/system/runtime", ""},
		{http.MethodPost, "/api/v1/system/restart", `{"mode":"auto"}`},
		{http.MethodPost, "/api/v1/system/open", `{"target":"log"}`},
	} {
		r := newLocalReq(tc.method, tc.path, tc.body)
		r = r.WithContext(relay.WithRemoteTunnel(r.Context()))
		w := httptest.NewRecorder()
		srv.Handler().ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("%s %s over tunnel: expected 403, got %d (%s)", tc.method, tc.path, w.Code, w.Body.String())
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

	req := newLocalReq(http.MethodPost, "/api/v1/system/restart", `{"mode":"auto","reason":"test hot"}`)
	rec := httptest.NewRecorder()
	srvHot.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusAccepted {
		t.Fatalf("hot restart code=%d body=%s", rec.Code, rec.Body.String())
	}
	var res SystemRestartResult
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("decode hot restart: %v", err)
	}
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
	var deferCalled bool
	var plannedCalled bool
	coldCh := make(chan string, 1)
	srvCold.SetDeferRestartHandler(func(_ context.Context, req DeferRestartRequest) (DeferRestartResult, error) {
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

	reqIdle := newLocalReq(http.MethodPost, "/api/v1/system/restart", `{"mode":"when_idle"}`)
	recIdle := httptest.NewRecorder()
	srvCold.Handler().ServeHTTP(recIdle, reqIdle)
	if recIdle.Code != http.StatusOK {
		t.Fatalf("when_idle code=%d body=%s", recIdle.Code, recIdle.Body.String())
	}
	var idleRes SystemRestartResult
	if err := json.Unmarshal(recIdle.Body.Bytes(), &idleRes); err != nil {
		t.Fatalf("decode idle res: %v", err)
	}
	if idleRes.Status != "waiting_idle" || idleRes.Strategy != "deferred_idle" || !deferCalled || !srvCold.lifecycle.idleRestartPending.Load() {
		t.Fatalf("unexpected idle restart result: %+v deferCalled=%v", idleRes, deferCalled)
	}

	reqNow := newLocalReq(http.MethodPost, "/api/v1/system/restart", `{"mode":"now","reason":"cold now"}`)
	recNow := httptest.NewRecorder()
	srvCold.Handler().ServeHTTP(recNow, reqNow)
	if recNow.Code != http.StatusAccepted {
		t.Fatalf("cold now code=%d body=%s", recNow.Code, recNow.Body.String())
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
	reqBad := newLocalReq(http.MethodPost, "/api/v1/system/restart", `{"mode":"invalid"}`)
	recBad := httptest.NewRecorder()
	srvCold.Handler().ServeHTTP(recBad, reqBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid mode, got %d", recBad.Code)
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

	// Log missing -> falls back to dataDir.
	r1 := newLocalReq(http.MethodPost, "/api/v1/system/open", `{"target":"log"}`)
	w1 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w1, r1)
	if w1.Code != http.StatusOK {
		t.Fatalf("open missing log code=%d body=%s", w1.Code, w1.Body.String())
	}
	var res1 SystemOpenResult
	_ = json.Unmarshal(w1.Body.Bytes(), &res1)
	if !res1.Fallback || res1.Path != dir || len(opened) != 1 || opened[0] != dir {
		t.Fatalf("expected fallback to dataDir, got res=%+v opened=%v", res1, opened)
	}

	// Log exists -> opens server.log directly.
	logPath := filepath.Join(dir, "server.log")
	if err := os.WriteFile(logPath, []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write log: %v", err)
	}
	r2 := newLocalReq(http.MethodPost, "/api/v1/system/open", `{"target":"log"}`)
	w2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w2, r2)
	var res2 SystemOpenResult
	_ = json.Unmarshal(w2.Body.Bytes(), &res2)
	if res2.Fallback || res2.Path != logPath || len(opened) != 2 || opened[1] != logPath {
		t.Fatalf("expected direct log open, got res=%+v opened=%v", res2, opened)
	}

	// Data dir -> opens dir.
	r3 := newLocalReq(http.MethodPost, "/api/v1/system/open", `{"target":"data_dir"}`)
	w3 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w3, r3)
	if w3.Code != http.StatusOK || len(opened) != 3 || opened[2] != dir {
		t.Fatalf("expected data_dir open, code=%d opened=%v", w3.Code, opened)
	}

	// Invalid target -> 400.
	r4 := newLocalReq(http.MethodPost, "/api/v1/system/open", `{"target":"etc_passwd"}`)
	w4 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(w4, r4)
	if w4.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid target, got %d", w4.Code)
	}
}

func TestLocalClearPlannedRestartEndpointAndColdRestartFailureRollback(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	reg := runtime.NewDefaultRegistry()
	eng := engine.New(st, reg)
	srv := New(st, eng, reg)
	srv.SetFeedbackDataPath(dbPath)
	srv.SetVersion("v2.0.39")

	// 1. Non-loopback DELETE /api/v1/local/planned-restart must be rejected with 403.
	reqRemote := httptest.NewRequest(http.MethodDelete, "/api/v1/local/planned-restart", nil)
	reqRemote.RemoteAddr = "198.51.100.10:54321"
	recRemote := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recRemote, reqRemote)
	if recRemote.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-loopback DELETE planned-restart, got %d", recRemote.Code)
	}

	// 2. Direct loopback POST then DELETE clears persisted planned-restart manifest.
	reqPrep := newLocalReq(http.MethodPost, "/api/v1/local/planned-restart", `{"reason":"manual check"}`)
	recPrep := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recPrep, reqPrep)
	if recPrep.Code != http.StatusOK {
		t.Fatalf("POST planned-restart code=%d body=%s", recPrep.Code, recPrep.Body.String())
	}
	if raw, _ := srv.store.GetSetting(context.Background(), engine.PlannedRestartSettingKey); raw == "" {
		t.Fatal("expected planned-restart manifest persisted after POST")
	}

	reqDel := newLocalReq(http.MethodDelete, "/api/v1/local/planned-restart", "")
	recDel := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recDel, reqDel)
	if recDel.Code != http.StatusOK {
		t.Fatalf("DELETE planned-restart code=%d body=%s", recDel.Code, recDel.Body.String())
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
	srv.SetColdRestartHandler(func(_ context.Context, _ string) error {
		return errors.New("simulated cold restart failure")
	})

	reqRestart := newLocalReq(http.MethodPost, "/api/v1/system/restart", `{"mode":"now","reason":"fail test"}`)
	recRestart := httptest.NewRecorder()
	srv.Handler().ServeHTTP(recRestart, reqRestart)
	if recRestart.Code != http.StatusAccepted {
		t.Fatalf("POST system/restart code=%d body=%s", recRestart.Code, recRestart.Body.String())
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
