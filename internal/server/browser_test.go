package server

import (
	"bytes"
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

	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/library"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestBrowserHTTPConfigOriginAndEnableMCP(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".codex"), 0o755)
	_ = os.MkdirAll(filepath.Join(home, ".claude"), 0o755)

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	var openedOpts []browser.OpenOptions
	var revealedDirs []string
	nextOpenResult := browser.OpenResult{
		BrowserID:            "brave",
		BrowserName:          "Brave Browser",
		ExtensionsURL:        "brave://extensions",
		OpenedExtensionsPage: true,
		ActivatedBrowser:     true,
	}
	srv.osHooks.detectBrowsers = func() []browser.BrowserInfo {
		return []browser.BrowserInfo{
			{ID: "brave", Name: "Brave Browser", ExtensionsURL: "brave://extensions", Running: true, IsDefault: true},
			{ID: "chrome", Name: "Google Chrome", ExtensionsURL: "chrome://extensions", Running: false, IsDefault: false},
		}
	}
	srv.osHooks.openExtensions = func(opts browser.OpenOptions) (browser.OpenResult, error) {
		openedOpts = append(openedOpts, opts)
		return nextOpenResult, nil
	}
	srv.osHooks.revealDir = func(dir string) error {
		revealedDirs = append(revealedDirs, dir)
		return nil
	}
	defer srv.Close()

	doReq := func(method, path string, body any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, path, &buf)
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	// 1. Status returns defaults & fixed extension ID
	rec := doReq(http.MethodGet, "/api/v1/browser/status", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status: %d %s", rec.Code, rec.Body.String())
	}
	var stResp struct {
		ExtensionID      string                `json:"extensionId"`
		Config           browser.Config        `json:"config"`
		DetectedBrowsers []browser.BrowserInfo `json:"detectedBrowsers"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &stResp); err != nil {
		t.Fatal(err)
	}
	if stResp.ExtensionID != browser.ExtensionID {
		t.Fatalf("unexpected extensionId: %q", stResp.ExtensionID)
	}
	if len(stResp.DetectedBrowsers) != 2 || stResp.DetectedBrowsers[0].ID != "brave" {
		t.Fatalf("unexpected detectedBrowsers: %+v", stResp.DetectedBrowsers)
	}
	if stResp.Config.IdleTimeoutSec != 180 || stResp.Config.MaxTabsPerSession != 6 {
		t.Fatalf("unexpected default config: %+v", stResp.Config)
	}

	// 2. Update config persists to SQLite settings and survives a new Server instance
	rec = doReq(http.MethodPut, "/api/v1/browser/config", browser.Config{IdleTimeoutSec: 240, MaxTabsPerSession: 8})
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	defer srv2.Close()
	if got := srv2.browserState.relay.Config(); got.IdleTimeoutSec != 240 || got.MaxTabsPerSession != 8 {
		t.Fatalf("persisted config not restored: %+v", got)
	}

	// 3. Install to temp folder succeeds
	extDir := filepath.Join(t.TempDir(), "ext")
	rec = doReq(http.MethodPost, "/api/v1/browser/install", map[string]string{"dir": extDir})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST install: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("manifest.json not written: %v", err)
	}

	// 4. Enable MCP with openGuide=true adds clowder-browser & triggers Chrome + folder reveal
	rec = doReq(http.MethodPost, "/api/v1/browser/enable-mcp", map[string]any{"openGuide": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	view, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, m := range view.MCP {
		if m.Name == "clowder-browser" && m.Command == "/usr/local/bin/clowder" && len(m.Args) == 2 && m.Args[0] == "mcp" && m.Args[1] == "browser" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("clowder-browser not found in library MCP: %+v", view.MCP)
	}
	if len(openedOpts) != 1 || openedOpts[0].ExtensionID != "" || openedOpts[0].ActivateOnFallback || len(revealedDirs) != 1 {
		t.Fatalf("expected Brave + Finder launch on enable-mcp, got opened=%+v revealed=%v", openedOpts, revealedDirs)
	}

	// 4b. When direct extensions-page navigation falls back to clipboard, enable-mcp does not steal focus to Finder
	nextOpenResult = browser.OpenResult{
		BrowserID:            "brave",
		BrowserName:          "Brave Browser",
		ExtensionsURL:        "brave://extensions",
		OpenedExtensionsPage: false,
		CopiedURL:            true,
		FallbackReason:       "apple_events_denied",
	}
	rec = doReq(http.MethodPost, "/api/v1/browser/enable-mcp", map[string]any{"openGuide": true, "browserHint": "brave"})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp fallback: %d %s", rec.Code, rec.Body.String())
	}
	if len(revealedDirs) != 1 {
		t.Fatalf("fallback enable-mcp should not auto-reveal Finder and steal focus, got revealed=%v", revealedDirs)
	}

	// 4c. open-chrome with openBrowser=false only reveals folder without invoking browser opener
	rec = doReq(http.MethodPost, "/api/v1/browser/open-chrome", map[string]any{
		"openBrowser":  false,
		"revealFolder": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST open-chrome folder-only: %d %s", rec.Code, rec.Body.String())
	}
	if len(openedOpts) != 2 || len(revealedDirs) != 2 {
		t.Fatalf("expected folder-only reveal without extra openExtensions call; opened=%d revealed=%d", len(openedOpts), len(revealedDirs))
	}

	nextOpenResult = browser.OpenResult{
		BrowserID:            "brave",
		BrowserName:          "Brave Browser",
		ExtensionsURL:        "brave://extensions/?id=" + browser.ExtensionID,
		OpenedExtensionsPage: true,
		ActivatedBrowser:     true,
	}

	// 5. Uninstall removes clowder-browser from Library, deletes target extension dir, and opens extension detail page
	rec = doReq(http.MethodPost, "/api/v1/browser/uninstall", map[string]any{
		"removeFolder": true,
		"openChrome":   true,
		"dir":          extDir,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(extDir); !os.IsNotExist(err) {
		t.Fatalf("expected extDir to be removed on uninstall, err=%v", err)
	}
	viewAfter, _ := mgr.View()
	for _, m := range viewAfter.MCP {
		if m.Name == "clowder-browser" {
			t.Fatalf("clowder-browser still present after uninstall")
		}
	}
	if len(openedOpts) != 3 || openedOpts[2].ExtensionID != browser.ExtensionID || !openedOpts[2].ActivateOnFallback {
		t.Fatalf("expected uninstall to open browser extension details for %q, got %+v", browser.ExtensionID, openedOpts)
	}

	// 6. WebSocket rejects foreign Origin
	wsReq := httptest.NewRequest(http.MethodGet, "/api/v1/browser/ws", nil)
	wsReq.RemoteAddr = "127.0.0.1:54322"
	wsReq.Header.Set("Origin", "https://evil.example.com")
	wsRec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(wsRec, wsReq)
	if wsRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin, got %d", wsRec.Code)
	}
}

func TestBrowserUninstallFolderBehavior(t *testing.T) {
	home := t.TempDir()
	t.Setenv("CLOWDER_HOST_HOME", home)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	srv.osHooks.detectBrowsers = func() []browser.BrowserInfo { return nil }
	defer srv.Close()

	doReq := func(method, path string, rawBody string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(rawBody))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	type uninstallResp struct {
		FolderRemoved     bool   `json:"folderRemoved"`
		FolderRemoveError string `json:"folderRemoveError"`
		Status            struct {
			ExtensionDir     string `json:"extensionDir"`
			ExtensionWritten bool   `json:"extensionWritten"`
		} `json:"status"`
	}

	extDir := browser.DefaultDir()

	// 1. enable-mcp with openGuide=false registers MCP without writing the extension dir;
	// explicit install writes it, and empty JSON body `{}` defaults removeFolder to false.
	if rec := doReq(http.MethodPost, "/api/v1/browser/enable-mcp", `{"openGuide": false}`); rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); !os.IsNotExist(err) {
		t.Fatalf("expected enable-mcp(openGuide=false) not to extract extension dir, err=%v", err)
	}
	if rec := doReq(http.MethodPost, "/api/v1/browser/install", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("POST install: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("expected manifest.json in default dir: %v", err)
	}

	rec := doReq(http.MethodPost, "/api/v1/browser/uninstall", `{}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall {}: %d %s", rec.Code, rec.Body.String())
	}
	var got uninstallResp
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.FolderRemoved || got.FolderRemoveError != "" {
		t.Fatalf("expected folderRemoved=false and empty error for {}, got %+v", got)
	}
	if !got.Status.ExtensionWritten {
		t.Fatalf("expected status.extensionWritten=true after default uninstall, got %+v", got.Status)
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("expected default extDir to stay on disk, stat err=%v", err)
	}
	viewAfterDefault, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range viewAfterDefault.MCP {
		if m.Name == "clowder-browser" {
			t.Fatalf("clowder-browser should be withdrawn on default uninstall")
		}
	}

	// 2. Explicit {"removeFolder": false} also keeps extension dir intact.
	rec = doReq(http.MethodPost, "/api/v1/browser/uninstall", `{"removeFolder": false}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall removeFolder=false: %d %s", rec.Code, rec.Body.String())
	}
	got = uninstallResp{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.FolderRemoved || got.FolderRemoveError != "" {
		t.Fatalf("expected folderRemoved=false and empty error when keeping folder, got %+v", got)
	}
	if !got.Status.ExtensionWritten {
		t.Fatalf("expected status.extensionWritten=true when folder is kept, got %+v", got.Status)
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("expected extDir to stay on disk, err=%v", err)
	}

	// 3. Explicit {"removeFolder": true} deletes extension dir and updates real disk status.
	rec = doReq(http.MethodPost, "/api/v1/browser/uninstall", `{"removeFolder": true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall removeFolder=true: %d %s", rec.Code, rec.Body.String())
	}
	got = uninstallResp{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.FolderRemoved || got.FolderRemoveError != "" {
		t.Fatalf("expected folderRemoved=true and empty error for removeFolder=true, got %+v", got)
	}
	if got.Status.ExtensionWritten {
		t.Fatalf("expected status.extensionWritten=false after removeFolder=true, got %+v", got.Status)
	}
	if _, err := os.Stat(extDir); !os.IsNotExist(err) {
		t.Fatalf("expected default extDir to be removed, stat err=%v", err)
	}

	// 4. Deletion failure when removeFolder=true surfaces folderRemoveError, folderRemoved=false, and real disk status.
	if rec := doReq(http.MethodPost, "/api/v1/browser/install", `{}`); rec.Code != http.StatusOK {
		t.Fatalf("POST install #2: %d %s", rec.Code, rec.Body.String())
	}
	srv.osHooks.removeBrowserDir = func(dir string) error {
		return errors.New("access is denied")
	}
	rec = doReq(http.MethodPost, "/api/v1/browser/uninstall", `{"removeFolder": true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall failing remove: %d %s", rec.Code, rec.Body.String())
	}
	got = uninstallResp{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.FolderRemoved {
		t.Fatalf("expected folderRemoved=false on removal failure, got %+v", got)
	}
	if !strings.Contains(got.FolderRemoveError, "access is denied") {
		t.Fatalf("expected folderRemoveError to contain failure reason, got %+v", got)
	}
	if !got.Status.ExtensionWritten {
		t.Fatalf("expected status.extensionWritten=true to match remaining disk folder, got %+v", got.Status)
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("expected extDir to still exist after simulated failure, err=%v", err)
	}

	// 5. When folder is already absent, explicit removeFolder=true still succeeds cleanly without false error.
	srv.osHooks.removeBrowserDir = browser.Remove
	if err := browser.Remove(extDir); err != nil {
		t.Fatal(err)
	}
	rec = doReq(http.MethodPost, "/api/v1/browser/uninstall", `{"removeFolder": true}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall already-missing dir: %d %s", rec.Code, rec.Body.String())
	}
	got = uninstallResp{}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.FolderRemoved || got.FolderRemoveError != "" || got.Status.ExtensionWritten {
		t.Fatalf("expected clean idempotent uninstall when dir already missing, got %+v", got)
	}
}

func TestDesktopBrowserCredential(t *testing.T) {
	t.Parallel()
	s := &Server{browserState: serverBrowserState{relay: browser.NewRelay()}}
	defer s.browserState.relay.Close()
	db := filepath.Join(t.TempDir(), "local.db")
	if err := s.initDesktopBrowser(db); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(db + ".browser-desktop.token")
	if err != nil || len(b) != 64 || string(b) != s.DesktopBrowserToken() {
		t.Fatal("invalid credential file", err)
	}
	if err := s.initDesktopBrowser(db); err != nil || string(b) == s.DesktopBrowserToken() {
		t.Fatal("credential did not rotate", err)
	}
}

func TestEmbeddedBrowserAutoRegisterAndOptOut(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	defer srv.Close()

	hasBrowserMCP := func() bool {
		v, err := mgr.View()
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range v.MCP {
			if m.Name == "clowder-browser" {
				return true
			}
		}
		return false
	}

	// 1. Fresh embedded connect auto-registers clowder-browser without opt-out.
	srv.autoRegisterEmbeddedBrowserMCP()
	if !hasBrowserMCP() {
		t.Fatal("expected autoRegisterEmbeddedBrowserMCP to register clowder-browser")
	}

	// 2. Explicit uninstall sets opt-out so subsequent reconnect does NOT re-register.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/browser/uninstall", strings.NewReader(`{}`))
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("uninstall failed: %d %s", rec.Code, rec.Body.String())
	}
	if hasBrowserMCP() {
		t.Fatal("expected clowder-browser to be removed after uninstall")
	}
	srv.autoRegisterEmbeddedBrowserMCP()
	if hasBrowserMCP() {
		t.Fatal("expected opt-out to prevent auto-register after explicit uninstall")
	}

	// 3. Explicit enable clears opt-out and re-registers clowder-browser.
	req = httptest.NewRequest(http.MethodPost, "/api/v1/browser/enable-mcp", strings.NewReader(`{"openGuide":false}`))
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("enable-mcp failed: %d %s", rec.Code, rec.Body.String())
	}
	if !hasBrowserMCP() {
		t.Fatal("expected clowder-browser to be re-registered after enable-mcp")
	}
	if optOut, _ := st.GetSetting(req.Context(), browserAutoRegisterOptOutKey); optOut != "" {
		t.Fatalf("expected enable-mcp to clear opt-out, got %q", optOut)
	}

	// 4. DB failure on opt-out read aborts auto-register; write failures propagate as HTTP 500.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	mgr2 := library.NewManager(filepath.Join(t.TempDir(), ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv.SetLibraryManager(mgr2)
	srv.autoRegisterEmbeddedBrowserMCP()
	if v, err := mgr2.View(); err != nil {
		t.Fatal(err)
	} else {
		for _, m := range v.MCP {
			if m.Name == "clowder-browser" {
				t.Fatal("expected auto-register to abort when opt-out setting read fails")
			}
		}
	}
	for _, path := range []string{"/api/v1/browser/uninstall", "/api/v1/browser/enable-mcp"} {
		req = httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{}`))
		req.Host = "127.0.0.1:3030"
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 for %s when store is closed, got %d %s", path, rec.Code, rec.Body.String())
		}
	}
}

func TestEmbeddedBrowserAutoRegisterLifecycle(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")

	// A closed server must not schedule the auto-register on the background wait group.
	srv.Close()
	srv.scheduleEmbeddedBrowserAutoRegister()
	if v, err := mgr.View(); err != nil {
		t.Fatal(err)
	} else {
		for _, m := range v.MCP {
			if m.Name == "clowder-browser" {
				t.Fatal("closed server resurrected clowder-browser MCP")
			}
		}
	}
}

func TestEmbeddedBrowserAutoRegisterConcurrentUninstall(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	defer srv.Close()

	hasBrowserMCP := func() bool {
		v, err := mgr.View()
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range v.MCP {
			if m.Name == "clowder-browser" {
				return true
			}
		}
		return false
	}

	srv.autoRegisterEmbeddedBrowserMCP()
	if !hasBrowserMCP() {
		t.Fatal("expected registration before uninstall")
	}
	// Uninstall sets opt-out and removes the MCP while an auto-register may be
	// racing; the mutex serializes them and the opt-out must win.
	req := httptest.NewRequest(http.MethodPost, "/api/v1/browser/uninstall", strings.NewReader(`{}`))
	req.Host = "127.0.0.1:3030"
	req.RemoteAddr = "127.0.0.1:54321"
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		srv.Handler().ServeHTTP(rec, req)
		close(done)
	}()
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			srv.autoRegisterEmbeddedBrowserMCP()
		}()
	}
	<-done
	wg.Wait()
	if rec.Code != http.StatusOK {
		t.Fatalf("uninstall failed: %d %s", rec.Code, rec.Body.String())
	}
	for i := 0; i < 20; i++ {
		srv.autoRegisterEmbeddedBrowserMCP()
	}
	if hasBrowserMCP() {
		t.Fatal("auto-register resurrected clowder-browser after uninstall")
	}
}

func TestEmbeddedBrowserAutoRegisterViewErrorAborts(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	if err := os.MkdirAll(libDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// Corrupt library.json so mgr.View() returns an error.
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	mgr := library.NewManager(libDir, library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	defer srv.Close()

	if _, err := mgr.View(); err == nil {
		t.Fatal("expected View error for corrupt library")
	}
	srv.autoRegisterEmbeddedBrowserMCP()
	// The corrupt library must not be overwritten by a registration attempt.
	raw, err := os.ReadFile(filepath.Join(libDir, "library.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != "{not json" {
		t.Fatalf("auto-register overwrote corrupt library despite View failure: %s", raw)
	}
}

func TestEmbeddedBrowserAutoRegisterWaitsOnClose(t *testing.T) {
	t.Parallel()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	home := t.TempDir()
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv := New(st, nil, runtime.NewDefaultRegistry())
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")

	// Hold mcpMu so the scheduled auto-register deterministically parks inside
	// it; Close must then block in bgWG.Wait until the task unwinds, and the
	// cancelled lifecycle context must keep it from writing to the library.
	// Waiting on the cancelled lifecycle context (rather than sleeping) proves
	// Close reached cancellation before mcpMu is released, with no scheduling
	// assumptions.
	srv.browserState.mcpMu.Lock()
	srv.scheduleEmbeddedBrowserAutoRegister()
	closeDone := make(chan error, 1)
	go func() {
		closeDone <- srv.Close()
	}()
	select {
	case err := <-closeDone:
		srv.browserState.mcpMu.Unlock()
		t.Fatalf("Close returned while the background auto-register task still held mcpMu: %v", err)
	case <-srv.lifeCtxOrBg().Done():
	case <-time.After(5 * time.Second):
		srv.browserState.mcpMu.Unlock()
		t.Fatal("timed out waiting for Close to cancel the lifecycle context")
	}
	// Cancellation has happened, but Close must still be blocked on bgWG.Wait
	// because the background task holds mcpMu.
	select {
	case err := <-closeDone:
		srv.browserState.mcpMu.Unlock()
		t.Fatalf("Close returned while the background auto-register task still held mcpMu: %v", err)
	default:
	}
	srv.browserState.mcpMu.Unlock()
	if err := <-closeDone; err != nil {
		t.Fatal(err)
	}
	v, err := mgr.View()
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range v.MCP {
		if m.Name == "clowder-browser" {
			t.Fatal("auto-register ran to completion after lifecycle context was cancelled")
		}
	}
}
