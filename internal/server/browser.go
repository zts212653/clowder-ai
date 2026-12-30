package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/browser"
	"github.com/meow-club/clowder-ai-air/internal/library"
)

const (
	browserConfigSettingKey      = "clowder_browser_config"
	browserAutoRegisterOptOutKey = "clowder_browser_autoregister_optout"
)

// SetBrowserEnv configures the local server URL and executable path used when
// installing the Chrome extension and registering the clowder-browser MCP server.
func (s *Server) SetBrowserEnv(serverURL, binPath string) {
	s.browserState.url = strings.TrimRight(strings.TrimSpace(serverURL), "/")
	s.browserState.bin = strings.TrimSpace(binPath)
	if s.browserState.url != "" {
		browser.Refresh(s.browserState.url)
	}
}

func (s *Server) browserServerURL() string {
	if s.browserState.url != "" {
		return s.browserState.url
	}
	return "http://127.0.0.1:3030"
}

func (s *Server) browserBinPath() string {
	if s.browserState.bin != "" {
		return s.browserState.bin
	}
	if exe, err := os.Executable(); err == nil && exe != "" {
		return exe
	}
	return "clowder"
}

func (s *Server) loadBrowserConfig() {
	if s.store == nil || s.browserState.relay == nil {
		return
	}
	raw, err := s.store.GetSetting(context.Background(), browserConfigSettingKey)
	if err != nil || strings.TrimSpace(raw) == "" {
		return
	}
	var cfg browser.Config
	if json.Unmarshal([]byte(raw), &cfg) == nil {
		s.browserState.relay.SetConfig(cfg)
	}
}

func (s *Server) handleBrowserWS(w http.ResponseWriter, r *http.Request) {
	s.browserState.relay.ServeWS(w, r)
}

func (s *Server) handleBrowserMCP(w http.ResponseWriter, r *http.Request) {
	s.browserState.relay.ServeMCP(w, r)
}

func (s *Server) handleBrowserCloseSession(w http.ResponseWriter, r *http.Request) {
	sid := strings.TrimSpace(r.PathValue("id"))
	closed := s.browserState.relay.CloseSession(r.Context(), sid)
	writeJSON(w, http.StatusOK, map[string]any{"closed": closed})
}

func (s *Server) handleBrowserStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, s.browserStatusPayload())
}

func (s *Server) cachedDetectedBrowsers() []browser.BrowserInfo {
	if s.osHooks.detectBrowsers == nil {
		return []browser.BrowserInfo{}
	}
	s.browserState.detectedMu.Lock()
	defer s.browserState.detectedMu.Unlock()
	if time.Since(s.browserState.detectedAt) < 30*time.Second && s.browserState.detectedCache != nil {
		out := make([]browser.BrowserInfo, len(s.browserState.detectedCache))
		copy(out, s.browserState.detectedCache)
		return out
	}
	detected := s.osHooks.detectBrowsers()
	if detected == nil {
		detected = []browser.BrowserInfo{}
	}
	s.browserState.detectedCache = detected
	s.browserState.detectedAt = time.Now()
	out := make([]browser.BrowserInfo, len(detected))
	copy(out, detected)
	return out
}

func (s *Server) browserStatusPayload() map[string]any {
	st := s.browserState.relay.Status()
	var embedded, extension bool
	for _, b := range st.Browsers {
		embedded = embedded || b.Kind == "embedded"
		extension = extension || b.Kind == "extension"
	}
	return map[string]any{
		"connected": st.Connected, "embeddedConnected": embedded, "extensionConnected": extension,
		"browsers":         st.Browsers,
		"detectedBrowsers": s.cachedDetectedBrowsers(),
		"managedCount":     st.ManagedCount,
		"activeSessions":   st.ActiveSessions,
		"extensionId":      st.ExtensionID,
		"extensionVersion": st.ExtensionVersion,
		"extensionDir":     st.ExtensionDir,
		"extensionWritten": st.ExtensionWritten,
		"config":           st.Config,
		"binPath":          s.browserBinPath(),
		"serverUrl":        s.browserServerURL(),
	}
}

func (s *Server) handleBrowserInstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Dir string `json:"dir"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	dir := strings.TrimSpace(body.Dir)
	if dir == "" {
		dir = browser.DefaultDir()
	}
	if err := browser.Write(dir, s.browserServerURL()); err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	writeJSON(w, http.StatusOK, s.browserStatusPayload())
}

func (s *Server) handleBrowserClean(w http.ResponseWriter, r *http.Request) {
	closed := s.browserState.relay.CleanAll(r.Context())
	writeJSON(w, http.StatusOK, map[string]any{
		"closed": closed,
		"status": s.browserStatusPayload(),
	})
}

func (s *Server) handleBrowserConfig(w http.ResponseWriter, r *http.Request) {
	var cfg browser.Config
	if err := decodeJSON(r, &cfg); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	applied := s.browserState.relay.SetConfig(cfg)
	if s.store != nil {
		if b, err := json.Marshal(applied); err == nil {
			_ = s.store.SetSetting(r.Context(), browserConfigSettingKey, string(b))
		}
	}
	writeJSON(w, http.StatusOK, s.browserStatusPayload())
}

// scheduleEmbeddedBrowserAutoRegister runs autoRegisterEmbeddedBrowserMCP on the
// server lifecycle background wait group, checking closed under lifecycle.mu
// exactly like triggerAsyncHarnessRefresh so Server.Close waits for it and a
// closed server never resurrects the MCP registration.
func (s *Server) scheduleEmbeddedBrowserAutoRegister() {
	s.lifecycle.mu.Lock()
	if s.lifecycle.closed {
		s.lifecycle.mu.Unlock()
		return
	}
	s.lifecycle.bgWG.Add(1)
	s.lifecycle.mu.Unlock()
	go func() {
		defer s.lifecycle.bgWG.Done()
		s.autoRegisterEmbeddedBrowserMCP()
	}()
}

func (s *Server) autoRegisterEmbeddedBrowserMCP() {
	s.browserState.mcpMu.Lock()
	defer s.browserState.mcpMu.Unlock()
	ctx := s.lifeCtxOrBg()
	if ctx.Err() != nil {
		return
	}
	if s.store != nil {
		optOut, err := s.store.GetSetting(ctx, browserAutoRegisterOptOutKey)
		if err != nil {
			applog.Warn("browser", "autoregister.optout_read_failed", "err", err)
			return
		}
		if strings.TrimSpace(optOut) == "1" {
			return
		}
	}
	if ctx.Err() != nil {
		return
	}
	mgr := s.libMgr()
	view, err := mgr.View()
	if err != nil {
		applog.Warn("browser", "autoregister.view_failed", "err", err)
		return
	}
	for _, m := range view.MCP {
		if m.Name == "clowder-browser" {
			return
		}
	}
	if ctx.Err() != nil {
		return
	}
	if _, err := mgr.UpsertBuiltinMCP(library.MCPServer{
		Name:      "clowder-browser",
		Transport: "stdio",
		Command:   s.browserBinPath(),
		Args:      []string{"mcp", "browser"},
		Local:     true,
		Disabled:  false,
		Note:      "猫咖内置浏览器工具（桌面端开箱即用，复用本机登录态；也可选配外置 Chrome / Edge 扩展，空闲与退出自动回收托管页）",
	}); err != nil {
		applog.Warn("browser", "autoregister.upsert_failed", "err", err)
	}
}

func (s *Server) upsertBuiltinMCPAndView(srv library.MCPServer) (library.SyncResult, library.View, error) {
	mgr := s.libMgr()
	res, err := mgr.UpsertBuiltinMCP(srv)
	if err != nil {
		return library.SyncResult{}, library.View{}, err
	}
	updatedView, err := mgr.View()
	if err != nil {
		return library.SyncResult{}, library.View{}, err
	}
	updatedView.Problems = res.Problems
	return res, updatedView, nil
}

// handleBrowserEnableMCP registers the built-in `clowder-browser` stdio MCP in
// the Library, syncs it to installed agents, and optionally extracts the Chrome
// extension folder + launches Chrome + Finder when guided extension install is requested.
func (s *Server) handleBrowserEnableMCP(w http.ResponseWriter, r *http.Request) {
	var body struct {
		OpenGuide   bool   `json:"openGuide"`
		BrowserID   string `json:"browserId"`
		BrowserHint string `json:"browserHint"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	extDir := browser.DefaultDir()
	res, updatedView, err := func() (library.SyncResult, library.View, error) {
		// Re-enabling explicitly clears any previous uninstall opt-out.
		s.browserState.mcpMu.Lock()
		defer s.browserState.mcpMu.Unlock()
		if s.store != nil {
			if err := s.store.SetSetting(r.Context(), browserAutoRegisterOptOutKey, ""); err != nil {
				return library.SyncResult{}, library.View{}, err
			}
		}
		// Step 1: only extract ~/Clowder Browser Extension when user explicitly opens the extension guide
		if body.OpenGuide {
			_ = browser.Write(extDir, s.browserServerURL())
		}
		// Step 2: register clowder-browser in Library MCP & sync to MCP-capable agents
		return s.upsertBuiltinMCPAndView(library.MCPServer{
			Name:      "clowder-browser",
			Transport: "stdio",
			Command:   s.browserBinPath(),
			Args:      []string{"mcp", "browser"},
			Local:     true,
			Disabled:  false,
			Note:      "猫咖内置浏览器工具（桌面端开箱即用，复用本机登录态；也可选配外置 Chrome / Edge 扩展，空闲与退出自动回收托管页）",
		})
	}()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}

	// Step 3: if extension is not connected yet and caller asked for guided install,
	// open the extensions page in the user's active/preferred Chromium browser.
	// Only pop Finder automatically when direct navigation succeeded; otherwise keep
	// focus on the Clowder guide modal with the exact URL already copied to clipboard.
	st := s.browserState.relay.Status()
	var openRes browser.OpenResult
	launchedChrome := false
	if body.OpenGuide && !st.Connected {
		if s.osHooks.openExtensions != nil {
			resOpen, oerr := s.osHooks.openExtensions(browser.OpenOptions{
				BrowserID:          body.BrowserID,
				BrowserHint:        body.BrowserHint,
				ActivateOnFallback: false,
			})
			openRes = resOpen
			if oerr == nil && (resOpen.OpenedExtensionsPage || resOpen.ActivatedBrowser) {
				launchedChrome = true
			}
		}
		if openRes.OpenedExtensionsPage && s.osHooks.revealDir != nil {
			if s.osHooks.revealDir(extDir) == nil {
				openRes.RevealedFolder = true
			}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"sync":           res,
		"view":           updatedView,
		"status":         s.browserStatusPayload(),
		"launchedChrome": launchedChrome,
		"openResult":     openRes,
	})
}

// handleBrowserUninstall performs end-to-end teardown: closes managed Chrome tabs,
// withdraws `clowder-browser` from every Agent via the Library, optionally deletes
// the extracted extension folder when removeFolder is explicitly true (defaults to
// false), and optionally opens Chrome's extension page.
func (s *Server) handleBrowserUninstall(w http.ResponseWriter, r *http.Request) {
	var body struct {
		RemoveFolder bool   `json:"removeFolder"`
		OpenChrome   bool   `json:"openChrome"`
		Dir          string `json:"dir"`
		BrowserID    string `json:"browserId"`
		BrowserHint  string `json:"browserHint"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	wantRemoveFolder := body.RemoveFolder

	// Serialize opt-out + library withdrawal against concurrent auto-register
	// only; slow I/O (tab cleanup, folder removal, browser launch) runs outside
	// the lock so a slow uninstall cannot stall Server.Close's bgWG wait.
	s.browserState.mcpMu.Lock()
	if s.store != nil {
		if err := s.store.SetSetting(r.Context(), browserAutoRegisterOptOutKey, "1"); err != nil {
			s.browserState.mcpMu.Unlock()
			writeErr(w, http.StatusInternalServerError, err)
			return
		}
	}

	mgr := s.libMgr()
	var syncRes library.SyncResult
	view, err := mgr.View()
	if err != nil {
		s.browserState.mcpMu.Unlock()
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	for _, m := range view.MCP {
		if m.Name == "clowder-browser" {
			res, derr := mgr.DeleteMCP("clowder-browser")
			if derr != nil {
				s.browserState.mcpMu.Unlock()
				writeErr(w, http.StatusInternalServerError, derr)
				return
			}
			syncRes = res
			break
		}
	}
	updatedView, err := mgr.View()
	s.browserState.mcpMu.Unlock()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	updatedView.Problems = syncRes.Problems

	closedTabs := s.browserState.relay.CleanAll(r.Context())

	folderRemoved := false
	folderRemoveError := ""
	if wantRemoveFolder {
		dir := strings.TrimSpace(body.Dir)
		if dir == "" {
			dir = browser.DefaultDir()
		}
		removeFn := s.osHooks.removeBrowserDir
		if removeFn == nil {
			removeFn = browser.Remove
		}
		if err := removeFn(dir); err != nil {
			folderRemoveError = err.Error()
		} else {
			folderRemoved = true
		}
	}

	launchedChrome := false
	var openRes browser.OpenResult
	if body.OpenChrome && s.osHooks.openExtensions != nil {
		if resOpen, oerr := s.osHooks.openExtensions(browser.OpenOptions{
			BrowserID:          body.BrowserID,
			BrowserHint:        body.BrowserHint,
			ExtensionID:        browser.ExtensionID,
			ActivateOnFallback: true,
		}); oerr == nil {
			openRes = resOpen
			launchedChrome = resOpen.OpenedExtensionsPage || resOpen.ActivatedBrowser
		}
	}

	resp := map[string]any{
		"closedTabs":     closedTabs,
		"folderRemoved":  folderRemoved,
		"launchedChrome": launchedChrome,
		"openResult":     openRes,
		"sync":           syncRes,
		"view":           updatedView,
		"status":         s.browserStatusPayload(),
	}
	if folderRemoveError != "" {
		resp["folderRemoveError"] = folderRemoveError
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleBrowserOpenChrome(w http.ResponseWriter, r *http.Request) {
	var body struct {
		FocusExtension     bool   `json:"focusExtension"`
		RevealFolder       bool   `json:"revealFolder"`
		OpenBrowser        *bool  `json:"openBrowser"`
		ActivateOnFallback *bool  `json:"activateOnFallback"`
		BrowserID          string `json:"browserId"`
		BrowserHint        string `json:"browserHint"`
	}
	if err := decodeOptionalJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}

	wantBrowser := true
	if body.OpenBrowser != nil {
		wantBrowser = *body.OpenBrowser
	}
	activateOnFallback := true
	if body.ActivateOnFallback != nil {
		activateOnFallback = *body.ActivateOnFallback
	}

	extDir := browser.DefaultDir()
	extID := ""
	if body.FocusExtension {
		extID = browser.ExtensionID
	}

	var (
		openRes browser.OpenResult
		openErr error
	)
	if wantBrowser && s.osHooks.openExtensions != nil {
		openRes, openErr = s.osHooks.openExtensions(browser.OpenOptions{
			BrowserID:          body.BrowserID,
			BrowserHint:        body.BrowserHint,
			ExtensionID:        extID,
			ActivateOnFallback: activateOnFallback,
		})
	}

	if body.RevealFolder {
		_ = browser.Write(extDir, s.browserServerURL())
		if s.osHooks.revealDir != nil && (openRes.OpenedExtensionsPage || activateOnFallback || !wantBrowser) {
			if s.osHooks.revealDir(extDir) == nil {
				openRes.RevealedFolder = true
			}
		}
	}

	if openErr != nil && !openRes.RevealedFolder {
		writeErr(w, http.StatusInternalServerError, openErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         openErr == nil,
		"openResult": openRes,
		"status":     s.browserStatusPayload(),
	})
}

func (s *Server) DesktopBrowserToken() string { return s.browserState.desktopToken }
func (s *Server) initDesktopBrowser(db string) error {
	var buf [32]byte
	rand.Read(buf[:])
	token := hex.EncodeToString(buf[:])
	if err := writeDesktopCredential(db+".browser-desktop.token", []byte(token)); err != nil {
		return err
	}
	s.browserState.desktopToken = token
	s.browserState.relay.SetDesktopToken(token)
	s.browserState.relay.SetOnEmbeddedConnected(s.scheduleEmbeddedBrowserAutoRegister)
	return nil
}
