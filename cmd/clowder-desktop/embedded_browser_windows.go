package main

import (
	"fmt"
	"log"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
	w "github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

// All host and tab mutations run on the Wails UI thread.
type browserHost struct {
	relayHost
	win                                                 *application.WebviewWindow
	bridge                                              *desktopBridge
	parent, child                                       w.HWND
	env                                                 *wvObject
	starting, overlay, hidden, focused, restore, closed bool
	tabs                                                map[string]*browserTab
	view                                                browserCommand
	active                                              *browserTab
}
type browserTab struct {
	relayTab
	browserState
	host             *browserHost
	ctrl, web, ext   *wvObject
	pinned, creating bool
	used             time.Time
	suspend          *time.Timer
	remove           []func() error
}

var browser *browserHost

func supportsEmbeddedBrowserPlatform() bool { return true }

func embeddedBrowserHandleReload() bool { return false }

func installBrowser(b *desktopBridge, win *application.WebviewWindow) {
	// PR 3 ships the visible collaboration strip and pause/takeover controls,
	// so enable ADR 011 Mode A user-tab collaboration on Windows.
	browser = &browserHost{
		win:       win,
		bridge:    b,
		tabs:      make(map[string]*browserTab),
		relayHost: relayHost{collaboration: true},
	}
	b.quickBrowserMu.Lock()
	b.embedded = browser.command
	b.quickBrowserMu.Unlock()
	b.mu.Lock()
	if !b.closed {
		browser.connect(b.browserShell)
		b.browserStop = browser.stop
	}
	b.mu.Unlock()
	// Browser tabs are session-only. A main document reload unmounts React
	// without guaranteeing cleanup effects or outstanding HTTP calls run.
	win.OnWindowEvent(events.Windows.WebViewNavigationCompleted, func(*application.WindowEvent) {
		application.InvokeAsync(func() {
			if browser.closed || len(browser.tabs) == 0 {
				return
			}
			browser.hide()
			for _, t := range browser.tabs {
				t.dispose()
			}
		})
	})
}

func (t *browserTab) live() bool { return t.host.tabs[t.TabID] == t }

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

func (t *browserTab) fail(err error) {
	if err != nil && t.live() {
		t.Loading = false
		t.Error = err.Error()
		t.emit()
	}
}

func (t *browserTab) dispose() {
	delete(t.host.tabs, t.TabID)
	t.detachRelay()
	if t.suspend != nil {
		t.suspend.Stop()
	}
	for _, remove := range t.remove {
		if err := remove(); err != nil {
			log.Print(err)
		}
	}
	t.ext.release()
	t.web.release()
	if t.ctrl != nil {
		if err := t.ctrl.call(24); err != nil {
			log.Print(err)
		}
		t.ctrl.release()
	}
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

func (h *browserHost) hide() {
	if h.child != 0 {
		w.ShowWindow(h.child, w.SW_HIDE)
	}
	t := h.active
	h.active = nil
	h.focused = false
	h.restore = false
	if t == nil || t.ctrl == nil {
		return
	}
	if t.Operation != "" {
		t.fail(t.ctrl.putBounds(t.backgroundBounds()))
	} else {
		t.fail(t.ctrl.call(4, 0))
	}
	t.scheduleSuspend()
}
func (t *browserTab) scheduleSuspend() {
	h := t.host
	if t.suspend != nil {
		t.suspend.Stop()
	}
	if t.ext != nil && t.Operation == "" && t.Owner == "" && h.active != t {
		t.suspend = time.AfterFunc(4*time.Second, func() {
			if application.Get() == nil {
				return
			}
			application.InvokeAsync(func() {
				if !t.live() || h.active == t || t.Loading || t.Operation != "" || t.Owner != "" {
					return
				}
				cb := callback(func(hr uintptr, _ *wvObject) {
					if err := hresult(hr); err != nil {
						log.Print(err)
					}
				})
				defer drop(cb)
				cb.id = iid("00f206a7-9d17-4605-91f6-4e8e4de192e3")
				cb.table = &suspendTable
				if err := t.ext.call(68, word(cb)); err != nil {
					log.Print(err)
				}
			})
		})
	}
}

func (h *browserHost) layout() error {
	t := h.tabs[h.view.TabID]
	if h.hidden || h.view.Action != "present" || t == nil || t.ctrl == nil {
		h.hide()
		return nil
	}
	c := w.GetClientRect(h.parent)
	r, ok := h.view.bounds(c.Right, c.Bottom)
	if !ok {
		h.hide()
		return nil
	}
	if h.active != t {
		if h.active != nil {
			h.hide()
		}
		if t.suspend != nil {
			t.suspend.Stop()
		}
		if t.ext != nil {
			if err := t.ext.call(69); err != nil {
				log.Printf("WebView2 Resume: %v", err)
			}
		}
		h.active = t
		t.used = time.Now()
	}
	dx, dy := r[2]-r[0], r[3]-r[1]
	if !w.SetWindowPos(h.child, 0, int(r[0]), int(r[1]), int(dx), int(dy), w.SWP_NOACTIVATE) {
		return fmt.Errorf("SetWindowPos failed")
	}
	if err := t.ctrl.putBounds(w.RECT{Right: dx, Bottom: dy}); err != nil {
		return err
	}
	if err := t.ctrl.call(4, 1); err != nil {
		return err
	}
	w.ShowWindow(h.child, w.SW_SHOWNA)
	return nil
}

func (h *browserHost) start() error {
	if h.env != nil || h.starting {
		return nil
	}
	if h.parent == 0 {
		h.parent = w.HWND(uintptr(h.win.NativeWindow()))
	}
	if h.child == 0 {
		w.SetWindowLong(h.parent, w.GWL_STYLE, uint32(w.GetWindowLong(h.parent, w.GWL_STYLE))|w.WS_CLIPCHILDREN)
		h.child = w.CreateWindowEx(0, windows.StringToUTF16Ptr("STATIC"), nil, w.WS_CHILD|w.WS_CLIPCHILDREN, 0, 0, 1, 1, h.parent, 0, 0, nil)
		if h.child == 0 {
			return fmt.Errorf("CreateWindowEx failed")
		}
	}
	h.starting = true
	err := createBrowserEnvironment(func(env *wvObject, overlay bool, err error) {
		h.starting = false
		if h.closed {
			env.release()
			return
		}
		h.env = env
		h.overlay = overlay
		for _, t := range h.tabs {
			if err != nil {
				t.fail(err)
			} else {
				t.fail(t.create())
			}
		}
	})
	if err != nil {
		h.starting = false
	}
	return err
}

func (t *browserTab) create() error {
	h := t.host
	if t.creating || t.ctrl != nil || h.env == nil {
		return nil
	}
	t.creating = true
	cb := callback(func(hr uintptr, c *wvObject) {
		t.creating = false
		if err := hresult(hr); err != nil {
			t.fail(err)
			return
		}
		if !t.live() {
			if err := c.call(24); err != nil {
				log.Print(err)
			}
			return
		}
		syscall.SyscallN(c.table[1], word(c))
		t.ctrl = c
		if err := t.attach(); err != nil {
			t.fail(err)
			t.dispose()
			return
		}
		if h.view.TabID == t.TabID {
			t.fail(h.layout())
		}
	})
	defer drop(cb)
	cb.id = iid("6c4819f3-c9b7-4260-8127-c9f5bde7f68c")
	err := h.env.call(3, uintptr(h.child), word(cb))
	if err != nil {
		t.creating = false
	}
	return err
}

func (h *browserHost) command(c browserCommand) (browserState, error) {
	var empty browserState
	if h.closed {
		return empty, fmt.Errorf("browser closed")
	}
	t := h.tabs[c.TabID]
	switch c.Action {
	case "create", "navigate":
		u, err := h.target(c.URL)
		if err != nil {
			return empty, err
		}
		if t == nil {
			if h.userCount() >= 3 {
				return browserState{TabID: c.TabID, URL: u, ManagedCount: h.managedCount(), Limit: h.choices()}, nil
			}
			t = &browserTab{host: h, browserState: browserState{TabID: c.TabID, TopicID: c.TopicID}, used: time.Now()}
			h.addTab(t)
		}
		t.pinned = c.Pinned
		if t.web != nil && c.Action == "create" {
			return t.snapshot(), nil
		}
		t.URL = u
		t.Loading = true
		t.Error = ""
		if t.web != nil {
			err = t.navigate()
		} else if err = h.start(); err == nil {
			err = t.create()
		}
		if err != nil {
			t.fail(err)
			return t.browserState, err
		}
		t.emit()
		return t.browserState, nil
	case "hide", "present":
		if c.Seq <= h.view.Seq {
			return empty, nil
		}
		h.view = c
		return empty, h.layout()
	case "pause", "resume", "keep":
		return h.control(t, c.Action)
	case "list", "clean_managed":
		if c.Action == "clean_managed" {
			h.reap(browserRequest{Type: "clean_all"})
		}
		return browserState{Rev: h.rev, ManagedCount: h.managedCount(), Tabs: h.snapshotTabs()}, nil
	case "stop":
		if t == nil || t.web == nil {
			return empty, nil
		}
		if err := t.web.call(43); err != nil {
			return empty, err
		}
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
	slot, ok := map[string]int{"reload": 31, "back": 40, "forward": 41}[c.Action]
	if !ok || t == nil || t.web == nil {
		return empty, fmt.Errorf("invalid browser command or missing tab")
	}
	if err := t.web.call(slot); err != nil {
		return empty, err
	}
	return t.snapshot(), nil
}

func (t *browserTab) navigate() error {
	return t.web.call(5, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(t.URL))))
}

const browserKeyMessage = 0x8000 + 667

func browserWindowProc(hwnd uintptr, msg uint32, wp, lp uintptr) (uintptr, bool) {
	h := browser
	if h == nil || h.parent == 0 || w.HWND(hwnd) != h.parent || h.closed {
		return 0, false
	}
	switch msg {
	case w.WM_DESTROY:
		h.closed = true
		if h.stop != nil {
			h.stop()
		}
		h.hide()
		for _, t := range h.tabs {
			t.dispose()
		}
		h.env.release()
	case w.WM_SIZE, w.WM_SHOWWINDOW:
		hidden := msg == w.WM_SIZE && wp == 1 || msg == w.WM_SHOWWINDOW && wp == 0
		if hidden != h.hidden {
			restore := h.restore || h.focused
			h.hidden = hidden
			if err := h.layout(); err != nil {
				log.Print(err)
			}
			if hidden {
				h.restore = restore
			} else if h.restore {
				w.PostMessage(h.parent, browserKeyMessage, 0, 0)
			}
		}
	case w.WM_ACTIVATE:
		if wp&65535 == 0 {
			h.restore = h.focused || h.hidden && h.restore
		} else if h.restore && !h.hidden {
			w.PostMessage(h.parent, browserKeyMessage, 0, 0)
		}
	case browserKeyMessage:
		t := h.active
		if wp == 0 {
			if h.restore && t != nil {
				h.restore = false
				t.fail(t.ctrl.call(12, 0))
			}
			return 0, true
		}
		if t == nil || word(t.ctrl) != lp {
			return 0, true
		}
		switch wp {
		case 'R', w.VK_F5:
			t.fail(t.web.call(31))
		case w.VK_LEFT:
			t.fail(t.web.call(40))
		case w.VK_RIGHT:
			t.fail(t.web.call(41))
		default:
			h.win.Focus()
			h.bridge.emitSSE("browser_key", map[string]any{"tabId": t.TabID, "key": string(rune(wp))})
		}
		return 0, true
	}
	return 0, false
}
