package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/updater"
)

func TestDesktopBridgeSystemRoutes(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")
	shell := &desktopShell{dataPath: dbPath}
	shell.backendCtrl = newDesktopBackendController(
		&backendTarget{URL: "http://127.0.0.1:4200", Attached: true},
		"127.0.0.1:4200",
		dbPath,
		"v2.0.39",
		&shell.quitting,
	)

	br, err := startDesktopBridge("http://127.0.0.1:4200", nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer func() { _ = br.Close() }()

	autostartEnabled := false
	reloaded := false
	var opened []string
	var quitCalled atomic.Bool
	ctrl := newDesktopSystemController(shell, nil, nil, br, nil, nil, nil)
	ctrl.autostartIsEnabledFn = func() (bool, error) { return autostartEnabled, nil }
	ctrl.autostartSetFn = func(en bool) error { autostartEnabled = en; return nil }
	ctrl.reloadWindowFn = func() { reloaded = true }
	ctrl.openFileFn = func(p string) error { opened = append(opened, p); return nil }
	ctrl.queryWorkingFn = func() []string { return []string{"Active Topic"} }
	ctrl.quitAppFn = func() { quitCalled.Store(true) }
	br.SetSystemHandler(ctrl)

	doReq := func(method, path string, body any) *http.Response {
		t.Helper()
		var r *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		} else {
			r = bytes.NewReader(nil)
		}
		req, err := http.NewRequest(method, br.baseURL+path, r)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set(desktopBridgeTokenHdr, br.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return resp
	}

	// 1. GET /system/state
	resp := doReq(http.MethodGet, "/system/state", nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /system/state status=%d", resp.StatusCode)
	}
	var st desktopSystemState
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatalf("decode state: %v", err)
	}
	if st.Mode != "attached" || !st.AutostartSupported || st.AutostartEnabled || st.DataDir != dir || len(st.WorkingTopics) != 1 {
		t.Fatalf("unexpected system state: %+v", st)
	}

	// 2. POST /system/autostart
	resp2 := doReq(http.MethodPost, "/system/autostart", map[string]bool{"enabled": true})
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || !autostartEnabled {
		t.Fatalf("POST /system/autostart status=%d enabled=%v", resp2.StatusCode, autostartEnabled)
	}

	// 3. POST /system/reload-ui
	resp3 := doReq(http.MethodPost, "/system/reload-ui", map[string]any{})
	defer resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK || !reloaded {
		t.Fatalf("POST /system/reload-ui status=%d reloaded=%v", resp3.StatusCode, reloaded)
	}

	// 4. POST /system/open (log fallback -> create log -> direct open -> data_dir)
	resp4 := doReq(http.MethodPost, "/system/open", map[string]string{"target": "log"})
	defer resp4.Body.Close()
	var openRes1 desktopSystemOpenResult
	_ = json.NewDecoder(resp4.Body).Decode(&openRes1)
	if resp4.StatusCode != http.StatusOK || !openRes1.Fallback || openRes1.Path != dir {
		t.Fatalf("expected log fallback to dataDir: status=%d res=%+v", resp4.StatusCode, openRes1)
	}

	logPath := filepath.Join(dir, "server.log")
	if err := os.WriteFile(logPath, []byte("log line\n"), 0o644); err != nil {
		t.Fatalf("write server.log: %v", err)
	}
	resp5 := doReq(http.MethodPost, "/system/open", map[string]string{"target": "log"})
	defer resp5.Body.Close()
	var openRes2 desktopSystemOpenResult
	_ = json.NewDecoder(resp5.Body).Decode(&openRes2)
	if resp5.StatusCode != http.StatusOK || openRes2.Fallback || openRes2.Path != logPath {
		t.Fatalf("expected direct log open: status=%d res=%+v", resp5.StatusCode, openRes2)
	}

	// 5. POST /system/quit requires scoped quitToken AND active keep-backend marker,
	// setting keepBackendOnQuit synchronously before 202.
	doQuit := func(tok string) int {
		req, _ := http.NewRequest(http.MethodPost, br.baseURL+"/system/quit", nil)
		req.Header.Set(desktopBridgeTokenHdr, tok)
		resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatalf("POST /system/quit: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	if code := doQuit(br.token); code != http.StatusUnauthorized {
		t.Fatalf("full bridge token must not authorize /system/quit, got %d", code)
	}
	if code := doQuit(br.quitToken); code != http.StatusConflict {
		t.Fatalf("expected 409 without keep-backend marker, got %d", code)
	}
	if err := updater.MarkKeepBackendOnQuit(dir); err != nil {
		t.Fatalf("MarkKeepBackendOnQuit: %v", err)
	}
	if code := doQuit(br.quitToken); code != http.StatusAccepted || !shell.keepBackendOnQuit.Load() {
		t.Fatalf("expected 202 with synchronous keepBackendOnQuit=true, got code=%d keep=%v", code, shell.keepBackendOnQuit.Load())
	}
	deadline := time.Now().Add(time.Second)
	for !quitCalled.Load() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !quitCalled.Load() {
		t.Fatal("expected quitCalled=true after accepted /system/quit")
	}

	// 6. Unauthorized request rejected
	unauthReq, _ := http.NewRequest(http.MethodGet, br.baseURL+"/system/state", nil)
	unauthResp, err := (&http.Client{Timeout: 5 * time.Second}).Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth request: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthResp.StatusCode)
	}
}

func TestDesktopQuitProtectionSkipsAttachedMode(t *testing.T) {
	t.Parallel()
	shell := &desktopShell{dataPath: filepath.Join(t.TempDir(), "clowder.db")}
	shell.backendCtrl = newDesktopBackendController(
		&backendTarget{URL: "http://127.0.0.1:4200", Attached: true},
		"127.0.0.1:4200",
		shell.dataPath,
		"v2.0.39",
		&shell.quitting,
	)

	quitCalled := false
	ctrl := newDesktopSystemController(shell, nil, nil, nil, nil, nil, nil)
	ctrl.queryWorkingFn = func() []string { return []string{"Running Task"} }
	ctrl.quitAppFn = func() { quitCalled = true }

	// Attached desktop shell does not own background agents -> quits immediately.
	ctrl.RequestQuit()
	if !quitCalled {
		t.Fatal("expected attached desktop RequestQuit to quit immediately")
	}
}

func TestDesktopSaveAndQuit(t *testing.T) {
	t.Parallel()
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/api/v1/local/planned-restart" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		if requests.Add(1) == 1 {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_ = json.NewEncoder(w).Encode(handoff.PlannedRestartResult{Status: "prepared", CapturedTurns: 1})
	}))
	defer server.Close()
	shell := &desktopShell{}
	shell.backendCtrl = newDesktopBackendController(&backendTarget{URL: server.URL}, "", "", "", &shell.quitting)
	ctrl := newDesktopSystemController(shell, nil, nil, nil, nil, nil, nil)
	quits := 0
	ctrl.quitAppFn = func() { quits++ }
	ctrl.quitWithPlannedRestart()
	if quits != 0 || requests.Load() != 1 {
		t.Fatal("failed save quit the app")
	}
	ctrl.quitWithPlannedRestart()
	if quits != 1 || requests.Load() != 2 {
		t.Fatal("successful save did not quit")
	}
	ctrl.quitNow()
	if quits != 2 || requests.Load() != 2 {
		t.Fatal("direct quit prepared a restart")
	}
}

func TestNativeQuitRequiresConfirmation(t *testing.T) {
	t.Parallel()
	shell := &desktopShell{}
	ctrl := newDesktopSystemController(shell, nil, nil, nil, nil, nil, nil)
	shell.sysCtrl = ctrl
	checked := make(chan struct{}, 1)
	ctrl.queryWorkingFn = func() []string { checked <- struct{}{}; return []string{"active"} }
	if shell.shouldQuit() {
		t.Fatal("native quit bypassed confirmation")
	}
	select {
	case <-checked:
	case <-time.After(3 * time.Second):
		t.Fatal("no active task query")
	}
	shell.quitting.Store(true)
	if !shell.shouldQuit() {
		t.Fatal("confirmed quit intercepted")
	}
}
