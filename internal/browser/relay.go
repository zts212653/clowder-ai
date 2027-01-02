package browser

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/mcpstdio"
)

const (
	DefaultIdleTimeout    = 3 * time.Minute
	DefaultMaxTabsSession = 6
	defaultCallTimeout    = 90 * time.Second
	reapScanInterval      = 15 * time.Second
)

// Config controls automatic resource cleanup for agent-owned browser tabs.
type Config struct {
	IdleTimeoutSec    int `json:"idleTimeoutSec"`    // 0 disables idle reaping; default 180 (3m)
	MaxTabsPerSession int `json:"maxTabsPerSession"` // 0 disables cap; default 6
}

// BrowserSummary describes one connected browser extension instance.
type BrowserSummary struct {
	Kind         string    `json:"kind"`
	OpenTabCount int       `json:"openTabCount"`
	ID           string    `json:"id"`
	Browser      string    `json:"browser"`
	Version      string    `json:"version"`
	ManagedCount int       `json:"managedCount"`
	ConnectedAt  time.Time `json:"connectedAt"`
}

// StatusSnapshot is returned by GET /api/v1/browser/status and `clowder browser status`.
type StatusSnapshot struct {
	Connected        bool             `json:"connected"`
	Browsers         []BrowserSummary `json:"browsers"`
	ManagedCount     int              `json:"managedCount"`
	ActiveSessions   int              `json:"activeSessions"`
	ExtensionID      string           `json:"extensionId"`
	ExtensionVersion string           `json:"extensionVersion"`
	ExtensionDir     string           `json:"extensionDir"`
	ExtensionWritten bool             `json:"extensionWritten"`
	Config           Config           `json:"config"`
}

type managedTabInfo struct {
	TabID      int    `json:"tabId"`
	SessionID  string `json:"sessionId"`
	LastUsedAt int64  `json:"lastUsedAt"`
}

// CapturePayload carries one user-initiated web page / highlight / quick-note
// capture pushed over the authenticated browser extension or embedded browser socket.
type CapturePayload struct {
	Kind      string `json:"kind,omitempty"`
	Source    string `json:"source,omitempty"`
	URL       string `json:"url,omitempty"`
	Title     string `json:"title,omitempty"`
	Selection string `json:"selection,omitempty"`
	Excerpt   string `json:"excerpt,omitempty"`
	Note      string `json:"note,omitempty"`
}

// CaptureResult acknowledges a persisted capture back to the browser extension.
type CaptureResult struct {
	ID           string `json:"id"`
	Deduplicated bool   `json:"deduplicated,omitempty"`
}

type wsInbound struct {
	OpenTabCount int              `json:"openTabCount"`
	Type         string           `json:"type"`
	ID           string           `json:"id,omitempty"`
	Version      string           `json:"version,omitempty"`
	Browser      string           `json:"browser,omitempty"`
	ManagedCount int              `json:"managedCount,omitempty"`
	ManagedTabs  []managedTabInfo `json:"managedTabs,omitempty"`
	TabID        int              `json:"tabId,omitempty"`
	SessionID    string           `json:"sessionId,omitempty"`
	Reason       string           `json:"reason,omitempty"`
	Capture      *CapturePayload  `json:"capture,omitempty"`
	Result       json.RawMessage  `json:"result,omitempty"`
	Error        *extCallError    `json:"error,omitempty"`
}

type extCallError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type wsResponse struct {
	Result json.RawMessage
	Err    *extCallError
}

type extConn struct {
	retired      bool
	kind         string
	openTabCount int
	id           string
	conn         *websocket.Conn
	browser      string
	version      string
	connectedAt  time.Time
	managedCount int
	writeMu      sync.Mutex
}

func (c *extConn) sendJSON(ctx context.Context, payload any) error {
	b, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return c.conn.Write(wctx, websocket.MessageText, b)
}

type sessionState struct {
	id             string
	lastActivityAt time.Time
	// tabLastUsed tracks agent-owned tabs for this session for LRU eviction.
	tabLastUsed map[tabKey]time.Time
	// lastSnapshots stores the last accessibility snapshot per tab for incremental diffing.
	lastSnapshots map[tabKey]snapshotBaseline
}

type tabKey struct {
	connID string
	tabID  int
}
type pendingCall struct {
	conn *extConn
	ch   chan wsResponse
}

func (r *Relay) SetDesktopToken(token string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.desktopToken = token
}

func (r *Relay) SetOnConnected(fn func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.onConnected = fn
}

// SetCaptureHandler registers the callback invoked when the extension or embedded
// browser sends a user-initiated page/selection/note capture over WebSocket.
func (r *Relay) SetCaptureHandler(fn func(ctx context.Context, payload CapturePayload) (CaptureResult, error)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.captureHandler = fn
}

// Relay routes calls and manages tab ownership across desktop and extension connections.
type Relay struct {
	desktopToken   string
	onConnected    func()
	captureHandler func(ctx context.Context, payload CapturePayload) (CaptureResult, error)
	mu             sync.Mutex
	conns          []*extConn
	chosen         map[string]string // sessionID -> preferred browser conn
	pending        map[string]pendingCall
	sessions       map[string]*sessionState
	cfg            Config
	nextID         atomic.Uint64
	connSeq        atomic.Uint64

	stopCh   chan struct{}
	stopOnce sync.Once
	wg       sync.WaitGroup
}

// NewRelay constructs a Relay and starts its background idle-reaper goroutine.
func NewRelay() *Relay {
	r := &Relay{
		chosen:   map[string]string{},
		pending:  map[string]pendingCall{},
		sessions: map[string]*sessionState{},
		cfg: Config{
			IdleTimeoutSec:    int(DefaultIdleTimeout / time.Second),
			MaxTabsPerSession: DefaultMaxTabsSession,
		},
		stopCh: make(chan struct{}),
	}
	r.wg.Add(1)
	go r.reapLoop()
	return r
}

// Close stops background reaping and closes connected extension sockets.
func (r *Relay) Close() {
	r.stopOnce.Do(func() {
		close(r.stopCh)
	})
	r.wg.Wait()
	r.mu.Lock()
	conns := append([]*extConn(nil), r.conns...)
	r.conns = nil
	r.mu.Unlock()
	for _, c := range conns {
		_ = c.conn.Close(websocket.StatusGoingAway, "server shutting down")
	}
}

// Config returns a copy of the current auto-reap configuration.
func (r *Relay) Config() Config {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cfg
}

// SetConfig updates idle timeout and max tabs per session.
func (r *Relay) SetConfig(cfg Config) Config {
	if cfg.IdleTimeoutSec < 0 {
		cfg.IdleTimeoutSec = 0
	}
	if cfg.IdleTimeoutSec > 3600 {
		cfg.IdleTimeoutSec = 3600
	}
	if cfg.MaxTabsPerSession < 0 {
		cfg.MaxTabsPerSession = 0
	}
	if cfg.MaxTabsPerSession > 50 {
		cfg.MaxTabsPerSession = 50
	}
	r.mu.Lock()
	r.cfg = cfg
	r.mu.Unlock()
	return cfg
}

// Status returns a live snapshot of connected browsers and managed tabs.
func (r *Relay) Status() StatusSnapshot {
	r.mu.Lock()
	browsers := make([]BrowserSummary, 0, len(r.conns))
	managedTotal := 0
	for _, c := range r.conns {
		browsers = append(browsers, BrowserSummary{
			ID: c.id, Kind: c.kind, OpenTabCount: c.openTabCount,
			Browser:      c.browser,
			Version:      c.version,
			ManagedCount: c.managedCount,
			ConnectedAt:  c.connectedAt,
		})
		managedTotal += c.managedCount
	}
	activeSessions := len(r.sessions)
	cfg := r.cfg
	r.mu.Unlock()

	extDir := DefaultDir()
	_, statErr := os.Stat(filepath.Join(extDir, "manifest.json"))

	return StatusSnapshot{
		Connected:        len(browsers) > 0,
		Browsers:         browsers,
		ManagedCount:     managedTotal,
		ActiveSessions:   activeSessions,
		ExtensionID:      ExtensionID,
		ExtensionVersion: ExtensionVersion(),
		ExtensionDir:     extDir,
		ExtensionWritten: statErr == nil,
		Config:           cfg,
	}
}

// ServeWS handles GET /api/v1/browser/ws from the Clowder Browser Chrome extension.
func (r *Relay) ServeWS(w http.ResponseWriter, req *http.Request) {
	if !mcpstdio.IsLoopbackAddr(req.RemoteAddr) {
		http.Error(w, "browser extension socket only accepts local loopback connections", http.StatusForbidden)
		return
	}
	origin := req.Header.Get("Origin")
	const header = "X-Clowder-Desktop-Token"
	desktop := len(req.Header.Values("Origin")) == 0
	r.mu.Lock()
	token := r.desktopToken
	r.mu.Unlock()
	if desktop {
		if token == "" || len(req.Header.Values(header)) != 1 || subtle.ConstantTimeCompare([]byte(token), []byte(req.Header.Get(header))) != 1 {
			http.Error(w, "forbidden desktop", 403)
			return
		}
	} else if origin != ExtensionOrigin || len(req.Header.Values("Origin")) != 1 || len(req.Header.Values(header)) != 0 {
		http.Error(w, "forbidden extension origin", http.StatusForbidden)
		return
	}

	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // Origin strictly validated above against ExtensionOrigin
	})
	if err != nil {
		return
	}
	ws.SetReadLimit(32 << 20) // 32 MiB to carry full-page PNG screenshots

	ec := &extConn{
		kind:        "extension",
		conn:        ws,
		browser:     "Chrome",
		connectedAt: time.Now().UTC(),
	}

	r.mu.Lock()
	var old *extConn
	if desktop {
		ec.id, ec.kind, ec.browser = "embedded", "embedded", "Clowder"
		for i, c := range r.conns {
			if c.id == ec.id {
				old = c
				r.retireLocked(old)
				r.conns = append(r.conns[:i], r.conns[i+1:]...)
				break
			}
		}
	} else {
		ec.id = fmt.Sprintf("b%d", r.connSeq.Add(1))
	}
	r.conns = append(r.conns, ec)
	onConnected := r.onConnected
	r.mu.Unlock()
	if old != nil {
		old.conn.CloseNow()
	}
	if onConnected != nil {
		onConnected()
	}
	applog.Info("browser", "ext.connected", "conn", ec.id)

	var disconnectErr error
	defer func() {
		r.removeConn(ec)
		_ = ws.Close(websocket.StatusNormalClosure, "")
		applog.Info("browser", "ext.disconnected", "conn", ec.id, "err", disconnectErr)
	}()

	ctx := req.Context()
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			disconnectErr = err
			return
		}
		var msg wsInbound
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		switch msg.Type {
		case "hello":
			r.mu.Lock()
			if !desktop && msg.Browser != "" {
				ec.browser = msg.Browser
			}
			if msg.Version != "" {
				ec.version = msg.Version
			}
			ec.openTabCount = msg.OpenTabCount
			ec.managedCount = msg.ManagedCount
			r.mu.Unlock()
		case "status":
			r.mu.Lock()
			ec.openTabCount = msg.OpenTabCount
			ec.managedCount = msg.ManagedCount
			if !ec.retired {
				r.reconcileManagedTabsLocked(ec.id, msg.ManagedTabs)
			}
			r.mu.Unlock()
		case "tab_released":
			r.mu.Lock()
			if ec.retired {
				r.mu.Unlock()
				continue
			}
			if msg.SessionID != "" {
				if st := r.sessions[msg.SessionID]; st != nil {
					delete(st.tabLastUsed, tabKey{ec.id, msg.TabID})
					delete(st.lastSnapshots, tabKey{ec.id, msg.TabID})
				}
			} else {
				for _, st := range r.sessions {
					delete(st.tabLastUsed, tabKey{ec.id, msg.TabID})
					delete(st.lastSnapshots, tabKey{ec.id, msg.TabID})
				}
			}
			r.mu.Unlock()
		case "ping":
			_ = ec.sendJSON(ctx, map[string]any{"type": "pong"})
		case "capture":
			r.handleWSCapture(ctx, ec, desktop, msg.ID, msg.Capture)
		case "result":
			r.mu.Lock()
			p := r.pending[msg.ID]
			if p.conn != ec || ec.retired {
				r.mu.Unlock()
				continue
			}
			ch := p.ch
			delete(r.pending, msg.ID)
			r.mu.Unlock()
			if ch != nil {
				ch <- wsResponse{Result: msg.Result, Err: msg.Error}
			}
		}
	}
}

func (r *Relay) handleWSCapture(ctx context.Context, ec *extConn, desktop bool, reqID string, payload *CapturePayload) {
	ack := map[string]any{"type": "capture_ack", "id": reqID, "ok": false}
	if payload == nil {
		ack["error"] = "missing capture payload"
		_ = ec.sendJSON(ctx, ack)
		return
	}
	r.mu.Lock()
	handler := r.captureHandler
	r.mu.Unlock()
	if handler == nil {
		ack["error"] = "capture handler unavailable"
		_ = ec.sendJSON(ctx, ack)
		return
	}
	in := *payload
	if desktop {
		in.Source = "browser-embedded"
	} else {
		in.Source = "browser-ext"
	}
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	res, err := handler(callCtx, in)
	if err != nil {
		ack["error"] = err.Error()
		_ = ec.sendJSON(ctx, ack)
		return
	}
	ack["ok"] = true
	ack["captureId"] = res.ID
	if res.Deduplicated {
		ack["deduplicated"] = true
	}
	_ = ec.sendJSON(ctx, ack)
}

func (r *Relay) reconcileManagedTabsLocked(connID string, tabs []managedTabInfo) {
	if tabs == nil {
		return
	}
	alive := make(map[int]string, len(tabs))
	for _, t := range tabs {
		if t.TabID <= 0 || t.SessionID == "" {
			continue
		}
		alive[t.TabID] = t.SessionID
		st := r.sessions[t.SessionID]
		used := time.UnixMilli(t.LastUsedAt)
		if st == nil {
			st = r.ensureSessionLocked(t.SessionID)
			if t.LastUsedAt > 0 {
				st.lastActivityAt = used
			}
		}
		k := tabKey{connID, t.TabID}
		if used.After(st.tabLastUsed[k]) {
			st.tabLastUsed[k] = used
		}
	}
	for sid, st := range r.sessions {
		for tabID := range st.tabLastUsed {
			if tabID.connID == connID && alive[tabID.tabID] != sid {
				delete(st.tabLastUsed, tabID)
				delete(st.lastSnapshots, tabID)
			}
		}
		if r.chosen[sid] == "" && len(st.tabLastUsed) == 0 && time.Since(st.lastActivityAt) > time.Minute {
			delete(r.sessions, sid)
		}
	}
}

func (r *Relay) retireLocked(ec *extConn) {
	ec.retired = true
	for id, p := range r.pending {
		if p.conn == ec {
			delete(r.pending, id)
			p.ch <- wsResponse{Err: &extCallError{Code: "DISCONNECTED", Message: "browser disconnected"}}
		}
	}
	for _, st := range r.sessions {
		for k := range st.tabLastUsed {
			if k.connID == ec.id {
				delete(st.tabLastUsed, k)
			}
		}
		for k := range st.lastSnapshots {
			if k.connID == ec.id {
				delete(st.lastSnapshots, k)
			}
		}
	}
}
func (r *Relay) removeConn(ec *extConn) {
	r.mu.Lock()
	if !ec.retired {
		r.retireLocked(ec)
	}
	defer r.mu.Unlock()
	for i, c := range r.conns {
		if c == ec {
			r.conns = append(r.conns[:i], r.conns[i+1:]...)
			break
		}
	}
}

func (r *Relay) pickConnLocked(sessionID string) (*extConn, error) {
	if chosen, ok := r.chosen[sessionID]; ok {
		for _, c := range r.conns {
			if c.id == chosen {
				return c, nil
			}
		}
		return nil, fmt.Errorf("browser %s disconnected; call browser_tabs(action=%q) to list available browsers", chosen, "browsers")
	}
	if len(r.conns) == 0 {
		return nil, errors.New("Clowder Browser is not connected. Open the desktop app or connect the browser extension.")
	}
	first := r.conns[0]
	for _, c := range r.conns {
		if c.kind == "embedded" {
			if c.openTabCount > 0 {
				first = c
				break
			}
		} else if first.kind == "embedded" {
			first = c
		}
	}
	r.chosen[sessionID] = first.id
	return first, nil
}

func (r *Relay) ensureSessionLocked(sessionID string) *sessionState {
	if sessionID == "" {
		sessionID = "default"
	}
	st, ok := r.sessions[sessionID]
	if !ok {
		st = &sessionState{
			id:            sessionID,
			tabLastUsed:   map[tabKey]time.Time{},
			lastSnapshots: map[tabKey]snapshotBaseline{},
		}
		r.sessions[sessionID] = st
	}
	st.lastActivityAt = time.Now()
	return st
}

// Call invokes a browser tool in the extension for the given session, handles
// snapshot diffing, and enforces per-session LRU tab limits.
func (r *Relay) Call(ctx context.Context, sessionID, tool string, args map[string]any) (json.RawMessage, error) {
	if sessionID == "" {
		sessionID = "default"
	}
	if tool == "browser_tabs" {
		if action, _ := args["action"].(string); action == "browsers" {
			return r.listBrowsersResult()
		} else if action == "use" {
			target, _ := args["browser"].(string)
			return r.useBrowserResult(sessionID, target)
		}
	}
	if tool == "browser_click" {
		if err := validateClickArgs(args); err != nil {
			return nil, err
		}
	}

	r.mu.Lock()
	ec, err := r.pickConnLocked(sessionID)
	if err != nil {
		r.mu.Unlock()
		return nil, err
	}
	r.ensureSessionLocked(sessionID)
	callID := fmt.Sprintf("c%d", r.nextID.Add(1))
	ch := make(chan wsResponse, 1)
	r.pending[callID] = pendingCall{ec, ch}
	r.mu.Unlock()

	defer func() {
		r.mu.Lock()
		delete(r.pending, callID)
		r.mu.Unlock()
	}()

	if err := ec.sendJSON(ctx, map[string]any{
		"type":      "call",
		"id":        callID,
		"sessionId": sessionID,
		"agentId":   ctx.Value(browserAgentKey{}),
		"topicId":   ctx.Value(browserTopicKey{}),
		"tool":      tool,
		"args":      args,
	}); err != nil {
		return nil, fmt.Errorf("send to browser extension: %w", err)
	}

	timer := time.NewTimer(defaultCallTimeout)
	defer timer.Stop()

	var resp wsResponse
	select {
	case resp = <-ch:
	case <-timer.C:
		return nil, errors.New("browser call timed out")
	case <-ctx.Done():
		return nil, ctx.Err()
	}

	if resp.Err != nil {
		applog.Info("browser", "step", "tool", tool, "failed", true)
		return nil, fmt.Errorf("%s: %s", resp.Err.Code, resp.Err.Message)
	}

	// Post-process result: track tab ownership, enforce maxTabs LRU eviction, and diff snapshots
	return r.postProcessResult(ctx, ec, sessionID, resp.Result, tool, tool == "browser_tabs" && args["action"] == "list"), nil
}

type extToolResult struct {
	TabID        int              `json:"tabId,omitempty"`
	OwnedTabID   int              `json:"ownedTabId,omitempty"`
	ClosedTabIDs []int            `json:"closedTabIds,omitempty"`
	URL          string           `json:"url,omitempty"`
	Title        string           `json:"title,omitempty"`
	Mode         string           `json:"mode,omitempty"`
	Scoped       bool             `json:"scoped,omitempty"`
	Timing       []int64          `json:"timing,omitempty"`
	Snapshot     string           `json:"snapshot,omitempty"`
	FullSnapshot bool             `json:"fullSnapshot,omitempty"`
	Text         string           `json:"text,omitempty"`
	Dialog       map[string]any   `json:"dialog,omitempty"`
	Image        *extImagePayload `json:"image,omitempty"`
}

type extImagePayload struct {
	MimeType string `json:"mimeType"`
	Data     string `json:"data"`
}

func (r *Relay) postProcessResult(ctx context.Context, ec *extConn, sessionID string, raw json.RawMessage, tool string, list bool) json.RawMessage {
	var parsed extToolResult
	if json.Unmarshal(raw, &parsed) != nil {
		return raw
	}
	rawChars := utf8.RuneCountInString(parsed.Snapshot) + utf8.RuneCountInString(parsed.Text)
	truncated := strings.Contains(parsed.Snapshot, "... (truncated")
	evictions := map[*extConn][]int{}
	r.mu.Lock()
	if ec.retired {
		r.mu.Unlock()
		return raw
	}
	st := r.ensureSessionLocked(sessionID)

	if list {
		var text strings.Builder
		text.WriteString(parsed.Text)
		for _, c := range r.conns {
			if c != ec {
				fmt.Fprintf(&text, "\n[Other connected browser: %s %s - call browser_tabs(action=%q, browser=%q) to switch]", c.id, c.browser, "use", c.id)
			}
		}
		parsed.Text = text.String()
	}
	for _, closedID := range parsed.ClosedTabIDs {
		delete(st.tabLastUsed, tabKey{ec.id, closedID})
		delete(st.lastSnapshots, tabKey{ec.id, closedID})
	}

	if parsed.OwnedTabID > 0 {
		st.tabLastUsed[tabKey{ec.id, parsed.OwnedTabID}] = time.Now()
		// Layer 3 auto-reap: enforce per-session max tab limit via LRU eviction
		maxTabs := r.cfg.MaxTabsPerSession
		if maxTabs > 0 && len(st.tabLastUsed) > maxTabs {
			type tabAge struct {
				id   tabKey
				used time.Time
			}
			var others []tabAge
			for tid, ts := range st.tabLastUsed {
				if tid == (tabKey{ec.id, parsed.OwnedTabID}) {
					continue
				}
				others = append(others, tabAge{id: tid, used: ts})
			}
			sort.Slice(others, func(i, j int) bool { return others[i].used.Before(others[j].used) })
			excess := len(st.tabLastUsed) - maxTabs
			for i := 0; i < excess && i < len(others); i++ {
				key := others[i].id
				for _, c := range r.conns {
					if c.id == key.connID {
						evictions[c] = append(evictions[c], key.tabID)
						break
					}
				}
				delete(st.tabLastUsed, others[i].id)
				delete(st.lastSnapshots, others[i].id)
			}
		}
	}

	// Incremental snapshot diffing when not forced to full snapshot
	if !parsed.Scoped && parsed.TabID > 0 && (parsed.Snapshot != "" || parsed.Mode != "") {
		prev := st.lastSnapshots[tabKey{ec.id, parsed.TabID}]
		st.lastSnapshots[tabKey{ec.id, parsed.TabID}] = snapshotBaseline{parsed.Mode, parsed.Snapshot}
		if !parsed.FullSnapshot && prev.mode == parsed.Mode {
			if diffed, ok := diffSnapshots(prev.text, parsed.Snapshot); ok {
				parsed.Snapshot = diffed
			}
		}
	}
	r.mu.Unlock()

	for ec, evictIDs := range evictions {
		go func() {
			rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = ec.sendJSON(rctx, map[string]any{
				"type":   "reap_tabs",
				"tabIds": evictIDs,
			})
		}()
	}

	var timing [3]int64
	copy(timing[:], parsed.Timing)
	parsed.Timing, parsed.Mode, parsed.Scoped = nil, "", false
	applog.Info("browser", "step", "tool", tool, "tab", parsed.TabID, "ready_ms", timing[0], "action_ms", timing[1], "tree_ms", timing[2],
		"raw_chars", rawChars, "sent_chars", utf8.RuneCountInString(parsed.Snapshot)+utf8.RuneCountInString(parsed.Text), "truncated", truncated)
	out, err := json.Marshal(parsed)
	if err != nil {
		return raw
	}
	return out
}

func (r *Relay) listBrowsersResult() (json.RawMessage, error) {
	r.mu.Lock()
	var lines []string
	for _, c := range r.conns {
		lines = append(lines, fmt.Sprintf("%s %s (v%s, %d managed tabs)", c.id, c.browser, c.version, c.managedCount))
	}
	r.mu.Unlock()
	text := "(no browser connected)"
	if len(lines) > 0 {
		text = strings.Join(lines, "\n")
	}
	return json.Marshal(extToolResult{Text: text})
}

func (r *Relay) useBrowserResult(sessionID, target string) (json.RawMessage, error) {
	target = strings.TrimSpace(target)
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.conns {
		if c.id == target || (target != "embedded" && strings.EqualFold(c.browser, target)) {
			r.ensureSessionLocked(sessionID)
			r.chosen[sessionID] = c.id
			return json.Marshal(extToolResult{Text: fmt.Sprintf("Using %s (%s).", c.browser, c.id)})
		}
	}
	return nil, fmt.Errorf("BAD_ARGS: browser %q not found", target)
}
