package main

import (
	"os"
	"path/filepath"
	"testing"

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
