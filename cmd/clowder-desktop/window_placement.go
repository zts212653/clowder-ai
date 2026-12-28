package main

import (
	"encoding/json"
	"os"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

// Normal is in logical units relative to the work area. Native monitor
// handles (including Windows HMONITOR) are not stable across sessions.
type windowPlacement struct {
	Display   string
	Normal    application.Rect
	Maximised bool
}

func placementFor(screen *application.Screen, r application.Rect) windowPlacement {
	r.X -= screen.WorkArea.X
	r.Y -= screen.WorkArea.Y
	return windowPlacement{Display: screen.Name, Normal: r}
}

func (p windowPlacement) target(screens []*application.Screen, current *application.Screen) *application.Screen {
	for _, s := range screens {
		if p.Display != "" && s.Name == p.Display {
			return s
		}
	}
	return current
}

func placementAxis(origin, span, limit, floor, offset, size int, restore bool) (int, int, int) {
	ideal := max(1, span*88/100)
	minimum := min(floor, ideal)
	if !restore {
		size = min(limit, ideal)
		offset = (span - size) / 2
	}
	size = max(minimum, min(span, size))
	return origin + max(0, min(span-size, offset)), size, minimum
}

func (p windowPlacement) fit(area application.Rect, opts application.WebviewWindowOptions) (application.Rect, int, int) {
	r := p.Normal
	restore := r.Width > 0 && r.Height > 0
	var mw, mh int
	r.X, r.Width, mw = placementAxis(area.X, area.Width, opts.Width, opts.MinWidth, r.X, r.Width, restore)
	r.Y, r.Height, mh = placementAxis(area.Y, area.Height, opts.Height, opts.MinHeight, r.Y, r.Height, restore)
	return r, mw, mh
}

func readPlacement(path string) windowPlacement {
	var p windowPlacement
	b, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(b, &p) != nil || p.Normal.Width <= 0 || p.Normal.Height <= 0 {
		return windowPlacement{}
	}
	return p
}

// Coalesce drag events. Shutdown flushes the last snapshot without calling
// native window methods after the event loop has stopped.
type placementWriter struct {
	sync.Mutex
	path  string
	last  windowPlacement
	timer *time.Timer
}

func (w *placementWriter) save(p windowPlacement) {
	w.Lock()
	defer w.Unlock()
	if w.last == p {
		return
	}
	w.last = p
	if w.timer != nil {
		w.timer.Stop()
	}
	w.timer = time.AfterFunc(200*time.Millisecond, w.flush)
}
func (w *placementWriter) flush() {
	w.Lock()
	defer w.Unlock()
	if w.timer == nil {
		return
	}
	w.timer.Stop()
	w.timer = nil
	b, _ := json.Marshal(w.last)
	_ = procutil.WriteFileAtomic(w.path, b, 0600)
}

func bindPlacement(app *application.App, win *application.WebviewWindow, path string, opts application.WebviewWindowOptions, quitting *atomic.Bool) func(bool) {
	state := readPlacement(path)
	writer := &placementWriter{path: path}
	app.OnShutdown(writer.flush)
	// All native reads and state transitions run together on the UI thread.
	shown := false
	capture := func(*application.WindowEvent) {
		if quitting.Load() {
			return
		}
		application.InvokeSync(func() {
			if !shown || !win.IsVisible() || win.IsMinimised() || win.IsFullscreen() {
				return
			}
			if win.IsMaximised() {
				state.Maximised = true
			} else {
				r := win.Bounds()
				screen := app.Screen.ScreenNearestDipRect(r)
				if screen == nil || r.Width <= 0 || r.Height <= 0 {
					return
				}
				state = placementFor(screen, r)
			}
			if state.Normal.Width > 0 {
				writer.save(state)
			}
		})
	}
	for _, ev := range []events.WindowEventType{events.Common.WindowDidMove, events.Common.WindowDidResize, events.Common.WindowMaximise, events.Common.WindowUnMaximise, events.Common.WindowRestore} {
		win.OnWindowEvent(ev, capture)
	}
	return func(explicit bool) {
		if quitting.Load() {
			return
		}
		application.InvokeSync(func() {
			if quitting.Load() || shown && !explicit {
				return
			}
			if !shown {
				screen := state.target(app.Screen.GetAll(), app.Screen.ScreenNearestDipRect(win.Bounds()))
				if screen != nil && screen.WorkArea.Width > 0 && screen.WorkArea.Height > 0 {
					r, mw, mh := state.fit(screen.WorkArea, opts)
					win.SetMinSize(mw, mh)
					win.SetBounds(r)
					// Cocoa changes the top edge when resizing from the bottom left.
					if runtime.GOOS == "darwin" {
						win.SetPosition(r.X, r.Y)
					}
					maximised := state.Maximised
					state = placementFor(screen, r)
					state.Maximised = maximised
				}
				shown = true
				if state.Maximised {
					win.Maximise()
				}
			}
			if win.IsMinimised() {
				win.UnMinimise()
			}
			win.Show()
			if explicit {
				win.Focus()
			}
		})
	}
}
