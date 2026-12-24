package main

import (
	"fmt"
	"net"
	"net/url"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type quickBrowserDockedLayout struct {
	NextMain     application.Rect
	Browser      application.Rect
	MainAdjusted bool
	Docked       bool
}

// computeQuickBrowserDockedLayout places the Quick Browser immediately to the
// right of the main window (macOS WeChat side-by-side style), matching its top
// Y and height. When space to the right is insufficient, it shifts or shrinks
// the main window within the active screen's work area so the two windows never
// overlap.
func computeQuickBrowserDockedLayout(
	main application.Rect,
	work application.Rect,
	preferredBrowserW int,
	mainMinW int,
	browserMinW int,
	gap int,
) quickBrowserDockedLayout {
	if work.Width <= 0 || work.Height <= 0 || main.Width <= 0 || main.Height <= 0 {
		return computeQuickBrowserFallbackDockedLayout(main, preferredBrowserW, gap)
	}

	targetW := resolveQuickBrowserTargetWidth(work.Width, preferredBrowserW, browserMinW)
	y, h := clampQuickBrowserVerticalSpan(main, work)
	workRight := work.X + work.Width
	availRight := workRight - (main.X + main.Width + gap)

	// Case 1: Enough room to the right of main without touching main at all.
	if availRight >= targetW {
		return quickBrowserDockedLayout{
			NextMain: main,
			Browser:  application.Rect{X: main.X + main.Width + gap, Y: y, Width: targetW, Height: h},
			Docked:   true,
		}
	}

	// Case 2: Both windows fit at full width if main shifts left inside work area.
	if main.Width+gap+targetW <= work.Width {
		nextMainX := workRight - targetW - gap - main.Width
		if nextMainX < work.X {
			nextMainX = work.X
		}
		nextMain := application.Rect{X: nextMainX, Y: y, Width: main.Width, Height: h}
		return quickBrowserDockedLayout{
			NextMain:     nextMain,
			Browser:      application.Rect{X: nextMain.X + nextMain.Width + gap, Y: y, Width: targetW, Height: h},
			MainAdjusted: nextMain != main,
			Docked:       true,
		}
	}

	// Case 3: Main is wide (e.g. near full-screen width); smoothly split work
	// area between main (>= mainMinW) and browser (>= browserMinW).
	if mainMinW+gap+browserMinW <= work.Width {
		browserW := targetW
		if maxBrowserW := work.Width - mainMinW - gap; browserW > maxBrowserW {
			browserW = maxBrowserW
		}
		if browserW < browserMinW {
			browserW = browserMinW
		}
		nextMain := application.Rect{X: work.X, Y: y, Width: work.Width - gap - browserW, Height: h}
		return quickBrowserDockedLayout{
			NextMain:     nextMain,
			Browser:      application.Rect{X: nextMain.X + nextMain.Width + gap, Y: y, Width: browserW, Height: h},
			MainAdjusted: nextMain != main,
			Docked:       true,
		}
	}

	// Case 4: Ultra-narrow display fallback — keep browser on the right edge of work area.
	browserW := browserMinW
	if browserW > work.Width {
		browserW = work.Width
	}
	return quickBrowserDockedLayout{
		NextMain: main,
		Browser:  application.Rect{X: workRight - browserW, Y: y, Width: browserW, Height: h},
		Docked:   false,
	}
}

func computeQuickBrowserFallbackDockedLayout(main application.Rect, preferredBrowserW, gap int) quickBrowserDockedLayout {
	w := preferredBrowserW
	if w <= 0 {
		w = quickBrowserDefaultW
	}
	h := main.Height
	if h <= 0 {
		h = quickBrowserDefaultH
	}
	return quickBrowserDockedLayout{
		NextMain: main,
		Browser:  application.Rect{X: main.X + main.Width + gap, Y: main.Y, Width: w, Height: h},
		Docked:   true,
	}
}

func resolveQuickBrowserTargetWidth(workWidth, preferredBrowserW, browserMinW int) int {
	targetW := preferredBrowserW
	if targetW <= 0 {
		targetW = (workWidth * 38) / 100
		if targetW < quickBrowserMinAutoW {
			targetW = quickBrowserMinAutoW
		}
		if targetW > quickBrowserMaxAutoW {
			targetW = quickBrowserMaxAutoW
		}
	}
	if targetW < browserMinW {
		targetW = browserMinW
	}
	return targetW
}

func clampQuickBrowserVerticalSpan(main, work application.Rect) (int, int) {
	y := main.Y
	h := main.Height
	if h > work.Height {
		h = work.Height
	}
	if h < quickBrowserMinH {
		h = quickBrowserMinH
	}
	if y < work.Y {
		y = work.Y
	}
	if y+h > work.Y+work.Height {
		y = work.Y + work.Height - h
	}
	return y, h
}

func approxEqualRect(a, b application.Rect, tol int) bool {
	abs := func(v int) int {
		if v < 0 {
			return -v
		}
		return v
	}
	return abs(a.X-b.X) <= tol &&
		abs(a.Y-b.Y) <= tol &&
		abs(a.Width-b.Width) <= tol &&
		abs(a.Height-b.Height) <= tol
}

// applyWindowRect sets size BEFORE position so macOS Cocoa's bottom-left frame
// anchoring aligns top-left Y and height identically with the companion window.
func applyWindowRect(w *application.WebviewWindow, r application.Rect) {
	if w == nil || r.Width <= 0 || r.Height <= 0 {
		return
	}
	w.SetSize(r.Width, r.Height)
	w.SetPosition(r.X, r.Y)
}

func workAreaForWindow(w *application.WebviewWindow) application.Rect {
	if w == nil {
		return application.Rect{}
	}
	if sc, err := w.GetScreen(); err == nil && sc != nil {
		if sc.WorkArea.Width > 0 && sc.WorkArea.Height > 0 {
			return sc.WorkArea
		}
		if sc.Bounds.Width > 0 && sc.Bounds.Height > 0 {
			return sc.Bounds
		}
	}
	return application.Rect{}
}

func screenBoundsForWindow(w *application.WebviewWindow) application.Rect {
	if w == nil {
		return application.Rect{}
	}
	if sc, err := w.GetScreen(); err == nil && sc != nil {
		if sc.Bounds.Width > 0 && sc.Bounds.Height > 0 {
			return sc.Bounds
		}
		if sc.WorkArea.Width > 0 && sc.WorkArea.Height > 0 {
			return sc.WorkArea
		}
	}
	return application.Rect{}
}

// computeQuickBrowserFullscreenLayout places the Quick Browser cleanly as a
// right-side floating panel inside a macOS/Windows Fullscreen Space without
// covering the left chat pane or forcing the app out of fullscreen.
func computeQuickBrowserFullscreenLayout(
	screen application.Rect,
	preferredBrowserW int,
	browserMinW int,
) application.Rect {
	const inset = 12
	if screen.Width <= 0 || screen.Height <= 0 {
		return application.Rect{X: 120, Y: 40, Width: quickBrowserDefaultW, Height: quickBrowserDefaultH}
	}
	maxW := (screen.Width * 75) / 100
	if maxW < browserMinW {
		maxW = screen.Width - inset*2
	}
	w := preferredBrowserW
	if w <= 0 {
		w = (screen.Width * 44) / 100
		if w < 520 {
			w = 520
		}
		if w > 760 {
			w = 760
		}
	}
	if w < browserMinW {
		w = browserMinW
	}
	if w > maxW {
		w = maxW
	}
	h := screen.Height - inset*2
	if h < quickBrowserMinH {
		h = screen.Height
	}
	x := screen.X + screen.Width - w - inset
	if x < screen.X+inset {
		x = screen.X + inset
	}
	y := screen.Y + inset
	return application.Rect{X: x, Y: y, Width: w, Height: h}
}

func buildQuickBrowserWindowOptionsForOS(
	goos string,
	initialURL string,
	appear desktopWindowAppearance,
	nonce string,
	overlayJS string,
	keyBindings map[string]func(window application.Window),
) application.WebviewWindowOptions {
	bg := application.NewRGB(245, 241, 234)
	if r, g, b, err := parseHexRGB(appear.BackgroundColor); err == nil {
		bg = application.NewRGB(r, g, b)
	} else if appear.Dark {
		bg = application.NewRGB(28, 27, 25)
	}

	opts := application.WebviewWindowOptions{
		Name:             quickBrowserWindowName,
		Title:            formatQuickBrowserTitle("", initialURL),
		Width:            quickBrowserDefaultW,
		Height:           quickBrowserDefaultH,
		MinWidth:         quickBrowserMinW,
		MinHeight:        quickBrowserMinH,
		Frameless:        supportsCustomTitlebarForOS(goos),
		BackgroundColour: bg,
		Mac: application.MacWindow{
			CornerType: application.MacWindowCornerTypeRounded,
			// Use NSPanel + FullScreenAuxiliary|MoveToActiveSpace so opening the
			// Quick Browser while the main window is in a macOS Fullscreen Space
			// overlays cleanly in the active Space instead of triggering a black
			// FullScreenPrimary Space transition.
			WindowClass:        application.MacWindowClassPanel,
			CollectionBehavior: application.MacWindowCollectionBehaviorMoveToActiveSpace | application.MacWindowCollectionBehaviorFullScreenAuxiliary,
		},
		Windows: application.WindowsWindow{
			Theme:                             application.SystemDefault,
			DisableFramelessWindowDecorations: false,
			NonClientRegionSupport:            true,
		},
		JS:          overlayJS + "\n" + buildQuickBrowserThemeSyncJS(appear),
		KeyBindings: keyBindings,
	}
	if initialURL != "" {
		opts.URL = initialURL
	} else {
		opts.HTML = buildQuickBrowserStartPageHTML(nonce, goos == "darwin", appear, true)
	}
	return opts
}

// normalizeQuickBrowserURL accepts either a full http(s) URL or a shorthand
// address typed by the user (e.g. "github.com/org/repo" or "localhost:3000")
// and returns a validated http/https URL. Unsafe schemes are rejected.
func normalizeQuickBrowserURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("URL is empty")
	}
	if len(trimmed) > quickBrowserMaxURLLen {
		return "", fmt.Errorf("URL exceeds maximum length")
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("URL contains control characters")
		}
	}

	candidate := trimmed
	if !strings.Contains(candidate, "://") {
		// Reject explicit non-http(s) schemes like javascript:, data:, file:, mailto:.
		if colon := strings.IndexByte(candidate, ':'); colon > 0 {
			prefix := strings.ToLower(candidate[:colon])
			if isLikelyScheme(prefix) && !looksLikeHostPort(candidate, colon) {
				return "", fmt.Errorf("unsupported URL scheme %q", prefix)
			}
		}
		if prefersHTTPForShorthand(candidate) {
			candidate = "http://" + candidate
		} else {
			candidate = "https://" + candidate
		}
	}

	parsed, err := url.Parse(candidate)
	if err != nil {
		return "", fmt.Errorf("invalid URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("unsupported URL scheme %q", parsed.Scheme)
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return "", fmt.Errorf("URL host is empty")
	}
	// Delegate final safety checks to opener.ValidateURL so both paths enforce identical rules.
	safe, err := opener.ValidateURL(parsed.String())
	if err != nil {
		return "", err
	}
	return safe, nil
}

func isLikelyScheme(prefix string) bool {
	if prefix == "" {
		return false
	}
	for i, r := range prefix {
		isLetter := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z')
		isDigit := r >= '0' && r <= '9'
		if i == 0 {
			if !isLetter {
				return false
			}
			continue
		}
		if !isLetter && !isDigit && r != '+' && r != '-' && r != '.' {
			return false
		}
	}
	return true
}

// looksLikeHostPort returns true when the substring after ':' begins with a
// TCP port number (e.g. "localhost:3000/path" or "127.0.0.1:8080").
func looksLikeHostPort(s string, colon int) bool {
	rest := s[colon+1:]
	if rest == "" {
		return false
	}
	digits := 0
	for i := 0; i < len(rest); i++ {
		c := rest[i]
		if c >= '0' && c <= '9' {
			digits++
			continue
		}
		if c == '/' || c == '?' || c == '#' {
			break
		}
		return false
	}
	return digits > 0 && digits <= 5
}

func prefersHTTPForShorthand(hostPath string) bool {
	host := hostPath
	if idx := strings.IndexAny(host, "/?#"); idx >= 0 {
		host = host[:idx]
	}
	lower := strings.ToLower(host)
	if lower == "localhost" || strings.HasPrefix(lower, "localhost:") || strings.HasPrefix(lower, "[::1]") {
		return true
	}
	bareHost := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		bareHost = h
	}
	ip := net.ParseIP(strings.Trim(bareHost, "[]"))
	if ip == nil {
		return false
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast()
}

func formatQuickBrowserTitle(pageTitle, pageURL string) string {
	title := strings.TrimSpace(pageTitle)
	host := ""
	if u, err := url.Parse(strings.TrimSpace(pageURL)); err == nil && u.Host != "" {
		host = u.Host
	}
	if title != "" {
		runes := []rune(title)
		if len(runes) > 72 {
			title = string(runes[:72]) + "…"
		}
		if host != "" && !strings.Contains(strings.ToLower(title), strings.ToLower(host)) {
			return title + " — " + host
		}
		return title
	}
	if host != "" {
		return host + " · Clowder AI"
	}
	return quickBrowserDefaultWindowTitle()
}
