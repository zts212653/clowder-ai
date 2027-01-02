//go:build windows || (darwin && !ios && !purego)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/meow-club/clowder-ai-air/internal/browser/cdpengine"
	"github.com/meow-club/clowder-ai-air/internal/netproxy"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type relayHost struct {
	lifetime context.Context
	seq      int
	rev      uint64
	selected map[string]int
	stop     context.CancelFunc
	dispatch func(func())
	status   chan struct{}
	backend  func() string
}

func (h *browserHost) initTabs() {
	if h.tabs == nil {
		h.tabs = make(map[string]*browserTab)
	}
}

func (h *browserHost) tabByID(id string) *browserTab {
	if h == nil {
		return nil
	}
	return h.tabs[id]
}

func (h *browserHost) hasTabs() bool {
	return h != nil && len(h.tabs) > 0
}

func (h *browserHost) removeTab(id string) {
	if h == nil {
		return
	}
	delete(h.tabs, id)
}

func (h *browserHost) allTabs() []*browserTab {
	if h == nil || len(h.tabs) == 0 {
		return nil
	}
	out := make([]*browserTab, 0, len(h.tabs))
	for _, t := range h.tabs {
		out = append(out, t)
	}
	return out
}

func (h *browserHost) activeTab() *browserTab {
	if h == nil {
		return nil
	}
	return h.active
}

func (h *browserHost) isActiveTab(t *browserTab) bool {
	return h != nil && h.active == t
}

func (h *browserHost) setActiveTab(t *browserTab) {
	h.active = t
}

func (h *browserHost) clearActiveTab() *browserTab {
	t := h.active
	h.active = nil
	return t
}

func (t *browserTab) live() bool {
	return t.host != nil && t.host.tabs[t.TabID] == t
}

func (h *browserHost) nextRev() uint64 {
	h.rev++
	return h.rev
}

func (t *browserTab) snapshot() browserState {
	s := t.browserState
	s.Rev = t.host.rev
	s.ManagedCount = t.host.managedCount()
	return s
}

type browserMap = map[string]any

func (h *browserHost) connect(s *desktopShell) {
	ctx, cancel := context.WithCancel(context.Background())
	h.stop = cancel
	h.lifetime = ctx
	h.backend = s.currentBackendURL
	h.dispatch = application.InvokeAsync
	h.status = make(chan struct{}, 1)
	h.selected = map[string]int{}
	go func() {
		delay := time.Second
		for ctx.Err() == nil {
			started := time.Now()
			h.serveBrowser(ctx, s.dataPath)
			if time.Since(started) > 30*time.Second {
				delay = time.Second
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(delay):
			}
			delay = min(30*time.Second, 2*delay)
		}
	}()
}
func (h *browserHost) notify() {
	select {
	case h.status <- struct{}{}:
	default:
	}
}
func (h *browserHost) onUI(ctx context.Context, fn func() error) error {
	done := make(chan error, 1)
	var started atomic.Bool
	h.dispatch(func() {
		if !started.CompareAndSwap(false, true) {
			return
		}
		if ctx.Err() != nil {
			done <- ctx.Err()
		} else if h.closed {
			done <- errors.New("browser closed")
		} else {
			done <- fn()
		}
	})
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		if !started.CompareAndSwap(false, true) {
			return <-done
		}
		return ctx.Err()
	}
}
func (h *browserHost) origins() []string {
	var blocked []string
	if h.backend != nil {
		if u := h.backend(); u != "" {
			blocked = append(blocked, u)
		}
	}
	if h.bridge != nil && h.bridge.baseURL != "" {
		blocked = append(blocked, h.bridge.baseURL)
	}
	return blocked
}
func (h *browserHost) target(raw string) (string, error) {
	return cdpengine.ValidateTargetURL(raw, h.origins())
}
func (h *browserHost) report(ctx context.Context, kind string) (browserMap, error) {
	msg := browserMap{"type": kind}
	if kind == "hello" {
		msg["browser"] = "Clowder"
		msg["kind"] = "embedded"
	}
	err := h.onUI(ctx, func() error {
		tabs := []browserMap{}
		for _, t := range h.tabs {
			if t.Owner != "" {
				tabs = append(tabs, browserMap{"tabId": t.BrowserID, "sessionId": t.Owner, "lastUsedAt": t.used.UnixMilli()})
			}
		}
		msg["managedTabs"] = tabs
		msg["managedCount"] = len(tabs)
		msg["openTabCount"] = len(h.tabs)
		return nil
	})
	return msg, err
}
func (h *browserHost) serveBrowser(parent context.Context, db string) {
	u, err := url.Parse(h.backend())
	if err != nil || u.Hostname() == "" || !netproxy.IsLoopbackTarget(u) || u.Scheme != "http" {
		return
	}
	token, err := os.ReadFile(db + ".browser-desktop.token")
	if err != nil || len(token) == 0 {
		return
	}
	u.Scheme = "ws"
	u.Path = "/api/v1/browser/ws"
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	conn, _, err := websocket.Dial(ctx, u.String(), &websocket.DialOptions{HTTPClient: client, HTTPHeader: http.Header{"X-Clowder-Desktop-Token": {string(token)}}})
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(32 << 20)
	send := func(v browserMap) error {
		writeCtx, stop := context.WithTimeout(ctx, 10*time.Second)
		defer stop()
		return wsjson.Write(writeCtx, conn, v)
	}
	msg, err := h.report(ctx, "hello")
	if err != nil || send(msg) != nil {
		return
	}
	h.notify()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-h.status:
				msg, err := h.report(ctx, "status")
				if err != nil || send(msg) != nil {
					cancel()
					return
				}
			}
		}
	}()
	slots := make(chan struct{}, 32)
	for {
		var envelope struct {
			browserRequest
			Args json.RawMessage
		}
		if wsjson.Read(ctx, conn, &envelope) != nil {
			return
		}
		req := envelope.browserRequest
		if len(envelope.Args) > 0 {
			if err := json.Unmarshal(envelope.Args, &req.Args); err != nil {
				if send(browserMap{"type": "result", "id": req.ID, "error": browserMap{"code": "BAD_ARGS", "message": err.Error()}}) != nil {
					return
				}
				continue
			}
		}
		select {
		case slots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		go func() {
			defer func() { <-slots }()
			callCtx, stop := context.WithTimeout(ctx, 85*time.Second)
			defer stop()
			result, err := h.handle(callCtx, req)
			reply := browserMap{"type": "result", "id": req.ID}
			if err != nil {
				code := "BROWSER_ERROR"
				if prefix, _, ok := strings.Cut(err.Error(), ":"); ok && (prefix == "UNSUPPORTED" || prefix == "PAUSED" || prefix == "CAPACITY" || prefix == "STALE_REF") {
					code = prefix
				}
				reply["error"] = browserMap{"code": code, "message": err.Error()}
			} else {
				reply["result"] = result
			}
			if req.ID != "" && send(reply) != nil {
				cancel()
			}
		}()
	}
}
func (h *browserHost) userCount() int {
	n := 0
	for _, t := range h.tabs {
		if t.Owner == "" {
			n++
		}
	}
	return n
}
func (h *browserHost) managedCount() int {
	return len(h.tabs) - h.userCount()
}
func (h *browserHost) snapshotTabs() []browserState {
	out := make([]browserState, 0, len(h.tabs))
	for _, t := range h.tabs {
		out = append(out, t.snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].BrowserID < out[j].BrowserID })
	return out
}

func (h *browserHost) choices() []browserChoice {
	candidates := make([]browserEvictionCandidate, 0, len(h.tabs))
	for _, t := range h.tabs {
		if t.Owner != "" {
			continue
		}
		candidates = append(candidates, browserEvictionCandidate{
			TabID:  t.TabID,
			Title:  t.Title,
			URL:    t.URL,
			Pinned: t.pinned,
			Used:   t.used,
		})
	}
	return selectBrowserEvictionChoices(candidates)
}
func (h *browserHost) control(t *browserTab, action string) (browserState, error) {
	if t == nil {
		return browserState{}, errors.New("missing tab")
	}
	if action == "keep" && t.Owner != "" {
		if h.userCount() >= 3 {
			return browserState{
				TabID:        t.TabID,
				Owner:        t.Owner,
				URL:          t.URL,
				ManagedCount: h.managedCount(),
				Limit:        h.choices(),
			}, nil
		}
		t.Owner = ""
		t.scheduleSuspend()
	}
	t.Step = nil
	t.Paused = action != "resume"
	if t.Paused || action == "keep" {
		t.stopCollabHold()
	}
	if t.Paused && t.cancel != nil {
		t.cancel()
	}
	var err error
	if t.Paused && len(t.engine.Dialog()) != 0 {
		err = t.answerDialog(false, "")
	}
	err = errors.Join(err, t.controlDialogs())
	if t.Paused && t.Operation == "" {
		t.Operator = ""
		t.endCapture()
	}
	t.emit()
	return t.browserState, err
}

var errModal = errors.New("dialog pending")

const collabHoldDuration = 30 * time.Second

type relayTab struct {
	platformTab
	modal       chan struct{}
	gate        chan struct{}
	updates     chan struct{}
	gone        chan struct{}
	cancel      context.CancelFunc
	collabHold  *time.Timer
	reset       atomic.Bool
	domReady    bool
	interactive bool
	maxChars    int
	lastSession string
	snapMode    string
	snapHash    [32]byte
}

func (t *browserTab) stopCollabHold() {
	if t.collabHold != nil {
		t.collabHold.Stop()
		t.collabHold = nil
	}
}

// expireDialog releases a pending dialog after the collaboration hold ends so
// the page's script thread is not left frozen by an invisible dialog the agent
// never answered.
func (t *browserTab) expireDialog() {
	if len(t.engine.Dialog()) > 0 {
		_ = t.answerDialog(false, "")
	}
}

func (h *browserHost) addTab(t *browserTab) {
	h.initTabs()
	h.seq++
	t.BrowserID = h.seq
	t.initPlatform()
	t.modal = make(chan struct{}, 1)
	t.gate = make(chan struct{}, 1)
	t.updates = make(chan struct{}, 1)
	t.gone = make(chan struct{})
	h.tabs[t.TabID] = t
}
func (t *browserTab) changed() {
	select {
	case t.updates <- struct{}{}:
	default:
	}
	t.host.notify()
}
func (t *browserTab) detachRelay() {
	if t.gone == nil {
		return
	}
	select {
	case <-t.gone:
		return
	default:
		close(t.gone)
	}
	if len(t.engine.Dialog()) != 0 {
		_ = t.answerDialog(false, "")
	}
	t.stopCollabHold()
	if t.cancel != nil {
		t.cancel()
	}
	for sid, id := range t.host.selected {
		if id == t.BrowserID {
			delete(t.host.selected, sid)
		}
	}
	t.Rev = t.host.nextRev()
	t.ManagedCount = t.host.managedCount()
	if t.host.bridge != nil {
		t.host.bridge.emitSSE("browser_closed", t.browserState)
	}
	t.host.notify()
}
func (t *browserTab) available() error {
	if !t.live() {
		return errors.New("tab closed")
	}
	if t.Paused {
		return errors.New("PAUSED: user has control")
	}
	return nil
}
func (t *browserTab) ready(ctx context.Context) error {
	for {
		var ready bool
		err := t.host.onUI(ctx, func() error {
			if err := t.available(); err != nil {
				return err
			}
			if t.Error != "" {
				return errors.New(t.Error)
			}
			ready = t.platformReady() && (!t.Loading || t.domReady || len(t.engine.Dialog()) != 0)
			return nil
		})
		if err != nil || ready {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.gone:
			return errors.New("tab closed")
		case <-t.updates:
		}
	}
}
func (t *browserTab) begin(req browserRequest, cancel context.CancelFunc) error {
	if err := t.available(); err != nil {
		return err
	}
	if !t.host.canOperate(t, req) {
		return errors.New("tab belongs to another session")
	}
	if t.suspend != nil {
		t.suspend.Stop()
	}
	if err := t.wakePlatform(); err != nil {
		return err
	}
	if t.lastSession != req.SessionID {
		t.reset.Store(true)
		t.interactive, t.maxChars = false, 0
		t.lastSession = req.SessionID
		t.snapMode, t.snapHash = "", [32]byte{}
	}
	t.stopCollabHold()
	t.Step = nil
	t.Operator = req.AgentID
	t.Operation = req.Tool
	t.used = time.Now()
	t.cancel = cancel
	t.emit()
	return nil
}
func (t *browserTab) expireCollabHold() {
	if !t.live() || t.Operation != "" || t.Paused || t.Owner != "" {
		return
	}
	t.expireDialog()
	t.Operator = ""
	t.Step = nil
	t.collabHold = nil
	t.emit()
}

func (t *browserTab) finish() {
	if !t.live() {
		return
	}
	t.finishPlatform()
	t.Operation = ""
	t.cancel = nil
	t.stopCollabHold()
	if t.Owner == "" && !t.Paused && t.Operator != "" {
		// Keep Mode A collaboration strip visible during short-command gaps.
		t.collabHold = time.AfterFunc(collabHoldDuration, func() {
			if application.Get() == nil {
				return
			}
			application.InvokeAsync(t.expireCollabHold)
		})
	} else {
		t.Operator = ""
	}
	t.emit()
	t.scheduleSuspend()
}
