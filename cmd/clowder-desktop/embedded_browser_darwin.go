//go:build darwin && !ios && !purego

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdint.h>
#include <stdlib.h>

void *clowderEBInstall(void *nsWindowPtr, uintptr_t handleID);
int clowderEBHostFrame(void *hostPtr, double *outX, double *outY, double *outW, double *outH, int *outFlipped);
int clowderEBCreateTab(void *hostPtr, const char *tabIDC, const char *urlC);
void clowderEBNavigate(void *hostPtr, const char *tabIDC, const char *urlC);
void clowderEBPresent(void *hostPtr, const char *tabIDC, double x, double y, double w, double h);
void clowderEBHideAll(void *hostPtr);
void clowderEBSetMediaSuspended(void *hostPtr, const char *tabIDC,int suspended);
void clowderEBAction(void *hostPtr, const char *tabIDC, int kind);
void clowderEBDestroyTab(void *hostPtr, const char *tabIDC);
int clowderEBReloadIfFocused(void *hostPtr);
void clowderEBClose(void *hostPtr);
void clowderNavInstall(void *nsWindowPtr);
*/
import "C"

import (
	"fmt"
	"math"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const (
	darwinEBActionReload  = 1
	darwinEBActionBack    = 2
	darwinEBActionForward = 3
	darwinEBActionStop    = 4
)

type darwinEBEvent struct {
	Kind       string
	TabID      string
	NavID      uint64
	URL        string
	Title      string
	CanBack    bool
	CanForward bool
	OK         bool
	ErrCode    int
	ErrDomain  string
	ErrDesc    string
}

type darwinBrowserNative interface {
	Show(tab, info string)
	Run(tab, script string, id uint64)
	Answer(tab string, accept bool, text string) bool
	ConsoleLogs(tab string) (string, bool)
	Install(nsWindow unsafe.Pointer, handleID uintptr) bool
	HostFrame() (originX, originY, width, height int32, flipped bool, ok bool)
	CreateTab(tabID, rawURL string) bool
	Navigate(tabID, rawURL string)
	Present(tabID string, x, y, w, h int32)
	HideAll()
	SetMediaSuspended(tabID string, suspended bool)
	Action(tabID string, kind int)
	DestroyTab(tabID string)
	ReloadIfFocused() bool
	Close()
}

type cgoDarwinBrowserNative struct {
	ptr unsafe.Pointer
}

func (n *cgoDarwinBrowserNative) Install(nsWindow unsafe.Pointer, handleID uintptr) bool {
	if nsWindow == nil {
		return false
	}
	n.ptr = C.clowderEBInstall(nsWindow, C.uintptr_t(handleID))
	return n.ptr != nil
}

func (n *cgoDarwinBrowserNative) HostFrame() (int32, int32, int32, int32, bool, bool) {
	if n.ptr == nil {
		return 0, 0, 0, 0, false, false
	}
	var x, y, w, h C.double
	var flipped C.int
	if C.clowderEBHostFrame(n.ptr, &x, &y, &w, &h, &flipped) == 0 {
		return 0, 0, 0, 0, false, false
	}
	return int32(math.Round(float64(x))),
		int32(math.Round(float64(y))),
		int32(math.Round(float64(w))),
		int32(math.Round(float64(h))),
		flipped != 0,
		true
}

func (n *cgoDarwinBrowserNative) CreateTab(tabID, rawURL string) bool {
	if n.ptr == nil {
		return false
	}
	cID := C.CString(tabID)
	cURL := C.CString(rawURL)
	defer C.free(unsafe.Pointer(cID))
	defer C.free(unsafe.Pointer(cURL))
	return C.clowderEBCreateTab(n.ptr, cID, cURL) != 0
}

func (n *cgoDarwinBrowserNative) Navigate(tabID, rawURL string) {
	if n.ptr == nil {
		return
	}
	cID := C.CString(tabID)
	cURL := C.CString(rawURL)
	defer C.free(unsafe.Pointer(cID))
	defer C.free(unsafe.Pointer(cURL))
	C.clowderEBNavigate(n.ptr, cID, cURL)
}

func (n *cgoDarwinBrowserNative) Present(tabID string, x, y, w, h int32) {
	if n.ptr == nil {
		return
	}
	cID := C.CString(tabID)
	defer C.free(unsafe.Pointer(cID))
	C.clowderEBPresent(n.ptr, cID, C.double(x), C.double(y), C.double(w), C.double(h))
}

func (n *cgoDarwinBrowserNative) HideAll() {
	if n.ptr != nil {
		C.clowderEBHideAll(n.ptr)
	}
}

func (n *cgoDarwinBrowserNative) SetMediaSuspended(tabID string, suspended bool) {
	if n.ptr == nil {
		return
	}
	cID := C.CString(tabID)
	defer C.free(unsafe.Pointer(cID))
	var flag C.int
	if suspended {
		flag = 1
	}
	C.clowderEBSetMediaSuspended(n.ptr, cID, flag)
}

func (n *cgoDarwinBrowserNative) Action(tabID string, kind int) {
	if n.ptr == nil {
		return
	}
	cID := C.CString(tabID)
	defer C.free(unsafe.Pointer(cID))
	C.clowderEBAction(n.ptr, cID, C.int(kind))
}

func (n *cgoDarwinBrowserNative) DestroyTab(tabID string) {
	if n.ptr == nil {
		return
	}
	cID := C.CString(tabID)
	defer C.free(unsafe.Pointer(cID))
	C.clowderEBDestroyTab(n.ptr, cID)
}

func (n *cgoDarwinBrowserNative) ReloadIfFocused() bool {
	if n.ptr == nil {
		return false
	}
	return C.clowderEBReloadIfFocused(n.ptr) != 0
}

func (n *cgoDarwinBrowserNative) Close() {
	if n.ptr != nil {
		C.clowderEBClose(n.ptr)
		n.ptr = nil
	}
}

var (
	darwinEBSeq  atomic.Uintptr
	darwinEBMu   sync.RWMutex
	darwinEBHost = make(map[uintptr]*browserHost)
)

//export clowderEBEventCallback
func clowderEBEventCallback(
	handleID C.uintptr_t,
	kindC *C.char,
	tabIDC *C.char,
	navID C.uint64_t,
	urlC *C.char,
	titleC *C.char,
	canBack C.int,
	canForward C.int,
	ok C.int,
	errCode C.int,
	errDomainC *C.char,
	errDescC *C.char,
) {
	darwinEBMu.RLock()
	h := darwinEBHost[uintptr(handleID)]
	darwinEBMu.RUnlock()
	if h == nil {
		return
	}
	ev := darwinEBEvent{
		Kind:       C.GoString(kindC),
		TabID:      C.GoString(tabIDC),
		NavID:      uint64(navID),
		URL:        C.GoString(urlC),
		Title:      C.GoString(titleC),
		CanBack:    canBack != 0,
		CanForward: canForward != 0,
		OK:         ok != 0,
		ErrCode:    int(errCode),
		ErrDomain:  C.GoString(errDomainC),
		ErrDesc:    C.GoString(errDescC),
	}
	dispatch := h.dispatch
	if dispatch == nil {
		dispatch = application.InvokeAsync
	}
	dispatch(func() {
		h.handleEvent(ev)
	})
}

// All host and tab mutations run on the Wails UI thread.
type browserHost struct {
	relayHost
	win      *application.WebviewWindow
	bridge   *desktopBridge
	native   darwinBrowserNative
	handleID uintptr
	started  bool
	hidden   bool
	closed   bool
	tabs     map[string]*browserTab
	view     browserCommand
	active   *browserTab
}

type browserTab struct {
	relayTab
	browserState
	host    *browserHost
	pinned  bool
	created bool
	used    time.Time
	suspend *time.Timer
}

var browser *browserHost

func supportsEmbeddedBrowserPlatform() bool { return true }

func installSideButtons(win unsafe.Pointer) { C.clowderNavInstall(win) }

func installBrowser(b *desktopBridge, win *application.WebviewWindow) {
	browser = &browserHost{
		win:    win,
		bridge: b,
		native: &cgoDarwinBrowserNative{},
		tabs:   make(map[string]*browserTab),
	}
	b.cbMu.Lock()
	b.embedded = browser.command
	b.cbMu.Unlock()

	if win == nil {
		return
	}
	b.mu.Lock()
	if !b.closed && b.browserShell != nil {
		browser.connect(b.browserShell)
		h := browser
		b.browserStop = func() {
			h.stop()
			// Close holds the bridge mutex. Queue disposal outside that lock.
			go func() {
				if application.Get() != nil {
					application.InvokeAsync(h.shutdown)
				}
			}()
		}
	}
	b.mu.Unlock()
	// Browser tabs are session-only. A main document reload unmounts React
	// without guaranteeing cleanup effects or outstanding HTTP calls run.
	win.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			installSideButtons(win.NativeWindow())
			browser.resetSessionTabs()
		})
	})
	win.OnWindowEvent(events.Common.WindowHide, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			browser.setWindowHidden(true)
		})
	})
	win.OnWindowEvent(events.Common.WindowMinimise, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			browser.setWindowHidden(true)
		})
	})
	win.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			browser.setWindowHidden(false)
		})
	})
	win.OnWindowEvent(events.Common.WindowRestore, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			browser.setWindowHidden(false)
		})
	})
	win.OnWindowEvent(events.Common.WindowDidResize, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			if !browser.closed && browser.active != nil {
				_ = browser.layout()
			}
		})
	})
}

func browserWindowProc(uintptr, uint32, uintptr, uintptr) (uintptr, bool) { return 0, false }

func embeddedBrowserHandleReload() bool {
	h := browser
	if h == nil || h.closed || !h.started || h.native == nil {
		return false
	}
	return h.native.ReloadIfFocused()
}

func (t *browserTab) live() bool { return t.host != nil && t.host.tabs[t.TabID] == t }

func (t *browserTab) emit() {
	if !t.live() {
		return
	}
	t.Rev = t.host.nextRev()
	t.ManagedCount = t.host.managedCount()
	if t.host.bridge != nil {
		t.host.bridge.emitSSE("browser_state", t.browserState)
	}
	t.changed()
}

func (t *browserTab) dispose() {
	delete(t.host.tabs, t.TabID)
	t.detachRelay()
	if t.suspend != nil {
		t.suspend.Stop()
		t.suspend = nil
	}
	if t.created && t.host.native != nil {
		t.host.native.DestroyTab(t.TabID)
	}
	t.created = false
}

func (h *browserHost) shutdown() {
	if h.closed {
		return
	}
	h.resetSessionTabs()
	h.closed = true
	darwinEBMu.Lock()
	delete(darwinEBHost, h.handleID)
	darwinEBMu.Unlock()
	if h.started {
		h.native.Close()
		h.started = false
	}
}

func (h *browserHost) resetSessionTabs() {
	if h == nil || h.closed || len(h.tabs) == 0 {
		return
	}
	h.hide()
	for _, t := range h.tabs {
		t.dispose()
	}
}

func (h *browserHost) setWindowHidden(hidden bool) {
	if h == nil || h.closed || h.hidden == hidden {
		return
	}
	h.hidden = hidden
	_ = h.layout()
}

func (h *browserHost) start() error {
	if h.started {
		return nil
	}
	if h.native == nil {
		return fmt.Errorf("embedded browser unavailable")
	}
	var nsWin unsafe.Pointer
	if h.win != nil {
		nsWin = h.win.NativeWindow()
	}
	id := darwinEBSeq.Add(1)
	darwinEBMu.Lock()
	darwinEBHost[id] = h
	darwinEBMu.Unlock()
	if !h.native.Install(nsWin, id) {
		darwinEBMu.Lock()
		delete(darwinEBHost, id)
		darwinEBMu.Unlock()
		return fmt.Errorf("failed to attach macOS embedded browser")
	}
	h.handleID = id
	h.started = true
	return nil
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

func darwinContentFrame(r [4]int32, originX, originY, hostHeight int32, flipped bool) (x, y, w, h int32) {
	x = originX + r[0]
	w = r[2] - r[0]
	h = r[3] - r[1]
	if flipped {
		y = originY + r[1]
	} else {
		y = originY + (hostHeight - r[3])
	}
	return x, y, w, h
}

func (h *browserHost) hide() {
	if h.started && h.native != nil {
		h.native.HideAll()
	}
	t := h.active
	h.active = nil
	if t != nil {
		t.scheduleSuspend()
	}
}
func (t *browserTab) scheduleSuspend() {
	h := t.host
	if h.active == t || !t.created || t.Owner != "" || t.Operation != "" {
		return
	}
	if t.suspend != nil {
		t.suspend.Stop()
	}
	t.suspend = time.AfterFunc(4*time.Second, func() {
		if application.Get() == nil {
			return
		}
		application.InvokeAsync(func() {
			if !t.live() || h.closed || h.active == t || t.Owner != "" || t.Operation != "" || t.Loading || h.native == nil {
				return
			}
			h.native.SetMediaSuspended(t.TabID, true)
		})
	})
}

func (h *browserHost) layout() error {
	t := h.tabs[h.view.TabID]
	if h.hidden || h.view.Action != "present" || t == nil || !t.created || !h.started || h.native == nil {
		h.hide()
		return nil
	}
	ox, oy, hw, hh, flipped, ok := h.native.HostFrame()
	if !ok {
		h.hide()
		return nil
	}
	r, valid := h.view.bounds(hw, hh)
	if !valid {
		h.hide()
		return nil
	}
	if h.active != t {
		if h.active != nil {
			h.hide()
		}
		if t.suspend != nil {
			t.suspend.Stop()
			t.suspend = nil
		}
		h.active = t
		t.used = time.Now()
	}
	x, y, w, height := darwinContentFrame(r, ox, oy, hh, flipped)
	h.native.Present(t.TabID, x, y, w, height)
	return nil
}

func formatDarwinNavigationError(domain string, code int) string {
	// NSURLErrorCancelled (-999) and WebKitErrorFrameLoadInterruptedByPolicyChange (102)
	// are expected cancellations when stopping, redirecting, or opening in a new tab.
	if (domain == "NSURLErrorDomain" && code == -999) || (domain == "WebKitErrorDomain" && code == 102) {
		return ""
	}
	if domain == "" || domain == "NSURLErrorDomain" {
		return fmt.Sprintf("WKWebView (NSURLError %d)", code)
	}
	return fmt.Sprintf("WKWebView (%s %d)", domain, code)
}

func (h *browserHost) handleEvent(ev darwinEBEvent) {
	if h == nil || h.closed {
		return
	}
	t := h.tabs[ev.TabID]
	if t == nil || !t.live() {
		return
	}
	switch ev.Kind {
	case "dialog":
		if t.Paused || t.Owner == "" && t.Operation == "" {
			h.native.Show(t.TabID, ev.ErrDesc)
			return
		}
		t.engine.Record("Page.javascriptDialogOpening", []byte(ev.ErrDesc))
		select {
		case t.modal <- struct{}{}:
		default:
		}
		t.changed()
	case "cancelled", "terminated":
		t.Loading = false
		if ev.Kind == "terminated" {
			t.clearDialog()
			t.reset.Store(true)
			t.Error = "Web content process terminated"
		}
		t.emit()
	case "blocked":
		t.Loading = false
		t.Error = "Blocked desktop origin"
		t.emit()
	case "open":
		if u, err := h.target(ev.URL); err == nil && h.bridge != nil {
			h.bridge.emitSSE("browser_open", map[string]string{"url": u, "tabId": t.TabID})
		}
	case "key":
		if ev.Title != "" && h.bridge != nil {
			h.bridge.emitSSE("browser_key", map[string]any{"tabId": t.TabID, "key": ev.Title})
		}
	case "nav_start":
		t.clearDialog()
		if ev.NavID > 0 {
			t.NavigationID = ev.NavID
		}
		if u, err := h.target(ev.URL); err == nil {
			t.URL = u
		}
		t.Loading = true
		t.Error = ""
		t.CanBack = ev.CanBack
		t.CanForward = ev.CanForward
		t.emit()
	case "metadata":
		changed := false
		if u, err := h.target(ev.URL); err == nil && u != t.URL {
			t.URL = u
			changed = true
		}
		if ev.Title != t.Title {
			t.Title = ev.Title
			changed = true
		}
		if ev.CanBack != t.CanBack {
			t.CanBack = ev.CanBack
			changed = true
		}
		if ev.CanForward != t.CanForward {
			t.CanForward = ev.CanForward
			changed = true
		}
		if changed {
			t.emit()
		}
	case "nav_complete":
		if ev.NavID > 0 && t.NavigationID > 0 && ev.NavID != t.NavigationID {
			return
		}
		if u, err := h.target(ev.URL); err == nil {
			t.URL = u
		}
		if ev.Title != "" {
			t.Title = ev.Title
		}
		t.CanBack = ev.CanBack
		t.CanForward = ev.CanForward
		t.Loading = false
		t.reset.Store(true)
		t.scheduleSuspend()
		if ev.OK {
			t.Error = ""
		} else {
			if msg := formatDarwinNavigationError(ev.ErrDomain, ev.ErrCode); msg != "" {
				t.Error = msg
			}
		}
		t.emit()
	}
}

func (h *browserHost) command(c browserCommand) (browserState, error) {
	var empty browserState
	if h.closed {
		return empty, fmt.Errorf("browser closed")
	}
	t := h.tabs[c.TabID]
	switch c.Action {
	case "list", "clean_managed":
		if c.Action == "clean_managed" {
			h.reap(browserRequest{Type: "clean_all"})
		}
		return browserState{Rev: h.rev, ManagedCount: h.managedCount(), Tabs: h.snapshotTabs()}, nil
	case "pause", "resume", "keep":
		return h.control(t, c.Action)
	case "create", "navigate":
		u, err := h.target(c.URL)
		if err != nil {
			return empty, err
		}
		if t == nil {
			if h.userCount() >= 3 {
				return browserState{TabID: c.TabID, URL: u, ManagedCount: h.managedCount(), Limit: h.choices()}, nil
			}
			t = &browserTab{
				host:         h,
				browserState: browserState{TabID: c.TabID, TopicID: c.TopicID},
				used:         time.Now(),
			}
			h.addTab(t)
		}
		t.pinned = c.Pinned
		if t.created && c.Action == "create" {
			return t.snapshot(), nil
		}
		t.URL = u
		t.Loading = true
		t.Error = ""
		if err := h.start(); err != nil {
			t.fail(err)
			return t.browserState, err
		}
		if !t.created {
			if err := t.create(); err != nil {
				t.fail(err)
				return t.browserState, err
			}
			_ = h.layout()
		} else {
			t.clearDialog()
			h.native.Navigate(t.TabID, t.URL)
		}
		t.emit()
		return t.browserState, nil
	case "hide", "present":
		if c.Seq <= h.view.Seq {
			return empty, nil
		}
		h.view = c
		return empty, h.layout()
	case "stop":
		if t == nil || !t.created {
			return empty, nil
		}
		t.clearDialog()
		h.native.Action(t.TabID, darwinEBActionStop)
		if t.Loading {
			t.Loading = false
			t.emit()
		}
		return t.snapshot(), nil
	case "destroy":
		if t != nil {
			if t == h.active {
				h.hide()
			}
			t.dispose()
		}
		return empty, nil
	case "state":
		if t == nil {
			return empty, nil
		}
		t.pinned = c.Pinned
		return t.snapshot(), nil
	}
	kind, ok := map[string]int{
		"reload":  darwinEBActionReload,
		"back":    darwinEBActionBack,
		"forward": darwinEBActionForward,
	}[c.Action]
	if !ok || t == nil || !t.created {
		return empty, fmt.Errorf("invalid browser command or missing tab")
	}
	t.clearDialog()
	t.Loading = true
	t.emit()
	h.native.Action(t.TabID, kind)
	return t.browserState, nil
}
