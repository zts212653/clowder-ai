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
	var match, overlap *application.Screen
	count, best := 0, 0
	for _, s := range screens {
		if s.Name != p.Display {
			continue
		}
		if p.Area.Width > 0 && s.WorkArea.X == p.Area.X && s.WorkArea.Y == p.Area.Y {
			return s
		}
		if hit := p.Area.Intersect(s.WorkArea); hit.Width*hit.Height > best {
			overlap, best = s, hit.Width*hit.Height
		}
		match = s
		count++
	}
	if overlap != nil {
		return overlap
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
	disk  sync.Mutex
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
	// Serialize disk writes without making UI snapshots wait for I/O.
	w.disk.Lock()
	defer w.disk.Unlock()
	w.Lock()
	if w.timer == nil || w.path == "" {
		w.Unlock()
		return
	}
	w.timer.Stop()
	w.timer = nil
	p := w.last
	w.Unlock()
	b, _ := json.Marshal(p)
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
	hidden  atomic.Bool // Also read by the idle updater.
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

func (s *placementSession) screenFor(r application.Rect) *application.Screen {
	if r.Width <= 0 || r.Height <= 0 {
		return nil
	}
	screen := s.nearest(r)
	if screen == nil || screen.WorkArea.Width <= 0 || screen.WorkArea.Height <= 0 {
		return nil
	}
	return screen
}

func (s *placementSession) capture() bool {
	w := s.win
	if !s.shown || s.hidden.Load() || w.IsMinimised() || w.IsFullscreen() {
		return false
	}
	r := w.Bounds()
	screen := s.screenFor(r)
	if w.IsMaximised() {
		s.mw, s.mh = 0, 0 // Wails disables constraints while maximised.
		s.state.Maximised = true
		if screen != nil {
			s.state.Display = screen.Name
			s.state.Area = screen.WorkArea
		}
		return s.state.Normal.Width > 0 && s.state.Normal.Height > 0
	}
	if screen == nil {
		return false
	}
	s.constrain(screen.WorkArea)
	s.state = placementFor(screen, r)
	return true
}

func (s *placementSession) reveal(screens []*application.Screen, explicit bool) bool {
	if s.shown && !explicit {
		return false
	}
	w := s.win
	// Cocoa visibility also reports occlusion. Track tray hiding separately.
	s.hidden.Store(false)
	if w.IsMinimised() {
		w.UnMinimise()
	}
	placed := s.place(screens)
	maximise := !s.shown && s.state.Maximised
	if maximise {
		s.mw, s.mh = 0, 0
	}
	if maximise && runtime.GOOS != "darwin" {
		w.Maximise()
	}
	s.shown = true
	w.Show()
	if maximise && runtime.GOOS == "darwin" {
		w.Maximise()
	}
	if explicit {
		w.Focus()
	}
	return placed
}

func (s *placementSession) place(screens []*application.Screen) bool {
	w := s.win
	if w.IsMinimised() {
		return false
	}
	bounds := w.Bounds()
	if s.shown && (bounds.Width <= 0 || bounds.Height <= 0) {
		return false
	}
	current := s.nearest(bounds)
	rescue := s.shown && !w.IsMaximised() && !w.IsFullscreen() && needsRescue(bounds, screens)
	screen := current
	if !s.shown {
		screen = s.state.target(screens, current)
	}
	if screen != nil && screen.WorkArea.Width > 0 && screen.WorkArea.Height > 0 {
		area := screen.WorkArea
		if !w.IsMaximised() {
			s.constrain(area)
		}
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
			return true
		}
	}
	return false
}

func bindPlacement(app *application.App, win *application.WebviewWindow, path string, opts application.WebviewWindowOptions, startHidden bool, quitting *atomic.Bool) (reveal func(bool), hide func(), trayHidden func() bool) {
	s := placementSession{win: win, state: readPlacement(path), opts: opts, nearest: app.Screen.ScreenNearestDipRect}
	s.hidden.Store(startHidden)
	trayHidden = s.hidden.Load
	writer := &placementWriter{path: path}
	var stopped atomic.Bool
	done := func() bool { return stopped.Load() || quitting.Load() }
	persist := func() {
		if s.capture() {
			writer.save(s.state)
		}
	}
	dispatch := func(fn func()) {
		if !done() {
			application.InvokeAsync(func() {
				if !done() {
					fn()
				}
			})
		}
	}
	app.OnShutdown(func() { stopped.Store(true); writer.flush() })
	capture := func(*application.WindowEvent) { dispatch(persist) }
	for _, ev := range []events.WindowEventType{events.Common.WindowDidMove, events.Common.WindowDidResize, events.Common.WindowMaximise, events.Common.WindowUnMaximise, events.Common.WindowDPIChanged} {
		win.OnWindowEvent(ev, capture)
	}
	if runtime.GOOS == "darwin" {
		win.OnWindowEvent(events.Mac.WindowDidChangeScreen, capture)
	}
	// WindowRestore also fires on ordinary Windows drag-resizes.
	win.OnWindowEvent(events.Common.WindowUnMinimise, func(*application.WindowEvent) {
		dispatch(func() {
			if s.shown && !s.hidden.Load() {
				if s.place(app.Screen.GetAll()) {
					writer.save(s.state)
				} else {
					persist()
				}
			}
		})
	})
	reveal = func(explicit bool) {
		if startHidden && !explicit {
			return
		}
		dispatch(func() {
			if s.shown && !explicit {
				return
			}
			// A tray click can precede native creation. Keep the request alive
			// without marking the hidden window as shown.
			if win.NativeWindow() == nil {
				time.AfterFunc(100*time.Millisecond, func() { reveal(explicit) })
				return
			}
			// GTK maximisation and Cocoa frame animations settle asynchronously.
			// Persist the requested placement, not an intermediate native frame.
			if s.reveal(app.Screen.GetAll(), explicit) {
				writer.save(s.state)
			}
		})
	}
	hide = func() { dispatch(func() { persist(); s.hidden.Store(true); win.Hide() }) }
	return
}
