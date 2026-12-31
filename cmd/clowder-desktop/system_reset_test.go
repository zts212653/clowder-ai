package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/storage"
)

func TestFactoryResetBridgeGuards(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	target := &backendTarget{URL: "http://127.0.0.1:4321", Attached: true}
	shell := &desktopShell{dataPath: filepath.Join(dir, "clowder.db"), backendCtrl: &desktopBackendController{target: target}}
	c := &desktopSystemController{shell: shell}
	b := &desktopBridge{token: "isolated-test"}
	b.SetSystemHandler(c)
	mux := http.NewServeMux()
	b.registerSystemRoutes(mux)
	post := func(phrase, path, token string) *httptest.ResponseRecorder {
		data, _ := json.Marshal(map[string]string{"confirmPhrase": phrase, "expectedDataDir": path})
		req := httptest.NewRequest(http.MethodPost, "/system/reset", bytes.NewReader(data))
		req.Header.Set(desktopBridgeTokenHdr, token)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		return w
	}
	if w := post("RESET", dir, ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := post("RESET", dir, b.token); w.Code != 403 {
		t.Fatal(w.Code)
	}
	target.Attached = false
	if w := post("reset", dir, b.token); w.Code != 400 {
		t.Fatal(w.Code)
	}
	if w := post("RESET", t.TempDir(), b.token); w.Code != 409 {
		t.Fatal(w.Code)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	c.beginResetFn = func(context.Context, string) ([]handoff.ResetTopic, func(), error) {
		close(entered)
		<-release
		return []handoff.ResetTopic{{ID: "topic-id", Title: "busy topic", Status: "working"}}, nil, nil
	}
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() { result <- post("RESET", dir, b.token) }()
	select {
	case <-entered:
	case w := <-result:
		t.Fatalf("unexpected response %d %s", w.Code, w.Body)
	}
	duplicate := post("RESET", dir, b.token)
	close(release)
	if duplicate.Code != 409 {
		t.Fatal(duplicate.Code)
	}
	w := <-result
	var body struct {
		WorkingTopics []handoff.ResetTopic `json:"workingTopics"`
	}
	if w.Code != 409 || json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body.WorkingTopics) != 1 || body.WorkingTopics[0].ID != "topic-id" {
		t.Fatalf("busy response: %d %s", w.Code, w.Body)
	}
}

func TestFactoryResetAbortsAndRollsBackWhenShutdownFails(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	var resumed atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/system/runtime":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":999,"managedByDesktop":true}`))
		case "/api/v1/local/factory-reset/begin":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"paused":true}`))
		case "/api/v1/local/factory-reset/resume":
			resumed.Store(true)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"resumed"}`))
		case "/api/v1/local/planned-restart":
			w.WriteHeader(http.StatusOK)
		case "/api/v1/local/shutdown":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"injected shutdown 500"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(&backendTarget{URL: srv.URL, Attached: false, PID: 999}, "127.0.0.1:0", dbPath, "v2.1.0", &quitting)
	shell := &desktopShell{dataPath: dbPath, backendCtrl: ctrl}
	quitCalled := false
	sys := &desktopSystemController{
		shell:     shell,
		quitAppFn: func() { quitCalled = true },
	}

	status, payload := sys.Reset(dir)
	if status != http.StatusInternalServerError {
		t.Fatalf("expected HTTP 500 when shutdown fails, got %d (%v)", status, payload)
	}
	if storage.FactoryResetPending(dbPath) {
		t.Fatal("reset marker must NOT be written when backend shutdown failed")
	}
	if !resumed.Load() {
		t.Fatal("expected factory-reset resume rollback to be invoked when shutdown fails")
	}
	if quitCalled {
		t.Fatal("desktop must not quit when factory reset aborted")
	}
}

func TestFactoryResetRejectsPortTakeoverByIndependentServer(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/system/runtime" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":2024,"managedByDesktop":false}`))
			return
		}
		t.Errorf("independent server must not receive %s %s", r.Method, r.URL.Path)
		w.WriteHeader(http.StatusForbidden)
	}))
	defer srv.Close()

	var quitting atomic.Bool
	// Cached target still believes it is desktop-managed, but live server is independent.
	ctrl := newDesktopBackendController(&backendTarget{URL: srv.URL, Attached: false, PID: 1000}, "127.0.0.1:0", dbPath, "v2.1.0", &quitting)
	shell := &desktopShell{dataPath: dbPath, backendCtrl: ctrl}
	sys := &desktopSystemController{
		shell: shell,
		beginResetFn: func(context.Context, string) ([]handoff.ResetTopic, func(), error) {
			return nil, nil, errors.New("should not reach beginResetFn")
		},
	}

	status, _ := sys.Reset(dir)
	if status != http.StatusForbidden {
		t.Fatalf("expected 403 when live server on port is independent, got %d", status)
	}
	if storage.FactoryResetPending(dbPath) {
		t.Fatal("reset marker must not be written for independent server")
	}
}

func TestFactoryResetAbortsIfOwnershipLostBetweenBeginAndShutdown(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	var phase atomic.Int32 // 0 = managed during begin, 1 = independent took over before shutdown
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/system/runtime":
			w.Header().Set("Content-Type", "application/json")
			if phase.Load() == 0 {
				_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":1001,"managedByDesktop":true}`))
			} else {
				_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":2002,"managedByDesktop":false}`))
			}
		case "/api/v1/local/factory-reset/begin":
			phase.Store(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"paused":true}`))
		case "/api/v1/local/planned-restart":
			w.WriteHeader(http.StatusOK)
		case "/api/v1/local/shutdown":
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"desktop-managed server required"}`))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(&backendTarget{URL: srv.URL, Attached: false, PID: 1001}, "127.0.0.1:0", dbPath, "v2.1.0", &quitting)
	shell := &desktopShell{dataPath: dbPath, backendCtrl: ctrl}
	quitCalled := false
	sys := &desktopSystemController{
		shell:     shell,
		quitAppFn: func() { quitCalled = true },
	}

	status, payload := sys.Reset(dir)
	if status != http.StatusForbidden {
		t.Fatalf("expected 403 when ownership is lost before shutdown, got %d (%v)", status, payload)
	}
	if storage.FactoryResetPending(dbPath) {
		t.Fatal("reset marker must NOT be written when shutdown was skipped/rejected due to ownership loss")
	}
	if quitCalled {
		t.Fatal("desktop must NOT quit when reset lost ownership")
	}
}
