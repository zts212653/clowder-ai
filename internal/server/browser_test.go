package server

import (
	"context"
	"errors"
	"net/http"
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

func newBrowserTestServer(t *testing.T, home string, cliDirs ...string) (*Server, *store.Store, *library.Manager) {
	t.Helper()
	srv, st, _, _ := newTestServer(t)
	if home == "" {
		home = t.TempDir()
	}
	for _, d := range cliDirs {
		_ = os.MkdirAll(filepath.Join(home, d), 0o755)
	}
	mgr := library.NewManager(filepath.Join(home, ".clowder-l", "library"), library.Options{
		HomeDir:     home,
		DisablePATH: true,
	})
	srv.SetLibraryManager(mgr)
	srv.SetBrowserEnv("http://127.0.0.1:3030", "/usr/local/bin/clowder")
	return srv, st, mgr
}

func hasBrowserMCP(t *testing.T, mgr *library.Manager) bool {
	t.Helper()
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

func TestBrowserHTTPConfigOriginAndEnableMCP(t *testing.T) {
	t.Parallel()
	srv, st, mgr := newBrowserTestServer(t, "", ".codex", ".claude")
	var openedOpts []browser.OpenOptions
	var revealedDirs []string
	nextOpenResult := browser.OpenResult{
		BrowserID: "brave", BrowserName: "Brave Browser", ExtensionsURL: "brave://extensions",
		OpenedExtensionsPage: true, ActivatedBrowser: true,
	}
	srv.osHooks.detectBrowsers = func() []browser.BrowserInfo {
		return []browser.BrowserInfo{
			{ID: "brave", Name: "Brave Browser", ExtensionsURL: "brave://extensions", Running: true, IsDefault: true},
			{ID: "chrome", Name: "Google Chrome", ExtensionsURL: "chrome://extensions"},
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
	h := srv.Handler()

	// 1. Status returns defaults & fixed extension ID.
	var stResp struct {
		ExtensionID      string                `json:"extensionId"`
		Config           browser.Config        `json:"config"`
		DetectedBrowsers []browser.BrowserInfo `json:"detectedBrowsers"`
	}
	mustJSON(t, doReq(t, h, http.MethodGet, "/api/v1/browser/status", nil, withLocal), http.StatusOK, &stResp)
	if stResp.ExtensionID != browser.ExtensionID || len(stResp.DetectedBrowsers) != 2 || stResp.DetectedBrowsers[0].ID != "brave" ||
		stResp.Config.IdleTimeoutSec != 180 || stResp.Config.MaxTabsPerSession != 6 {
		t.Fatalf("unexpected status: %+v", stResp)
	}

	// 2. Update config persists to SQLite settings and survives a new Server instance.
	if rec := doReq(t, h, http.MethodPut, "/api/v1/browser/config", browser.Config{IdleTimeoutSec: 240, MaxTabsPerSession: 8}, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("PUT config: %d %s", rec.Code, rec.Body.String())
	}
	srv2 := New(st, nil, runtime.NewDefaultRegistry())
	defer srv2.Close()
	if got := srv2.browserState.relay.Config(); got.IdleTimeoutSec != 240 || got.MaxTabsPerSession != 8 {
		t.Fatalf("persisted config not restored: %+v", got)
	}

	// 3. Install to temp folder succeeds.
	extDir := filepath.Join(t.TempDir(), "ext")
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/install", map[string]string{"dir": extDir}, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("POST install: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("manifest.json not written: %v", err)
	}

	// 4. Enable MCP with openGuide=true adds clowder-browser & triggers browser + folder reveal.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/enable-mcp", map[string]any{"openGuide": true}, withLocal); rec.Code != http.StatusOK {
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

	// 4b. Clipboard fallback does not steal focus to Finder.
	nextOpenResult = browser.OpenResult{
		BrowserID: "brave", BrowserName: "Brave Browser", ExtensionsURL: "brave://extensions",
		CopiedURL: true, FallbackReason: "apple_events_denied",
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/enable-mcp", map[string]any{"openGuide": true, "browserHint": "brave"}, withLocal); rec.Code != http.StatusOK || len(revealedDirs) != 1 {
		t.Fatalf("fallback enable-mcp: code=%d revealed=%v", rec.Code, revealedDirs)
	}

	// 4c. open-chrome with openBrowser=false only reveals folder.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/open-chrome", map[string]any{"openBrowser": false, "revealFolder": true}, withLocal); rec.Code != http.StatusOK || len(openedOpts) != 2 || len(revealedDirs) != 2 {
		t.Fatalf("open-chrome folder-only: code=%d opened=%d revealed=%d", rec.Code, len(openedOpts), len(revealedDirs))
	}

	// 5. Uninstall removes clowder-browser, deletes extDir, and opens extension detail page.
	nextOpenResult = browser.OpenResult{
		BrowserID: "brave", BrowserName: "Brave Browser", ExtensionsURL: "brave://extensions/?id=" + browser.ExtensionID,
		OpenedExtensionsPage: true, ActivatedBrowser: true,
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/uninstall", map[string]any{
		"removeFolder": true, "openChrome": true, "dir": extDir,
	}, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("POST uninstall: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(extDir); !os.IsNotExist(err) {
		t.Fatalf("expected extDir removed on uninstall, err=%v", err)
	}
	if hasBrowserMCP(t, mgr) {
		t.Fatal("clowder-browser still present after uninstall")
	}
	if len(openedOpts) != 3 || openedOpts[2].ExtensionID != browser.ExtensionID || !openedOpts[2].ActivateOnFallback {
		t.Fatalf("expected uninstall to open browser extension details for %q, got %+v", browser.ExtensionID, openedOpts)
	}

	// 6. WebSocket rejects foreign Origin.
	if wsRec := doReq(t, h, http.MethodGet, "/api/v1/browser/ws", nil, withLocal, func(r *http.Request) {
		r.Header.Set("Origin", "https://evil.example.com")
	}); wsRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for foreign origin, got %d", wsRec.Code)
	}
}

func TestBrowserUninstallFolderBehavior(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	srv, _, mgr := newBrowserTestServer(t, home)
	srv.osHooks.detectBrowsers = func() []browser.BrowserInfo { return nil }
	h := srv.Handler()

	type uninstallResp struct {
		FolderRemoved     bool   `json:"folderRemoved"`
		FolderRemoveError string `json:"folderRemoveError"`
		Status            struct {
			ExtensionDir     string `json:"extensionDir"`
			ExtensionWritten bool   `json:"extensionWritten"`
		} `json:"status"`
	}
	postUninstall := func(body string) uninstallResp {
		t.Helper()
		var got uninstallResp
		mustJSON(t, doReq(t, h, http.MethodPost, "/api/v1/browser/uninstall", body, withLocal), http.StatusOK, &got)
		return got
	}

	extDir := browser.DefaultDir()

	// 1. enable-mcp(openGuide=false) registers MCP without writing extDir; explicit install writes it;
	// empty JSON `{}` defaults removeFolder=false.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/enable-mcp", `{"openGuide":false}`, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("POST enable-mcp: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); !os.IsNotExist(err) {
		t.Fatalf("expected enable-mcp(openGuide=false) not to extract extDir, err=%v", err)
	}
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/install", `{}`, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("POST install: %d %s", rec.Code, rec.Body.String())
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("expected manifest.json in default dir: %v", err)
	}

	// Default `{}` and explicit removeFolder=false both keep extDir on disk and withdraw MCP.
	for _, body := range []string{`{}`, `{"removeFolder":false}`} {
		got := postUninstall(body)
		if got.FolderRemoved || got.FolderRemoveError != "" || !got.Status.ExtensionWritten {
			t.Fatalf("uninstall %s unexpected: %+v", body, got)
		}
		if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
			t.Fatalf("uninstall %s should keep extDir on disk: %v", body, err)
		}
		if hasBrowserMCP(t, mgr) {
			t.Fatalf("clowder-browser should be withdrawn on uninstall %s", body)
		}
	}

	// 2. Explicit removeFolder=true deletes extDir and updates real disk status.
	got := postUninstall(`{"removeFolder":true}`)
	if !got.FolderRemoved || got.FolderRemoveError != "" || got.Status.ExtensionWritten {
		t.Fatalf("removeFolder=true unexpected: %+v", got)
	}
	if _, err := os.Stat(extDir); !os.IsNotExist(err) {
		t.Fatalf("expected default extDir removed, err=%v", err)
	}

	// 3. Removal failure surfaces folderRemoveError, folderRemoved=false, and real disk status.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/install", `{}`, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("POST install #2: %d %s", rec.Code, rec.Body.String())
	}
	srv.osHooks.removeBrowserDir = func(string) error { return errors.New("access is denied") }
	got = postUninstall(`{"removeFolder":true}`)
	if got.FolderRemoved || !strings.Contains(got.FolderRemoveError, "access is denied") || !got.Status.ExtensionWritten {
		t.Fatalf("failing remove unexpected: %+v", got)
	}
	if _, err := os.Stat(filepath.Join(extDir, "manifest.json")); err != nil {
		t.Fatalf("expected extDir still exists after failed remove: %v", err)
	}

	// 4. Already-missing folder succeeds idempotently.
	srv.osHooks.removeBrowserDir = browser.Remove
	if err := browser.Remove(extDir); err != nil {
		t.Fatal(err)
	}
	got = postUninstall(`{"removeFolder":true}`)
	if !got.FolderRemoved || got.FolderRemoveError != "" || got.Status.ExtensionWritten {
		t.Fatalf("idempotent uninstall unexpected: %+v", got)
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
	home := t.TempDir()
	srv, st, mgr := newBrowserTestServer(t, home)
	h := srv.Handler()

	// 1. Fresh embedded connect auto-registers clowder-browser without opt-out.
	srv.autoRegisterEmbeddedBrowserMCP()
	if !hasBrowserMCP(t, mgr) {
		t.Fatal("expected autoRegisterEmbeddedBrowserMCP to register clowder-browser")
	}

	// 2. Explicit uninstall sets opt-out so subsequent reconnect does NOT re-register.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/uninstall", `{}`, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("uninstall failed: %d %s", rec.Code, rec.Body.String())
	}
	if hasBrowserMCP(t, mgr) {
		t.Fatal("expected clowder-browser removed after uninstall")
	}
	srv.autoRegisterEmbeddedBrowserMCP()
	if hasBrowserMCP(t, mgr) {
		t.Fatal("expected opt-out to prevent auto-register after explicit uninstall")
	}

	// 3. Explicit enable clears opt-out and re-registers clowder-browser.
	if rec := doReq(t, h, http.MethodPost, "/api/v1/browser/enable-mcp", `{"openGuide":false}`, withLocal); rec.Code != http.StatusOK {
		t.Fatalf("enable-mcp failed: %d %s", rec.Code, rec.Body.String())
	}
	if !hasBrowserMCP(t, mgr) {
		t.Fatal("expected clowder-browser re-registered after enable-mcp")
	}
	if optOut, _ := st.GetSetting(context.Background(), browserAutoRegisterOptOutKey); optOut != "" {
		t.Fatalf("expected enable-mcp to clear opt-out, got %q", optOut)
	}

	// 4. DB failure on opt-out read aborts auto-register; write failures propagate as HTTP 500.
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	mgr2 := library.NewManager(filepath.Join(t.TempDir(), ".clowder-l", "library"), library.Options{HomeDir: home, DisablePATH: true})
	srv.SetLibraryManager(mgr2)
	srv.autoRegisterEmbeddedBrowserMCP()
	if hasBrowserMCP(t, mgr2) {
		t.Fatal("expected auto-register to abort when opt-out setting read fails")
	}
	for _, path := range []string{"/api/v1/browser/uninstall", "/api/v1/browser/enable-mcp"} {
		if rec := doReq(t, h, http.MethodPost, path, `{}`, withLocal); rec.Code != http.StatusInternalServerError {
			t.Fatalf("expected 500 for %s when store is closed, got %d %s", path, rec.Code, rec.Body.String())
		}
	}
}

func TestEmbeddedBrowserAutoRegisterConcurrentUninstall(t *testing.T) {
	t.Parallel()
	srv, _, mgr := newBrowserTestServer(t, "")
	h := srv.Handler()

	srv.autoRegisterEmbeddedBrowserMCP()
	if !hasBrowserMCP(t, mgr) {
		t.Fatal("expected registration before uninstall")
	}
	var code int
	done := make(chan struct{})
	go func() {
		code = doReq(t, h, http.MethodPost, "/api/v1/browser/uninstall", `{}`, withLocal).Code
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
	if code != http.StatusOK {
		t.Fatalf("uninstall failed: %d", code)
	}
	for i := 0; i < 20; i++ {
		srv.autoRegisterEmbeddedBrowserMCP()
	}
	if hasBrowserMCP(t, mgr) {
		t.Fatal("auto-register resurrected clowder-browser after uninstall")
	}
}

func TestEmbeddedBrowserAutoRegisterViewErrorAborts(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	libDir := filepath.Join(home, ".clowder-l", "library")
	if err := os.MkdirAll(libDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(libDir, "library.json"), []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	srv, _, mgr := newBrowserTestServer(t, home)
	if _, err := mgr.View(); err == nil {
		t.Fatal("expected View error for corrupt library")
	}
	srv.autoRegisterEmbeddedBrowserMCP()
	if raw, err := os.ReadFile(filepath.Join(libDir, "library.json")); err != nil || string(raw) != "{not json" {
		t.Fatalf("auto-register overwrote corrupt library despite View failure: err=%v raw=%s", err, raw)
	}
}

func TestEmbeddedBrowserAutoRegisterWaitsOnClose(t *testing.T) {
	t.Parallel()
	srv, _, mgr := newBrowserTestServer(t, "")

	// Hold mcpMu so the scheduled auto-register deterministically parks inside it;
	// Close must block in bgWG.Wait until it unwinds, and cancelled lifecycle context prevents writes.
	srv.browserState.mcpMu.Lock()
	srv.scheduleEmbeddedBrowserAutoRegister()
	closeDone := make(chan error, 1)
	go func() { closeDone <- srv.Close() }()
	select {
	case err := <-closeDone:
		srv.browserState.mcpMu.Unlock()
		t.Fatalf("Close returned while background auto-register held mcpMu: %v", err)
	case <-srv.lifeCtxOrBg().Done():
	case <-time.After(5 * time.Second):
		srv.browserState.mcpMu.Unlock()
		t.Fatal("timed out waiting for Close to cancel lifecycle context")
	}
	select {
	case err := <-closeDone:
		srv.browserState.mcpMu.Unlock()
		t.Fatalf("Close returned while background auto-register held mcpMu: %v", err)
	default:
	}
	srv.browserState.mcpMu.Unlock()
	if err := <-closeDone; err != nil {
		t.Fatal(err)
	}
	// Scheduling again on a closed server must also be a no-op.
	srv.scheduleEmbeddedBrowserAutoRegister()
	if hasBrowserMCP(t, mgr) {
		t.Fatal("auto-register ran after Close / lifecycle cancellation")
	}
}
