package main

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func (c *quickBrowserController) dockAndShow(win *application.WebviewWindow, alreadyVisible bool) {
	if win == nil {
		return
	}
	if alreadyVisible {
		win.Show()
		win.Focus()
		return
	}
	if c.mainWin != nil && !c.mainWin.IsFullscreen() && !c.mainWin.IsMinimised() {
		c.dockBesideMainWindow(win)
		return
	}
	c.showOverlayInFullscreenOrCenter(win)
}

func (c *quickBrowserController) dockBesideMainWindow(win *application.WebviewWindow) {
	mainBounds := c.mainWin.Bounds()
	wasMax := c.mainWin.IsMaximised()
	work := workAreaForWindow(c.mainWin)

	c.mu.Lock()
	prefW := c.preferredWidth
	c.mu.Unlock()

	layout := computeQuickBrowserDockedLayout(
		mainBounds, work, prefW, mainWindowMinWidth, quickBrowserMinW, quickBrowserDockGap,
	)

	c.mu.Lock()
	c.syncIgnoreUntil = time.Now().Add(500 * time.Millisecond)
	c.visible = true
	c.docked = layout.Docked
	c.lastBrowserBounds = layout.Browser
	c.dockedMainBounds = layout.NextMain
	if layout.MainAdjusted {
		if !c.didAdjustMain {
			c.savedMainBounds = mainBounds
			c.savedMainWasMax = wasMax
		}
		c.didAdjustMain = true
	} else {
		c.didAdjustMain = false
	}
	c.mu.Unlock()

	if layout.MainAdjusted {
		if wasMax {
			c.mainWin.UnMaximise()
		}
		applyWindowRect(c.mainWin, layout.NextMain)
	}
	win.SetAlwaysOnTop(false)
	applyWindowRect(win, layout.Browser)
	win.Show()
	win.Focus()
}

func (c *quickBrowserController) showOverlayInFullscreenOrCenter(win *application.WebviewWindow) {
	// Main window is in fullscreen (or minimised/unavailable): overlay the
	// preview panel cleanly on the right side of the active display inside the
	// Fullscreen Space and keep it above the fullscreen main window while open.
	c.mu.Lock()
	prefW := c.preferredWidth
	c.syncIgnoreUntil = time.Now().Add(500 * time.Millisecond)
	c.visible = true
	c.docked = false
	c.didAdjustMain = false
	c.mu.Unlock()

	isFS := c.mainWin != nil && c.mainWin.IsFullscreen()
	win.SetAlwaysOnTop(isFS)
	if isFS {
		fsRect := computeQuickBrowserFullscreenLayout(screenBoundsForWindow(c.mainWin), prefW, quickBrowserMinW)
		c.mu.Lock()
		c.lastBrowserBounds = fsRect
		c.mu.Unlock()
		applyWindowRect(win, fsRect)
	} else {
		win.Center()
	}
	win.Show()
	win.Focus()
}

func (c *quickBrowserController) onMainFullscreenChanged(fullscreen bool) {
	if c == nil {
		return
	}
	c.mu.Lock()
	win := c.win
	vis := c.visible
	c.mu.Unlock()
	if win == nil || !vis {
		return
	}
	c.invokeUI(func() {
		if !fullscreen {
			win.SetAlwaysOnTop(false)
		}
		c.dockAndShow(win, false)
	})
}

func (c *quickBrowserController) followMainWindow() {
	if c == nil || c.mainWin == nil {
		return
	}
	c.mu.Lock()
	win := c.win
	if win == nil || !c.visible || !c.docked || time.Now().Before(c.syncIgnoreUntil) {
		c.mu.Unlock()
		return
	}
	prefW := c.preferredWidth
	lastBrowser := c.lastBrowserBounds
	c.mu.Unlock()

	if c.mainWin.IsFullscreen() || c.mainWin.IsMinimised() {
		return
	}
	mainBounds := c.mainWin.Bounds()
	work := workAreaForWindow(c.mainWin)
	width := prefW
	if width <= 0 {
		width = lastBrowser.Width
	}
	if width < quickBrowserMinW {
		width = quickBrowserDefaultW
	}
	target := application.Rect{
		X:      mainBounds.X + mainBounds.Width + quickBrowserDockGap,
		Y:      mainBounds.Y,
		Width:  width,
		Height: mainBounds.Height,
	}
	if work.Width > 0 && work.Height > 0 {
		workRight := work.X + work.Width
		if target.X+target.Width > workRight {
			if avail := workRight - target.X; avail >= quickBrowserMinW {
				target.Width = avail
			} else {
				target.Width = quickBrowserMinW
				target.X = workRight - target.Width
			}
		}
		if target.Height > work.Height {
			target.Height = work.Height
		}
		if target.Y < work.Y {
			target.Y = work.Y
		}
		if target.Y+target.Height > work.Y+work.Height {
			target.Y = work.Y + work.Height - target.Height
		}
	}
	if approxEqualRect(target, lastBrowser, 2) {
		return
	}

	c.mu.Lock()
	c.syncIgnoreUntil = time.Now().Add(250 * time.Millisecond)
	c.lastBrowserBounds = target
	c.mu.Unlock()
	applyWindowRect(win, target)
}

func (c *quickBrowserController) onBrowserGeometryChanged(win *application.WebviewWindow, resized bool) {
	if c == nil || win == nil {
		return
	}
	c.mu.Lock()
	if !c.visible || time.Now().Before(c.syncIgnoreUntil) {
		c.mu.Unlock()
		return
	}
	docked := c.docked
	c.mu.Unlock()

	cur := win.Bounds()
	c.mu.Lock()
	c.lastBrowserBounds = cur
	if resized && cur.Width >= quickBrowserMinW {
		c.preferredWidth = cur.Width
	}
	if docked && !resized && c.mainWin != nil {
		mainBounds := c.mainWin.Bounds()
		expectedX := mainBounds.X + mainBounds.Width + quickBrowserDockGap
		dx := cur.X - expectedX
		if dx < 0 {
			dx = -dx
		}
		dy := cur.Y - mainBounds.Y
		if dy < 0 {
			dy = -dy
		}
		if dx > 28 || dy > 28 {
			c.docked = false
		}
	}
	c.mu.Unlock()
}

func (c *quickBrowserController) hideAndRestoreMain(win *application.WebviewWindow) {
	if win == nil {
		return
	}
	c.mu.Lock()
	shouldRestore := c.didAdjustMain
	savedBounds := c.savedMainBounds
	savedWasMax := c.savedMainWasMax
	expectedMain := c.dockedMainBounds
	c.visible = false
	c.didAdjustMain = false
	c.syncIgnoreUntil = time.Now().Add(450 * time.Millisecond)
	c.mu.Unlock()

	win.Hide()

	if shouldRestore && c.mainWin != nil && !c.mainWin.IsFullscreen() && !c.mainWin.IsMinimised() {
		if approxEqualRect(c.mainWin.Bounds(), expectedMain, 24) {
			if savedWasMax {
				c.mainWin.Maximise()
			} else if savedBounds.Width > 0 && savedBounds.Height > 0 {
				applyWindowRect(c.mainWin, savedBounds)
			}
		}
	}
	c.focusMainWindow()
}

func (c *quickBrowserController) hideWithoutRestoringMain() {
	if c == nil {
		return
	}
	c.mu.Lock()
	w := c.win
	wasVisible := c.visible
	c.visible = false
	c.mu.Unlock()
	if w != nil && wasVisible {
		c.invokeUI(func() {
			w.Hide()
		})
	}
}

func (c *quickBrowserController) Hide() {
	if c == nil {
		return
	}
	c.mu.Lock()
	w := c.win
	c.mu.Unlock()
	if w == nil {
		return
	}
	c.invokeUI(func() {
		c.hideAndRestoreMain(w)
	})
}

// SetAppearance mirrors the main Clowder window's active shell surface & dark
// mode onto the Quick Browser backing colour and unified top rail.
func (c *quickBrowserController) SetAppearance(req desktopWindowAppearance) {
	if c == nil {
		return
	}
	normalized := normalizeQuickBrowserAppearance(req)
	c.mu.Lock()
	c.appearance = normalized
	w := c.win
	ch := c.chromeHost
	children := make([]*quickBrowserController, 0, len(c.detachedCtrls))
	for child := range c.detachedCtrls {
		children = append(children, child)
	}
	c.mu.Unlock()
	for _, child := range children {
		child.SetAppearance(normalized)
	}
	if ch != nil {
		ch.SetAppearance(normalized)
	}
	if w == nil {
		return
	}
	syncJS := buildQuickBrowserThemeSyncJS(normalized)
	r, g, b, err := parseHexRGB(normalized.BackgroundColor)
	c.invokeUI(func() {
		if err == nil {
			w.SetBackgroundColour(application.NewRGB(r, g, b))
		}
		w.ExecJS(syncJS)
	})
}

func normalizeQuickBrowserAppearance(req desktopWindowAppearance) desktopWindowAppearance {
	bg := strings.TrimSpace(req.BackgroundColor)
	if _, _, _, err := parseHexRGB(bg); err != nil {
		if req.Dark {
			bg = "#1c1b19"
		} else {
			bg = "#f5f1ea"
		}
	}
	return desktopWindowAppearance{
		Dark:            req.Dark,
		BackgroundColor: bg,
	}
}

func buildQuickBrowserThemeSyncJS(req desktopWindowAppearance) string {
	norm := normalizeQuickBrowserAppearance(req)
	payload, _ := json.Marshal(map[string]any{
		"dark":  norm.Dark,
		"shell": norm.BackgroundColor,
	})
	return "window.dispatchEvent(new CustomEvent('__clowder_qb_theme',{detail:" + string(payload) + "}));"
}

func (c *quickBrowserController) Close() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.closing = true
	w := c.win
	ch := c.chromeHost
	children := make([]*quickBrowserController, 0, len(c.detachedCtrls))
	for child := range c.detachedCtrls {
		children = append(children, child)
	}
	c.detachedCtrls = nil
	c.win = nil
	c.chromeHost = nil
	c.mu.Unlock()
	for _, child := range children {
		child.Close()
	}
	if ch != nil {
		ch.Close()
	}
	if w == nil {
		return
	}
	c.invokeUI(func() {
		w.Hide()
		w.Close()
	})
}
