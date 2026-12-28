package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/meow-club/clowder-ai-air/internal/updater"
	"github.com/wailsapp/wails/v3/pkg/application"
)

func TestDesktopPlacement(t *testing.T) {
	t.Parallel()
	opts := buildMainWindowOptions("")
	for _, tc := range []struct {
		area, normal, want application.Rect
	}{
		{application.Rect{X: 0, Y: 0, Width: 1920, Height: 1040}, application.Rect{}, application.Rect{X: 280, Y: 90, Width: 1360, Height: 860}},
		{application.Rect{Width: 1280, Height: 672}, application.Rect{}, application.Rect{X: 77, Y: 40, Width: 1126, Height: 591}},
		{application.Rect{X: -1097, Y: 20, Width: 1097, Height: 569}, application.Rect{}, application.Rect{X: -1031, Y: 54, Width: 965, Height: 500}},
		{application.Rect{Width: 960, Height: 492}, application.Rect{}, application.Rect{X: 58, Y: 30, Width: 844, Height: 432}},
		{application.Rect{X: -1600, Y: 40, Width: 1600, Height: 900}, application.Rect{X: 1800, Y: -200, Width: 800, Height: 650}, application.Rect{X: -800, Y: 40, Width: 800, Height: 650}},
		{application.Rect{X: 30, Y: -600, Width: 720, Height: 600}, application.Rect{Width: 1360, Height: 860}, application.Rect{X: 30, Y: -600, Width: 720, Height: 600}},
	} {
		got, mw, mh := (windowPlacement{Normal: tc.normal}).fit(tc.area, opts)
		if got != tc.want || mw > got.Width || mh > got.Height {
			t.Errorf("area=%+v got %+v min %d x %d want %+v", tc.area, got, mw, mh, tc.want)
		}
	}
}

func TestPlacementAcrossDisplays(t *testing.T) {
	t.Parallel()
	a := &application.Screen{Name: "A", WorkArea: application.Rect{Width: 1920, Height: 1000}}
	b := &application.Screen{Name: "B", WorkArea: application.Rect{X: -1400, Y: 40, Width: 1400, Height: 900}, ScaleFactor: 1.75}
	r := application.Rect{X: -1300, Y: 90, Width: 910, Height: 650}
	p := placementFor(b, r)
	if p.target([]*application.Screen{a, b}, a) != b || p.target([]*application.Screen{a}, a) != a {
		t.Fatal("display selection after unplug")
	}
	opts := buildMainWindowOptions("")
	if got, _, _ := p.fit(b.WorkArea, opts); got != r {
		t.Fatal(got)
	}
	b.ScaleFactor = 2
	b.WorkArea = application.Rect{X: 1920, Width: 960, Height: 492}
	if got, _, _ := p.fit(b.WorkArea, opts); got != (application.Rect{X: 1970, Width: 910, Height: 492}) {
		t.Fatal(got)
	}
}

func TestPlacementShutdownFlush(t *testing.T) {
	t.Parallel()
	path := filepath.Join(t.TempDir(), "window.json")
	if err := os.WriteFile(path, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if readPlacement(path) != (windowPlacement{}) {
		t.Fatal("corrupt state")
	}
	writer := placementWriter{path: path}
	p := windowPlacement{Display: "B", Normal: application.Rect{X: 42, Y: 10, Width: 920, Height: 700}}
	writer.save(p)
	p.Maximised = true
	writer.save(p)
	writer.flush()
	if got := readPlacement(path); got != p {
		t.Fatal(got)
	}
}

func TestTrayRescuePreservesReachableWindow(t *testing.T) {
	t.Parallel()
	screens := []*application.Screen{{WorkArea: application.Rect{Width: 1280, Height: 672}}}
	r := application.Rect{X: -1200, Y: 40, Width: 900, Height: 630}
	if !needsRescue(r, screens) {
		t.Fatal("missing monitor")
	}
	r.X = -100
	if needsRescue(r, screens) {
		t.Fatal("manual placement must survive")
	}
	r.Y = -200
	if !needsRescue(r, screens) {
		t.Fatal("unreachable titlebar")
	}
}

type placementStub struct {
	application.Window
	r, restored               application.Rect
	visible, mini, maxi, full bool
	sets, shows, mw, mh       int
}

func (w *placementStub) IsVisible() bool                        { return w.visible }
func (w *placementStub) IsMinimised() bool                      { return w.mini }
func (w *placementStub) IsMaximised() bool                      { return w.maxi }
func (w *placementStub) IsFullscreen() bool                     { return w.full }
func (w *placementStub) Bounds() application.Rect               { return w.r }
func (w *placementStub) SetBounds(r application.Rect)           { w.r = r; w.sets++ }
func (w *placementStub) SetPosition(x, y int)                   { w.r.X = x; w.r.Y = y }
func (w *placementStub) SetMinSize(x, y int) application.Window { w.mw, w.mh = x, y; return w }
func (w *placementStub) Show() application.Window               { w.visible = true; w.shows++; return w }
func (w *placementStub) Focus()                                 {}
func (w *placementStub) UnMinimise() {
	w.mini = false
	w.visible = true
	if w.restored.Width > 0 {
		w.r = w.restored
	}
}
func (w *placementStub) Maximise() application.Window { w.maxi = true; return w }

func nearestFor(screens *[]*application.Screen, fallback *application.Screen) func(application.Rect) *application.Screen {
	return func(r application.Rect) *application.Screen {
		best, bestArea := fallback, 0
		for _, s := range *screens {
			if hit := r.Intersect(s.WorkArea); hit.Width*hit.Height > bestArea {
				best, bestArea = s, hit.Width*hit.Height
			}
		}
		return best
	}
}

func TestPlacementSession(t *testing.T) {
	t.Parallel()
	a := &application.Screen{Name: "same", WorkArea: application.Rect{Width: 1920, Height: 1040}}
	b := &application.Screen{Name: "same", WorkArea: application.Rect{X: -960, Width: 960, Height: 492}}
	screens := []*application.Screen{a, b}
	w := &placementStub{}
	p := windowPlacement{Display: b.Name, Area: b.WorkArea, Normal: application.Rect{Width: 820, Height: 420}, Maximised: true}
	s := placementSession{win: w, opts: buildMainWindowOptions(""), state: p, nearest: nearestFor(&screens, a)}
	if s.capture() {
		t.Fatal("pre-show capture")
	}
	s.reveal(screens, false)
	if !w.maxi || w.r.X != -960 || w.mh != 393 || w.mw != 760 {
		t.Fatal(w)
	}
	w.r = b.WorkArea
	if !s.capture() || s.state != p {
		t.Fatal("lost normal bounds")
	}
	writer := placementWriter{path: filepath.Join(t.TempDir(), "restart.window.json")}
	writer.save(s.state)
	writer.flush()
	restarted := &placementStub{}
	next := placementSession{win: restarted, opts: s.opts, state: readPlacement(writer.path), nearest: s.nearest}
	next.reveal(screens, false)
	if !restarted.maxi || restarted.r != (application.Rect{X: -960, Width: 820, Height: 420}) {
		t.Fatal(restarted)
	}
	w.maxi = false
	w.r = application.Rect{X: 50, Y: 60, Width: 1600, Height: 950}
	if !s.capture() || s.state.Maximised || w.mh != 620 {
		t.Fatal(s.state)
	}
	if got, _, _ := s.state.fit(a.WorkArea, s.opts); got != w.r {
		t.Fatal(got)
	}
	w.visible = false
	s.hidden.Store(true)
	s.reveal(screens, false)
	if w.visible || s.capture() {
		t.Fatal("late automatic show")
	}
	s.reveal(screens, true)
	if w.sets != 1 || w.shows != 2 {
		t.Fatal("manual placement overwritten")
	}
	w.full = true
	if s.capture() {
		t.Fatal("fullscreen capture")
	}
	w.full = false
	w.mini = true
	if s.capture() {
		t.Fatal("minimised capture")
	}
	w.visible = true
	w.r = application.Rect{X: -32000, Y: -32000, Width: 160, Height: 28}
	w.restored = application.Rect{X: -910, Y: 40, Width: 820, Height: 430}
	screens = screens[:1]
	s.reveal(screens, true)
	if w.sets != 2 || w.r.X != 550 || w.r.Y != 210 || !w.visible {
		t.Fatal(w)
	}
	p.Display = ""
	a.Name, b.Name = "", ""
	if p.target([]*application.Screen{a, b}, a) != b {
		t.Fatal("unnamed display")
	}
}

func TestFirstShowFallback(t *testing.T) {
	t.Parallel()
	ctx, stop := context.WithCancel(context.Background())
	stop()
	calls := 0
	show := func() { calls++ }
	waitForFirstShow(ctx, time.Hour, show)
	waitForFirstShow(context.Background(), 0, show)
	if calls != 1 || firstShowTimeout != 3*time.Second || defaultStartupUIReadyTimeout != 15*time.Second {
		t.Fatal(calls)
	}
	u := desktopUpdater{revealWindow: show}
	u.showWindow()
	if calls != 2 {
		t.Fatal("updater missed reveal")
	}
}

func TestTaskbarRestorePlacement(t *testing.T) {
	t.Parallel()
	a := &application.Screen{WorkArea: application.Rect{Width: 1280, Height: 720}}
	screens := []*application.Screen{a}
	w := &placementStub{mini: true, r: application.Rect{X: -32000, Y: -32000, Width: 160, Height: 28}}
	s := placementSession{shown: true, win: w, opts: buildMainWindowOptions(""), nearest: func(application.Rect) *application.Screen { return a }}
	s.place(screens)
	if w.sets != 0 || s.capture() {
		t.Fatal("captured parked bounds")
	}
	// Native restore has finished. An occluded window can still report invisible.
	w.mini = false
	w.r = application.Rect{X: -1400, Y: 100, Width: 900, Height: 640}
	s.place(screens)
	if !s.capture() || w.shows != 0 || w.r != (application.Rect{X: 190, Y: 40, Width: 900, Height: 640}) {
		t.Fatal(w)
	}
	writer := placementWriter{path: filepath.Join(t.TempDir(), "custom.db.window.json")}
	writer.save(s.state)
	writer.flush()
	if readPlacement(writer.path) != placementFor(a, w.r) {
		t.Fatal("restored bounds not persisted")
	}
}

func TestQuietRestartUsesTrayIntent(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	w := &placementStub{}
	s := placementSession{shown: true, win: w, nearest: func(application.Rect) *application.Screen { return nil }}
	u := desktopUpdater{dataPath: filepath.Join(dir, "custom.db"), trayHidden: s.hidden.Load}
	check := func(want bool) {
		t.Helper()
		u.markQuietRestartForIdle()
		if quiet, hidden := updater.TakeQuietRestart(dir); !quiet || hidden != want {
			t.Fatalf("quiet=%v hidden=%v want=%v", quiet, hidden, want)
		}
	}
	check(false)
	s.hidden.Store(true)
	check(true)
	s.reveal(nil, true)
	w.visible = false
	check(false)
}

type delayedZoomWindow struct{ placementStub }

func (w *delayedZoomWindow) Maximise() application.Window { w.mw, w.mh = 0, 0; return w }

func TestPlacementDelayedMaximise(t *testing.T) {
	t.Parallel()
	screen := &application.Screen{Name: "display", WorkArea: application.Rect{Width: 1920, Height: 1040}}
	screens := []*application.Screen{screen}
	w := &delayedZoomWindow{}
	s := placementSession{win: w, opts: buildMainWindowOptions(""), nearest: func(application.Rect) *application.Screen { return screen }, state: windowPlacement{Maximised: true}}
	if !s.reveal(screens, false) || !s.state.Maximised || w.maxi || s.state.Normal != w.r {
		t.Fatal("initial snapshot must precede native zoom acknowledgement")
	}
	w.maxi = true
	if !s.capture() {
		t.Fatal("missing maximised snapshot")
	}
	w.maxi = false
	if !s.capture() || s.state.Maximised || w.mh != 620 || w.mw != 760 {
		t.Fatal("restore must reapply size constraints on the same display")
	}
	if s.reveal(screens, true) {
		t.Fatal("ordinary re-show should not write a new placement")
	}
}

func TestPlacementMaximisedCrossDisplay(t *testing.T) {
	t.Parallel()
	opts := buildMainWindowOptions("")
	areaA := application.Rect{Width: 1920, Height: 1040}
	for _, tc := range []struct {
		name               string
		nameA, nameB       string
		areaB, restartArea application.Rect // zero restartArea simulates unplugging B
		normalA, want      application.Rect
		wantMinH           int
	}{
		{"mixed DPI smaller B clamps restore", `\\.\DISPLAY1`, `\\.\DISPLAY2`,
			application.Rect{X: 1920, Width: 1280, Height: 672}, application.Rect{X: 1920, Width: 1280, Height: 672},
			application.Rect{X: 100, Y: 80, Width: 1200, Height: 760}, application.Rect{X: 2000, Y: 0, Width: 1200, Height: 672}, 537},
		{"larger B preserves size and offset", `\\.\DISPLAY1`, `\\.\DISPLAY2`,
			application.Rect{X: 1920, Y: 40, Width: 2560, Height: 1400}, application.Rect{X: 1920, Y: 40, Width: 2560, Height: 1400},
			application.Rect{X: 100, Y: 80, Width: 1000, Height: 650}, application.Rect{X: 2020, Y: 120, Width: 1000, Height: 650}, 620},
		{"duplicate names survive work-area shift", "DELL", "DELL",
			application.Rect{X: 1920, Width: 1920, Height: 1040}, application.Rect{X: 1920, Y: 40, Width: 1920, Height: 1000},
			application.Rect{X: 120, Y: 60, Width: 1100, Height: 700}, application.Rect{X: 2040, Y: 100, Width: 1100, Height: 700}, 620},
		{"unplugged B falls back to A", `\\.\DISPLAY1`, `\\.\DISPLAY2`,
			application.Rect{X: 1920, Width: 1280, Height: 720}, application.Rect{},
			application.Rect{X: 100, Y: 80, Width: 1000, Height: 650}, application.Rect{X: 100, Y: 80, Width: 1000, Height: 650}, 620},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			a := &application.Screen{Name: tc.nameA, WorkArea: areaA}
			b := &application.Screen{Name: tc.nameB, WorkArea: tc.areaB}
			screens := []*application.Screen{a, b}
			w := &placementStub{}
			s := placementSession{win: w, opts: opts, nearest: nearestFor(&screens, a)}
			s.reveal(screens, false)

			// Move normal window on A, maximise on A, then move maximised to B without normal sampling.
			w.r = tc.normalA
			if !s.capture() {
				t.Fatal("normal capture on A")
			}
			w.maxi, w.r = true, a.WorkArea
			if !s.capture() || s.state.Display != a.Name {
				t.Fatalf("maximise on A: %+v", s.state)
			}
			w.r = b.WorkArea
			if !s.capture() || !s.state.Maximised || s.state.Display != b.Name || s.state.Area != b.WorkArea || s.state.Normal != placementFor(a, tc.normalA).Normal {
				t.Fatalf("cross-screen maximised capture: %+v", s.state)
			}
			// Transient empty bounds keep the target display; place() while maximised skips SetMinSize.
			w.r = application.Rect{}
			if !s.capture() || s.state.Display != b.Name || s.state.Area != b.WorkArea {
				t.Fatalf("transient empty bounds clobbered state: %+v", s.state)
			}
			w.r, w.mw, w.mh = b.WorkArea, 0, 0
			s.place(screens)
			if w.mw != 0 || w.mh != 0 {
				t.Fatalf("place while maximised applied min size %dx%d", w.mw, w.mh)
			}

			writer := placementWriter{path: filepath.Join(t.TempDir(), "cross.window.json")}
			writer.save(s.state)
			writer.flush()

			restartScreens := []*application.Screen{a}
			wantArea := areaA
			if tc.restartArea.Width > 0 {
				wantArea = tc.restartArea
				restartScreens = append(restartScreens, &application.Screen{Name: tc.nameB, WorkArea: tc.restartArea})
			}
			restarted := &placementStub{}
			next := placementSession{win: restarted, opts: opts, state: readPlacement(writer.path), nearest: nearestFor(&restartScreens, a)}
			next.reveal(restartScreens, false)
			if !restarted.maxi || restarted.r != tc.want || restarted.r.Intersect(wantArea) != restarted.r || restarted.mw != 760 || restarted.mh != tc.wantMinH {
				t.Fatalf("restart got maxi=%v r=%+v min=%dx%d want r=%+v min=760x%d",
					restarted.maxi, restarted.r, restarted.mw, restarted.mh, tc.want, tc.wantMinH)
			}
		})
	}
}
