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
	"sync/atomic"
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
	mu              sync.Mutex
	seq             uint64
	count           int
	hasState        bool
	closed          atomic.Bool
	dark            bool
	hasSocial       bool
	social          normalizedTraySocial
	flashGen        uint64
	flashing        bool
	flashShowingAlt bool
	flashStop       chan struct{}
	flashPrimary    []byte
	flashAlt        []byte
	steadyIcon      []byte
	iconApplied     []byte

	// Pending single-flight projections drained outside c.mu so holding c.mu
	// never blocks on OS UI main-thread InvokeSync or external callbacks.
	effectsFlushing  bool
	platDirty        bool
	platLabel        string
	platSeq          uint64
	popHasState      bool
	popState         trayPopoverState
	popHide          bool
	trayFlushing     bool
	trayLabelDirty   bool
	trayLabel        string
	trayTooltipDirty bool
	trayTooltip      string
	trayIconDirty    bool
	trayIcon         []byte

	goos            string
	tray            trayBadgeTarget
	platform        platformDockBadge
	popover         platformTrayPopover
	onPrivacyChange func(hidePreview bool)
	dispatchTrayFn  func(fn func())
	applyIconFn     func(icon []byte)
	renderAvatarFn  func(avatarBytes []byte, dark bool) ([]byte, error)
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
		// SystemTray.SetLabel/SetTooltip/SetIcon call application.InvokeSync internally;
		// dispatch all tray mutations asynchronously onto the UI main thread so background
		// callers never block on or deadlock against main-thread badge callbacks.
		c.dispatchTrayFn = application.InvokeAsync
	}
	return c
}

func (c *wailsBadgeController) AttachPopover(
	tray *application.SystemTray,
	onSelectTopic func(topicID string),
	onPrivacyChange func(hidePreview bool),
) {
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return
	}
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

	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return nil
	}
	if req.Social == nil && !c.hasSocial && c.hasState && c.count == count {
		c.mu.Unlock()
		return nil
	}
	c.count = count
	c.hasState = true
	if req.Social != nil {
		c.social = sanitizeTraySocialPayload(req.Social, c.dark)
		c.dark = c.social.dark
		c.hasSocial = true
	}
	snap := c.captureApplySnapshotLocked()
	c.mu.Unlock()

	return c.applySnapshot(snap)
}

func (c *wailsBadgeController) SetDarkMode(dark bool) {
	c.mu.Lock()
	if c.closed.Load() {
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
	if c.closed.Load() || !c.hasSocial {
		c.mu.Unlock()
		return
	}
	c.social.hidePreview = !c.social.hidePreview
	nextHide := c.social.hidePreview
	cb := c.onPrivacyChange
	popoverActive := c.social.mode != traySocialModeOff && len(c.social.items) > 0
	var runEffects bool
	if c.popover != nil {
		c.popState = c.buildPopoverStateLocked()
		c.popHasState = true
		c.popHide = !popoverActive
		runEffects = !c.effectsFlushing
		if runEffects {
			c.effectsFlushing = true
		}
	}
	c.mu.Unlock()

	if runEffects {
		_ = c.drainEffects()
	}
	if cb != nil {
		cb(nextHide)
	}
}

func (c *wailsBadgeController) HidePopover() {
	c.mu.Lock()
	if c.closed.Load() || c.popover == nil {
		c.mu.Unlock()
		return
	}
	c.popHide = true
	runEffects := !c.effectsFlushing
	if runEffects {
		c.effectsFlushing = true
	}
	c.mu.Unlock()

	if runEffects {
		_ = c.drainEffects()
	}
}

// Reapply re-applies the last non-zero badge state (used on Windows when the
// main window is restored from hidden/tray state so taskbar overlays refresh).
func (c *wailsBadgeController) Reapply() {
	c.mu.Lock()
	if c.closed.Load() || !c.hasState || (c.count <= 0 && len(c.social.items) == 0) {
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
	if c.closed.Load() || (!c.hasState && !c.hasSocial) {
		c.mu.Unlock()
		return
	}
	snap := c.captureApplySnapshotLocked()
	c.mu.Unlock()

	_ = c.applySnapshot(snap)
}

func (c *wailsBadgeController) Close() {
	c.mu.Lock()
	if c.closed.Load() {
		c.mu.Unlock()
		return
	}
	c.closed.Store(true)
	c.count = 0
	c.seq++
	c.stopFlashLocked()
	c.platDirty, c.popHasState, c.popHide = false, false, false
	c.trayLabelDirty, c.trayTooltipDirty, c.trayIconDirty = false, false, false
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
	seq            uint64
	count          int
	dark           bool
	hasSocial      bool
	social         normalizedTraySocial
	goos           string
	flashStepDelay time.Duration
	renderAvatarFn func(avatarBytes []byte, dark bool) ([]byte, error)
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
	c.seq++
	delay := c.flashStepDelay
	if delay <= 0 {
		delay = trayFlashStepInterval
	}
	return badgeApplySnapshot{
		seq:            c.seq,
		count:          c.count,
		dark:           c.dark,
		hasSocial:      c.hasSocial,
		social:         c.social,
		goos:           c.goos,
		flashStepDelay: delay,
		renderAvatarFn: c.renderAvatarFn,
	}
}

func renderTraySocialIcons(snap badgeApplySnapshot, popoverActive bool) (baseIcon, steadyIcon, flashPrimary, flashAlt []byte) {
	baseIcon = trayIconForTheme(snap.dark)
	if !popoverActive {
		return baseIcon, baseIcon, baseIcon, baseIcon
	}
	renderAvatar := snap.renderAvatarFn
	if renderAvatar == nil {
		renderAvatar = renderTrayAvatarBadgePNG
	}
	if snap.social.mode == traySocialModeAvatar && len(snap.social.items) > 0 && len(snap.social.items[0].IconPNG) > 0 {
		if rendered, renderErr := renderAvatar(snap.social.items[0].IconPNG, snap.dark); renderErr == nil && len(rendered) > 0 {
			alt := blankTrayIconPNG()
			if len(alt) == 0 {
				alt = baseIcon
			}
			return baseIcon, rendered, rendered, alt
		}
	}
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
	flashAlt = baseIcon
	if snap.social.mode == traySocialModeAvatar {
		if blank := blankTrayIconPNG(); len(blank) > 0 {
			flashAlt = blank
		}
	}
	return baseIcon, steadyIcon, flashPrimary, flashAlt
}

func (c *wailsBadgeController) applySnapshot(snap badgeApplySnapshot) error {
	popoverActive := snap.hasSocial && snap.social.mode != traySocialModeOff && len(snap.social.items) > 0
	var baseIcon, steadyIcon, flashPrimary, flashAlt []byte
	if snap.hasSocial {
		baseIcon, steadyIcon, flashPrimary, flashAlt = renderTraySocialIcons(snap, popoverActive)
	} else {
		baseIcon = trayIconForTheme(snap.dark)
	}

	c.mu.Lock()
	if c.closed.Load() || c.seq != snap.seq {
		c.mu.Unlock()
		return nil
	}

	label := formatBadgeLabel(snap.count)
	if c.platform != nil {
		c.platLabel = label
		c.platSeq = snap.seq
		c.platDirty = true
	}
	if c.popover != nil {
		c.popState = c.buildPopoverStateLocked()
		c.popHasState = true
		c.popHide = !popoverActive
	}
	runEffects := (c.platDirty || c.popHasState || c.popHide) && !c.effectsFlushing
	if runEffects {
		c.effectsFlushing = true
	}

	if c.tray != nil {
		if supportsTrayTextBadgeForOS(snap.goos) {
			c.trayLabel = label
			c.trayLabelDirty = true
		}
		if popoverActive && snap.goos == "windows" {
			// Suppress standard single-line Windows tooltip while the rich unread popover owns hover.
			c.trayTooltip = ""
		} else if popoverActive {
			c.trayTooltip = formatTraySocialTooltip(snap.count, snap.social.totalUnread)
		} else {
			c.trayTooltip = formatTrayTooltip(snap.count)
		}
		c.trayTooltipDirty = true
	}

	var startFlash bool
	var flashGen uint64
	var flashStop chan struct{}
	if !snap.hasSocial {
		if c.tray != nil {
			// Theme toggle before any social state arrives still refreshes the base icon cleanly.
			c.queueTrayIconLocked(baseIcon)
		}
	} else {
		c.steadyIcon = steadyIcon
		shouldFlash := popoverActive && snap.social.flashKey != ""
		if !shouldFlash {
			c.stopFlashLocked()
			c.queueTrayIconLocked(steadyIcon)
		} else {
			c.flashPrimary = flashPrimary
			c.flashAlt = flashAlt
			if !c.flashing {
				c.flashGen++
				c.flashing = true
				c.flashShowingAlt = false
				flashGen = c.flashGen
				flashStop = make(chan struct{})
				c.flashStop = flashStop
				startFlash = true
				c.queueTrayIconLocked(flashPrimary)
			} else if c.flashShowingAlt {
				c.queueTrayIconLocked(c.flashAlt)
			} else {
				c.queueTrayIconLocked(c.flashPrimary)
			}
		}
	}
	runTray := c.claimTrayFlushLocked()
	c.mu.Unlock()

	var err error
	if runEffects {
		err = c.drainEffects()
	}
	if runTray {
		c.dispatchTray()
	}
	if startFlash {
		go c.runTrayFlashLoop(flashGen, flashStop, snap.flashStepDelay)
	}
	return err
}

func (c *wailsBadgeController) stopFlashLocked() {
	if c.flashStop != nil {
		close(c.flashStop)
		c.flashStop = nil
	}
	if c.flashing {
		c.flashGen++
		c.flashing = false
		c.flashShowingAlt = false
	}
}

func (c *wailsBadgeController) drainEffects() error {
	var lastErr error
	for {
		c.mu.Lock()
		if c.closed.Load() || (!c.platDirty && !c.popHasState && !c.popHide) {
			c.platDirty, c.popHasState, c.popHide = false, false, false
			c.effectsFlushing = false
			c.mu.Unlock()
			return lastErr
		}
		plat, pop := c.platform, c.popover
		doPlat, platLabel, platSeq := c.platDirty && plat != nil, c.platLabel, c.platSeq
		doPopUpdate, popState, doPopHide := c.popHasState && pop != nil, c.popState, c.popHide && pop != nil
		c.platDirty, c.popHasState, c.popHide = false, false, false
		c.mu.Unlock()

		if doPlat {
			if err := plat.SetLabel(platLabel); err != nil {
				lastErr = err
				c.mu.Lock()
				if !c.closed.Load() && c.seq == platSeq && !c.hasSocial {
					c.hasState = false
				}
				c.mu.Unlock()
			}
		}
		if c.closed.Load() {
			continue
		}
		if doPopUpdate {
			pop.Update(popState)
		}
		if doPopHide && !c.closed.Load() {
			pop.Hide()
		}
	}
}

func (c *wailsBadgeController) queueTrayIconLocked(icon []byte) {
	if len(icon) == 0 || (c.tray == nil && c.applyIconFn == nil) {
		return
	}
	if !c.trayIconDirty && bytes.Equal(c.iconApplied, icon) {
		return
	}
	c.trayIcon = icon
	c.trayIconDirty = true
}

func (c *wailsBadgeController) claimTrayFlushLocked() bool {
	if c.trayFlushing || (c.tray == nil && c.applyIconFn == nil) {
		return false
	}
	if !c.trayLabelDirty && !c.trayTooltipDirty && !c.trayIconDirty {
		return false
	}
	c.trayFlushing = true
	return true
}

func (c *wailsBadgeController) dispatchTray() {
	if c.dispatchTrayFn != nil {
		c.dispatchTrayFn(c.drainTray)
		return
	}
	c.drainTray()
}

func (c *wailsBadgeController) drainTray() {
	for {
		c.mu.Lock()
		if c.closed.Load() || (c.tray == nil && c.applyIconFn == nil) ||
			(!c.trayLabelDirty && !c.trayTooltipDirty && !c.trayIconDirty) {
			c.trayLabelDirty, c.trayTooltipDirty, c.trayIconDirty = false, false, false
			c.trayFlushing = false
			c.mu.Unlock()
			return
		}
		tray, applyIconFn := c.tray, c.applyIconFn
		setLabel, label := c.trayLabelDirty && tray != nil, c.trayLabel
		setTooltip, tooltip := c.trayTooltipDirty && tray != nil, c.trayTooltip
		var icon []byte
		if c.trayIconDirty && len(c.trayIcon) > 0 && !bytes.Equal(c.iconApplied, c.trayIcon) {
			icon = c.trayIcon
			c.iconApplied = icon
		}
		c.trayLabelDirty, c.trayTooltipDirty, c.trayIconDirty = false, false, false
		c.mu.Unlock()

		if setLabel {
			tray.SetLabel(label)
		}
		if c.closed.Load() {
			continue
		}
		if setTooltip {
			tray.SetTooltip(tooltip)
		}
		if len(icon) > 0 && !c.closed.Load() {
			if applyIconFn != nil {
				applyIconFn(icon)
			} else if target, ok := tray.(trayIconTarget); ok && target != nil {
				target.SetIcon(icon)
			}
		}
	}
}

func (c *wailsBadgeController) runTrayFlashLoop(gen uint64, stop <-chan struct{}, stepDelay time.Duration) {
	ticker := time.NewTicker(stepDelay)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
		}
		c.mu.Lock()
		if c.closed.Load() || c.flashGen != gen || !c.flashing {
			c.mu.Unlock()
			return
		}
		c.flashShowingAlt = !c.flashShowingAlt
		frame := c.flashPrimary
		if c.flashShowingAlt {
			frame = c.flashAlt
		}
		c.queueTrayIconLocked(frame)
		runTray := c.claimTrayFlushLocked()
		c.mu.Unlock()
		if runTray {
			c.dispatchTray()
		}
	}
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
