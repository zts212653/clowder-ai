package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"math"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
)

type fakePlatformDockBadge struct {
	mu     sync.Mutex
	labels []string
	closed bool
	err    error
}

func (f *fakePlatformDockBadge) SetLabel(label string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.labels = append(f.labels, label)
	return f.err
}

func (f *fakePlatformDockBadge) Close() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
}

type fakeTrayBadgeTarget struct {
	mu       sync.Mutex
	labels   []string
	tooltips []string
}

func (f *fakeTrayBadgeTarget) SetLabel(label string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.labels = append(f.labels, label)
}

func (f *fakeTrayBadgeTarget) SetTooltip(tooltip string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tooltips = append(f.tooltips, tooltip)
}

type fakeBadgeController struct {
	mu     sync.Mutex
	counts []int
}

func (f *fakeBadgeController) SetCount(count int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.counts = append(f.counts, count)
	return nil
}

func TestFormatBadgeLabelAndTooltip(t *testing.T) {
	t.Parallel()
	cases := []struct {
		count   int
		label   string
		tooltip string
	}{
		{-3, "", "Clowder AI"},
		{0, "", "Clowder AI"},
		{1, "1", "Clowder AI · 1 条待读"},
		{8, "8", "Clowder AI · 8 条待读"},
		{99, "99", "Clowder AI · 99 条待读"},
		{100, "99+", "Clowder AI · 100 条待读"},
		{250, "99+", "Clowder AI · 250 条待读"},
	}
	for _, tc := range cases {
		if got := formatBadgeLabel(tc.count); got != tc.label {
			t.Fatalf("formatBadgeLabel(%d) = %q, want %q", tc.count, got, tc.label)
		}
		if got := formatTrayTooltip(tc.count); got != tc.tooltip {
			t.Fatalf("formatTrayTooltip(%d) = %q, want %q", tc.count, got, tc.tooltip)
		}
	}
}

func TestWailsBadgeControllerDarwinAndWindowsBehavior(t *testing.T) {
	t.Parallel()
	plat := &fakePlatformDockBadge{}
	tray := &fakeTrayBadgeTarget{}
	ctrl := &wailsBadgeController{
		goos:     "darwin",
		tray:     tray,
		platform: plat,
	}

	// Duplicate counts are deduplicated.
	if err := ctrl.SetCount(8); err != nil {
		t.Fatalf("SetCount(8): %v", err)
	}
	if err := ctrl.SetCount(8); err != nil {
		t.Fatalf("SetCount(8) repeat: %v", err)
	}
	if err := ctrl.SetCount(120); err != nil {
		t.Fatalf("SetCount(120): %v", err)
	}
	ctrl.Reapply()
	if err := ctrl.SetCount(-5); err != nil {
		t.Fatalf("SetCount(-5): %v", err)
	}
	ctrl.Close()
	// After Close, subsequent SetCount is ignored.
	if err := ctrl.SetCount(3); err != nil {
		t.Fatalf("SetCount after Close: %v", err)
	}

	wantPlat := []string{"8", "99+", "99+", ""}
	if len(plat.labels) != len(wantPlat) {
		t.Fatalf("darwin platform labels = %v, want %v", plat.labels, wantPlat)
	}
	for i := range wantPlat {
		if plat.labels[i] != wantPlat[i] {
			t.Fatalf("darwin platform labels[%d] = %q, want %q", i, plat.labels[i], wantPlat[i])
		}
	}
	if !plat.closed {
		t.Fatalf("expected platform badge to be closed")
	}
	wantTrayLabels := []string{"8", "99+", "99+", ""}
	if len(tray.labels) != len(wantTrayLabels) {
		t.Fatalf("darwin tray labels = %v, want %v", tray.labels, wantTrayLabels)
	}
	for i := range wantTrayLabels {
		if tray.labels[i] != wantTrayLabels[i] {
			t.Fatalf("darwin tray labels[%d] = %q, want %q", i, tray.labels[i], wantTrayLabels[i])
		}
	}
	if tray.tooltips[len(tray.tooltips)-1] != "Clowder AI" {
		t.Fatalf("expected last tray tooltip reset to Clowder AI, got %q", tray.tooltips[len(tray.tooltips)-1])
	}

	// On Windows/Linux, tray text label is not set (only tooltip updates).
	for _, goos := range []string{"windows", "linux"} {
		p := &fakePlatformDockBadge{}
		tr := &fakeTrayBadgeTarget{}
		c := &wailsBadgeController{goos: goos, tray: tr, platform: p}
		_ = c.SetCount(4)
		if len(tr.labels) != 0 {
			t.Fatalf("%s should not set tray text label, got %v", goos, tr.labels)
		}
		if len(tr.tooltips) != 1 || tr.tooltips[0] != "Clowder AI · 4 条待读" {
			t.Fatalf("%s unexpected tray tooltips: %v", goos, tr.tooltips)
		}
	}
}

func TestBadgeRetryAfterFailure(t *testing.T) {
	t.Parallel()
	p := &fakePlatformDockBadge{err: errors.New("unavailable")}
	c := &wailsBadgeController{goos: "windows", platform: p}
	for range 2 {
		if !errors.Is(c.SetCount(0), p.err) {
			t.Fatal("failed clear reported as success")
		}
	}
	p.err = nil
	if err := c.SetCount(0); err != nil {
		t.Fatal(err)
	}
}

func TestBadgeClearAndRestore(t *testing.T) {
	t.Parallel()
	p := &fakePlatformDockBadge{}
	c := &wailsBadgeController{goos: "windows", platform: p}
	for _, n := range []int{8, 0, 11} {
		if err := c.SetCount(n); err != nil {
			t.Fatal(err)
		}
		c.Reapply()
		c.RefreshLocale()
		if got := p.labels[len(p.labels)-1]; got != formatBadgeLabel(n) {
			t.Fatalf("count %d: %q", n, got)
		}
	}
}

func TestRenderBadgePNG(t *testing.T) {
	t.Parallel()
	for _, label := range []string{"1", "8", "10", "88", "99", "99+"} {
		data, err := renderBadgePNG(label)
		if err != nil {
			t.Fatalf("renderBadgePNG(%q) failed: %v", label, err)
		}
		img, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatalf("decode PNG for %q: %v", label, err)
		}
		b := img.Bounds()
		if b.Dx() != 64 || b.Dy() != 64 {
			t.Fatalf("renderBadgePNG(%q) size = %dx%d, want 64x64", label, b.Dx(), b.Dy())
		}
		// Corner pixel must be fully transparent.
		_, _, _, ca := img.At(0, 0).RGBA()
		if ca != 0 {
			t.Fatalf("renderBadgePNG(%q) corner alpha = %d, want 0", label, ca)
		}
		// Must contain both red circle pixels and white foreground pixels.
		redCount := 0
		whiteCount := 0
		for y := 0; y < 64; y++ {
			for x := 0; x < 64; x++ {
				r, g, bVal, a := img.At(x, y).RGBA()
				if a < 0xf000 {
					continue
				}
				if r > 0xe000 && g > 0xe000 && bVal > 0xe000 {
					if x == 0 || y == 0 || x == 63 || y == 63 {
						t.Fatal("clipped glyph")
					}
					whiteCount++
				} else if r > 0xb000 && g < 0x6000 && bVal < 0x6000 {
					redCount++
				}
			}
		}
		if redCount == 0 || whiteCount == 0 {
			t.Fatalf("renderBadgePNG(%q) unexpected pixel distribution: red=%d white=%d", label, redCount, whiteCount)
		}
	}
}

func TestDesktopBridgeBadgeEndpoint(t *testing.T) {
	t.Parallel()
	fn := &fakeNotifier{perm: permGranted}
	b, err := startDesktopBridge("http://127.0.0.1:3030", fn, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer b.Close()

	// Bootstrap announces SupportsBadge.
	parsed, err := url.Parse(b.WindowURL("http://127.0.0.1:3030"))
	if err != nil {
		t.Fatalf("parse window URL: %v", err)
	}
	rawJSON, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(parsed.Fragment, desktopBridgeHashPrefix))
	if err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}
	var boot desktopBridgeBootstrap
	if err := json.Unmarshal(rawJSON, &boot); err != nil {
		t.Fatalf("unmarshal bootstrap: %v", err)
	}
	if !boot.SupportsBadge {
		t.Fatalf("expected bootstrap SupportsBadge=true")
	}

	ctrl := &fakeBadgeController{}
	b.SetBadgeController(ctrl)

	postBadge := func(body string, withToken bool) (int, map[string]any) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodPost, b.baseURL+"/badge", strings.NewReader(body))
		req.Header.Set("Origin", "http://127.0.0.1:3030")
		req.Header.Set("Content-Type", "application/json")
		if withToken {
			req.Header.Set(desktopBridgeTokenHdr, b.token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST /badge: %v", err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	if code, _ := postBadge(`{"count":5}`, false); code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", code)
	}
	if code, _ := postBadge(`{bad`, true); code != http.StatusBadRequest {
		t.Fatalf("expected 400 on bad json, got %d", code)
	}

	code, res := postBadge(`{"count":8}`, true)
	if code != http.StatusOK || res["label"] != "8" || res["count"] != float64(8) {
		t.Fatalf("unexpected POST /badge response: code=%d body=%v", code, res)
	}
	code, res = postBadge(`{"count":-2}`, true)
	if code != http.StatusOK || res["label"] != "" || res["count"] != float64(0) {
		t.Fatalf("unexpected negative count clamp response: code=%d body=%v", code, res)
	}
	code, res = postBadge(`{"count":120}`, true)
	if code != http.StatusOK || res["label"] != "99+" || res["count"] != float64(120) {
		t.Fatalf("unexpected 99+ response: code=%d body=%v", code, res)
	}

	want := []int{8, 0, 120}
	if len(ctrl.counts) != len(want) {
		t.Fatalf("controller counts = %v, want %v", ctrl.counts, want)
	}
	for i := range want {
		if ctrl.counts[i] != want[i] {
			t.Fatalf("controller counts[%d] = %d, want %d", i, ctrl.counts[i], want[i])
		}
	}
}

func TestSmallBadgePNG(t *testing.T) {
	t.Parallel()
	coverage := func(img image.Image) float64 {
		bounds := img.Bounds()
		var total float64
		for y := range bounds.Dy() {
			for x := range bounds.Dx() {
				r, _, _, a := img.At(x, y).RGBA()
				if a > 0 && a < 65535 && r*255 < a*190 {
					t.Fatalf("dark fringe at %v (%d,%d)", bounds, x, y)
				}
				total += float64(a)
			}
		}
		return total / (65535 * float64(bounds.Dx()*bounds.Dy()))
	}
	for _, label := range []string{"2", "88", "99+"} {
		data, err := renderBadgePNG(label)
		if err != nil {
			t.Fatal(err)
		}
		src, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		want := coverage(src)
		for _, size := range []int{16, 20, 24, 32} {
			out, err := smallBadgePNG(data, size, size)
			if err != nil {
				t.Fatal(err)
			}
			img, err := png.Decode(bytes.NewReader(out))
			if err != nil {
				t.Fatal(err)
			}
			if img.Bounds() != image.Rect(0, 0, size, size) {
				t.Fatalf("%s: expected %dpx, got %v", label, size, img.Bounds())
			}
			if _, _, _, a := img.At(0, 0).RGBA(); a != 0 {
				t.Fatalf("%s at %dpx: opaque corner", label, size)
			}
			if got := coverage(img); math.Abs(got-want) > 0.01 {
				t.Fatalf("%s at %dpx: coverage changed from %f to %f", label, size, want, got)
			}
		}
	}
}
