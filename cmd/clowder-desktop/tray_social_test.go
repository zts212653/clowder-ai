package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type fakeTrayPopover struct {
	mu     sync.Mutex
	states []trayPopoverState
	hides  int
	closed bool
	hooks  trayPopoverHooks
}

func (f *fakeTrayPopover) Attach(_ *application.SystemTray, hooks trayPopoverHooks) {
	f.mu.Lock()
	f.hooks = hooks
	f.mu.Unlock()
}

func (f *fakeTrayPopover) Update(state trayPopoverState) {
	f.mu.Lock()
	f.states = append(f.states, state)
	f.mu.Unlock()
}

func (f *fakeTrayPopover) Hide() {
	f.mu.Lock()
	f.hides++
	f.mu.Unlock()
}

func (f *fakeTrayPopover) Close() {
	f.mu.Lock()
	f.closed = true
	f.mu.Unlock()
}

func makeTestAvatarPNG(t *testing.T, col color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := range 64 {
		for x := range 64 {
			img.SetNRGBA(x, y, col)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode test avatar: %v", err)
	}
	return buf.Bytes()
}

func TestRenderTrayAvatarAndDotBadgePNG(t *testing.T) {
	t.Parallel()
	avatar := makeTestAvatarPNG(t, color.NRGBA{48, 130, 214, 255})

	out, err := renderTrayAvatarBadgePNG(avatar, false)
	if err != nil {
		t.Fatalf("renderTrayAvatarBadgePNG: %v", err)
	}
	img, err := png.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatalf("decode avatar badge PNG: %v", err)
	}
	if img.Bounds() != image.Rect(0, 0, trayOutputIconDim, trayOutputIconDim) {
		t.Fatalf("unexpected bounds: %v", img.Bounds())
	}
	// Bottom-left corner stays transparent outside the circular avatar.
	if _, _, _, a := img.At(0, trayOutputIconDim-1).RGBA(); a != 0 {
		t.Fatalf("expected transparent corner, got alpha=%d", a)
	}
	// Center carries the blue avatar tone.
	cr, cg, cb, ca := img.At(trayOutputIconDim/2, trayOutputIconDim/2).RGBA()
	if ca < 0xf000 || cb <= cr || cb <= cg {
		t.Fatalf("expected opaque blue center, got rgba=(%d,%d,%d,%d)", cr, cg, cb, ca)
	}
	// Top-right carries the bright red unread dot.
	dr, dg, db, da := img.At(34, 9).RGBA()
	if da < 0xf000 || dr <= dg*2 || dr <= db*2 {
		t.Fatalf("expected opaque red dot at top-right, got rgba=(%d,%d,%d,%d)", dr, dg, db, da)
	}

	if _, err := renderTrayAvatarBadgePNG([]byte("not-a-png"), false); err == nil {
		t.Fatal("expected error for invalid PNG")
	}

	dotOut, err := renderTrayDotBadgePNG(trayIcon, true, true)
	if err != nil {
		t.Fatalf("renderTrayDotBadgePNG: %v", err)
	}
	dotImg, err := png.Decode(bytes.NewReader(dotOut))
	if err != nil {
		t.Fatalf("decode dot badge PNG: %v", err)
	}
	if dotImg.Bounds() != image.Rect(0, 0, trayOutputIconDim, trayOutputIconDim) {
		t.Fatalf("unexpected dot badge bounds: %v", dotImg.Bounds())
	}
}

func TestWailsBadgeControllerSocialFlashAndThemePersistence(t *testing.T) {
	t.Parallel()
	avatar := makeTestAvatarPNG(t, color.NRGBA{40, 160, 120, 255})
	avatarB64 := base64.StdEncoding.EncodeToString(avatar)

	plat := &fakePlatformDockBadge{}
	tray := &fakeTrayBadgeTarget{}
	pop := &fakeTrayPopover{}

	var iconMu sync.Mutex
	var appliedIcons [][]byte
	var privacyEvents []bool

	ctrl := &wailsBadgeController{
		goos:           "darwin",
		tray:           tray,
		platform:       plat,
		popover:        pop,
		flashStepDelay: 12 * time.Millisecond,
		applyIconFn: func(b []byte) {
			iconMu.Lock()
			appliedIcons = append(appliedIcons, append([]byte(nil), b...))
			iconMu.Unlock()
		},
		onPrivacyChange: func(hide bool) {
			iconMu.Lock()
			privacyEvents = append(privacyEvents, hide)
			iconMu.Unlock()
		},
	}
	defer ctrl.Close()

	workZero := 0
	req := badgeUpdateRequest{
		Count:     0,
		WorkCount: &workZero,
		Social: &traySocialAlertPayload{
			Mode:        traySocialModeAvatar,
			HidePreview: false,
			Dark:        false,
			TotalUnread: 2,
			FlashKey:    "1:t-friend:2",
			Items: []traySocialAlertItem{{
				TopicID: "t-friend",
				Name:    "小满",
				Preview: "明天一起去拍日出吗？",
				Time:    "10:24",
				Unread:  2,
				Kind:    "friend",
				IconPNG: avatarB64,
			}},
		},
	}
	if err := ctrl.Update(req); err != nil {
		t.Fatalf("Update(social): %v", err)
	}

	// Wait for 2x alternation (5 frames total: avatar, base, avatar, base, avatar).
	deadline := time.Now().Add(800 * time.Millisecond)
	for time.Now().Before(deadline) {
		iconMu.Lock()
		n := len(appliedIcons)
		iconMu.Unlock()
		if n >= 5 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	iconMu.Lock()
	gotIcons := append([][]byte(nil), appliedIcons...)
	iconMu.Unlock()
	if len(gotIcons) != 5 {
		t.Fatalf("expected 5 icon transitions for 2x flash, got %d", len(gotIcons))
	}
	if !bytes.Equal(gotIcons[1], trayIcon) || !bytes.Equal(gotIcons[3], trayIcon) {
		t.Fatal("expected alternate flash frames to use base trayIcon")
	}
	if !bytes.Equal(gotIcons[0], gotIcons[4]) || bytes.Equal(gotIcons[4], trayIcon) {
		t.Fatal("expected flash to settle on avatar badge icon")
	}

	// Menu bar numeric label stays empty because workCount=0.
	if len(tray.labels) == 0 || tray.labels[len(tray.labels)-1] != "" {
		t.Fatalf("expected empty menu bar numeric label for friend-only unread, got %v", tray.labels)
	}

	// Theme switch while social unread is active must NOT revert to plain trayIcon.
	ctrl.SetDarkMode(true)
	iconMu.Lock()
	afterTheme := appliedIcons[len(appliedIcons)-1]
	iconMu.Unlock()
	if bytes.Equal(afterTheme, trayIconDark) {
		t.Fatal("theme switch reverted active friend avatar badge to plain trayIconDark")
	}

	// Privacy toggle updates popover and notifies frontend callback.
	ctrl.TogglePrivacy()
	pop.mu.Lock()
	lastPop := pop.states[len(pop.states)-1]
	pop.mu.Unlock()
	if !lastPop.HidePreview || !lastPop.Dark {
		t.Fatalf("unexpected popover state after toggle/theme: %+v", lastPop)
	}
	iconMu.Lock()
	gotPriv := append([]bool(nil), privacyEvents...)
	iconMu.Unlock()
	if len(gotPriv) != 1 || !gotPriv[0] {
		t.Fatalf("expected privacy callback [true], got %v", gotPriv)
	}

	// Clearing all social unread restores base dark tray icon and hides popover.
	if err := ctrl.Update(badgeUpdateRequest{
		Count:     0,
		WorkCount: &workZero,
		Social: &traySocialAlertPayload{
			Mode: traySocialModeAvatar,
			Dark: true,
		},
	}); err != nil {
		t.Fatalf("Update(clear): %v", err)
	}
	iconMu.Lock()
	restored := appliedIcons[len(appliedIcons)-1]
	iconMu.Unlock()
	if !bytes.Equal(restored, trayIconDark) {
		t.Fatal("expected clearing social unread to restore trayIconDark")
	}
	pop.mu.Lock()
	hides := pop.hides
	pop.mu.Unlock()
	if hides == 0 {
		t.Fatal("expected clearing social unread to hide popover")
	}
}

func TestWailsBadgeControllerWindowsTooltipSuppression(t *testing.T) {
	t.Parallel()
	plat := &fakePlatformDockBadge{}
	tray := &fakeTrayBadgeTarget{}
	pop := &fakeTrayPopover{}
	ctrl := &wailsBadgeController{
		goos:        "windows",
		tray:        tray,
		platform:    plat,
		popover:     pop,
		applyIconFn: func([]byte) {},
	}
	defer ctrl.Close()

	workZero := 0
	if err := ctrl.Update(badgeUpdateRequest{
		Count:     0,
		WorkCount: &workZero,
		Social: &traySocialAlertPayload{
			Mode:        traySocialModeDot,
			TotalUnread: 1,
			Items:       []traySocialAlertItem{{TopicID: "t-1", Name: "小满", Unread: 1}},
		},
	}); err != nil {
		t.Fatalf("Update(active): %v", err)
	}
	if len(tray.tooltips) == 0 || tray.tooltips[len(tray.tooltips)-1] != "" {
		t.Fatalf("expected Windows tooltip suppressed while popover active, got %v", tray.tooltips)
	}

	if err := ctrl.Update(badgeUpdateRequest{
		Count:     2,
		WorkCount: &[]int{2}[0],
		Social:    &traySocialAlertPayload{Mode: traySocialModeDot},
	}); err != nil {
		t.Fatalf("Update(cleared): %v", err)
	}
	if got := tray.tooltips[len(tray.tooltips)-1]; !strings.Contains(got, "2") {
		t.Fatalf("expected standard Windows tooltip restored after social clear, got %q", got)
	}
}

func TestTrayPopoverLayoutAndHoverBridge(t *testing.T) {
	t.Parallel()
	work := trayRect{Left: 0, Top: 0, Right: 1920, Bottom: 1040}
	popW, popH, gap := 312, 220, 6

	// Bottom taskbar near right edge: clamps horizontally inside work area and sits above anchor.
	x, y := computeTrayPopoverPositionTopDown(
		trayRect{Left: 1860, Top: 1044, Right: 1896, Bottom: 1080},
		work, 3, popW, popH, gap,
	)
	if x != work.Right-gap-popW {
		t.Fatalf("bottom-right clamp x = %d, want %d", x, work.Right-gap-popW)
	}
	if y != work.Bottom-gap-popH {
		t.Fatalf("bottom-right y = %d, want %d", y, work.Bottom-gap-popH)
	}

	// Top bar: sits below anchor.
	_, topY := computeTrayPopoverPositionTopDown(
		trayRect{Left: 1500, Top: 0, Right: 1536, Bottom: 28},
		trayRect{Left: 0, Top: 28, Right: 1920, Bottom: 1080},
		1, popW, popH, gap,
	)
	if topY != 34 {
		t.Fatalf("top bar y = %d, want 34", topY)
	}

	// Hover bridge corridor between bottom icon and popover keeps hover alive across the gap.
	anchor := trayRect{Left: 1600, Top: 1044, Right: 1636, Bottom: 1080}
	popup := trayRect{Left: 1460, Top: 814, Right: 1772, Bottom: 1034}
	if !pointInTrayHoverZone(1618, 1039, popup, anchor, 12) {
		t.Fatal("expected point inside vertical bridge gap to remain in hover zone")
	}
	if pointInTrayHoverZone(1300, 1039, popup, anchor, 12) {
		t.Fatal("expected point far outside bridge gap to leave hover zone")
	}
	if !pointInTrayHoverZone(1500, 900, popup, anchor, 12) {
		t.Fatal("expected point inside popup to remain in hover zone")
	}
}

func TestDesktopBridgeRichBadgeAndPrivacyEvent(t *testing.T) {
	t.Parallel()
	fn := &fakeNotifier{perm: permGranted}
	b, err := startDesktopBridge("http://127.0.0.1:3030", fn, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer b.Close()

	pop := &fakeTrayPopover{}
	ctrl := &wailsBadgeController{
		goos:        "darwin",
		tray:        &fakeTrayBadgeTarget{},
		platform:    &fakePlatformDockBadge{},
		popover:     pop,
		applyIconFn: func([]byte) {},
	}
	defer ctrl.Close()
	b.SetBadgeController(ctrl)

	body, _ := json.Marshal(badgeUpdateRequest{
		Count: 1,
		Social: &traySocialAlertPayload{
			Mode:        traySocialModeAvatar,
			TotalUnread: 3,
			Items:       []traySocialAlertItem{{TopicID: "t-a", Name: "小满", Preview: "hi", Unread: 3}},
		},
	})
	req, _ := http.NewRequest(http.MethodPost, b.baseURL+"/badge", bytes.NewReader(body))
	req.Header.Set("Origin", "http://127.0.0.1:3030")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(desktopBridgeTokenHdr, b.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /badge: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	pop.mu.Lock()
	count := len(pop.states)
	var gotName string
	if count > 0 && len(pop.states[count-1].Items) > 0 {
		gotName = pop.states[count-1].Items[0].Name
	}
	pop.mu.Unlock()
	if gotName != "小满" {
		t.Fatalf("expected popover item name 小满, got %q", gotName)
	}
}
