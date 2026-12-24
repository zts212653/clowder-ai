package main

import (
	"crypto/subtle"
	"encoding/json"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func (c *quickBrowserController) syncNativeChromeFromPage() {
	c.mu.Lock()
	ch := c.chromeHost
	w := c.win
	c.mu.Unlock()
	if ch == nil {
		return
	}
	pageURL, pageTitle, _, _, _ := ch.SyncFromPage()
	if pageURL == "" {
		return
	}
	safe, err := opener.ValidateURL(pageURL)
	if err != nil {
		return
	}
	c.mu.Lock()
	c.currentURL = safe
	c.currentTitle = pageTitle
	c.hasLoadedURL = true
	c.mu.Unlock()
	if w != nil {
		title := formatQuickBrowserTitle(pageTitle, safe)
		c.invokeUI(func() {
			w.SetTitle(title)
		})
	}
}

func (c *quickBrowserController) handleChromeAction(act quickBrowserChromeAction) {
	switch act.Action {
	case "tab-state":
		c.updateTrackedPage(act.URL, act.Title, false)
	case "navigate":
		c.handleChromeNavigate(act.URL)
	case "new-tab":
		c.handleChromeNewTab(act.URL)
	case "select-tab":
		c.handleChromeSelectTab(act.TabID)
	case "close-tab":
		c.handleChromeCloseTab(act.TabID)
	case "detach":
		c.handleChromeDetach(act.TabID, act.URL)
	case "open-external":
		c.openURLInExternalBrowser(act.URL)
	case "send-to-chat":
		c.sendPageToChat(act.URL, act.Title)
	case "close":
		c.closeOrHideWindow()
	}
}

func (c *quickBrowserController) updateTrackedPage(rawURL, rawTitle string, syncChrome bool) {
	pageURL := strings.TrimSpace(rawURL)
	pageTitle := strings.TrimSpace(rawTitle)
	if pageURL == "" {
		return
	}
	safe, err := opener.ValidateURL(pageURL)
	if err != nil {
		return
	}
	c.mu.Lock()
	c.currentURL = safe
	c.currentTitle = pageTitle
	c.hasLoadedURL = true
	w := c.win
	ch := c.chromeHost
	c.mu.Unlock()
	if syncChrome && ch != nil {
		c.syncNativeChromeFromPage()
	}
	if w != nil {
		title := formatQuickBrowserTitle(pageTitle, safe)
		c.invokeUI(func() {
			w.SetTitle(title)
		})
	}
}

func (c *quickBrowserController) handleChromeNavigate(rawURL string) {
	target, err := normalizeQuickBrowserURL(rawURL)
	if err != nil {
		return
	}
	c.mu.Lock()
	c.currentURL = target
	c.currentTitle = ""
	c.hasLoadedURL = true
	w := c.win
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		ch.NavigateActive(target)
	} else if w != nil {
		c.invokeUI(func() {
			w.SetURL(target)
		})
	}
	if w != nil {
		title := formatQuickBrowserTitle("", target)
		c.invokeUI(func() {
			w.SetTitle(title)
		})
	}
}

func (c *quickBrowserController) handleChromeNewTab(rawURL string) {
	target := ""
	if trimmed := strings.TrimSpace(rawURL); trimmed != "" {
		normalized, err := normalizeQuickBrowserURL(trimmed)
		if err != nil {
			return
		}
		target = normalized
	}
	c.mu.Lock()
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		ch.OpenTab(target, target == "")
		if target == "" {
			ch.FocusAddressBar()
		}
		c.syncNativeChromeFromPage()
	}
}

func (c *quickBrowserController) handleChromeSelectTab(tabID int) {
	c.mu.Lock()
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		ch.SelectTab(tabID)
		c.syncNativeChromeFromPage()
	}
}

func (c *quickBrowserController) handleChromeCloseTab(tabID int) {
	c.mu.Lock()
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		if remaining := ch.CloseTab(tabID); remaining > 0 {
			c.syncNativeChromeFromPage()
			return
		}
	}
	c.closeOrHideWindow()
}

func (c *quickBrowserController) handleChromeDetach(tabID int, rawURL string) {
	raw := strings.TrimSpace(rawURL)
	if raw == "" {
		c.mu.Lock()
		raw = c.currentURL
		c.mu.Unlock()
	}
	target := ""
	if raw != "" {
		if safe, err := opener.ValidateURL(raw); err == nil {
			target = safe
		}
	}
	c.spawnDetachedWindow(target)
	c.mu.Lock()
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		if remaining := ch.CloseTab(tabID); remaining > 0 {
			c.syncNativeChromeFromPage()
			return
		}
	}
	if !c.detached {
		c.Hide()
	}
}

func (c *quickBrowserController) openURLInExternalBrowser(rawURL string) {
	raw := strings.TrimSpace(rawURL)
	if raw == "" {
		c.mu.Lock()
		raw = c.currentURL
		c.mu.Unlock()
	}
	if safe, err := opener.ValidateURL(raw); err == nil && c.openExternal != nil {
		_ = c.openExternal(safe)
	}
}

func (c *quickBrowserController) sendPageToChat(rawURL, rawTitle string) {
	raw := strings.TrimSpace(rawURL)
	title := strings.TrimSpace(rawTitle)
	c.mu.Lock()
	if raw == "" {
		raw = c.currentURL
	}
	if title == "" {
		title = c.currentTitle
	}
	c.mu.Unlock()
	if safe, err := opener.ValidateURL(raw); err == nil && c.onSendToChat != nil {
		c.onSendToChat(safe, title)
		c.invokeUI(func() {
			c.focusMainWindow()
		})
	}
}

func (c *quickBrowserController) closeOrHideWindow() {
	if c.detached {
		c.Close()
		return
	}
	c.Hide()
}

func (c *quickBrowserController) focusMainWindow() {
	if c.mainWin == nil {
		return
	}
	c.mainWin.Show()
	c.mainWin.Focus()
}

func (c *quickBrowserController) openCurrentInExternalBrowser() {
	c.openURLInExternalBrowser("")
}

// HandleRawMessage processes authenticated messages posted from the preview
// window's Closed Shadow DOM control capsule, page helper, or start page.
func (c *quickBrowserController) HandleRawMessage(win application.Window, message string, origin *application.OriginInfo) bool {
	if c == nil || win == nil {
		return false
	}
	expectedName := c.windowName
	if expectedName == "" {
		expectedName = quickBrowserWindowName
	}
	if win.Name() != expectedName {
		return c.forwardRawMessageToDetached(win, message, origin)
	}
	msg, ok := c.parseAuthorizedRawMessage(message, origin)
	if !ok {
		return false
	}
	switch msg.Action {
	case "sync":
		c.updateTrackedPage(msg.URL, msg.Title, true)
		return true
	case "navigate":
		c.handleRawNavigate(msg.URL)
		return true
	case "new-tab":
		c.handleRawNewTab(msg.URL)
		return true
	case "open-external":
		c.openURLInExternalBrowser(msg.URL)
		return true
	case "send-to-chat":
		c.sendPageToChat(msg.URL, msg.Title)
		return true
	case "close":
		c.Hide()
		return true
	}
	return false
}

func (c *quickBrowserController) forwardRawMessageToDetached(win application.Window, message string, origin *application.OriginInfo) bool {
	c.mu.Lock()
	children := make([]*quickBrowserController, 0, len(c.detachedCtrls))
	for child := range c.detachedCtrls {
		children = append(children, child)
	}
	c.mu.Unlock()
	for _, child := range children {
		if child.HandleRawMessage(win, message, origin) {
			return true
		}
	}
	return false
}

func (c *quickBrowserController) parseAuthorizedRawMessage(message string, origin *application.OriginInfo) (quickBrowserRawMessage, bool) {
	if origin != nil && !origin.IsMainFrame {
		return quickBrowserRawMessage{}, false
	}
	trimmed := strings.TrimSpace(message)
	if !strings.HasPrefix(trimmed, "{") {
		return quickBrowserRawMessage{}, false
	}
	var msg quickBrowserRawMessage
	if err := json.Unmarshal([]byte(trimmed), &msg); err != nil {
		return quickBrowserRawMessage{}, false
	}
	if msg.Marker != 1 {
		return quickBrowserRawMessage{}, false
	}
	if len(msg.Token) != len(c.nonce) || subtle.ConstantTimeCompare([]byte(msg.Token), []byte(c.nonce)) != 1 {
		return quickBrowserRawMessage{}, false
	}
	return msg, true
}

func (c *quickBrowserController) handleRawNavigate(rawURL string) {
	target, err := normalizeQuickBrowserURL(rawURL)
	if err != nil {
		return
	}
	c.mu.Lock()
	c.currentURL = target
	c.currentTitle = ""
	c.hasLoadedURL = true
	w := c.win
	ch := c.chromeHost
	c.mu.Unlock()
	if ch != nil {
		ch.NavigateActive(target)
	} else if w != nil {
		title := formatQuickBrowserTitle("", target)
		c.invokeUI(func() {
			w.SetTitle(title)
			w.SetURL(target)
		})
	}
}

func (c *quickBrowserController) handleRawNewTab(rawURL string) {
	target, err := normalizeQuickBrowserURL(rawURL)
	if err != nil {
		return
	}
	c.mu.Lock()
	ch := c.chromeHost
	w := c.win
	c.mu.Unlock()
	if ch != nil {
		ch.OpenTab(target, false)
		c.syncNativeChromeFromPage()
	} else if w != nil {
		c.invokeUI(func() {
			w.SetURL(target)
		})
	}
}
