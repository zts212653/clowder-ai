package main

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type desktopBadgeController interface {
	SetCount(count int) error
}

type desktopRichBadgeController interface {
	desktopBadgeController
	Update(req badgeUpdateRequest) error
}

type trayBadgeTarget interface {
	SetLabel(label string)
	SetTooltip(tooltip string)
}

type platformDockBadge interface {
	SetLabel(label string) error
	Close()
}

// formatBadgeLabel formats a non-negative unread count for Dock / taskbar /
// menu-bar badges. Zero or negative values return an empty string (hidden).
func formatBadgeLabel(count int) string {
	if count <= 0 {
		return ""
	}
	if count > 99 {
		return "99+"
	}
	return strconv.Itoa(count)
}

func formatTrayTooltip(count int) string {
	if count <= 0 {
		return "Clowder AI"
	}
	if currentDesktopLocale() == "en" {
		if count == 1 {
			return "Clowder AI · 1 unread"
		}
		return fmt.Sprintf("Clowder AI · %d unread", count)
	}
	return fmt.Sprintf("Clowder AI · %d 条待读", count)
}

func supportsTrayTextBadgeForOS(goos string) bool {
	return goos == "darwin"
}

type wailsBadgeController struct {
	mu             sync.Mutex
	count          int
	workCount      int
	hasState       bool
	closed         bool
	dark           bool
	hasSocial      bool
	social         normalizedTraySocial
	lastFlashedKey string
	flashGen       uint64
	flashing       bool
	steadyIcon     []byte
	iconApplied    []byte

	goos            string
	tray            trayBadgeTarget
	platform        platformDockBadge
	popover         platformTrayPopover
	onPrivacyChange func(hidePreview bool)
	applyIconFn     func(icon []byte)
	flashStepDelay  time.Duration
}

func newWailsBadgeController(win *application.WebviewWindow, tray *application.SystemTray, initialDark bool) *wailsBadgeController {
	c := &wailsBadgeController{
		goos:     runtime.GOOS,
		dark:     initialDark,
		tray:     tray,
		platform: newPlatformDockBadge(win),
		popover:  newPlatformTrayPopover(),
	}
	if tray != nil {
		c.applyIconFn = func(icon []byte) {
			if len(icon) == 0 {
				return
			}
			application.InvokeAsync(func() {
				tray.SetIcon(icon)
			})
		}
	}
	return c
}

func (c *wailsBadgeController) AttachPopover(
	tray *application.SystemTray,
	onSelectTopic func(topicID string),
	onPrivacyChange func(hidePreview bool),
) {
	c.mu.Lock()
	popover := c.popover
	c.onPrivacyChange = onPrivacyChange
	c.mu.Unlock()
	if popover == nil || tray == nil {
		return
	}
	popover.Attach(tray, trayPopoverHooks{
		OnSelectTopic: func(topicID string) {
			if onSelectTopic != nil && topicID != "" {
				onSelectTopic(topicID)
			}
		},
		OnTogglePrivacy: c.TogglePrivacy,
	})
}

func (c *wailsBadgeController) SetCount(count int) error {
	return c.Update(badgeUpdateRequest{Count: count})
}

func (c *wailsBadgeController) Update(req badgeUpdateRequest) error {
	count := max(0, req.Count)
	workCount := count
	if req.WorkCount != nil {
		workCount = max(0, *req.WorkCount)
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	if req.Social == nil && !c.hasSocial && c.hasState && c.count == count && c.workCount == workCount {
		c.mu.Unlock()
		return nil
	}
	c.count = count
	c.workCount = workCount
	c.hasState = true
	if req.Social != nil {
		c.social = sanitizeTraySocialPayload(req.Social, c.dark)
		c.dark = c.social.dark
		c.hasSocial = true
	}
	snap := c.captureApplySnapshotLocked()
	c.mu.Unlock()

	err := c.applySnapshot(snap)
	if err != nil {
		c.mu.Lock()
		if c.count == count && c.workCount == workCount && !c.hasSocial {
			c.hasState = false
		}
		c.mu.Unlock()
	}
	return err
}

func (c *wailsBadgeController) SetDarkMode(dark bool) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.dark = dark
	if c.hasSocial {
		c.social.dark = dark
	}
	snap := c.captureApplySnapshotLocked()
	c.mu.Unlock()

	_ = c.applySnapshot(snap)
}

func (c *wailsBadgeController) TogglePrivacy() {
	c.mu.Lock()
	if c.closed || !c.hasSocial {
		c.mu.Unlock()
		return
	}
	c.social.hidePreview = !c.social.hidePreview
	nextHide := c.social.hidePreview
	cb := c.onPrivacyChange
	popover := c.popover
	state := c.buildPopoverStateLocked()
	c.mu.Unlock()

	if popover != nil {
		popover.Update(state)
	}
	if cb != nil {
		cb(nextHide)
	}
}

func (c *wailsBadgeController) HidePopover() {
	c.mu.Lock()
	popover := c.popover
	c.mu.Unlock()
	if popover != nil {
		popover.Hide()
	}
}

// Reapply re-applies the last non-zero badge state (used on Windows when the
// main window is restored from hidden/tray state so taskbar overlays refresh).
func (c *wailsBadgeController) Reapply() {
	c.mu.Lock()
	if c.closed || !c.hasState || (c.count <= 0 && len(c.social.items) == 0) {
		c.mu.Unlock()
		return
	}
	snap := c.captureApplySnapshotLocked()
	c.mu.Unlock()

	_ = c.applySnapshot(snap)
}

// RefreshLocale refreshes the tray tooltip (and Windows taskbar overlay description)
// after the active desktop locale changes.
func (c *wailsBadgeController) RefreshLocale() {
	c.mu.Lock()
	if c.closed || (!c.hasState && !c.hasSocial) {
		c.mu.Unlock()
		return
	}
	snap := c.captureApplySnapshotLocked()
	c.mu.Unlock()

	_ = c.applySnapshot(snap)
}

func (c *wailsBadgeController) Close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.count = 0
	c.workCount = 0
	c.flashGen++
	c.flashing = false
	platform := c.platform
	popover := c.popover
	c.mu.Unlock()

	if popover != nil {
		popover.Close()
	}
	if platform != nil {
		platform.Close()
	}
}

type badgeApplySnapshot struct {
	count          int
	workCount      int
	dark           bool
	hasSocial      bool
	social         normalizedTraySocial
	popoverState   trayPopoverState
	goos           string
	tray           trayBadgeTarget
	platform       platformDockBadge
	popover        platformTrayPopover
	shouldFlash    bool
	flashGen       uint64
	flashStepDelay time.Duration
}

func (c *wailsBadgeController) buildPopoverStateLocked() trayPopoverState {
	if c.social.mode == traySocialModeOff || len(c.social.items) == 0 {
		return trayPopoverState{
			HidePreview: c.social.hidePreview,
			Dark:        c.dark,
			Locale:      string(currentDesktopLocale()),
		}
	}
	itemsCopy := make([]trayPopoverItem, len(c.social.items))
	copy(itemsCopy, c.social.items)
	return trayPopoverState{
		Items:       itemsCopy,
		TotalUnread: c.social.totalUnread,
		HidePreview: c.social.hidePreview,
		Dark:        c.dark,
		Locale:      string(currentDesktopLocale()),
	}
}

func (c *wailsBadgeController) captureApplySnapshotLocked() badgeApplySnapshot {
	popoverActive := c.hasSocial && c.social.mode != traySocialModeOff && len(c.social.items) > 0
	shouldFlash := false
	if popoverActive {
		if c.social.flashKey != "" && c.social.flashKey != c.lastFlashedKey {
			c.lastFlashedKey = c.social.flashKey
			c.flashGen++
			c.flashing = true
			shouldFlash = true
		}
	} else {
		if c.flashing || c.lastFlashedKey != "" {
			c.flashGen++
			c.flashing = false
			c.lastFlashedKey = ""
		}
	}
	delay := c.flashStepDelay
	if delay <= 0 {
		delay = trayFlashStepInterval
	}
	return badgeApplySnapshot{
		count:          c.count,
		workCount:      c.workCount,
		dark:           c.dark,
		hasSocial:      c.hasSocial,
		social:         c.social,
		popoverState:   c.buildPopoverStateLocked(),
		goos:           c.goos,
		tray:           c.tray,
		platform:       c.platform,
		popover:        c.popover,
		shouldFlash:    shouldFlash,
		flashGen:       c.flashGen,
		flashStepDelay: delay,
	}
}

func (c *wailsBadgeController) applySnapshot(snap badgeApplySnapshot) error {
	popoverActive := snap.hasSocial && snap.social.mode != traySocialModeOff && len(snap.social.items) > 0
	var err error
	if snap.platform != nil {
		err = snap.platform.SetLabel(formatBadgeLabel(snap.count))
	}
	if snap.tray != nil {
		if supportsTrayTextBadgeForOS(snap.goos) {
			snap.tray.SetLabel(formatBadgeLabel(snap.workCount))
		}
		if popoverActive && snap.goos == "windows" {
			// Suppress standard single-line Windows tooltip while the rich unread popover owns hover.
			snap.tray.SetTooltip("")
		} else if popoverActive {
			snap.tray.SetTooltip(formatTraySocialTooltip(snap.workCount, snap.social.totalUnread))
		} else {
			snap.tray.SetTooltip(formatTrayTooltip(snap.count))
		}
	}
	if snap.popover != nil {
		snap.popover.Update(snap.popoverState)
		if !popoverActive {
			snap.popover.Hide()
		}
	}
	if snap.hasSocial {
		c.applyTraySocialIcons(snap, popoverActive)
	} else if snap.tray != nil {
		// Theme toggle before any social state arrives still refreshes the base icon cleanly.
		c.setTrayIconIfChanged(trayIconForTheme(snap.dark))
	}
	return err
}

func (c *wailsBadgeController) applyTraySocialIcons(snap badgeApplySnapshot, popoverActive bool) {
	baseIcon := trayIconForTheme(snap.dark)
	if !popoverActive {
		c.mu.Lock()
		c.steadyIcon = baseIcon
		c.mu.Unlock()
		c.setTrayIconIfChanged(baseIcon)
		return
	}

	var steadyIcon, flashPrimary []byte
	if snap.social.mode == traySocialModeAvatar && len(snap.social.items) > 0 && len(snap.social.items[0].IconPNG) > 0 {
		if rendered, renderErr := renderTrayAvatarBadgePNG(snap.social.items[0].IconPNG, snap.dark); renderErr == nil {
			steadyIcon = rendered
			flashPrimary = rendered
		}
	}
	if len(steadyIcon) == 0 {
		if rendered, renderErr := renderTrayDotBadgePNG(baseIcon, snap.dark, false); renderErr == nil {
			steadyIcon = rendered
		} else {
			steadyIcon = baseIcon
		}
		if snap.social.mode == traySocialModeDot {
			if pulsed, pulseErr := renderTrayDotBadgePNG(baseIcon, snap.dark, true); pulseErr == nil {
				flashPrimary = pulsed
			}
		}
		if len(flashPrimary) == 0 {
			flashPrimary = steadyIcon
		}
	}

	c.mu.Lock()
	c.steadyIcon = steadyIcon
	isFlashing := c.flashing
	currentGen := c.flashGen
	c.mu.Unlock()

	if snap.shouldFlash && snap.flashGen == currentGen {
		c.setTrayIconIfChanged(flashPrimary)
		go c.runTrayFlashSequence(snap.flashGen, snap.flashStepDelay, flashPrimary, baseIcon)
		return
	}
	if !isFlashing {
		c.setTrayIconIfChanged(steadyIcon)
	}
}

func (c *wailsBadgeController) runTrayFlashSequence(gen uint64, stepDelay time.Duration, primaryIcon, altIcon []byte) {
	// Flash twice: primary (already shown at t=0) -> alt -> primary -> alt -> steady.
	frames := [][]byte{altIcon, primaryIcon, altIcon}
	for _, frame := range frames {
		timer := time.NewTimer(stepDelay)
		<-timer.C
		c.mu.Lock()
		stillValid := !c.closed && c.flashGen == gen
		c.mu.Unlock()
		if !stillValid {
			return
		}
		c.setTrayIconIfChanged(frame)
	}
	timer := time.NewTimer(stepDelay)
	<-timer.C
	c.mu.Lock()
	if c.closed || c.flashGen != gen {
		c.mu.Unlock()
		return
	}
	c.flashing = false
	finalIcon := c.steadyIcon
	c.mu.Unlock()
	if len(finalIcon) > 0 {
		c.setTrayIconIfChanged(finalIcon)
	}
}

func (c *wailsBadgeController) setTrayIconIfChanged(icon []byte) {
	if len(icon) == 0 {
		return
	}
	c.mu.Lock()
	if bytes.Equal(c.iconApplied, icon) {
		c.mu.Unlock()
		return
	}
	c.iconApplied = icon
	fn := c.applyIconFn
	tray := c.tray
	c.mu.Unlock()

	if fn != nil {
		fn(icon)
		return
	}
	if target, ok := tray.(trayIconTarget); ok && target != nil {
		target.SetIcon(icon)
	}
}

func applyBadgeState(count int, goos string, platform platformDockBadge, tray trayBadgeTarget) error {
	label := formatBadgeLabel(count)
	var err error
	if platform != nil {
		err = platform.SetLabel(label)
	}
	if tray != nil {
		if supportsTrayTextBadgeForOS(goos) {
			tray.SetLabel(label)
		}
		tray.SetTooltip(formatTrayTooltip(count))
	}
	return err
}

// Glyph paths use a 12 by 20 centreline grid. Curves are quadratic Beziers.
var badgePaths = map[rune][]float64{
	'0': {6, 0, 0, 0, 0, 10, 0, 20, 6, 20, 12, 20, 12, 10, 12, 0, 6, 0},
	'1': {2, 4, 5, 2, 8, 0, 8, 10, 8, 20},
	'2': {0, 4, 2, 0, 6, 0, 12, 0, 12, 5, 12, 9, 0, 20, 6, 20, 12, 20},
	'3': {0, 2, 11, -4, 11, 5, 11, 10, 5, 10, 12, 10, 12, 15, 12, 23, 0, 18},
	'4': {10, 20, 10, 10, 10, 0, 5, 7, 0, 14, 6, 14, 13, 14},
	'5': {11, 0, 6, 0, 1, 0, 1, 4, 0, 9, 12, 5, 12, 14, 12, 23, 0, 19},
	'6': {10, 0, 0, 1, 0, 13, 0, 20, 6, 20, 12, 20, 12, 14, 12, 5, 0, 11},
	'7': {0, 0, 6, 0, 12, 0, 7, 10, 3, 20},
	'8': {6, 10, 1, 9, 1, 5, 1, 0, 6, 0, 11, 0, 11, 5, 11, 9, 6, 10, 0, 11, 0, 15, 0, 20, 6, 20, 12, 20, 12, 15, 12, 11, 6, 10},
	'9': {2, 20, 12, 19, 12, 7, 12, 0, 6, 0, 0, 0, 0, 6, 0, 15, 12, 9},
}

type badgeStroke struct{ x, y, dx, dy float64 }

func badgeDigit(ch rune, cx, height float64) []badgeStroke {
	path := badgePaths[ch]
	var lines []badgeStroke
	for i := 2; i < len(path); i += 4 {
		x, y := path[i-2], path[i-1]
		for step := 1; step <= 8; step++ {
			t := float64(step) / 8
			u := 1 - t
			a := u*u*path[i-2] + 2*u*t*path[i] + t*t*path[i+2]
			b := u*u*path[i-1] + 2*u*t*path[i+1] + t*t*path[i+3]
			if x != a || y != b {
				scale := height / 20
				lines = append(lines, badgeStroke{cx + (x-6)*scale, 32 + (y-10)*scale, (a - x) * scale, (b - y) * scale})
			}
			x, y = a, b
		}
	}
	return lines
}

func renderBadgePNG(label string) ([]byte, error) {
	radius, half, height, width, spacing := 29., 0., 32., 5.8, 0.
	if len(label) == 2 {
		radius, half, height, width, spacing = 25, 6, 26.5, 4.8, 20
	}
	if label == "99+" {
		radius, half, height, width, spacing = 23, 9, 22, 4, 17
	}
	var lines []badgeStroke
	for i, ch := range label {
		if ch == '+' {
			lines = append(lines, badgeStroke{45.75, 26, 10.5, 0}, badgeStroke{51, 20.75, 0, 10.5})
			continue
		}
		cx := 32 + (float64(i)-float64(len(label)-1)/2)*spacing
		if ch == '1' {
			cx -= height / 12
		}
		lines = append(lines, badgeDigit(ch, cx, height-width)...)
	}
	img := image.NewNRGBA(image.Rect(0, 0, 64, 64))
	for y := range 64 {
		for x := range 64 {
			var alpha, red float64
			for sample := range 16 {
				px := float64(x) + (float64(sample%4)+.5)/4
				py := float64(y) + (float64(sample/4)+.5)/4
				d := math.Hypot(max(0, math.Abs(px-32)-half), py-32) - radius
				if d > 0 {
					continue
				}
				if d > -3 {
					alpha += .86
					continue
				}
				alpha++
				red++
				for _, l := range lines {
					dx, dy := px-l.x, py-l.y
					t := min(1, max(0, (dx*l.dx+dy*l.dy)/(l.dx*l.dx+l.dy*l.dy)))
					dx -= t * l.dx
					dy -= t * l.dy
					if dx*dx+dy*dy <= width*width/4 {
						red--
						break
					}
				}
			}
			if alpha > 0 {
				channel := func(c float64) uint8 { return uint8(math.Round(255 - (255-c)*red/alpha)) }
				img.SetNRGBA(x, y, color.NRGBA{channel(196), channel(43), channel(28), uint8(math.Round(alpha * 255 / 16))})
			}
		}
	}
	var buf bytes.Buffer
	err := png.Encode(&buf, img)
	return buf.Bytes(), err
}

// smallBadgePNG filters the source before Windows can rescale it. Use a
// common integer grid so fractional pixel overlaps at 125% and 150% are exact.
func smallBadgePNG(data []byte, w, h int) ([]byte, error) {
	src, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	sw, sh := src.Bounds().Dx(), src.Bounds().Dy()
	if w <= 0 || h <= 0 || w > sw || h > sh || (w == sw && h == sh) {
		return data, nil
	}
	dst := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := range h {
		top, bottom := y*sh, (y+1)*sh
		for x := range w {
			left, right := x*sw, (x+1)*sw
			var r, g, b, a int64
			for sy := top / h; sy*h < bottom; sy++ {
				dy := min(bottom, (sy+1)*h) - max(top, sy*h)
				for sx := left / w; sx*w < right; sx++ {
					dx := min(right, (sx+1)*w) - max(left, sx*w)
					weight := int64(dx * dy)
					// RGBA returns 16-bit alpha-premultiplied channels.
					cr, cg, cb, ca := src.At(sx, sy).RGBA()
					r += int64(cr) * weight
					g += int64(cg) * weight
					b += int64(cb) * weight
					a += int64(ca) * weight
				}
			}
			if a != 0 {
				channel := func(v int64) uint8 { return uint8((v*255 + a/2) / a) }
				area := int64(sw*sh) * 257
				dst.SetNRGBA(x, y, color.NRGBA{channel(r), channel(g), channel(b), uint8((a + area/2) / area)})
			}
		}
	}
	var buf bytes.Buffer
	err = png.Encode(&buf, dst)
	return buf.Bytes(), err
}
