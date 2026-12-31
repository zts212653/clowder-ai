package main

import (
	"fmt"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// desktopWindowState reports native window geometry & focus states mirrored to
// the frontend custom titlebar (Windows restore/maximise glyph, macOS
// fullscreen traffic-light inset collapse, inactive window dimming).
type desktopWindowState struct {
	Maximised  bool `json:"maximised"`
	Fullscreen bool `json:"fullscreen"`
	Focused    bool `json:"focused"`
}

// desktopWindowAppearance synchronises the native window backing colour with
// the active frontend shell surface so resize gutters never flash white/black.
type desktopWindowAppearance struct {
	Dark            bool   `json:"dark"`
	BackgroundColor string `json:"backgroundColor"`
}

type desktopWindowController interface {
	State() desktopWindowState
	Minimise()
	ToggleMaximise()
	Close()
	SetAppearance(req desktopWindowAppearance) error
}

// supportsCustomTitlebar reports whether the current OS uses the unified 36px
// frameless/transparent titlebar chrome. Linux keeps OS window decorations due
// to inconsistent Wayland/X11 CSD behaviour across desktop environments.
func supportsCustomTitlebarForOS(goos string) bool {
	return goos == "darwin" || goos == "windows"
}

func supportsCustomTitlebar() bool {
	return supportsCustomTitlebarForOS(runtime.GOOS)
}

func buildMainWindowOptions(windowURL string, onReload ...func()) application.WebviewWindowOptions {
	return buildMainWindowOptionsForOS(runtime.GOOS, windowURL, onReload...)
}

const mainWindowMinWidth = 760

func buildMainWindowOptionsForOS(goos, windowURL string, onReload ...func()) application.WebviewWindowOptions {
	var reloadFn func()
	if len(onReload) > 0 {
		reloadFn = onReload[0]
	}
	var perms map[application.PermissionType]application.Permission
	if goos == "windows" {
		// On Windows WebView2, setting any entry makes Wails skip SetGlobalPermission(Allow),
		// so explicitly keep clipboard reads allowed for context-menu paste.
		perms = map[application.PermissionType]application.Permission{
			application.PermissionMicrophone:    application.PermissionDefault,
			application.PermissionClipboardRead: application.PermissionAllow,
		}
	}
	return application.WebviewWindowOptions{
		Name:             "main",
		Title:            "Clowder AI",
		URL:              windowURL,
		Width:            1360,
		Height:           860,
		MinWidth:         mainWindowMinWidth,
		MinHeight:        620,
		Frameless:        goos == "windows",
		EnableFileDrop:   true,
		Permissions:      perms,
		BackgroundColour: application.NewRGB(245, 241, 234),
		Mac: application.MacWindow{
			TitleBar: application.MacTitleBar{
				AppearsTransparent:   true,
				Hide:                 false,
				HideTitle:            true,
				FullSizeContent:      true,
				UseToolbar:           true,
				HideToolbarSeparator: true,
				ToolbarStyle:         application.MacToolbarStyleUnifiedCompact,
			},
		},
		Windows: application.WindowsWindow{
			Theme:                             application.SystemDefault,
			DisableFramelessWindowDecorations: false,
			// Keep HWND-hosted WebView2 (WebView2CompositionHosting=false): visual
			// hosting renders a topmost DComp target that occludes the embedded
			// browser child HWND, drops OLE EnableFileDrop, and still lacks
			// NonClientRegion support on WebView2 < 131. Drag and 8-edge resize
			// instead use Wails's native wails:drag / wails:resize:* bridge.
			NonClientRegionSupport: false,
		},
		KeyBindings: map[string]func(window application.Window){
			"CmdOrCtrl+R": func(w application.Window) {
				if embeddedBrowserHandleReload() {
					return
				}
				if reloadFn != nil {
					reloadFn()
					return
				}
				if ww, ok := w.(*application.WebviewWindow); ok {
					ww.Reload()
				}
			},
		},
	}
}

func parseHexRGB(raw string) (uint8, uint8, uint8, error) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "#")
	if len(s) != 6 {
		return 0, 0, 0, fmt.Errorf("invalid hex color %q", raw)
	}
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return 0, 0, 0, fmt.Errorf("invalid hex color %q", raw)
	}
	return uint8((v >> 16) & 0xff), uint8((v >> 8) & 0xff), uint8(v & 0xff), nil
}

func appIconForTheme(dark bool) []byte {
	if dark && len(appIconDark) > 0 {
		return appIconDark
	}
	return appIcon
}

func dockIconForTheme(dark bool) []byte {
	if dark && len(dockDarkIcon) > 0 {
		return dockDarkIcon
	}
	if len(dockLightIcon) > 0 {
		return dockLightIcon
	}
	return appIconForTheme(dark)
}

func trayIconForTheme(dark bool) []byte {
	if dark && len(trayIconDark) > 0 {
		return trayIconDark
	}
	return trayIcon
}

type wailsWindowController struct {
	win           *application.WebviewWindow
	readState     func() desktopWindowState
	onChange      func(desktopWindowState)
	onThemeChange func(dark bool)

	mu       sync.Mutex
	last     desktopWindowState
	hasTheme bool
	lastDark bool
}

func (c *wailsWindowController) emitIfChanged() {
	c.mu.Lock()
	st := c.State()
	changed := st != c.last
	c.last = st
	if changed && c.onChange != nil {
		c.onChange(st)
	}
	c.mu.Unlock()
}

func newWailsWindowController(win *application.WebviewWindow, onChange func(desktopWindowState)) *wailsWindowController {
	c := &wailsWindowController{win: win, onChange: onChange}
	if win == nil {
		c.last = c.State()
		return c
	}

	for _, ev := range []events.WindowEventType{
		events.Common.WindowMaximise,
		events.Common.WindowUnMaximise,
		events.Common.WindowRestore,
		events.Common.WindowFullscreen,
		events.Common.WindowUnFullscreen,
		events.Common.WindowMinimise,
		events.Common.WindowUnMinimise,
		events.Common.WindowFocus,
		events.Common.WindowLostFocus,
		events.Common.WindowShow,
		events.Common.WindowHide,
	} {
		win.OnWindowEvent(ev, func(_ *application.WindowEvent) {
			c.emitIfChanged()
		})
	}

	c.mu.Lock()
	c.last = c.State()
	c.mu.Unlock()
	return c
}

func (c *wailsWindowController) State() desktopWindowState {
	if c.readState != nil {
		return c.readState()
	}
	if c.win == nil {
		return desktopWindowState{Focused: true}
	}
	return desktopWindowState{
		Maximised:  c.win.IsMaximised(),
		Fullscreen: c.win.IsFullscreen(),
		Focused:    c.win.IsFocused(),
	}
}

func (c *wailsWindowController) Minimise() {
	if c.win == nil {
		return
	}
	application.InvokeAsync(func() {
		c.win.Minimise()
	})
}

func (c *wailsWindowController) ToggleMaximise() {
	if c.win == nil {
		return
	}
	application.InvokeAsync(func() {
		c.win.ToggleMaximise()
	})
}

func (c *wailsWindowController) Close() {
	if c.win == nil {
		return
	}
	application.InvokeAsync(func() {
		c.win.Close()
	})
}

func (c *wailsWindowController) SetAppearance(req desktopWindowAppearance) error {
	var r, g, b uint8
	hasBG := strings.TrimSpace(req.BackgroundColor) != ""
	if hasBG {
		var err error
		r, g, b, err = parseHexRGB(req.BackgroundColor)
		if err != nil {
			return err
		}
	}

	c.mu.Lock()
	themeChanged := !c.hasTheme || c.lastDark != req.Dark
	c.hasTheme = true
	c.lastDark = req.Dark
	onThemeChange := c.onThemeChange
	c.mu.Unlock()

	if themeChanged && onThemeChange != nil {
		onThemeChange(req.Dark)
	}
	if !hasBG || c.win == nil {
		return nil
	}
	application.InvokeAsync(func() {
		c.win.SetBackgroundColour(application.NewRGB(r, g, b))
	})
	return nil
}
