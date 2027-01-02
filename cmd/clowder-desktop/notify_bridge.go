package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/opener"
)

const (
	desktopBridgeHashPrefix = "__clowder_desktop="
	desktopBridgeTokenHdr   = "X-Clowder-Desktop-Token"
)

// desktopBridge exposes native desktop notification, window & auto-update capabilities
// to the web UI running inside the Wails webview via an authenticated loopback HTTP server.
type bridgeSSEEvent struct {
	Name string
	Data any
}

type desktopBridge struct {
	browserShell *desktopShell
	browserStop  context.CancelFunc

	freshReset atomic.Bool
	server     *http.Server
	baseURL    string
	port       int
	token      string
	quitToken  string
	notifier   nativeNotifier
	onFocus    func()

	cbMu             sync.RWMutex
	allowedOrigin    string
	updater          desktopUpdateHandler
	openURLFn        func(string) error
	embedded         func(browserCommand) (browserState, error)
	windowCtrl       desktopWindowController
	badgeCtrl        desktopBadgeController
	backendRecoverFn func() desktopBackendRecoveryResult
	systemCtrl       desktopSystemHandler
	pluginAuthCtrl   desktopPluginAuthHandler
	downloadCtrl     desktopDownloadHandler

	droppedMu     sync.Mutex
	droppedTokens map[string]droppedFileGrant

	fontsMu     sync.Mutex
	fontsLoaded bool
	fontsCache  desktopFontsResponse
	fontsFn     func() ([]desktopFontFamily, bool, error)

	mu             sync.Mutex
	onUIReady      func()
	clients        map[chan bridgeSSEEvent]struct{}
	pendingUpdates map[chan bridgeSSEEvent]bridgeSSEEvent
	closed         bool
}

type desktopDroppedPathItem struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	IsDir     bool   `json:"isDir"`
	Size      int64  `json:"size,omitempty"`
	ReadToken string `json:"readToken,omitempty"`
	// Transient marks files only this process may read, so the web UI must upload the bytes
	// instead of handing agents the path.
	Transient bool `json:"transient,omitempty"`
}

type desktopFilesDroppedEvent struct {
	Items    []desktopDroppedPathItem `json:"items"`
	TargetID string                   `json:"targetId,omitempty"`
	Target   string                   `json:"target,omitempty"`
}

type desktopBridgeBootstrap struct {
	FreshReset              bool   `json:"freshReset,omitempty"`
	BridgeURL               string `json:"bridgeUrl"`
	Token                   string `json:"token"`
	Platform                string `json:"platform"`
	CanOpenSettings         bool   `json:"canOpenSettings"`
	SupportsUpdate          bool   `json:"supportsUpdate"`
	SupportsFileDrop        bool   `json:"supportsFileDrop"`
	SupportsBadge           bool   `json:"supportsBadge"`
	SupportsEmbeddedBrowser bool   `json:"supportsEmbeddedBrowser"`
	SupportsSystemControls  bool   `json:"supportsSystemControls"`
	SupportsPluginAuth      bool   `json:"supportsPluginAuth"`
	SupportsDownload        bool   `json:"supportsDownload"`
	SupportsSystemFonts     bool   `json:"supportsSystemFonts"`
	CustomTitlebar          bool   `json:"customTitlebar"`
}

func startDesktopBridge(backendURL string, notifier nativeNotifier, onFocus func()) (*desktopBridge, error) {
	origin, err := extractOrigin(backendURL)
	if err != nil {
		return nil, fmt.Errorf("parse backend origin: %w", err)
	}
	token, err := generateBridgeToken()
	if err != nil {
		return nil, fmt.Errorf("generate bridge token: %w", err)
	}
	quitToken, err := generateBridgeToken()
	if err != nil {
		return nil, fmt.Errorf("generate quit token: %w", err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen desktop bridge: %w", err)
	}
	port := 0
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		port = tcpAddr.Port
	}

	b := &desktopBridge{
		baseURL:        "http://" + ln.Addr().String(),
		port:           port,
		token:          token,
		quitToken:      quitToken,
		allowedOrigin:  origin,
		notifier:       notifier,
		onFocus:        onFocus,
		clients:        make(map[chan bridgeSSEEvent]struct{}),
		pendingUpdates: make(map[chan bridgeSSEEvent]bridgeSSEEvent),
	}

	mux := http.NewServeMux()
	b.handleRoute(mux, http.MethodGet, "/permission", b.handlePermission)
	b.handleRoute(mux, http.MethodPost, "/permission/request", b.handlePermissionRequest)
	b.handleRoute(mux, http.MethodPost, "/notify", b.handleNotify)
	b.handleRoute(mux, http.MethodPost, "/notify/clear", b.handleNotifyClear)
	b.handleRoute(mux, http.MethodPost, "/badge", b.handleBadge)
	b.handleRoute(mux, http.MethodPost, "/settings", b.handleOpenSettings)
	b.registerUpdateRoutes(mux)
	b.handleRoute(mux, http.MethodPost, "/open-url", b.handleOpenExternalURL)
	mux.HandleFunc("/quick-browser/command", b.browserCommand)
	b.handleRoute(mux, http.MethodGet, "/window/state", b.handleWindowState)
	b.handleRoute(mux, http.MethodPost, "/window/minimise", func(w http.ResponseWriter, _ *http.Request) {
		b.handleWindowAction(w, desktopWindowController.Minimise)
	})
	b.handleRoute(mux, http.MethodPost, "/window/toggle-maximise", func(w http.ResponseWriter, _ *http.Request) {
		b.handleWindowAction(w, desktopWindowController.ToggleMaximise)
	})
	b.handleRoute(mux, http.MethodPost, "/window/close", func(w http.ResponseWriter, _ *http.Request) {
		b.handleWindowAction(w, desktopWindowController.Close)
	})
	b.handleRoute(mux, http.MethodPost, "/window/appearance", b.handleWindowAppearance)
	b.handleRoute(mux, http.MethodPost, "/backend/recover", b.handleBackendRecover)
	b.registerSystemRoutes(mux)
	b.registerPluginAuthRoutes(mux)
	b.registerDownloadRoutes(mux)
	b.registerDroppedFileRoutes(mux)
	b.registerFontsRoutes(mux)
	mux.HandleFunc("/events", b.handleEvents)

	b.server = &http.Server{
		Handler:           b.withCORS(mux),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		if err := b.server.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Printf("warn: desktop notification bridge stopped: %v", err)
		}
	}()

	return b, nil
}

// WindowURL attaches the bootstrap configuration to the backend URL fragment so
// the web UI can discover the authenticated desktop bridge synchronously on any
// OS webview without leaking the token to the backend HTTP server.
func (b *desktopBridge) WindowURL(backendURL string) string {
	u, err := url.Parse(backendURL)
	if err != nil {
		return backendURL
	}
	payload, err := json.Marshal(desktopBridgeBootstrap{
		FreshReset:              b.freshReset.Load(),
		BridgeURL:               b.baseURL,
		Token:                   b.token,
		Platform:                runtime.GOOS,
		CanOpenSettings:         b.notifier != nil && b.notifier.CanOpenSettings(),
		SupportsUpdate:          true,
		SupportsFileDrop:        true,
		SupportsBadge:           true,
		SupportsEmbeddedBrowser: supportsEmbeddedBrowserPlatform(),
		SupportsSystemControls:  true,
		SupportsPluginAuth:      supportsPluginAuthBrowserPlatform(),
		SupportsDownload:        true,
		SupportsSystemFonts:     supportsSystemFontsPlatform(),
		CustomTitlebar:          supportsCustomTitlebar(),
	})
	if err != nil {
		return backendURL
	}
	u.Fragment = desktopBridgeHashPrefix + base64.RawURLEncoding.EncodeToString(payload)
	return u.String()
}

// ReloadWindowURL attaches a monotonic cache-busting query token alongside the
// desktop bridge bootstrap fragment so reloading the thin shell always forces a
// full document navigation (never a same-document hash scroll) and re-seeds the
// bridge after an error page or cleared sessionStorage.
func (b *desktopBridge) ReloadWindowURL(backendURL string, seq uint64) string {
	u, err := url.Parse(backendURL)
	if err != nil {
		return b.WindowURL(backendURL)
	}
	q := u.Query()
	q.Set("_desktop_reload", strconv.FormatUint(seq, 10))
	u.RawQuery = q.Encode()
	return b.WindowURL(u.String())
}

func (b *desktopBridge) SetAllowedOrigin(backendURL string) error {
	origin, err := extractOrigin(backendURL)
	if err != nil {
		return err
	}
	b.cbMu.Lock()
	b.allowedOrigin = origin
	b.cbMu.Unlock()
	return nil
}

func (b *desktopBridge) getAllowedOrigin() string {
	b.cbMu.RLock()
	origin := b.allowedOrigin
	b.cbMu.RUnlock()
	return origin
}

func (b *desktopBridge) SetBackendRecoverHandler(fn func() desktopBackendRecoveryResult) {
	b.cbMu.Lock()
	b.backendRecoverFn = fn
	b.cbMu.Unlock()
}

func (b *desktopBridge) getBackendRecoverHandler() func() desktopBackendRecoveryResult {
	b.cbMu.RLock()
	fn := b.backendRecoverFn
	b.cbMu.RUnlock()
	return fn
}

func (b *desktopBridge) SetOpenURLHandler(fn func(string) error) {
	b.cbMu.Lock()
	b.openURLFn = fn
	b.cbMu.Unlock()
}

func (b *desktopBridge) getOpenURLHandler() func(string) error {
	b.cbMu.RLock()
	fn := b.openURLFn
	b.cbMu.RUnlock()
	return fn
}

func (b *desktopBridge) SetWindowController(ctrl desktopWindowController) {
	b.cbMu.Lock()
	b.windowCtrl = ctrl
	b.cbMu.Unlock()
}

func (b *desktopBridge) getWindowController() desktopWindowController {
	b.cbMu.RLock()
	ctrl := b.windowCtrl
	b.cbMu.RUnlock()
	return ctrl
}

func (b *desktopBridge) SetBadgeController(ctrl desktopBadgeController) {
	b.cbMu.Lock()
	b.badgeCtrl = ctrl
	b.cbMu.Unlock()
}

func (b *desktopBridge) getBadgeController() desktopBadgeController {
	b.cbMu.RLock()
	ctrl := b.badgeCtrl
	b.cbMu.RUnlock()
	return ctrl
}

func (b *desktopBridge) SetDownloadHandler(h desktopDownloadHandler) {
	b.cbMu.Lock()
	b.downloadCtrl = h
	b.cbMu.Unlock()
}

func (b *desktopBridge) getDownloadHandler() desktopDownloadHandler {
	b.cbMu.RLock()
	h := b.downloadCtrl
	b.cbMu.RUnlock()
	return h
}

func (b *desktopBridge) SetPluginAuthHandler(h desktopPluginAuthHandler) {
	b.cbMu.Lock()
	b.pluginAuthCtrl = h
	b.cbMu.Unlock()
}

func (b *desktopBridge) getPluginAuthHandler() desktopPluginAuthHandler {
	b.cbMu.RLock()
	h := b.pluginAuthCtrl
	b.cbMu.RUnlock()
	return h
}

func (b *desktopBridge) SetSystemHandler(h desktopSystemHandler) {
	b.cbMu.Lock()
	b.systemCtrl = h
	b.cbMu.Unlock()
}

func (b *desktopBridge) getSystemHandler() desktopSystemHandler {
	b.cbMu.RLock()
	h := b.systemCtrl
	b.cbMu.RUnlock()
	return h
}

func (b *desktopBridge) SetUpdateHandler(h desktopUpdateHandler) {
	b.cbMu.Lock()
	b.updater = h
	b.cbMu.Unlock()
}

func (b *desktopBridge) getUpdateHandler() desktopUpdateHandler {
	b.cbMu.RLock()
	h := b.updater
	b.cbMu.RUnlock()
	return h
}

func (b *desktopBridge) setEmbeddedHandler(fn func(browserCommand) (browserState, error)) {
	b.cbMu.Lock()
	b.embedded = fn
	b.cbMu.Unlock()
}

func (b *desktopBridge) getEmbeddedHandler() func(browserCommand) (browserState, error) {
	b.cbMu.RLock()
	fn := b.embedded
	b.cbMu.RUnlock()
	return fn
}

func (b *desktopBridge) SetUIReadyHandler(fn func()) {
	b.mu.Lock()
	b.onUIReady = fn
	b.mu.Unlock()
}

func (b *desktopBridge) EmitWindowState(st desktopWindowState) {
	b.emitSSE("window_state", st)
}

func (b *desktopBridge) emitSSE(name string, data any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return
	}
	ev := bridgeSSEEvent{Name: name, Data: data}
	for ch := range b.clients {
		select {
		case ch <- ev:
			if name == "update_state" {
				delete(b.pendingUpdates, ch)
			}
		default:
			// Never evict queued user events (files_dropped, notification_click, etc.).
			// Keep only the latest update_state in a dedicated per-client pending slot.
			if name == "update_state" {
				b.pendingUpdates[ch] = ev
			}
		}
	}
}

func (b *desktopBridge) EmitTrayPrivacyChanged(hidePreview bool) {
	b.emitSSE("tray_privacy", map[string]bool{"hidePreview": hidePreview})
}

func (b *desktopBridge) EmitNotificationClick(ev notificationClickEvent) {
	if b.onFocus != nil {
		b.onFocus()
	}
	b.emitSSE("notification_click", ev)
}

func (b *desktopBridge) browserShellForAttach(requireShell bool) (*desktopShell, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || (requireShell && b.browserShell == nil) {
		return nil, false
	}
	return b.browserShell, true
}

func (b *desktopBridge) setBrowserStop(stop func()) {
	b.mu.Lock()
	closed := b.closed
	if !closed {
		b.browserStop = stop
	}
	b.mu.Unlock()
	if closed && stop != nil {
		stop()
	}
}

func (b *desktopBridge) isClosed() bool {
	b.mu.Lock()
	closed := b.closed
	b.mu.Unlock()
	return closed
}

func (b *desktopBridge) Close() error {
	var browserStop func()
	b.mu.Lock()
	if !b.closed {
		b.closed = true
		browserStop = b.browserStop
		b.browserStop = nil
		for ch := range b.clients {
			close(ch)
			delete(b.clients, ch)
			delete(b.pendingUpdates, ch)
		}
	}
	b.mu.Unlock()
	if browserStop != nil {
		browserStop()
	}
	if b.server == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 250*time.Millisecond)
	defer cancel()
	if err := b.server.Shutdown(ctx); err != nil {
		return b.server.Close()
	}
	return nil
}

func (b *desktopBridge) withCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			if origin != b.getAllowedOrigin() {
				http.Error(w, "forbidden origin", http.StatusForbidden)
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, "+desktopBridgeTokenHdr)
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (b *desktopBridge) authorized(r *http.Request, allowQueryToken bool) bool {
	got := r.Header.Get(desktopBridgeTokenHdr)
	if got == "" && allowQueryToken {
		got = r.URL.Query().Get("token")
	}
	if len(got) != len(b.token) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), []byte(b.token)) == 1
}

func (b *desktopBridge) handleRoute(mux *http.ServeMux, method, pattern string, next http.HandlerFunc) {
	mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != method {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if !b.authorized(r, false) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next(w, r)
	})
}

func (b *desktopBridge) permissionPayload(state string) map[string]any {
	return map[string]any{
		"state":           state,
		"platform":        runtime.GOOS,
		"canOpenSettings": b.notifier != nil && b.notifier.CanOpenSettings(),
	}
}

func (b *desktopBridge) handlePermission(w http.ResponseWriter, _ *http.Request) {
	state := permUnsupported
	if b.notifier != nil {
		state = b.notifier.PermissionState()
	}
	writeBridgeJSON(w, http.StatusOK, b.permissionPayload(state))
}

func (b *desktopBridge) handlePermissionRequest(w http.ResponseWriter, _ *http.Request) {
	state := permUnsupported
	if b.notifier != nil {
		state = b.notifier.RequestPermission()
	}
	writeBridgeJSON(w, http.StatusOK, b.permissionPayload(state))
}

func (b *desktopBridge) handleNotify(w http.ResponseWriter, r *http.Request) {
	var req notifySendRequest
	if !decodeBridgeJSON(w, r, 64<<10, "invalid payload", &req) {
		return
	}
	if b.notifier == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "native notifications unavailable"})
		return
	}
	if err := b.notifier.Send(req); err != nil {
		applog.Warn("desktop", "notify.send_failed", "err", err)
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleNotifyClear(w http.ResponseWriter, r *http.Request) {
	var req notifyClearRequest
	if !decodeBridgeJSON(w, r, 16<<10, "invalid payload", &req) {
		return
	}
	if b.notifier != nil {
		_ = b.notifier.Clear(req.Tag)
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleBadge(w http.ResponseWriter, r *http.Request) {
	var req badgeUpdateRequest
	if !decodeBridgeJSON(w, r, 512<<10, "invalid payload", &req) {
		return
	}
	if req.Count < 0 {
		req.Count = 0
	}
	if ctrl := b.getBadgeController(); ctrl != nil {
		var err error
		if rich, ok := ctrl.(desktopRichBadgeController); ok {
			err = rich.Update(req)
		} else {
			err = ctrl.SetCount(req.Count)
		}
		if err != nil {
			writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"count": req.Count,
		"label": formatBadgeLabel(req.Count),
	})
}

func (b *desktopBridge) handleOpenSettings(w http.ResponseWriter, _ *http.Request) {
	if b.notifier == nil || !b.notifier.CanOpenSettings() {
		writeBridgeJSON(w, http.StatusNotImplemented, map[string]any{"error": "opening settings not supported"})
		return
	}
	if err := b.notifier.OpenSettings(); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleBackendRecover(w http.ResponseWriter, _ *http.Request) {
	fn := b.getBackendRecoverHandler()
	if fn == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, desktopBackendRecoveryResult{
			Status: "failed",
			Error:  "backend recovery unavailable",
		})
		return
	}
	writeBridgeJSON(w, http.StatusOK, fn())
}

func (b *desktopBridge) handleOpenExternalURL(w http.ResponseWriter, r *http.Request) {
	var body struct {
		URL string `json:"url"`
	}
	if !decodeBridgeJSON(w, r, 16<<10, "invalid request body", &body) {
		return
	}
	safeURL, err := opener.ValidateURL(body.URL)
	if err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	fn := b.getOpenURLHandler()
	if fn == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "browser opener unavailable"})
		return
	}
	if err := fn(safeURL); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"code": opener.ErrorCode(err), "error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true, "url": safeURL})
}

func (b *desktopBridge) handleWindowState(w http.ResponseWriter, _ *http.Request) {
	ctrl := b.getWindowController()
	if ctrl == nil {
		writeBridgeJSON(w, http.StatusOK, desktopWindowState{Focused: true})
		return
	}
	writeBridgeJSON(w, http.StatusOK, ctrl.State())
}

func (b *desktopBridge) handleWindowAction(w http.ResponseWriter, run func(desktopWindowController)) {
	ctrl := b.getWindowController()
	if ctrl == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "window controller unavailable"})
		return
	}
	run(ctrl)
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleWindowAppearance(w http.ResponseWriter, r *http.Request) {
	var req desktopWindowAppearance
	if !decodeBridgeJSON(w, r, 8<<10, "invalid request body", &req) {
		return
	}
	if ctrl := b.getWindowController(); ctrl != nil {
		if err := ctrl.SetAppearance(req); err != nil {
			writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleEvents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, true) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	ch := make(chan bridgeSSEEvent, 16)
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.clients[ch] = struct{}{}
	onUIReady := b.onUIReady
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		delete(b.clients, ch)
		delete(b.pendingUpdates, ch)
		b.mu.Unlock()
	}()

	if onUIReady != nil {
		onUIReady()
	}

	_, _ = fmt.Fprint(w, ": connected\n\n")
	if !b.isClosed() {
		if ctrl := b.getWindowController(); ctrl != nil {
			if data, err := json.Marshal(ctrl.State()); err == nil {
				_, _ = fmt.Fprintf(w, "event: window_state\ndata: %s\n\n", data)
			}
		}
	}
	flusher.Flush()

	keepalive := time.NewTicker(25 * time.Second)
	defer keepalive.Stop()

	enqueuePendingUpdate := func() {
		b.mu.Lock()
		pending, ok := b.pendingUpdates[ch]
		if ok {
			select {
			case ch <- pending:
				delete(b.pendingUpdates, ch)
			default:
				// Still full; keep latest update_state until a slot frees up.
			}
		}
		b.mu.Unlock()
	}

	for {
		select {
		case <-r.Context().Done():
			return
		case ev, open := <-ch:
			if !open {
				return
			}
			// Re-enqueue pending update_state at the FIFO tail so it never jumps ahead of older queued states.
			enqueuePendingUpdate()
			data, err := json.Marshal(ev.Data)
			if err == nil {
				_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Name, data)
				flusher.Flush()
			}
		case <-keepalive.C:
			enqueuePendingUpdate()
			_, _ = fmt.Fprint(w, ": keepalive\n\n")
			flusher.Flush()
		}
	}
}

func extractOrigin(rawURL string) (string, error) {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("invalid URL %q", rawURL)
	}
	return u.Scheme + "://" + u.Host, nil
}

func generateBridgeToken() (string, error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}

func decodeBridgeJSON(w http.ResponseWriter, r *http.Request, maxBytes int64, errMsg string, dst any) bool {
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBytes)).Decode(dst); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": errMsg})
		return false
	}
	return true
}

func writeBridgeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
