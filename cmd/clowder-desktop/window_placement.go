package main

import (
	"encoding/json"
	"log"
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
	Area      application.Rect
	Normal    application.Rect
	Maximised bool
}

func placementFor(screen *application.Screen, r application.Rect) windowPlacement {
	r.X -= screen.WorkArea.X
	r.Y -= screen.WorkArea.Y
	return windowPlacement{Area: screen.WorkArea, Display: screen.Name, Normal: r}
}

func (p windowPlacement) target(screens []*application.Screen, current *application.Screen) *application.Screen {
	var match *application.Screen
	count := 0
	for _, s := range screens {
		if s.Name != p.Display {
			continue
		}
		if p.Area.Width > 0 && s.WorkArea.X == p.Area.X && s.WorkArea.Y == p.Area.Y {
			return s
		}
		match = s
		count++
	}
	if count == 1 && p.Display != "" {
		return match
	}
	return current
}

func placementAxis(origin, span, limit, floor, offset, size int, restore bool) (int, int, int) {
	ideal := max(1, span*88/100)
	minimum := min(floor, max(1, span*80/100))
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
	if err := procutil.WriteFileAtomic(w.path, b, 0600); err != nil {
		log.Printf("warn: save window placement: %v", err)
	}
}

// A hidden window can lose its monitor. Preserve deliberate placements
// spanning displays while any part of the title bar is still reachable.
func needsRescue(r application.Rect, screens []*application.Screen) bool {
	r.Height = min(r.Height, 36)
	for _, screen := range screens {
		overlap := r.Intersect(screen.WorkArea)
		if overlap.Width >= 36 && overlap.Height >= 12 {
			return false
		}
	}
	return len(screens) > 0
}

// Accessed only on the native UI thread.
type placementSession struct {
	win     application.Window
	opts    application.WebviewWindowOptions
	state   windowPlacement
	shown   bool
	mw, mh  int
	nearest func(application.Rect) *application.Screen
}

func (s *placementSession) constrain(area application.Rect) {
	_, mw, mh := s.state.fit(area, s.opts)
	if mw != s.mw || mh != s.mh {
		s.mw, s.mh = mw, mh
		s.win.SetMinSize(mw, mh)
	}
}

func (s *placementSession) capture() bool {
	w := s.win
	if !s.shown || !w.IsVisible() || w.IsMinimised() || w.IsFullscreen() {
		return false
	}
	if w.IsMaximised() {
		s.state.Maximised = true
		return s.state.Normal.Width > 0
	}
	r := w.Bounds()
	screen := s.nearest(r)
	if screen == nil || screen.WorkArea.Width <= 0 || screen.WorkArea.Height <= 0 || r.Width <= 0 || r.Height <= 0 {
		return false
	}
	s.constrain(screen.WorkArea)
	s.state = placementFor(screen, r)
	return true
}

func (s *placementSession) reveal(screens []*application.Screen, explicit bool) {
	if s.shown && !explicit {
		return
	}
	w := s.win
	// SW_RESTORE makes even a hidden window visible.
	hidden := !w.IsVisible()
	if w.IsMinimised() {
		w.UnMinimise()
	}
	bounds := w.Bounds()
	current := s.nearest(bounds)
	rescue := s.shown && hidden && !w.IsMaximised() && !w.IsFullscreen() && needsRescue(bounds, screens)
	screen := current
	if !s.shown {
		screen = s.state.target(screens, current)
	}
	if screen != nil && screen.WorkArea.Width > 0 && screen.WorkArea.Height > 0 {
		area := screen.WorkArea
		s.constrain(area)
		if !s.shown || rescue {
			if rescue {
				s.state = windowPlacement{Normal: application.Rect{Width: bounds.Width, Height: bounds.Height}}
			}
			r, _, _ := s.state.fit(area, s.opts)
			if rescue {
				r.X = area.X + (area.Width-r.Width)/2
				r.Y = area.Y + (area.Height-r.Height)/2
			}
			w.SetBounds(r)
			// Cocoa changes the top edge when resizing from the bottom left.
			if runtime.GOOS == "darwin" {
				w.SetPosition(r.X, r.Y)
			}
			maximised := s.state.Maximised
			s.state = placementFor(screen, r)
			s.state.Maximised = maximised
		}
	}
	if !s.shown && s.state.Maximised {
		w.Maximise()
	}
	s.shown = true
	w.Show()
	if explicit {
		w.Focus()
	}
}

func bindPlacement(app *application.App, win *application.WebviewWindow, path string, opts application.WebviewWindowOptions, startHidden bool, quitting *atomic.Bool) func(bool) {
	s := placementSession{win: win, state: readPlacement(path), opts: opts, nearest: app.Screen.ScreenNearestDipRect}
	writer := &placementWriter{path: path}
	app.OnShutdown(writer.flush)
	capture := func(*application.WindowEvent) {
		if quitting.Load() {
			return
		}
		application.InvokeSync(func() {
			if !quitting.Load() && s.capture() {
				writer.save(s.state)
			}
		})
	}
	for _, ev := range []events.WindowEventType{events.Common.WindowDidMove, events.Common.WindowDidResize, events.Common.WindowMaximise, events.Common.WindowUnMaximise, events.Common.WindowDPIChanged} {
		win.OnWindowEvent(ev, capture)
	}
	return func(explicit bool) {
		if quitting.Load() || startHidden && !explicit {
			return
		}
		application.InvokeSync(func() {
			if !quitting.Load() {
				s.reveal(app.Screen.GetAll(), explicit)
			}
		})
	}
}
