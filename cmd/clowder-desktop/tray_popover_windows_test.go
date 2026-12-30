//go:build windows

package main

import (
	"fmt"
	"image/color"
	"testing"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/w32"
)

func renderPopoverOffscreenDIB(t *testing.T, p *windowsTrayPopover, w, h int, st trayPopoverState) []byte {
	t.Helper()
	dc, _, _ := procPopCreateCompatDC.Call(0)
	if dc == 0 {
		t.Fatal("CreateCompatibleDC failed")
	}
	defer procPopDeleteDC.Call(dc)

	bmi := winBitmapInfo{
		bmiHeader: winBitmapInfoHeader{
			biSize:        uint32(unsafe.Sizeof(winBitmapInfoHeader{})),
			biWidth:       int32(w),
			biHeight:      -int32(h),
			biPlanes:      1,
			biBitCount:    32,
			biCompression: 0,
		},
	}
	var bits unsafe.Pointer
	hBmp, _, _ := procPopCreateDIBSection.Call(dc, uintptr(unsafe.Pointer(&bmi)), 0, uintptr(unsafe.Pointer(&bits)), 0, 0)
	if hBmp == 0 || bits == nil {
		t.Fatal("CreateDIBSection failed")
	}
	defer procPopDeleteObject.Call(hBmp)
	oldBmp, _, _ := procPopSelectObject.Call(dc, hBmp)
	defer procPopSelectObject.Call(dc, oldBmp)

	p.renderContent(dc, w, h, st)
	out := make([]byte, w*h*4)
	copy(out, unsafe.Slice((*byte)(bits), len(out)))
	return out
}

func TestWindowsTrayPopoverScrollClipHitTestAndClamp(t *testing.T) {
	t.Parallel()
	avatar := makeTestAvatarPNG(t, color.NRGBA{0x40, 0x94, 0xe0, 0xff})
	items := make([]trayPopoverItem, 8)
	for i := range items {
		items[i] = trayPopoverItem{
			TopicID: fmt.Sprintf("t-%d", i),
			Name:    fmt.Sprintf("好友 %d", i),
			Preview: "hi",
			Time:    "10:24",
			Unread:  1,
			Kind:    "friend",
			IconPNG: avatar,
		}
	}

	selected := make(chan string, 4)
	p := newPlatformTrayPopover().(*windowsTrayPopover)
	p.dpi = 96
	p.hooks = trayPopoverHooks{OnSelectTopic: func(id string) { selected <- id }}
	st := trayPopoverState{Items: items, TotalUnread: 8, Locale: "zh-CN"}
	p.state = st

	w := trayPopoverWidthDIP
	h := trayPopoverContentHeightDIP(len(items))
	vp := p.listViewport(w, h)

	// Scroll down half a row: avatar must stay clipped out of header pixel (36, 33).
	p.onWheel(0, -120)
	buf := renderPopoverOffscreenDIB(t, p, w, h, st)
	off := (33*w + 36) * 4
	if buf[off+2] != 0xff || buf[off+1] != 0xff || buf[off+0] != 0xff {
		t.Fatalf("header pixel (36,33) bled by scrolled row: rgb=(%02x,%02x,%02x)", buf[off+2], buf[off+1], buf[off+0])
	}

	// Scroll a full row so t-0 is above the viewport; clicking header must NOT select t-0.
	p.onWheel(0, -120)
	_ = renderPopoverOffscreenDIB(t, p, w, h, st)
	p.onClick(0, 30, 22)
	select {
	case got := <-selected:
		t.Fatalf("clicking header unexpectedly selected %q", got)
	case <-time.After(30 * time.Millisecond):
	}

	// Clicking first visible row in viewport selects t-1 (not scrolled-out t-0).
	p.onClick(0, 30, vp.Top+10)
	select {
	case got := <-selected:
		if got != "t-1" {
			t.Fatalf("visible row click selected %q, want t-1", got)
		}
	case <-time.After(200 * time.Millisecond):
		t.Fatal("expected visible row click to trigger OnSelectTopic")
	}

	// Precision touchpad / high-resolution wheel (|delta| < 120) must scroll smoothly instead of truncating to 0.
	p.state = st
	p.scrollY = 0
	p.wheelRem = 0
	p.onWheel(0, -30)
	if p.scrollY != 7 {
		t.Fatalf("high-res wheel delta=-30 scrollY = %d, want 7", p.scrollY)
	}
	for range 3 {
		p.onWheel(0, -30)
	}
	if p.scrollY != 28 {
		t.Fatalf("4x delta=-30 scrollY = %d, want 28 (exact half-row)", p.scrollY)
	}
	// Tiny sub-pixel wheel ticks accumulate cleanly across calls, and direction reversal resets remainder.
	before := p.scrollY
	for range 10 {
		p.onWheel(0, -1)
	}
	if p.scrollY <= before {
		t.Fatalf("accumulated tiny wheel ticks did not advance scrollY (before=%d after=%d)", before, p.scrollY)
	}
	afterDown := p.scrollY
	p.onWheel(0, 30)
	if p.scrollY >= afterDown {
		t.Fatalf("upward high-res wheel did not scroll up (before=%d after=%d)", afterDown, p.scrollY)
	}

	// Shrinking list from 8 -> 1 clamps scrollY back to 0 so the remaining row stays visible & clickable.
	shrink := trayPopoverState{Items: items[:1], TotalUnread: 1, Locale: "zh-CN"}
	p.state = shrink
	p.onSync(0)
	if p.scrollY != 0 {
		t.Fatalf("scrollY after 8->1 shrink = %d, want 0", p.scrollY)
	}
	sh := trayPopoverContentHeightDIP(1)
	_ = renderPopoverOffscreenDIB(t, p, w, sh, shrink)
	if len(p.visibleRows) != 1 || p.visibleRows[0].rect.Top < vp.Top || p.visibleRows[0].rect.Bottom > sh-trayPopoverPadDIP {
		t.Fatalf("unexpected visibleRows after shrink: %+v", p.visibleRows)
	}
}

func TestWindowsTrayPopoverLifecycleAndPaint(t *testing.T) {
	t.Parallel()
	pop := newPlatformTrayPopover().(*windowsTrayPopover)
	pop.Attach(nil, trayPopoverHooks{})
	defer pop.Close()

	pop.mu.Lock()
	hwnd := pop.hwnd
	pop.mu.Unlock()
	if hwnd == 0 {
		t.Fatal("expected windows tray popover HWND to be created")
	}

	avatar := makeTestAvatarPNG(t, color.NRGBA{64, 148, 224, 255})
	pop.Update(trayPopoverState{
		TotalUnread: 2,
		Locale:      "zh-CN",
		Items:       []trayPopoverItem{{TopicID: "t-1", Name: "小满", Preview: "hi", Time: "10:24", Unread: 2, Kind: "friend", IconPNG: avatar}},
	})
	waitVisible := func(want bool, msg string) {
		deadline := time.Now().Add(800 * time.Millisecond)
		for time.Now().Before(deadline) {
			if pop.isVisible() == want {
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatal(msg)
	}
	pop.post(wmTrayPopoverShow)
	waitVisible(true, "expected wmTrayPopoverShow to show popover")
	pop.Hide()
	waitVisible(false, "expected Hide() to hide popover")

	// WM_MOUSEMOVE on Wails' systray callback message must drive hover even when
	// NIF_SHOWTIP suppresses NIN_POPUPOPEN, and click events must dismiss it.
	// Assert popover visibility transitions through the real Win32 message loop so
	// the test works in both interactive desktops and non-interactive SSH sessions
	// (where GetCursorPos returns false and IsWindowVisible stays false).
	trayHoverWindowProc(0, wmWailsSystray, 0, w32.WM_MOUSEMOVE)
	waitVisible(true, "expected WM_MOUSEMOVE via trayHoverWindowProc to show popover")
	if _, _, hasCursor := w32.GetCursorPos(); hasCursor {
		pop.mu.Lock()
		hasAnchor := pop.anchorHint.Width() > 0 && pop.anchorHint.Height() > 0
		pop.mu.Unlock()
		if !hasAnchor {
			t.Fatal("expected WM_MOUSEMOVE via trayHoverWindowProc to populate anchorHint when cursor is available")
		}
	}
	trayHoverWindowProc(0, wmWailsSystray, 0, w32.WM_LBUTTONUP)
	waitVisible(false, "expected WM_LBUTTONUP via trayHoverWindowProc to hide popover")

	hicon, err := w32.CreateSmallHIconFromImage(blankTrayIconPNG())
	if err != nil || hicon == 0 {
		t.Fatalf("CreateSmallHIconFromImage(blankTrayIconPNG) failed: hicon=%v err=%v", hicon, err)
	}
	w32.DestroyIcon(hicon)
}
