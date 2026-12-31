package main

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/handoff"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func writeDesktopServerState(t *testing.T, dbPath, addr string) {
	writeDesktopServerStateWithMode(t, dbPath, addr, false)
}

func writeDesktopServerStateWithMode(t *testing.T, dbPath, addr string, managedByDesktop bool) {
	if err := handoff.WriteState(dbPath, handoff.State{
		PID:              os.Getpid(),
		Addr:             addr,
		DataPath:         dbPath,
		Version:          "v2.0.0-test",
		ManagedByDesktop: managedByDesktop,
	}); err != nil {
		t.Fatalf("write server state: %v", err)
	}
}

func healthHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/health" {
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.0.0"}`))
			return
		}
		http.NotFound(w, r)
	})
}

func TestFilterDesktopArgsDropsMacOSPSN(t *testing.T) {
	t.Parallel()
	got := filterDesktopArgs([]string{"-psn_0_12345", "--addr", "127.0.0.1:3030"})
	if len(got) != 2 || got[0] != "--addr" || got[1] != "127.0.0.1:3030" {
		t.Fatalf("unexpected filtered args: %v", got)
	}
}

func TestResolveOrStartBackendAttachesToHealthyServer(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(healthHandler())
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	target, err := resolveOrStartBackend(addr, dbPath, "v2.0.0")
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if !target.Attached {
		t.Fatalf("expected to attach to external server, got %+v", target)
	}
	if target.URL != srv.URL {
		t.Fatalf("expected URL %q, got %q", srv.URL, target.URL)
	}
}

func TestResolveOrStartBackendReattachesSurvivingManagedServerAsManaged(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(healthHandler())
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerStateWithMode(t, dbPath, addr, true)

	target, err := resolveOrStartBackend(addr, dbPath, "v2.0.0")
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if target.Attached {
		t.Fatalf("expected surviving desktop-managed server to re-attach as Attached=false, got %+v", target)
	}
	if target.URL != srv.URL {
		t.Fatalf("expected URL %q, got %q", srv.URL, target.URL)
	}
}

func TestResolveOrStartBackendSpawnsCompanionServeWhenNoneRunning(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	origResolve, origSpawn := resolveCLIBinaryFn, spawnServeFn
	t.Cleanup(func() {
		resolveCLIBinaryFn, spawnServeFn = origResolve, origSpawn
	})

	var gotOpts handoff.SpawnOptions
	resolveCLIBinaryFn = func() string { return "/mock/bin/clowder" }
	spawnServeFn = func(_ context.Context, opts handoff.SpawnOptions) (handoff.SpawnedServer, error) {
		gotOpts = opts
		return handoff.SpawnedServer{URL: "http://127.0.0.1:45678", PID: 9999}, nil
	}

	target, err := resolveOrStartBackend("127.0.0.1:0", dbPath, "v2.0.0-test")
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if target.Attached || target.PID != 9999 || target.URL != "http://127.0.0.1:45678" {
		t.Fatalf("unexpected spawned target: %+v", target)
	}
	if !gotOpts.ManagedByDesktop || gotOpts.CLIBinPath != "/mock/bin/clowder" || gotOpts.DataPath != dbPath {
		t.Fatalf("unexpected spawn opts: %+v", gotOpts)
	}

	// Missing companion CLI returns a clear actionable error.
	resolveCLIBinaryFn = func() string { return "" }
	if _, err := resolveOrStartBackend("127.0.0.1:0", dbPath, "v2.0.0-test"); err == nil || !strings.Contains(err.Error(), "companion") {
		t.Fatalf("expected missing companion CLI error, got %v", err)
	}
}

func TestResolveOrStartBackendRecordedServerGraceWait(t *testing.T) {
	t.Parallel()

	t.Run("proceeds to spawn after outgoing PID exits during grace", func(t *testing.T) {
		t.Parallel()
		dbPath := filepath.Join(t.TempDir(), "clowder.db")
		writeDesktopServerStateWithMode(t, dbPath, "127.0.0.1:45555", true)
		st, err := handoff.ReadState(dbPath)
		if err != nil {
			t.Fatalf("read state: %v", err)
		}
		var aliveChecks atomic.Int32
		target, err := attachOrWaitRecordedServerWithOps(dbPath, st, recordedServerOps{
			queryHealth:    func(string) (handoff.HealthSnapshot, bool) { return handoff.HealthSnapshot{}, false },
			isProcessAlive: func(int) bool { return aliveChecks.Add(1) <= 2 },
			graceTimeout:   80 * time.Millisecond,
			pollInterval:   5 * time.Millisecond,
		})
		if err != nil || target != nil {
			t.Fatalf("expected (nil, nil) after outgoing PID exits, got target=%+v err=%v", target, err)
		}
	})

	t.Run("reattaches when stalled PID recovers health during grace", func(t *testing.T) {
		t.Parallel()
		dbPath := filepath.Join(t.TempDir(), "clowder.db")
		writeDesktopServerStateWithMode(t, dbPath, "127.0.0.1:45557", true)
		st, err := handoff.ReadState(dbPath)
		if err != nil {
			t.Fatalf("read state: %v", err)
		}
		var healthChecks atomic.Int32
		target, err := attachOrWaitRecordedServerWithOps(dbPath, st, recordedServerOps{
			queryHealth: func(string) (handoff.HealthSnapshot, bool) {
				if healthChecks.Add(1) >= 3 {
					return handoff.HealthSnapshot{Version: "v2.1.3"}, true
				}
				return handoff.HealthSnapshot{}, false
			},
			isProcessAlive: func(int) bool { return true },
			graceTimeout:   80 * time.Millisecond,
			pollInterval:   5 * time.Millisecond,
		})
		if err != nil || target == nil || target.URL != "http://127.0.0.1:45557" || target.Attached {
			t.Fatalf("expected managed reattach after health recovery, got target=%+v err=%v", target, err)
		}
	})

	t.Run("fails closed when unhealthy PID stays alive past grace", func(t *testing.T) {
		t.Parallel()
		dbPath := filepath.Join(t.TempDir(), "clowder.db")
		writeDesktopServerStateWithMode(t, dbPath, "127.0.0.1:45558", true)
		st, err := handoff.ReadState(dbPath)
		if err != nil {
			t.Fatalf("read state: %v", err)
		}
		target, err := attachOrWaitRecordedServerWithOps(dbPath, st, recordedServerOps{
			queryHealth:    func(string) (handoff.HealthSnapshot, bool) { return handoff.HealthSnapshot{}, false },
			isProcessAlive: func(int) bool { return true },
			graceTimeout:   40 * time.Millisecond,
			pollInterval:   5 * time.Millisecond,
		})
		if target != nil || err == nil || !strings.Contains(err.Error(), "existing clowder server") {
			t.Fatalf("expected fail-closed error, got target=%+v err=%v", target, err)
		}
	})
}

func forbiddenDesktopTestPort(port int) bool {
	return port == 3003 || port == 3004 || port == 3030 || port == 6399
}
func unrecordedHealthyServer(t *testing.T) *httptest.Server {
	t.Helper()
	for {
		srv := httptest.NewServer(healthHandler())
		port := srv.Listener.Addr().(*net.TCPAddr).Port
		if !forbiddenDesktopTestPort(port) && !forbiddenDesktopTestPort(port+1) {
			return srv
		}
		srv.Close()
	}
}
func TestWindowsResolveOrStartBackendIgnoresUnrecordedHealthyPort(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows-only identity check")
	}
	srv := unrecordedHealthyServer(t)
	defer srv.Close()
	origResolve, origSpawn := resolveCLIBinaryFn, spawnServeFn
	t.Cleanup(func() { resolveCLIBinaryFn, spawnServeFn = origResolve, origSpawn })
	resolveCLIBinaryFn = func() string { return `C:\ClowderAI\clowder.exe` }
	spawnServeFn = func(_ context.Context, _ handoff.SpawnOptions) (handoff.SpawnedServer, error) {
		return handoff.SpawnedServer{URL: "http://127.0.0.1:49999", PID: 4242}, nil
	}
	target, err := resolveOrStartBackend(strings.TrimPrefix(srv.URL, "http://"), filepath.Join(t.TempDir(), "clowder.db"), "v2.0.0-test")
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if target.Attached || target.URL == srv.URL {
		t.Fatalf("expected spawned managed backend instead of attaching to unrecorded server, got %+v", target)
	}
}

const testBackendURL = "http://127.0.0.1:43210"

func exerciseDesktopFallback(t *testing.T, installed bool, trigger func(func())) {
	var opened string
	cleaned, waited := false, false
	openDesktopBrowser = func(u string) error { opened = u; return nil }
	waitDesktopExit = func() { waited = true }
	webView2Installed = func() bool { return installed }
	t.Cleanup(func() {
		openDesktopBrowser, waitDesktopExit, webView2Installed = openDefaultBrowser, waitForDesktopExitSignal, detectWebView2
	})
	trigger(func() { cleaned = true })
	if opened != testBackendURL || !cleaned || !waited {
		t.Fatalf("opened=%q cleaned=%v waited=%v", opened, cleaned, waited)
	}
}
func TestDesktopFallbackWhenWebView2Missing(t *testing.T) {
	exerciseDesktopFallback(t, false, func(cleanup func()) {
		if !fallbackIfWebView2Missing(testBackendURL, cleanup) {
			t.Error("missing WebView2 did not fall back")
		}
	})
}
func TestDesktopFallbackOnWebViewInitFailure(t *testing.T) {
	exerciseDesktopFallback(t, true, func(cleanup func()) {
		if !handleDesktopError(&application.FatalError{}, desktopErrorContext{}, func() string { return testBackendURL }, cleanup) {
			t.Error("fatal WebView init error did not fall back")
		}
	})
	exerciseDesktopFallback(t, true, func(cleanup func()) {
		if !handleDesktopError(errors.New("unable to initialise WebView2 for window"), desktopErrorContext{fromRun: true}, func() string { return testBackendURL }, cleanup) {
			t.Error("run WebView init error did not fall back")
		}
	})
	for _, msg := range []string{
		"failed to create WebView2 environment: HRESULT 0x80070005",
		"error getting Webview2 runtime version: not found",
		"error creating controller with 80004005: E_FAIL",
		"composition controller setup failed: unsupported",
	} {
		exerciseDesktopFallback(t, true, func(cleanup func()) {
			if !handleDesktopError(errors.New(msg), desktopErrorContext{}, func() string { return testBackendURL }, cleanup) {
				t.Errorf("ErrorHandler WebView init error %q did not fall back", msg)
			}
		})
	}
}

func TestDesktopFallbackSafety(t *testing.T) {
	if isLoopbackHTTPURL("file:///C:/x") || isLoopbackHTTPURL("http://10.0.0.1:1") || isLoopbackHTTPURL("http://u@127.0.0.1:1") ||
		!isLoopbackHTTPURL(testBackendURL) || !isLoopbackHTTPURL("http://[::1]:1") {
		t.Fatal("loopback URL validation failed")
	}
	openDesktopBrowser, waitDesktopExit = func(string) error { t.Error("opened browser"); return nil }, func() {}
	t.Cleanup(func() { openDesktopBrowser, waitDesktopExit = openDefaultBrowser, waitForDesktopExitSignal })
	noop := func() {}
	if handleDesktopError(errors.New("unrelated runtime error"), desktopErrorContext{}, func() string { return testBackendURL }, noop) {
		t.Fatal("unrelated error fell back")
	}
	if handleDesktopError(errors.New("failed to create WebView2 environment"), desktopErrorContext{uiReady: true}, func() string { return testBackendURL }, noop) {
		t.Fatal("post-uiReady WebView error fell back")
	}
	if handleDesktopError(errors.New("failed to create WebView2 environment"), desktopErrorContext{quitting: true}, func() string { return testBackendURL }, noop) {
		t.Fatal("quitting WebView error fell back")
	}
}

func TestWatchStartupUIReadyDiagnostics(t *testing.T) {
	t.Parallel()
	t.Run("fires timeout when uiReady stays false", func(t *testing.T) {
		stopCh := make(chan struct{})
		defer close(stopCh)
		var quitting, uiReady, navCompleted atomic.Bool
		navCompleted.Store(true)
		got := make(chan bool, 1)
		watchStartupUIReady(false, 15*time.Millisecond, stopCh, &quitting, &uiReady, &navCompleted, func(navDone bool) {
			got <- navDone
		})
		select {
		case navDone := <-got:
			if !navDone {
				t.Fatal("expected navDone=true")
			}
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for startup diagnostic callback")
		}
	})

	t.Run("does not fire when uiReady or hidden or stopped", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			startHidden bool
			setReady    bool
			closeStop   bool
		}{
			{name: "uiReady", setReady: true},
			{name: "startHidden", startHidden: true},
			{name: "stopped", closeStop: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				stopCh := make(chan struct{})
				var quitting, uiReady, navCompleted atomic.Bool
				uiReady.Store(tc.setReady)
				fired := make(chan struct{}, 1)
				watchStartupUIReady(tc.startHidden, 20*time.Millisecond, stopCh, &quitting, &uiReady, &navCompleted, func(bool) {
					fired <- struct{}{}
				})
				if tc.closeStop {
					close(stopCh)
				} else {
					defer close(stopCh)
				}
				select {
				case <-fired:
					t.Fatalf("diagnostic callback should not fire for %s", tc.name)
				case <-time.After(60 * time.Millisecond):
				}
			})
		}
	})
}

func TestDesktopBridgeEventsTriggersUIReady(t *testing.T) {
	t.Parallel()

	br, err := startDesktopBridge(testBackendURL, nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer br.Close()

	plat := &fakePlatformDockBadge{}
	badgeCtrl := &wailsBadgeController{goos: "windows", platform: plat}
	if err := badgeCtrl.SetCount(3); err != nil {
		t.Fatalf("SetCount(3): %v", err)
	}
	plat.mu.Lock()
	plat.labels = nil
	plat.mu.Unlock()

	shell := &desktopShell{badgeCtrl: badgeCtrl}
	br.SetUIReadyHandler(func() { shell.markUIReady(testBackendURL, time.Now()) })

	connect := func(origin, token string) int {
		t.Helper()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, br.baseURL+"/events?token="+token, nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET /events: %v", err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}

	if code := connect("http://evil.example", br.token); code != http.StatusForbidden {
		t.Fatalf("bad origin status = %d, want 403", code)
	}
	if code := connect(testBackendURL, "wrong-token"); code != http.StatusUnauthorized {
		t.Fatalf("wrong token status = %d, want 401", code)
	}
	if shell.uiReady.Load() {
		t.Fatal("uiReady must stay false after rejected /events requests")
	}

	if code := connect(testBackendURL, br.token); code != http.StatusOK {
		t.Fatalf("valid GET /events status = %d, want 200", code)
	}
	if !shell.uiReady.Load() {
		t.Fatal("expected shell.uiReady to become true on authenticated /events connect")
	}
	if code := connect(testBackendURL, br.token); code != http.StatusOK {
		t.Fatalf("reconnect GET /events status = %d, want 200", code)
	}

	plat.mu.Lock()
	gotLabels := append([]string(nil), plat.labels...)
	plat.mu.Unlock()
	if len(gotLabels) != 2 || gotLabels[0] != "3" || gotLabels[1] != "3" {
		t.Fatalf("expected badge Reapply() on each /events connect, got %v", gotLabels)
	}
}

func TestWebViewNavCompletedEventAllPlatforms(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		goos string
		want events.WindowEventType
		ok   bool
	}{
		{"darwin", events.Mac.WebViewDidFinishNavigation, true},
		{"windows", events.Windows.WebViewNavigationCompleted, true},
		{"linux", events.Linux.WindowLoadFinished, true},
		{"freebsd", 0, false},
	} {
		if got, ok := webViewNavCompletedEvent(tc.goos); ok != tc.ok || got != tc.want {
			t.Fatalf("webViewNavCompletedEvent(%q) = (%v, %v), want (%v, %v)", tc.goos, got, ok, tc.want, tc.ok)
		}
	}
}

func TestDesktopNeverBindsDeadWindowRuntimeReady(t *testing.T) {
	t.Parallel()
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read cmd/clowder-desktop dir: %v", err)
	}
	fset := token.NewFileSet()
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		ast.Inspect(file, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				switch sel.Sel.Name {
				case "WindowRuntimeReady":
					pos := fset.Position(sel.Pos())
					t.Errorf("%s:%d references dead Wails event WindowRuntimeReady (external backend URL never loads /wails/runtime.js; reuse desktopBridge GET /events instead)", pos.Filename, pos.Line)
				case "WindowFilesDropped":
					pos := fset.Position(sel.Pos())
					t.Errorf("%s:%d references dead Wails event WindowFilesDropped (external backend URL never serves /wails/runtime; handle drops via window._wails.handlePlatformFileDrop + desktopBridge POST /dropped-files instead)", pos.Filename, pos.Line)
				}
			}
			return true
		})
	}
}

func TestResolveEffectiveStartHidden(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name          string
		requested     bool
		trayAvailable bool
		trayReason    string
		wantHidden    bool
		wantReason    bool
	}{
		{
			name:          "not requested, tray available",
			requested:     false,
			trayAvailable: true,
			wantHidden:    false,
		},
		{
			name:          "not requested, tray unavailable",
			requested:     false,
			trayAvailable: false,
			trayReason:    "access denied",
			wantHidden:    false,
		},
		{
			name:          "requested, tray available",
			requested:     true,
			trayAvailable: true,
			wantHidden:    true,
		},
		{
			name:          "requested, tray unavailable",
			requested:     true,
			trayAvailable: false,
			trayReason:    "access denied",
			wantHidden:    false,
			wantReason:    true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			probeCalls := 0
			gotHidden, gotReason := resolveEffectiveStartHidden(tc.requested, func() (bool, string) {
				probeCalls++
				return tc.trayAvailable, tc.trayReason
			})
			if gotHidden != tc.wantHidden {
				t.Fatalf("resolveEffectiveStartHidden() hidden = %v, want %v", gotHidden, tc.wantHidden)
			}
			if (gotReason != "") != tc.wantReason {
				t.Fatalf("resolveEffectiveStartHidden() reason = %q, want non-empty=%v", gotReason, tc.wantReason)
			}
			if tc.wantReason && !strings.Contains(gotReason, tc.trayReason) {
				t.Fatalf("expected reason to carry %q, got %q", tc.trayReason, gotReason)
			}
			if !tc.requested && probeCalls != 0 {
				t.Fatalf("expected no tray probe when hidden start was not requested, got %d calls", probeCalls)
			}
		})
	}
}

type fakeTrayClickTarget struct {
	clickHandler       func()
	doubleClickHandler func()
	clickBindCount     int
	doubleBindCount    int
}

func (f *fakeTrayClickTarget) OnClick(fn func()) *application.SystemTray {
	f.clickBindCount++
	f.clickHandler = fn
	return nil
}

func (f *fakeTrayClickTarget) OnDoubleClick(fn func()) *application.SystemTray {
	f.doubleBindCount++
	f.doubleClickHandler = fn
	return nil
}

var _ trayClickTarget = (*application.SystemTray)(nil)

func TestBindTrayClickHandlersByPlatform(t *testing.T) {
	t.Parallel()
	for _, goos := range []string{"windows", "linux"} {
		t.Run(goos, func(t *testing.T) {
			tray := &fakeTrayClickTarget{}
			shown := 0
			bindTrayClickHandlers(tray, goos, func() { shown++ })
			if tray.clickBindCount != 1 || tray.doubleBindCount != 1 {
				t.Fatalf("expected click and double-click bound once on %s, got click=%d double=%d",
					goos, tray.clickBindCount, tray.doubleBindCount)
			}
			if tray.clickHandler == nil || tray.doubleClickHandler == nil {
				t.Fatalf("expected non-nil click handlers on %s", goos)
			}
			tray.clickHandler()
			tray.doubleClickHandler()
			if shown != 2 {
				t.Fatalf("expected both click and double-click to invoke onShow, got %d", shown)
			}
		})
	}

	t.Run("darwin", func(t *testing.T) {
		tray := &fakeTrayClickTarget{}
		bindTrayClickHandlers(tray, "darwin", func() {})
		if tray.clickBindCount != 0 || tray.doubleBindCount != 0 {
			t.Fatalf("expected macOS tray to leave click handlers unbound for native menu bar dropdown, got click=%d double=%d",
				tray.clickBindCount, tray.doubleBindCount)
		}
		if tray.clickHandler != nil || tray.doubleClickHandler != nil {
			t.Fatal("expected nil click handlers on darwin")
		}
	})

	t.Run("nil guards", func(t *testing.T) {
		bindTrayClickHandlers(nil, "windows", func() {})
		tray := &fakeTrayClickTarget{}
		bindTrayClickHandlers(tray, "windows", nil)
		if tray.clickBindCount != 0 || tray.doubleBindCount != 0 {
			t.Fatalf("expected no bindings when onShow is nil, got click=%d double=%d",
				tray.clickBindCount, tray.doubleBindCount)
		}
	})
}

func TestHandleMainWindowClosing(t *testing.T) {
	t.Parallel()
	t.Run("quitting allows close directly", func(t *testing.T) {
		var hidden, canceled, quitRequested bool
		handleMainWindowClosing(
			true,
			true,
			func() { hidden = true },
			func() { canceled = true },
			func() { quitRequested = true },
		)
		if hidden || canceled || quitRequested {
			t.Fatalf("expected no side effects when quitting, got hidden=%v canceled=%v quitRequested=%v", hidden, canceled, quitRequested)
		}
	})

	t.Run("canHide hides window and cancels close", func(t *testing.T) {
		var hidden, canceled, quitRequested bool
		handleMainWindowClosing(
			false,
			true,
			func() { hidden = true },
			func() { canceled = true },
			func() { quitRequested = true },
		)
		if !hidden || !canceled || quitRequested {
			t.Fatalf("expected hidden=true canceled=true quitRequested=false, got hidden=%v canceled=%v quitRequested=%v", hidden, canceled, quitRequested)
		}
	})

	t.Run("tray unavailable cancels close and requests quit instead of hiding", func(t *testing.T) {
		var hidden, canceled, quitRequested bool
		handleMainWindowClosing(
			false,
			false,
			func() { hidden = true },
			func() { canceled = true },
			func() { quitRequested = true },
		)
		if hidden || !canceled || !quitRequested {
			t.Fatalf("expected hidden=false canceled=true quitRequested=true, got hidden=%v canceled=%v quitRequested=%v", hidden, canceled, quitRequested)
		}
	})
}

func TestRequestQuitDoesNotAssumeIdleOnRuntimeHTTP503(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = w.Write([]byte(`{"error":"temporarily unavailable"}`))
	}))
	defer srv.Close()

	var quitting atomic.Bool
	ctrl := newDesktopBackendController(&backendTarget{URL: srv.URL, Attached: false, PID: 777}, "127.0.0.1:0", "", "v2.1.0", &quitting)
	shell := &desktopShell{backendCtrl: ctrl}
	quitCalled := false
	sys := &desktopSystemController{
		shell:     shell,
		quitAppFn: func() { quitCalled = true },
	}

	sys.RequestQuit()
	if quitCalled {
		t.Fatal("RequestQuit must not silently quit when /api/v1/system/runtime returns HTTP 503")
	}
}

func TestDesktopDoesNotClaimManagedOwnershipAcrossDifferentDataDirs(t *testing.T) {
	t.Parallel()
	dirA := t.TempDir()
	dirB := t.TempDir()
	dbB := filepath.Join(dirB, "clowder.db")

	// Server A is desktop-managed for dirA on a shared loopback address.
	var shutdownCalled atomic.Bool
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.1.0"}`))
		case "/api/v1/system/runtime":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":5151,"managedByDesktop":true,"dataDir":` + strconv.Quote(dirA) + `}`))
		case "/api/v1/local/shutdown":
			shutdownCalled.Store(true)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srvA.Close()

	// Even if a desktop for dirB checks identity against srvA, it must treat srvA as Attached=true
	// (foreign dataDir) and never shut down srvA on quit.
	var quitting atomic.Bool
	ctrlB := newDesktopBackendController(&backendTarget{URL: srvA.URL, Attached: false, PID: 5151}, "127.0.0.1:0", dbB, "v2.1.0", &quitting)
	if err := ctrlB.ShutdownManaged(context.Background(), "desktop B quit"); err != nil {
		t.Fatalf("ShutdownManaged: %v", err)
	}
	if shutdownCalled.Load() {
		t.Fatal("desktop for dirB must NOT shut down managed server belonging to dirA")
	}
	_, attached := ctrlB.Current()
	if !attached {
		t.Fatal("expected foreign dataDir server to be downgraded to Attached=true")
	}
}

func TestDesktopCleanupSkipsShutdownManagedWhenKeepBackendMarkerPresent(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "clowder.db")

	if err := updater.WriteDesktopState(dbPath, os.Getpid(), "v2.1.0"); err != nil {
		t.Fatalf("WriteDesktopState: %v", err)
	}
	if err := updater.MarkKeepBackendOnQuit(dir); err != nil {
		t.Fatalf("MarkKeepBackendOnQuit: %v", err)
	}

	var shutdownCalled atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok","version":"v2.1.0"}`))
		case "/api/v1/system/runtime":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"version":"v2.1.0","pid":6262,"managedByDesktop":true,"dataDir":` + strconv.Quote(dir) + `}`))
		case "/api/v1/local/shutdown":
			shutdownCalled.Store(true)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	shell := &desktopShell{
		dataPath:     dbPath,
		watchdogStop: make(chan struct{}),
	}
	shell.backendCtrl = newDesktopBackendController(&backendTarget{URL: srv.URL, Attached: false, PID: 6262}, "127.0.0.1:0", dbPath, "v2.1.0", &shell.quitting)

	shell.cleanup()

	if shutdownCalled.Load() {
		t.Fatal("desktop cleanup must NOT shut down managed backend when keep-backend-on-quit marker is present")
	}
	if updater.IsKeepBackendOnQuitActive(dir) {
		t.Fatal("expected cleanup to consume keep-backend-on-quit marker")
	}
	if _, err := updater.ReadDesktopState(dbPath); !os.IsNotExist(err) {
		t.Fatalf("expected cleanup to remove its own desktop.json, got err=%v", err)
	}
}
