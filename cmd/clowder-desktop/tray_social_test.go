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
	"sync/atomic"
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

	req := badgeUpdateRequest{
		Count: 0,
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

	// Continuous flash must keep alternating beyond 2 cycles until cleared or muted.
	deadline := time.Now().Add(800 * time.Millisecond)
	for time.Now().Before(deadline) {
		iconMu.Lock()
		n := len(appliedIcons)
		iconMu.Unlock()
		if n >= 7 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	iconMu.Lock()
	gotIcons := append([][]byte(nil), appliedIcons...)
	iconMu.Unlock()
	if len(gotIcons) < 7 {
		t.Fatalf("expected continuous flash >= 7 frames, got %d", len(gotIcons))
	}
	blankIcon := blankTrayIconPNG()
	if len(blankIcon) == 0 {
		t.Fatal("expected non-empty transparent blank tray icon PNG")
	}
	if !bytes.Equal(gotIcons[1], blankIcon) || !bytes.Equal(gotIcons[3], blankIcon) || !bytes.Equal(gotIcons[5], blankIcon) {
		t.Fatal("expected odd avatar flash frames to alternate with transparent blank icon")
	}
	if !bytes.Equal(gotIcons[0], gotIcons[2]) || !bytes.Equal(gotIcons[0], gotIcons[6]) || bytes.Equal(gotIcons[0], trayIcon) {
		t.Fatal("expected even flash frames to show avatar badge icon")
	}

	// Menu bar numeric label stays empty because workCount=0.
	if len(tray.labels) == 0 || tray.labels[len(tray.labels)-1] != "" {
		t.Fatalf("expected empty menu bar numeric label for friend-only unread, got %v", tray.labels)
	}

	// Muting (empty FlashKey with unread items) stops flashing and settles on steady avatar badge.
	mutedReq := req
	mutedSocial := *req.Social
	mutedSocial.FlashKey = ""
	mutedReq.Social = &mutedSocial
	if err := ctrl.Update(mutedReq); err != nil {
		t.Fatalf("Update(muted): %v", err)
	}
	// Wait for any in-flight tray flush started by the flash loop to finish applying the steady icon.
	waitDeadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(waitDeadline) {
		ctrl.mu.Lock()
		flushing := ctrl.trayFlushing
		ctrl.mu.Unlock()
		if !flushing {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	iconMu.Lock()
	afterMuteCount := len(appliedIcons)
	afterMuteIcon := appliedIcons[len(appliedIcons)-1]
	iconMu.Unlock()
	if bytes.Equal(afterMuteIcon, trayIcon) {
		t.Fatal("muted unread must keep steady avatar badge icon")
	}
	time.Sleep(45 * time.Millisecond)
	iconMu.Lock()
	if len(appliedIcons) != afterMuteCount {
		iconMu.Unlock()
		t.Fatalf("expected flashing to stop after mute, icon count grew %d -> %d", afterMuteCount, len(appliedIcons))
	}
	iconMu.Unlock()

	// Theme switch while social unread is active must NOT revert to plain trayIconDark.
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
		Count: 0,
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

	if err := ctrl.Update(badgeUpdateRequest{
		Count: 0,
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
		Count:  2,
		Social: &traySocialAlertPayload{Mode: traySocialModeDot},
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

func TestWailsBadgeControllerOutOfOrderAndCloseSafety(t *testing.T) {
	t.Parallel()
	avatarB64 := base64.StdEncoding.EncodeToString(makeTestAvatarPNG(t, color.NRGBA{40, 160, 120, 255}))
	unreadReq := badgeUpdateRequest{
		Count: 1,
		Social: &traySocialAlertPayload{
			Mode: traySocialModeAvatar, TotalUnread: 2, FlashKey: "k-1",
			Items: []traySocialAlertItem{{TopicID: "t-1", Name: "小满", Preview: "hi", Unread: 2, Kind: "friend", IconPNG: avatarB64}},
		},
	}
	clearReq := badgeUpdateRequest{Count: 0, Social: &traySocialAlertPayload{Mode: traySocialModeAvatar}}

	newBlockedCtrl := func() (ctrl *wailsBadgeController, plat *fakePlatformDockBadge, tray *fakeTrayBadgeTarget, pop *fakeTrayPopover, started, release chan struct{}, icons *[][]byte, iconMu *sync.Mutex) {
		started, release = make(chan struct{}), make(chan struct{})
		plat, tray, pop = &fakePlatformDockBadge{}, &fakeTrayBadgeTarget{}, &fakeTrayPopover{}
		icons, iconMu = new([][]byte), new(sync.Mutex)
		ctrl = &wailsBadgeController{
			goos: "darwin", tray: tray, platform: plat, popover: pop, flashStepDelay: 10 * time.Millisecond,
			applyIconFn: func(b []byte) {
				iconMu.Lock()
				*icons = append(*icons, append([]byte(nil), b...))
				iconMu.Unlock()
			},
			renderAvatarFn: func(b []byte, dark bool) ([]byte, error) {
				close(started)
				<-release
				return renderTrayAvatarBadgePNG(b, dark)
			},
		}
		return
	}

	// 1) Slow unread render overtaken by a newer clear must not resurrect stale unread state or flash.
	ctrl, plat, tray, pop, started, release, icons, iconMu := newBlockedCtrl()
	done := make(chan error, 1)
	go func() { done <- ctrl.Update(unreadReq) }()
	<-started
	if err := ctrl.Update(clearReq); err != nil {
		t.Fatalf("Update(clear): %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("slow Update(unread): %v", err)
	}
	time.Sleep(35 * time.Millisecond)

	iconMu.Lock()
	iconCount, lastIsBase := len(*icons), len(*icons) > 0 && bytes.Equal((*icons)[len(*icons)-1], trayIcon)
	iconMu.Unlock()
	ctrl.mu.Lock()
	steadyIsBase, flashing := bytes.Equal(ctrl.steadyIcon, trayIcon), ctrl.flashing
	ctrl.mu.Unlock()
	pop.mu.Lock()
	popLen := len(pop.states[len(pop.states)-1].Items)
	pop.mu.Unlock()
	if iconCount != 1 || !lastIsBase || !steadyIsBase || flashing || popLen != 0 ||
		plat.labels[len(plat.labels)-1] != "" || tray.labels[len(tray.labels)-1] != "" {
		t.Fatalf("stale render corrupted cleared state: icons=%d lastBase=%v steadyBase=%v flashing=%v popItems=%d plat=%v tray=%v",
			iconCount, lastIsBase, steadyIsBase, flashing, popLen, plat.labels, tray.labels)
	}
	ctrl.Close()

	// 2) Close racing with an in-flight render must never write to closed popover/platform/icon.
	ctrl2, plat2, _, pop2, cStarted, cRelease, icons2, _ := newBlockedCtrl()
	done2 := make(chan error, 1)
	go func() { done2 <- ctrl2.Update(unreadReq) }()
	<-cStarted
	ctrl2.Close()
	close(cRelease)
	<-done2
	if len(*icons2) != 0 || len(pop2.states) != 0 || len(plat2.labels) != 0 {
		t.Fatalf("in-flight Update wrote after Close: icons=%d pop=%d plat=%d", len(*icons2), len(pop2.states), len(plat2.labels))
	}

	// 3) Concurrent -race stress across all mutators + Close.
	stressCtrl := &wailsBadgeController{
		goos: "darwin", tray: &fakeTrayBadgeTarget{}, platform: &fakePlatformDockBadge{},
		popover: &fakeTrayPopover{}, flashStepDelay: 2 * time.Millisecond, applyIconFn: func([]byte) {},
	}
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := range 20 {
				if (id+j)%2 == 0 {
					_ = stressCtrl.Update(unreadReq)
				} else {
					_ = stressCtrl.Update(clearReq)
				}
				stressCtrl.SetDarkMode(j%2 == 0)
				stressCtrl.TogglePrivacy()
				stressCtrl.Reapply()
				stressCtrl.RefreshLocale()
				stressCtrl.HidePopover()
			}
		}(i)
	}
	time.Sleep(5 * time.Millisecond)
	stressCtrl.Close()
	wg.Wait()
}

type blockingTrayTarget struct {
	mu          sync.Mutex
	blockOn     string // "label", "tooltip", or "icon"
	blockOnce   sync.Once
	entered     chan struct{}
	release     chan struct{}
	labels      []string
	tooltips    []string
	icons       [][]byte
	onCallCheck func(op string)
}

func (b *blockingTrayTarget) maybeBlock(op string) {
	if b.onCallCheck != nil {
		b.onCallCheck(op)
	}
	if b.blockOn == op && b.entered != nil && b.release != nil {
		b.blockOnce.Do(func() {
			close(b.entered)
			<-b.release
		})
	}
}

func (b *blockingTrayTarget) SetLabel(label string) {
	b.maybeBlock("label")
	b.mu.Lock()
	b.labels = append(b.labels, label)
	b.mu.Unlock()
}

func (b *blockingTrayTarget) SetTooltip(tooltip string) {
	b.maybeBlock("tooltip")
	b.mu.Lock()
	b.tooltips = append(b.tooltips, tooltip)
	b.mu.Unlock()
}

func (b *blockingTrayTarget) SetIcon(icon []byte) *application.SystemTray {
	b.maybeBlock("icon")
	b.mu.Lock()
	b.icons = append(b.icons, append([]byte(nil), icon...))
	b.mu.Unlock()
	return nil
}

func waitDone(t *testing.T, ch <-chan struct{}, msg string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(time.Second):
		t.Fatal(msg)
	}
}

func TestWailsBadgeControllerNoMainThreadDeadlock(t *testing.T) {
	t.Parallel()
	avatar := makeTestAvatarPNG(t, color.NRGBA{40, 160, 120, 255})
	avatarB64 := base64.StdEncoding.EncodeToString(avatar)
	darkAvatar, err := renderTrayAvatarBadgePNG(avatar, true)
	if err != nil {
		t.Fatalf("render dark avatar: %v", err)
	}
	socialReq := badgeUpdateRequest{
		Count: 3,
		Social: &traySocialAlertPayload{
			Mode: traySocialModeAvatar, TotalUnread: 2,
			Items: []traySocialAlertItem{{TopicID: "t-1", Name: "小满", Preview: "hi", Unread: 2, IconPNG: avatarB64}},
		},
	}

	// 1) Simulate Wails InvokeSync blocking on UI main thread inside SetLabel/SetTooltip/SetIcon
	// while the UI main thread re-enters Reapply/HidePopover/RefreshLocale/SetDarkMode/TogglePrivacy.
	for _, tc := range []struct{ name, goos, blockOn string }{
		{"darwin_SetLabel", "darwin", "label"},
		{"darwin_SetTooltip", "darwin", "tooltip"},
		{"darwin_SetIcon", "darwin", "icon"},
		{"windows_SetTooltip", "windows", "tooltip"},
		{"windows_SetIcon", "windows", "icon"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entered, release := make(chan struct{}), make(chan struct{})
			tray := &blockingTrayTarget{blockOn: tc.blockOn, entered: entered, release: release}
			pop := &fakeTrayPopover{}
			ctrl := &wailsBadgeController{goos: tc.goos, tray: tray, platform: &fakePlatformDockBadge{}, popover: pop}
			defer ctrl.Close()

			bgDone := make(chan struct{})
			go func() { _ = ctrl.Update(socialReq); close(bgDone) }()
			waitDone(t, entered, "background Update never entered tray."+tc.blockOn)

			reenterDone := make(chan struct{})
			go func() {
				ctrl.HidePopover()
				ctrl.Reapply()
				ctrl.RefreshLocale()
				ctrl.SetDarkMode(true)
				ctrl.TogglePrivacy()
				close(reenterDone)
			}()
			select {
			case <-reenterDone:
			case <-time.After(time.Second):
				close(release)
				t.Fatalf("deadlock: main-thread callbacks blocked while tray.%s waited for UI thread", tc.blockOn)
			}

			close(release)
			waitDone(t, bgDone, "background Update did not finish after releasing tray."+tc.blockOn)
			pop.mu.Lock()
			hides, lastPop := pop.hides, pop.states[len(pop.states)-1]
			pop.mu.Unlock()
			tray.mu.Lock()
			lastIcon := tray.icons[len(tray.icons)-1]
			tray.mu.Unlock()
			if hides == 0 || !lastPop.HidePreview || !lastPop.Dark || !bytes.Equal(lastIcon, darkAvatar) {
				t.Fatalf("coalesced state mismatch: hides=%d lastPop=%+v darkIconMatch=%v", hides, lastPop, bytes.Equal(lastIcon, darkAvatar))
			}
		})
	}

	// 2) OnShutdown -> Close() on the UI main thread must never deadlock against a blocked InvokeSync,
	// and subsequent tray steps from the in-flight batch must be skipped after Close.
	t.Run("close_during_blocked_invoke_sync", func(t *testing.T) {
		entered, release := make(chan struct{}), make(chan struct{})
		tray := &blockingTrayTarget{blockOn: "label", entered: entered, release: release}
		plat, pop := &fakePlatformDockBadge{}, &fakeTrayPopover{}
		ctrl := &wailsBadgeController{goos: "darwin", tray: tray, platform: plat, popover: pop}

		bgDone := make(chan struct{})
		go func() { _ = ctrl.Update(socialReq); close(bgDone) }()
		waitDone(t, entered, "Update never entered tray.SetLabel")

		closeDone := make(chan struct{})
		go func() { ctrl.Close(); close(closeDone) }()
		select {
		case <-closeDone:
		case <-time.After(time.Second):
			close(release)
			t.Fatal("deadlock: Close() blocked while tray.SetLabel waited for UI thread")
		}
		close(release)
		waitDone(t, bgDone, "background Update did not exit after Close")

		tray.mu.Lock()
		tooltips, icons := len(tray.tooltips), len(tray.icons)
		tray.mu.Unlock()
		if tooltips != 0 || icons != 0 || !plat.closed || !pop.closed {
			t.Fatalf("post-Close tray writes or unclosed targets: tooltips=%d icons=%d platClosed=%v popClosed=%v",
				tooltips, icons, plat.closed, pop.closed)
		}
	})

	// 3) Production-shaped async UI loop (dispatchTrayFn = InvokeAsync): tray calls stay on UI loop,
	// concurrent main-thread callbacks never deadlock, and Close stops queued drains and flash timers.
	t.Run("async_ui_loop_and_close", func(t *testing.T) {
		uiCh := make(chan func(), 128)
		stopUI, uiDone := make(chan struct{}), make(chan struct{})
		var onUI, closedOnUI, offUIThread atomic.Bool
		var postCloseCalls atomic.Int32
		runUI := func(fn func()) { onUI.Store(true); fn(); onUI.Store(false) }
		go func() {
			defer close(uiDone)
			for {
				select {
				case fn := <-uiCh:
					runUI(fn)
				case <-stopUI:
					for {
						select {
						case fn := <-uiCh:
							runUI(fn)
						default:
							return
						}
					}
				}
			}
		}()
		dispatch := func(fn func()) {
			select {
			case uiCh <- fn:
			case <-stopUI:
			}
		}

		tray := &blockingTrayTarget{onCallCheck: func(_ string) {
			if !onUI.Load() {
				offUIThread.Store(true)
			}
			if closedOnUI.Load() {
				postCloseCalls.Add(1)
			}
		}}
		ctrl := &wailsBadgeController{
			goos: "darwin", tray: tray, platform: &fakePlatformDockBadge{}, popover: &fakeTrayPopover{},
			flashStepDelay: 4 * time.Millisecond, dispatchTrayFn: dispatch,
		}

		var wg sync.WaitGroup
		for i := range 4 {
			wg.Add(1)
			go func(id int) {
				defer wg.Done()
				for j := range 15 {
					s := *socialReq.Social
					s.FlashKey = "k-" + string(rune('a'+(j%3)))
					_ = ctrl.Update(badgeUpdateRequest{Count: (id + j) % 5, Social: &s})
					ctrl.SetDarkMode(j%2 == 0)
					ctrl.TogglePrivacy()
				}
			}(i)
		}
		for range 12 {
			reenter := make(chan struct{})
			dispatch(func() { ctrl.Reapply(); ctrl.RefreshLocale(); ctrl.HidePopover(); close(reenter) })
			waitDone(t, reenter, "deadlock in UI loop main-thread callbacks")
		}

		wg.Wait()
		closedDone := make(chan struct{})
		dispatch(func() { ctrl.Close(); closedOnUI.Store(true); close(closedDone) })
		waitDone(t, closedDone, "Close on UI loop timed out")
		time.Sleep(15 * time.Millisecond)
		close(stopUI)
		waitDone(t, uiDone, "UI loop did not drain cleanly")
		if offUIThread.Load() || postCloseCalls.Load() != 0 {
			t.Fatalf("async UI loop violation: offUIThread=%v postCloseCalls=%d", offUIThread.Load(), postCloseCalls.Load())
		}
	})

	// 4) TogglePrivacy refreshes only popover without re-rendering PNG or touching platform/tray,
	// and is not reverted by a concurrent slow render.
	t.Run("toggle_privacy_lightweight_and_race_safe", func(t *testing.T) {
		var renders, iconCount atomic.Int32
		plat, tray, pop := &fakePlatformDockBadge{}, &fakeTrayBadgeTarget{}, &fakeTrayPopover{}
		ctrl := &wailsBadgeController{
			goos: "darwin", tray: tray, platform: plat, popover: pop,
			applyIconFn: func([]byte) { iconCount.Add(1) },
			renderAvatarFn: func(b []byte, dark bool) ([]byte, error) {
				renders.Add(1)
				return renderTrayAvatarBadgePNG(b, dark)
			},
		}
		defer ctrl.Close()

		if err := ctrl.Update(socialReq); err != nil {
			t.Fatalf("Update: %v", err)
		}
		platN, labelN, tipN, iconN := len(plat.labels), len(tray.labels), len(tray.tooltips), iconCount.Load()
		ctrl.TogglePrivacy()
		pop.mu.Lock()
		lastHide := pop.states[len(pop.states)-1].HidePreview
		pop.mu.Unlock()
		if !lastHide || renders.Load() != 1 || len(plat.labels) != platN || len(tray.labels) != labelN || len(tray.tooltips) != tipN || iconCount.Load() != iconN {
			t.Fatalf("TogglePrivacy extra work: hide=%v renders=%d plat=%d->%d label=%d->%d tip=%d->%d icon=%d->%d",
				lastHide, renders.Load(), platN, len(plat.labels), labelN, len(tray.labels), tipN, len(tray.tooltips), iconN, iconCount.Load())
		}

		started, release := make(chan struct{}), make(chan struct{})
		ctrl.renderAvatarFn = func(b []byte, dark bool) ([]byte, error) {
			close(started)
			<-release
			return renderTrayAvatarBadgePNG(b, dark)
		}
		done := make(chan error, 1)
		go func() { done <- ctrl.Update(socialReq) }()
		<-started
		ctrl.TogglePrivacy() // flips socialReq's HidePreview (false) -> true while slow render is in flight
		close(release)
		if err := <-done; err != nil {
			t.Fatalf("slow Update: %v", err)
		}
		pop.mu.Lock()
		afterSlow := pop.states[len(pop.states)-1].HidePreview
		pop.mu.Unlock()
		if !afterSlow {
			t.Fatal("in-flight slow Update reverted concurrent TogglePrivacy state")
		}
	})
}
