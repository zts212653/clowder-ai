package main

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/localserver"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func writeDesktopServerState(t *testing.T, dbPath, addr string) {
	if err := localserver.WriteState(dbPath, localserver.State{PID: os.Getpid(), Addr: addr, DataPath: dbPath, Version: "v2.0.0-test"}); err != nil {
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
	got := filterDesktopArgs([]string{"-psn_0_12345", "--addr", "127.0.0.1:3030"})
	if len(got) != 2 || got[0] != "--addr" || got[1] != "127.0.0.1:3030" {
		t.Fatalf("unexpected filtered args: %v", got)
	}
}

func TestResolveOrStartBackendAttachesToHealthyServer(t *testing.T) {
	srv := httptest.NewServer(healthHandler())
	defer srv.Close()

	addr := strings.TrimPrefix(srv.URL, "http://")
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	writeDesktopServerState(t, dbPath, addr)

	target, err := resolveOrStartBackend(addr, dbPath, "v2.0.0", nil)
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if !target.Attached || target.Instance != nil {
		t.Fatalf("expected to attach to existing server, got %+v", target)
	}
	if target.URL != srv.URL {
		t.Fatalf("expected URL %q, got %q", srv.URL, target.URL)
	}
}

func TestResolveOrStartBackendStartsEmbeddedWhenNoneRunning(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "clowder.db")
	target, err := resolveOrStartBackend("127.0.0.1:0", dbPath, "v2.0.0-test", nil)
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	defer func() {
		if target.Instance != nil {
			_ = target.Instance.Close(t.Context())
		}
	}()
	if target.Attached || target.Instance == nil {
		t.Fatalf("expected embedded instance, got %+v", target)
	}
	if !strings.HasPrefix(target.URL, "http://127.0.0.1:") {
		t.Fatalf("unexpected URL: %q", target.URL)
	}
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
	target, err := resolveOrStartBackend(strings.TrimPrefix(srv.URL, "http://"), filepath.Join(t.TempDir(), "clowder.db"), "v2.0.0-test", nil)
	if err != nil {
		t.Fatalf("resolveOrStartBackend failed: %v", err)
	}
	if target.Attached || target.Instance == nil || target.URL == srv.URL {
		t.Fatalf("expected embedded backend instead of attaching to unrecorded server, got %+v", target)
	}
	defer func() { _ = target.Instance.Close(t.Context()) }()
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
		if !handleDesktopError(&application.FatalError{}, false, false, false, func() string { return testBackendURL }, cleanup) {
			t.Error("fatal WebView init error did not fall back")
		}
	})
	exerciseDesktopFallback(t, true, func(cleanup func()) {
		if !handleDesktopError(errors.New("unable to initialise WebView2 for window"), true, false, false, func() string { return testBackendURL }, cleanup) {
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
			if !handleDesktopError(errors.New(msg), false, false, false, func() string { return testBackendURL }, cleanup) {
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
	if handleDesktopError(errors.New("unrelated runtime error"), false, false, false, func() string { return testBackendURL }, noop) {
		t.Fatal("unrelated error fell back")
	}
	if handleDesktopError(errors.New("failed to create WebView2 environment"), false, false, true, func() string { return testBackendURL }, noop) {
		t.Fatal("post-uiReady WebView error fell back")
	}
	if handleDesktopError(errors.New("failed to create WebView2 environment"), false, true, false, func() string { return testBackendURL }, noop) {
		t.Fatal("quitting WebView error fell back")
	}
}

func TestWatchStartupUIReadyDiagnostics(t *testing.T) {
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

func TestHideHandedOverDesktopUIOrder(t *testing.T) {
	var calls []string
	origDock := hidePredecessorFromDockFn
	hidePredecessorFromDockFn = func() { calls = append(calls, "dock") }
	t.Cleanup(func() { hidePredecessorFromDockFn = origDock })

	hideHandedOverDesktopUI(
		func(fn func()) {
			calls = append(calls, "invoke")
			fn()
		},
		func() { calls = append(calls, "window") },
		func() { calls = append(calls, "tray") },
	)

	want := "invoke,window,tray,dock"
	if got := strings.Join(calls, ","); got != want {
		t.Fatalf("unexpected call order: got %q, want %q", got, want)
	}
}

func TestHideHandedOverDesktopUIWithoutInvokeStillHidesDock(t *testing.T) {
	dockHidden := false
	origDock := hidePredecessorFromDockFn
	hidePredecessorFromDockFn = func() { dockHidden = true }
	t.Cleanup(func() { hidePredecessorFromDockFn = origDock })

	hideHandedOverDesktopUI(nil, nil, nil)
	if !dockHidden {
		t.Fatal("expected hidePredecessorFromDockFn to be called when invoke is nil")
	}
}

func TestResolveEffectiveStartHidden(t *testing.T) {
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
