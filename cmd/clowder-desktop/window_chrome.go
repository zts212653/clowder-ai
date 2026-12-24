package main

import (
	"fmt"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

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

func buildMainWindowOptions(windowURL string) application.WebviewWindowOptions {
	return buildMainWindowOptionsForOS(runtime.GOOS, windowURL)
}

const mainWindowMinWidth = 760

func buildMainWindowOptionsForOS(goos, windowURL string) application.WebviewWindowOptions {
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
			NonClientRegionSupport:            true,
		},
		KeyBindings: map[string]func(window application.Window){
			"CmdOrCtrl+R": func(w application.Window) {
				if embeddedBrowserHandleReload() {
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

type wailsWindowController struct {
	win      *application.WebviewWindow
	onChange func(desktopWindowState)

	focused atomic.Bool

	mu   sync.Mutex
	last desktopWindowState
}

func (c *wailsWindowController) emitIfChanged() {
	st := c.State()
	c.mu.Lock()
	changed := st != c.last
	c.last = st
	c.mu.Unlock()
	if changed && c.onChange != nil {
		c.onChange(st)
	}
}

func (c *wailsWindowController) notifyFocused(focused bool) {
	c.focused.Store(focused)
	c.emitIfChanged()
}

func newWailsWindowController(win *application.WebviewWindow, onChange func(desktopWindowState)) *wailsWindowController {
	c := &wailsWindowController{win: win, onChange: onChange}
	c.focused.Store(true)
	if win == nil {
		return c
	}

	win.OnWindowEvent(events.Common.WindowMaximise, func(_ *application.WindowEvent) {
		c.emitIfChanged()
	})
	win.OnWindowEvent(events.Common.WindowUnMaximise, func(_ *application.WindowEvent) {
		c.emitIfChanged()
	})
	win.OnWindowEvent(events.Common.WindowRestore, func(_ *application.WindowEvent) {
		c.emitIfChanged()
	})
	win.OnWindowEvent(events.Common.WindowFullscreen, func(_ *application.WindowEvent) {
		c.emitIfChanged()
	})
	win.OnWindowEvent(events.Common.WindowUnFullscreen, func(_ *application.WindowEvent) {
		c.emitIfChanged()
	})
	win.OnWindowEvent(events.Common.WindowFocus, func(_ *application.WindowEvent) {
		c.notifyFocused(true)
	})
	win.OnWindowEvent(events.Common.WindowLostFocus, func(_ *application.WindowEvent) {
		c.notifyFocused(false)
	})
	win.OnWindowEvent(events.Common.WindowHide, func(_ *application.WindowEvent) {
		c.notifyFocused(false)
	})

	c.mu.Lock()
	c.last = c.State()
	c.mu.Unlock()
	return c
}

func (c *wailsWindowController) State() desktopWindowState {
	if c.win == nil {
		return desktopWindowState{Focused: true}
	}
	return desktopWindowState{
		Maximised:  c.win.IsMaximised(),
		Fullscreen: c.win.IsFullscreen(),
		Focused:    c.focused.Load(),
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
	if strings.TrimSpace(req.BackgroundColor) == "" {
		return nil
	}
	r, g, b, err := parseHexRGB(req.BackgroundColor)
	if err != nil {
		return err
	}
	if c.win == nil {
		return nil
	}
	application.InvokeAsync(func() {
		c.win.SetBackgroundColour(application.NewRGB(r, g, b))
	})
	return nil
}
