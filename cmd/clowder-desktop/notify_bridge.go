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
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

const (
	permGranted     = "granted"
	permDenied      = "denied"
	permDefault     = "default"
	permUnsupported = "unsupported"

	desktopBridgeHashPrefix = "__clowder_desktop="
	desktopBridgeTokenHdr   = "X-Clowder-Desktop-Token"
)

type notifySendRequest struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	Tag         string `json:"tag"`
	Silent      bool   `json:"silent"`
	Kind        string `json:"kind"`
	TopicID     string `json:"topicId"`
	WorkID      string `json:"workId"`
	WorkVersion int    `json:"workVersion"`
}

type notifyClearRequest struct {
	Tag string `json:"tag"`
}

type notificationClickEvent struct {
	Kind        string `json:"kind,omitempty"`
	TopicID     string `json:"topicId,omitempty"`
	WorkID      string `json:"workId,omitempty"`
	WorkVersion int    `json:"workVersion,omitempty"`
}

type nativeNotifier interface {
	PermissionState() string
	RequestPermission() string
	Send(req notifySendRequest) error
	Clear(tag string) error
	CanOpenSettings() bool
	OpenSettings() error
}

// safeNotificationService wraps Wails' native NotificationService so startup
// failure (e.g. running unbundled `go run` on macOS or headless Linux without
// D-Bus) never prevents the desktop window from opening.
type safeNotificationService struct {
	ns        *notifications.NotificationService
	available atomic.Bool

	mu      sync.RWMutex
	onClick func(notificationClickEvent)
}

func newSafeNotificationService() *safeNotificationService {
	s := &safeNotificationService{
		ns: notifications.New(),
	}
	s.ns.OnNotificationResponse(func(result notifications.NotificationResult) {
		if result.Error != nil {
			log.Printf("warn: desktop notification response error: %v", result.Error)
			return
		}
		ev := clickEventFromUserInfo(result.Response.UserInfo)
		s.mu.RLock()
		cb := s.onClick
		s.mu.RUnlock()
		if cb != nil {
			cb(ev)
		}
	})
	return s
}

func (s *safeNotificationService) SetClickHandler(fn func(notificationClickEvent)) {
	s.mu.Lock()
	s.onClick = fn
	s.mu.Unlock()
}

func (s *safeNotificationService) ServiceName() string {
	return "clowder/safe-notifications"
}

func (s *safeNotificationService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	if err := s.ns.ServiceStartup(ctx, options); err != nil {
		log.Printf("warn: native desktop notifications unavailable: %v", err)
		s.available.Store(false)
		return nil
	}
	s.available.Store(true)
	return nil
}

func (s *safeNotificationService) ServiceShutdown() error {
	if !s.available.Load() {
		return nil
	}
	return s.ns.ServiceShutdown()
}

func (s *safeNotificationService) PermissionState() string {
	if !s.available.Load() {
		return permUnsupported
	}
	return queryNativePermissionState(s.ns)
}

func (s *safeNotificationService) RequestPermission() string {
	if !s.available.Load() {
		return permUnsupported
	}
	granted, err := s.ns.RequestNotificationAuthorization()
	if err != nil {
		log.Printf("warn: request native notification authorization: %v", err)
	}
	// Re-query the exact OS authorization state when available so macOS can
	// distinguish between granted and denied accurately.
	state := queryNativePermissionState(s.ns)
	if state == permDefault && !granted {
		return permDenied
	}
	if granted && state != permGranted {
		return permGranted
	}
	return state
}

func (s *safeNotificationService) Send(req notifySendRequest) error {
	if !s.available.Load() {
		return fmt.Errorf("native notifications unavailable")
	}
	opts, err := buildNativeNotificationOptions(req, runtime.GOOS)
	if err != nil {
		return err
	}
	return s.ns.SendNotification(opts)
}

func (s *safeNotificationService) Clear(tag string) error {
	if !s.available.Load() {
		return nil
	}
	tag = strings.TrimSpace(tag)
	if tag == "" {
		return nil
	}
	_ = s.ns.RemoveDeliveredNotification(tag)
	_ = s.ns.RemovePendingNotification(tag)
	_ = s.ns.RemoveNotification(tag)
	return nil
}

func (s *safeNotificationService) CanOpenSettings() bool {
	return canOpenOSNotificationSettings()
}

func (s *safeNotificationService) OpenSettings() error {
	return openOSNotificationSettings()
}

// desktopBridge exposes native desktop notification & auto-update capabilities
// to the web UI running inside the Wails webview via an authenticated loopback HTTP server.
type desktopUpdateHandler interface {
	Status() updater.UpdateStatus
	CheckSync(interactive bool) updater.UpdateStatus
	CheckAuto() updater.UpdateStatus
	Apply() (updater.UpdateStatus, error)
	Restart() (updater.UpdateStatus, error)
	OpenReleasePage() error
}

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
	token      string
	notifier   nativeNotifier
	onFocus    func()

	originMu      sync.RWMutex
	allowedOrigin string

	updateMu sync.RWMutex
	updater  desktopUpdateHandler

	openURLMu sync.RWMutex
	openURLFn func(string) error

	embedded       func(browserCommand) (browserState, error)
	quickBrowserMu sync.RWMutex
	quickBrowser   quickBrowserOpener

	windowMu   sync.RWMutex
	windowCtrl desktopWindowController

	badgeMu   sync.RWMutex
	badgeCtrl desktopBadgeController

	backendRecoverMu sync.RWMutex
	backendRecoverFn func() desktopBackendRecoveryResult

	systemMu   sync.RWMutex
	systemCtrl desktopSystemHandler

	pluginAuthMu   sync.RWMutex
	pluginAuthCtrl desktopPluginAuthHandler

	downloadMu   sync.RWMutex
	downloadCtrl desktopDownloadHandler

	mu             sync.Mutex
	clients        map[chan bridgeSSEEvent]struct{}
	pendingUpdates map[chan bridgeSSEEvent]bridgeSSEEvent
	closed         bool
}

type desktopDroppedPathItem struct {
	Path  string `json:"path"`
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size,omitempty"`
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
	SupportsQuickBrowser    bool   `json:"supportsQuickBrowser"`
	SupportsSystemControls  bool   `json:"supportsSystemControls"`
	SupportsPluginAuth      bool   `json:"supportsPluginAuth"`
	SupportsDownload        bool   `json:"supportsDownload"`
	CustomTitlebar          bool   `json:"customTitlebar"`
}

func clickEventFromUserInfo(info map[string]any) notificationClickEvent {
	var ev notificationClickEvent
	if info == nil {
		return ev
	}
	if v, ok := info["kind"].(string); ok {
		ev.Kind = v
	}
	if v, ok := info["topicId"].(string); ok {
		ev.TopicID = v
	}
	if v, ok := info["workId"].(string); ok {
		ev.WorkID = v
	}
	switch v := info["workVersion"].(type) {
	case float64:
		ev.WorkVersion = int(v)
	case int:
		ev.WorkVersion = v
	case string:
		if n, err := strconv.Atoi(v); err == nil {
			ev.WorkVersion = n
		}
	}
	return ev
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
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen desktop bridge: %w", err)
	}

	b := &desktopBridge{
		baseURL:        "http://" + ln.Addr().String(),
		token:          token,
		allowedOrigin:  origin,
		notifier:       notifier,
		onFocus:        onFocus,
		clients:        make(map[chan bridgeSSEEvent]struct{}),
		pendingUpdates: make(map[chan bridgeSSEEvent]bridgeSSEEvent),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/permission", b.handlePermission)
	mux.HandleFunc("/permission/request", b.handlePermissionRequest)
	mux.HandleFunc("/notify", b.handleNotify)
	mux.HandleFunc("/notify/clear", b.handleNotifyClear)
	mux.HandleFunc("/badge", b.handleBadge)
	mux.HandleFunc("/settings", b.handleOpenSettings)
	mux.HandleFunc("/update/status", b.handleUpdateStatus)
	mux.HandleFunc("/update/check", b.handleUpdateCheck)
	mux.HandleFunc("/update/apply", b.handleUpdateApply)
	mux.HandleFunc("/update/restart", b.handleUpdateRestart)
	mux.HandleFunc("/update/open-release", b.handleUpdateOpenRelease)
	mux.HandleFunc("/open-url", b.handleOpenExternalURL)
	mux.HandleFunc("/quick-browser/command", b.browserCommand)
	mux.HandleFunc("/quick-browser/open", b.handleQuickBrowserOpen)
	mux.HandleFunc("/window/state", b.handleWindowState)
	mux.HandleFunc("/window/minimise", b.handleWindowMinimise)
	mux.HandleFunc("/window/toggle-maximise", b.handleWindowToggleMaximise)
	mux.HandleFunc("/window/close", b.handleWindowClose)
	mux.HandleFunc("/window/appearance", b.handleWindowAppearance)
	mux.HandleFunc("/backend/recover", b.handleBackendRecover)
	b.registerSystemRoutes(mux)
	b.registerPluginAuthRoutes(mux)
	b.registerDownloadRoutes(mux)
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
		SupportsQuickBrowser:    runtime.GOOS != "linux",
		SupportsSystemControls:  true,
		SupportsPluginAuth:      supportsPluginAuthBrowserPlatform(),
		SupportsDownload:        true,
		CustomTitlebar:          supportsCustomTitlebar(),
	})
	if err != nil {
		return backendURL
	}
	u.Fragment = desktopBridgeHashPrefix + base64.RawURLEncoding.EncodeToString(payload)
	return u.String()
}

func (b *desktopBridge) SetAllowedOrigin(backendURL string) error {
	origin, err := extractOrigin(backendURL)
	if err != nil {
		return err
	}
	b.originMu.Lock()
	b.allowedOrigin = origin
	b.originMu.Unlock()
	return nil
}

func (b *desktopBridge) getAllowedOrigin() string {
	b.originMu.RLock()
	origin := b.allowedOrigin
	b.originMu.RUnlock()
	return origin
}

func (b *desktopBridge) SetBackendRecoverHandler(fn func() desktopBackendRecoveryResult) {
	b.backendRecoverMu.Lock()
	b.backendRecoverFn = fn
	b.backendRecoverMu.Unlock()
}

func (b *desktopBridge) getBackendRecoverHandler() func() desktopBackendRecoveryResult {
	b.backendRecoverMu.RLock()
	fn := b.backendRecoverFn
	b.backendRecoverMu.RUnlock()
	return fn
}

func (b *desktopBridge) SetUpdateHandler(h desktopUpdateHandler) {
	b.updateMu.Lock()
	b.updater = h
	b.updateMu.Unlock()
}

func (b *desktopBridge) SetOpenURLHandler(fn func(string) error) {
	b.openURLMu.Lock()
	b.openURLFn = fn
	b.openURLMu.Unlock()
}

func (b *desktopBridge) getOpenURLHandler() func(string) error {
	b.openURLMu.RLock()
	fn := b.openURLFn
	b.openURLMu.RUnlock()
	return fn
}

func (b *desktopBridge) SetQuickBrowser(qb quickBrowserOpener) {
	b.quickBrowserMu.Lock()
	b.quickBrowser = qb
	b.quickBrowserMu.Unlock()
}

func (b *desktopBridge) getQuickBrowser() quickBrowserOpener {
	b.quickBrowserMu.RLock()
	qb := b.quickBrowser
	b.quickBrowserMu.RUnlock()
	return qb
}

func (b *desktopBridge) getUpdateHandler() desktopUpdateHandler {
	b.updateMu.RLock()
	h := b.updater
	b.updateMu.RUnlock()
	return h
}

func (b *desktopBridge) SetWindowController(ctrl desktopWindowController) {
	b.windowMu.Lock()
	b.windowCtrl = ctrl
	b.windowMu.Unlock()
}

func (b *desktopBridge) getWindowController() desktopWindowController {
	b.windowMu.RLock()
	ctrl := b.windowCtrl
	b.windowMu.RUnlock()
	return ctrl
}

func (b *desktopBridge) SetBadgeController(ctrl desktopBadgeController) {
	b.badgeMu.Lock()
	b.badgeCtrl = ctrl
	b.badgeMu.Unlock()
}

func (b *desktopBridge) getBadgeController() desktopBadgeController {
	b.badgeMu.RLock()
	ctrl := b.badgeCtrl
	b.badgeMu.RUnlock()
	return ctrl
}

func (b *desktopBridge) EmitWindowState(st desktopWindowState) {
	b.emitSSE("window_state", st)
}

func (b *desktopBridge) EmitFilesDropped(ev desktopFilesDroppedEvent) {
	if len(ev.Items) == 0 {
		return
	}
	b.emitSSE("files_dropped", ev)
}

func buildDesktopFilesDroppedEvent(rawPaths []string, details *application.DropTargetDetails) desktopFilesDroppedEvent {
	items := make([]desktopDroppedPathItem, 0, len(rawPaths))
	seen := make(map[string]bool, len(rawPaths))
	for _, raw := range rawPaths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsRune(trimmed, 0) {
			continue
		}
		clean := filepath.Clean(trimmed)
		if abs, err := filepath.Abs(clean); err == nil {
			clean = abs
		}
		key := procutil.PathKey(clean)
		if seen[key] {
			continue
		}
		seen[key] = true
		item := desktopDroppedPathItem{
			Path: clean,
			Name: filepath.Base(clean),
		}
		if info, err := os.Stat(clean); err == nil {
			item.IsDir = info.IsDir()
			if !info.IsDir() {
				item.Size = info.Size()
			}
		}
		items = append(items, item)
	}
	ev := desktopFilesDroppedEvent{Items: items}
	if details != nil {
		ev.TargetID = strings.TrimSpace(details.ElementID)
		if details.Attributes != nil {
			ev.Target = strings.TrimSpace(details.Attributes["data-file-drop-target"])
		}
	}
	return ev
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

func (b *desktopBridge) EmitUpdateStatus(st updater.UpdateStatus) {
	b.emitSSE("update_state", st)
}

func (b *desktopBridge) EmitUpdateProgress(ev updater.UpdateProgressEvent) {
	b.emitSSE("update_progress", ev)
}

func (b *desktopBridge) EmitOpenUpdateModal() {
	b.emitSSE("open_update_modal", map[string]any{"open": true})
}

func (b *desktopBridge) EmitNotificationClick(ev notificationClickEvent) {
	if b.onFocus != nil {
		b.onFocus()
	}
	b.emitSSE("notification_click", ev)
}

func (b *desktopBridge) EmitQuickBrowserQuote(ev quickBrowserQuoteEvent) {
	if strings.TrimSpace(ev.URL) == "" {
		return
	}
	b.emitSSE("quick_browser_quote", ev)
}

func (b *desktopBridge) isClosed() bool {
	b.mu.Lock()
	closed := b.closed
	b.mu.Unlock()
	return closed
}

func (b *desktopBridge) Close() error {
	b.mu.Lock()
	if !b.closed {
		b.closed = true
		if b.browserStop != nil {
			b.browserStop()
		}
		for ch := range b.clients {
			close(ch)
			delete(b.clients, ch)
			delete(b.pendingUpdates, ch)
		}
	}
	b.mu.Unlock()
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

func (b *desktopBridge) permissionPayload(state string) map[string]any {
	return map[string]any{
		"state":           state,
		"platform":        runtime.GOOS,
		"canOpenSettings": b.notifier != nil && b.notifier.CanOpenSettings(),
	}
}

func (b *desktopBridge) handlePermission(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	state := permUnsupported
	if b.notifier != nil {
		state = b.notifier.PermissionState()
	}
	writeBridgeJSON(w, http.StatusOK, b.permissionPayload(state))
}

func (b *desktopBridge) handlePermissionRequest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	state := permUnsupported
	if b.notifier != nil {
		state = b.notifier.RequestPermission()
	}
	writeBridgeJSON(w, http.StatusOK, b.permissionPayload(state))
}

func (b *desktopBridge) handleNotify(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req notifySendRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid payload"})
		return
	}
	if b.notifier == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "native notifications unavailable"})
		return
	}
	if err := b.notifier.Send(req); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleNotifyClear(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req notifyClearRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid payload"})
		return
	}
	if b.notifier != nil {
		_ = b.notifier.Clear(req.Tag)
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleBadge(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req struct {
		Count int `json:"count"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid payload"})
		return
	}
	if req.Count < 0 {
		req.Count = 0
	}
	if ctrl := b.getBadgeController(); ctrl != nil {
		if err := ctrl.SetCount(req.Count); err != nil {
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

func (b *desktopBridge) handleOpenSettings(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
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

func (b *desktopBridge) handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusOK, updater.UpdateStatus{Managed: false, RuntimeKind: "desktop", State: updater.UpdateStateIdle})
		return
	}
	writeBridgeJSON(w, http.StatusOK, h.Status())
}

func (b *desktopBridge) handleUpdateCheck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	if r.URL.Query().Get("automatic") == "1" {
		writeBridgeJSON(w, http.StatusOK, h.CheckAuto())
		return
	}
	writeBridgeJSON(w, http.StatusOK, h.CheckSync(true))
}

func (b *desktopBridge) handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	st, err := h.Apply()
	if err != nil {
		writeBridgeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeBridgeJSON(w, http.StatusAccepted, st)
}

func (b *desktopBridge) handleUpdateRestart(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	st, err := h.Restart()
	if err != nil {
		writeBridgeJSON(w, http.StatusConflict, map[string]any{"error": err.Error(), "status": st})
		return
	}
	writeBridgeJSON(w, http.StatusAccepted, st)
}

func (b *desktopBridge) handleUpdateOpenRelease(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	h := b.getUpdateHandler()
	if h == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "desktop updater unavailable"})
		return
	}
	if err := h.OpenReleasePage(); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleBackendRecover(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	fn := b.getBackendRecoverHandler()
	if fn == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, desktopBackendRecoveryResult{
			Status: "failed",
			Error:  "backend recovery unavailable",
		})
		return
	}
	res := fn()
	writeBridgeJSON(w, http.StatusOK, res)
}

func (b *desktopBridge) handleOpenExternalURL(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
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

func (b *desktopBridge) handleQuickBrowserOpen(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var body struct {
		URL string `json:"url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	safeURL := ""
	if trimmed := strings.TrimSpace(body.URL); trimmed != "" {
		normalized, err := normalizeQuickBrowserURL(trimmed)
		if err != nil {
			writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		safeURL = normalized
	}
	qb := b.getQuickBrowser()
	if qb == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "quick browser unavailable"})
		return
	}
	if err := qb.Open(safeURL); err != nil {
		writeBridgeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true, "url": safeURL})
}

func (b *desktopBridge) handleWindowState(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ctrl := b.getWindowController()
	if ctrl == nil {
		writeBridgeJSON(w, http.StatusOK, desktopWindowState{Focused: true})
		return
	}
	writeBridgeJSON(w, http.StatusOK, ctrl.State())
}

func (b *desktopBridge) handleWindowMinimise(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ctrl := b.getWindowController()
	if ctrl == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "window controller unavailable"})
		return
	}
	ctrl.Minimise()
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleWindowToggleMaximise(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ctrl := b.getWindowController()
	if ctrl == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "window controller unavailable"})
		return
	}
	ctrl.ToggleMaximise()
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleWindowClose(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	ctrl := b.getWindowController()
	if ctrl == nil {
		writeBridgeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "window controller unavailable"})
		return
	}
	ctrl.Close()
	writeBridgeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (b *desktopBridge) handleWindowAppearance(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !b.authorized(r, false) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	var req desktopWindowAppearance
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid request body"})
		return
	}
	ctrl := b.getWindowController()
	if ctrl != nil {
		if err := ctrl.SetAppearance(req); err != nil {
			writeBridgeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
	}
	if qb := b.getQuickBrowser(); qb != nil {
		qb.SetAppearance(req)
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
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		delete(b.clients, ch)
		delete(b.pendingUpdates, ch)
		b.mu.Unlock()
	}()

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

func writeBridgeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
