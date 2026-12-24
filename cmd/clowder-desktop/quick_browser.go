package main

import (
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

const (
	quickBrowserWindowName       = "quick-browser"
	quickBrowserDefaultW         = 580
	quickBrowserMinAutoW         = 480
	quickBrowserMaxAutoW         = 680
	quickBrowserDefaultH         = 860
	quickBrowserMinW             = 420
	quickBrowserMinH             = 360
	quickBrowserDockGap          = 8
	quickBrowserMacRailH         = 38
	quickBrowserMacMultiTabRailH = 70
	quickBrowserMaxURLLen        = 4096
)

var quickBrowserDetachedSeq atomic.Uint64

type quickBrowserChromeAction struct {
	Action string
	TabID  int
	URL    string
	Title  string
}

type quickBrowserChromeHost interface {
	Attach(win *application.WebviewWindow, appear desktopWindowAppearance, initialURL, pageHelperJS, startPageHTML string, onAction func(quickBrowserChromeAction)) bool
	OpenTab(rawURL string, forceNew bool) int
	SelectTab(tabID int)
	SelectTabByIndex(index int)
	CycleTab(delta int)
	CloseTab(tabID int) int
	NavigateActive(rawURL string)
	SyncFromPage() (pageURL, pageTitle string, canBack, canFwd bool, tabCount int)
	SetAppearance(appear desktopWindowAppearance)
	FocusAddressBar()
	GoBack()
	GoForward()
	Reload()
	Close()
}

type quickBrowserOpener interface {
	Open(rawURL string) error
	Hide()
	SetAppearance(req desktopWindowAppearance)
}

type quickBrowserRawMessage struct {
	Marker int    `json:"__clowderQB"`
	Token  string `json:"token"`
	Action string `json:"action"`
	URL    string `json:"url"`
	Title  string `json:"title"`
}

type quickBrowserQuoteEvent struct {
	URL   string `json:"url"`
	Title string `json:"title,omitempty"`
}

// quickBrowserController manages a single reusable lightweight native WebView
// preview window (Little Arc style) for inspecting arbitrary external webpages
// without leaving Clowder AI.
type quickBrowserController struct {
	app          *application.App
	mainWin      *application.WebviewWindow
	quitting     *atomic.Bool
	openExternal func(string) error
	onSendToChat func(url, title string)

	windowName   string
	detached     bool
	onClosed     func()
	nonce        string
	overlayJS    string
	pageHelperJS string

	mu                sync.Mutex
	win               *application.WebviewWindow
	chromeHost        quickBrowserChromeHost
	detachedCtrls     map[*quickBrowserController]struct{}
	appearance        desktopWindowAppearance
	closing           bool
	visible           bool
	docked            bool
	preferredWidth    int
	didAdjustMain     bool
	savedMainBounds   application.Rect
	savedMainWasMax   bool
	dockedMainBounds  application.Rect
	lastBrowserBounds application.Rect
	syncIgnoreUntil   time.Time
	hasLoadedURL      bool
	currentURL        string
	currentTitle      string
}

func quickBrowserDefaultWindowTitle() string {
	return dt("随手看网页 · Clowder AI", "Quick Browser · Clowder AI")
}

func newQuickBrowserController(
	app *application.App,
	mainWin *application.WebviewWindow,
	quitting *atomic.Bool,
	openExternal func(string) error,
	onSendToChat func(url, title string),
) *quickBrowserController {
	nonce, err := generateBridgeToken()
	if err != nil {
		// Fallback to a static marker only if crypto/rand fails; practically unreachable.
		nonce = "clowder-qb-fallback"
	}
	ctrl := &quickBrowserController{
		app:           app,
		mainWin:       mainWin,
		quitting:      quitting,
		openExternal:  openExternal,
		onSendToChat:  onSendToChat,
		windowName:    quickBrowserWindowName,
		detachedCtrls: make(map[*quickBrowserController]struct{}),
		nonce:         nonce,
		appearance: desktopWindowAppearance{
			Dark:            false,
			BackgroundColor: "#f5f1ea",
		},
		overlayJS:    buildQuickBrowserOverlayJS(nonce, runtime.GOOS == "darwin"),
		pageHelperJS: buildQuickBrowserPageHelperJS(nonce),
	}
	if mainWin != nil {
		follow := func(_ *application.WindowEvent) {
			ctrl.followMainWindow()
		}
		mainWin.OnWindowEvent(events.Common.WindowDidMove, follow)
		mainWin.OnWindowEvent(events.Common.WindowDidResize, follow)
		mainWin.OnWindowEvent(events.Common.WindowFullscreen, func(_ *application.WindowEvent) {
			ctrl.onMainFullscreenChanged(true)
		})
		mainWin.OnWindowEvent(events.Common.WindowUnFullscreen, func(_ *application.WindowEvent) {
			ctrl.onMainFullscreenChanged(false)
		})
		mainWin.OnWindowEvent(events.Common.WindowHide, func(_ *application.WindowEvent) {
			ctrl.hideWithoutRestoringMain()
		})
	}
	return ctrl
}

// Open opens rawURL in the reusable preview window. When rawURL is empty, it
// reveals the last visited page or opens the built-in minimal URL start page.
func (c *quickBrowserController) Open(rawURL string) error {
	if c == nil || c.app == nil {
		return fmt.Errorf("quick browser unavailable")
	}
	target := strings.TrimSpace(rawURL)
	if target != "" {
		normalized, err := normalizeQuickBrowserURL(target)
		if err != nil {
			return err
		}
		target = normalized
	}

	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return fmt.Errorf("quick browser closing")
	}
	existing := c.win
	if target != "" {
		c.currentURL = target
		c.currentTitle = ""
		c.hasLoadedURL = true
	}
	c.mu.Unlock()

	c.invokeUI(func() {
		if existing != nil {
			c.mu.Lock()
			ch := c.chromeHost
			alreadyVisible := c.visible
			c.mu.Unlock()
			if target != "" {
				existing.SetTitle(formatQuickBrowserTitle("", target))
				if ch != nil {
					ch.OpenTab(target, false)
				} else {
					existing.SetURL(target)
				}
			}
			c.dockAndShow(existing, alreadyVisible)
			return
		}
		c.createAndShowWindow(target)
	})
	return nil
}

func (c *quickBrowserController) invokeUI(fn func()) {
	if c == nil || c.app == nil || fn == nil {
		return
	}
	application.InvokeAsync(fn)
}

func (c *quickBrowserController) createAndShowWindow(initialURL string) {
	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return
	}
	if c.win != nil {
		w := c.win
		alreadyVisible := c.visible
		c.mu.Unlock()
		if initialURL != "" {
			w.SetTitle(formatQuickBrowserTitle("", initialURL))
			w.SetURL(initialURL)
		}
		c.dockAndShow(w, alreadyVisible)
		return
	}
	appear := c.appearance
	c.mu.Unlock()

	chromeHost := newPlatformQuickBrowserChromeHost()
	hasPlatformChrome := chromeHost != nil
	injectedJS := c.overlayJS
	if hasPlatformChrome {
		injectedJS = c.pageHelperJS
	}
	startHTMLNoRail := buildQuickBrowserStartPageHTML(c.nonce, runtime.GOOS == "darwin", appear, false)
	opts := buildQuickBrowserWindowOptionsForOS(runtime.GOOS, initialURL, appear, c.nonce, injectedJS, c.buildKeyBindings())
	if c.windowName != "" {
		opts.Name = c.windowName
	}
	if initialURL == "" && hasPlatformChrome {
		opts.HTML = startHTMLNoRail
	}

	win := c.app.Window.NewWithOptions(opts)
	registerDeferredActivationFocus(win, opts.Frameless, nil, nil)
	if chromeHost != nil && !chromeHost.Attach(win, appear, initialURL, c.pageHelperJS, startHTMLNoRail, c.handleChromeAction) {
		chromeHost = nil
	}
	c.bindWindowEvents(win)

	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		if chromeHost != nil {
			chromeHost.Close()
		}
		win.Close()
		return
	}
	c.win = win
	c.chromeHost = chromeHost
	c.mu.Unlock()

	if c.detached {
		c.showDetachedWindow(win)
		return
	}
	c.dockAndShow(win, false)
}

func (c *quickBrowserController) buildKeyBindings() map[string]func(window application.Window) {
	withChrome := func(fn func(quickBrowserChromeHost)) bool {
		c.mu.Lock()
		ch := c.chromeHost
		c.mu.Unlock()
		if ch == nil {
			return false
		}
		fn(ch)
		return true
	}
	bindings := map[string]func(window application.Window){
		"CmdOrCtrl+W": func(_ application.Window) { c.closeActiveTabOrWindow() },
		"CmdOrCtrl+T": func(_ application.Window) {
			withChrome(func(ch quickBrowserChromeHost) {
				ch.OpenTab("", true)
				ch.FocusAddressBar()
			})
		},
		"CmdOrCtrl+R": func(w application.Window) {
			if !withChrome(func(ch quickBrowserChromeHost) { ch.Reload() }) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.Reload()
				}
			}
		},
		"CmdOrCtrl+L": func(w application.Window) {
			if !withChrome(func(ch quickBrowserChromeHost) { ch.FocusAddressBar() }) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.ExecJS("window.dispatchEvent(new CustomEvent('__clowder_qb_focus_url'));")
				}
			}
		},
		"CmdOrCtrl+[": func(w application.Window) {
			if !withChrome(func(ch quickBrowserChromeHost) { ch.GoBack() }) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.ExecJS("window.history.back();")
				}
			}
		},
		"CmdOrCtrl+]": func(w application.Window) {
			if !withChrome(func(ch quickBrowserChromeHost) { ch.GoForward() }) {
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.ExecJS("window.history.forward();")
				}
			}
		},
		"CmdOrCtrl+O": func(_ application.Window) { c.openCurrentInExternalBrowser() },
		"Ctrl+Tab": func(_ application.Window) {
			withChrome(func(ch quickBrowserChromeHost) {
				ch.CycleTab(1)
				c.syncNativeChromeFromPage()
			})
		},
		"Ctrl+Shift+Tab": func(_ application.Window) {
			withChrome(func(ch quickBrowserChromeHost) {
				ch.CycleTab(-1)
				c.syncNativeChromeFromPage()
			})
		},
	}
	for i := 1; i <= 9; i++ {
		idx := i - 1
		if i == 9 {
			idx = -1
		}
		bindings[fmt.Sprintf("CmdOrCtrl+%d", i)] = func(_ application.Window) {
			withChrome(func(ch quickBrowserChromeHost) {
				ch.SelectTabByIndex(idx)
				c.syncNativeChromeFromPage()
			})
		}
	}
	return bindings
}

func (c *quickBrowserController) bindWindowEvents(win *application.WebviewWindow) {
	// Re-inject the idempotent script after every navigation so target="_blank"
	// patching, quiet scrollbars, and (when using fallback overlay) the topbar
	// survive cross-origin hops.
	reinject := func(_ *application.WindowEvent) {
		c.mu.Lock()
		curAppear := c.appearance
		ch := c.chromeHost
		c.mu.Unlock()
		if ch != nil {
			win.ExecJS(c.pageHelperJS + "\n" + buildQuickBrowserThemeSyncJS(curAppear))
			c.syncNativeChromeFromPage()
			return
		}
		win.ExecJS(c.overlayJS + "\n" + buildQuickBrowserThemeSyncJS(curAppear))
	}
	win.OnWindowEvent(events.Mac.WebViewDidCommitNavigation, func(_ *application.WindowEvent) {
		c.syncNativeChromeFromPage()
	})
	win.OnWindowEvent(events.Mac.WebViewDidFinishNavigation, reinject)
	win.OnWindowEvent(events.Windows.WebViewNavigationCompleted, reinject)

	// Track user's resized width and automatically undock if dragged away manually.
	win.OnWindowEvent(events.Common.WindowDidResize, func(_ *application.WindowEvent) {
		c.onBrowserGeometryChanged(win, true)
	})
	win.OnWindowEvent(events.Common.WindowDidMove, func(_ *application.WindowEvent) {
		c.onBrowserGeometryChanged(win, false)
	})

	// Docked companion window hides on close (instant reopen + restores main window);
	// detached independent browser windows close and tear down cleanly.
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		c.mu.Lock()
		forceClose := c.detached || c.closing || (c.quitting != nil && c.quitting.Load())
		c.mu.Unlock()
		if !forceClose {
			e.Cancel()
			c.hideAndRestoreMain(win)
			return
		}
		if c.detached {
			c.cleanupDetachedResources()
		}
	})
}

func (c *quickBrowserController) showDetachedWindow(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	c.mu.Lock()
	c.visible = true
	c.docked = false
	c.didAdjustMain = false
	c.mu.Unlock()

	isFS := c.mainWin != nil && c.mainWin.IsFullscreen()
	win.SetAlwaysOnTop(isFS)
	if isFS {
		fsRect := computeQuickBrowserFullscreenLayout(screenBoundsForWindow(c.mainWin), 660, quickBrowserMinW)
		fsRect.X -= 28
		fsRect.Y += 20
		applyWindowRect(win, fsRect)
	} else {
		win.SetSize(820, 760)
		win.Center()
	}
	win.Show()
	win.Focus()
}

func (c *quickBrowserController) cleanupDetachedResources() {
	c.mu.Lock()
	ch := c.chromeHost
	onClosed := c.onClosed
	c.chromeHost = nil
	c.win = nil
	c.visible = false
	c.closing = true
	c.onClosed = nil
	c.mu.Unlock()
	if ch != nil {
		ch.Close()
	}
	if onClosed != nil {
		onClosed()
	}
}

func (c *quickBrowserController) closeActiveTabOrWindow() {
	c.mu.Lock()
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		_, _, _, _, tabCount := ch.SyncFromPage()
		if tabCount > 1 {
			if remaining := ch.CloseTab(0); remaining > 0 {
				c.syncNativeChromeFromPage()
				return
			}
		}
	}
	c.closeOrHideWindow()
}

func (c *quickBrowserController) spawnDetachedWindow(rawURL string) {
	if c == nil || c.app == nil {
		return
	}
	seq := quickBrowserDetachedSeq.Add(1)
	nonce, err := generateBridgeToken()
	if err != nil {
		nonce = fmt.Sprintf("clowder-qb-detached-%d", seq)
	}
	c.mu.Lock()
	appear := c.appearance
	c.mu.Unlock()

	child := &quickBrowserController{
		app:           c.app,
		mainWin:       c.mainWin,
		quitting:      c.quitting,
		openExternal:  c.openExternal,
		onSendToChat:  c.onSendToChat,
		windowName:    fmt.Sprintf("%s-detached-%d", quickBrowserWindowName, seq),
		detached:      true,
		detachedCtrls: make(map[*quickBrowserController]struct{}),
		nonce:         nonce,
		appearance:    appear,
		overlayJS:     buildQuickBrowserOverlayJS(nonce, runtime.GOOS == "darwin"),
		pageHelperJS:  buildQuickBrowserPageHelperJS(nonce),
	}
	child.onClosed = func() {
		c.mu.Lock()
		delete(c.detachedCtrls, child)
		c.mu.Unlock()
	}
	c.mu.Lock()
	if c.detachedCtrls == nil {
		c.detachedCtrls = make(map[*quickBrowserController]struct{})
	}
	c.detachedCtrls[child] = struct{}{}
	c.mu.Unlock()

	_ = child.Open(rawURL)
}
