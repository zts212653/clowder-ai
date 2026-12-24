package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type stubNamedWindow struct {
	application.Window
	name string
}

func (s stubNamedWindow) Name() string { return s.name }

func TestNormalizeQuickBrowserURL(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{in: "https://github.com/meow-club/clowder-ai-air/pull/35", want: "https://github.com/meow-club/clowder-ai-air/pull/35"},
		{in: "http://localhost:5173/docs?a=1", want: "http://localhost:5173/docs?a=1"},
		{in: "github.com/meow-club/clowder-ai-air", want: "https://github.com/meow-club/clowder-ai-air"},
		{in: "localhost:3000/app", want: "http://localhost:3000/app"},
		{in: "127.0.0.1:8080", want: "http://127.0.0.1:8080"},
		{in: "192.168.1.10:9000/ui", want: "http://192.168.1.10:9000/ui"},
		{in: "   ", wantErr: true},
		{in: "javascript:alert(1)", wantErr: true},
		{in: "file:///etc/passwd", wantErr: true},
		{in: "data:text/html,<h1>hi</h1>", wantErr: true},
		{in: "mailto:hi@example.com", wantErr: true},
		{in: "https://example.com/\nfoo", wantErr: true},
		{in: "https://example.com/" + strings.Repeat("a", quickBrowserMaxURLLen), wantErr: true},
	}

	for _, tc := range cases {
		got, err := normalizeQuickBrowserURL(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Errorf("normalizeQuickBrowserURL(%q) = %q, want error", tc.in, got)
			}
			continue
		}
		if err != nil {
			t.Errorf("normalizeQuickBrowserURL(%q) unexpected error: %v", tc.in, err)
			continue
		}
		if got != tc.want {
			t.Errorf("normalizeQuickBrowserURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestFormatQuickBrowserTitle(t *testing.T) {
	if got := formatQuickBrowserTitle("PR #35", "https://github.com/meow-club/clowder-ai-air/pull/35"); got != "PR #35 — github.com" {
		t.Fatalf("got %q, want %q", got, "PR #35 — github.com")
	}
	if got := formatQuickBrowserTitle("GitHub · github.com", "https://github.com/a"); got != "GitHub · github.com" {
		t.Fatalf("duplicate host should not be appended: got %q", got)
	}
	if got := formatQuickBrowserTitle("", "https://example.com/a"); got != "example.com · Clowder AI" {
		t.Fatalf("empty title fallback got %q", got)
	}
	if got := formatQuickBrowserTitle("", ""); got != quickBrowserDefaultWindowTitle() {
		t.Fatalf("empty both fallback got %q", got)
	}
}

func TestQuickBrowserHandleRawMessageSecurityAndActions(t *testing.T) {
	var openedExternal string
	var quotedURL, quotedTitle string

	ctrl := newQuickBrowserController(
		nil,
		nil,
		nil,
		func(u string) error {
			openedExternal = u
			return nil
		},
		func(u, title string) {
			quotedURL = u
			quotedTitle = title
		},
	)

	qbWin := stubNamedWindow{name: quickBrowserWindowName}
	mainWin := stubNamedWindow{name: "main"}
	mainFrame := &application.OriginInfo{IsMainFrame: true, Origin: "https://github.com"}
	childFrame := &application.OriginInfo{IsMainFrame: false, Origin: "https://evil.example"}

	marshal := func(msg quickBrowserRawMessage) string {
		b, _ := json.Marshal(msg)
		return string(b)
	}

	// Reject wrong window, child iframe, and wrong token.
	validExternal := marshal(quickBrowserRawMessage{
		Marker: 1,
		Token:  ctrl.nonce,
		Action: "open-external",
		URL:    "https://github.com/meow-club/clowder-ai-air",
	})
	if ctrl.HandleRawMessage(mainWin, validExternal, mainFrame) {
		t.Fatal("expected message from main window to be rejected")
	}
	if ctrl.HandleRawMessage(qbWin, validExternal, childFrame) {
		t.Fatal("expected message from child iframe to be rejected")
	}
	wrongToken := marshal(quickBrowserRawMessage{
		Marker: 1,
		Token:  "wrong-token",
		Action: "open-external",
		URL:    "https://github.com/meow-club/clowder-ai-air",
	})
	if ctrl.HandleRawMessage(qbWin, wrongToken, mainFrame) {
		t.Fatal("expected message with wrong token to be rejected")
	}
	if openedExternal != "" {
		t.Fatalf("openExternal should not have fired, got %q", openedExternal)
	}

	// Valid sync updates cached URL & title.
	syncMsg := marshal(quickBrowserRawMessage{
		Marker: 1,
		Token:  ctrl.nonce,
		Action: "sync",
		URL:    "https://github.com/meow-club/clowder-ai-air/pull/35",
		Title:  "Fix multi-agent handoff",
	})
	if !ctrl.HandleRawMessage(qbWin, syncMsg, mainFrame) {
		t.Fatal("expected valid sync message to be handled")
	}

	// Valid send-to-chat uses cached URL/title when omitted.
	chatMsg := marshal(quickBrowserRawMessage{
		Marker: 1,
		Token:  ctrl.nonce,
		Action: "send-to-chat",
	})
	if !ctrl.HandleRawMessage(qbWin, chatMsg, mainFrame) {
		t.Fatal("expected send-to-chat to be handled")
	}
	if quotedURL != "https://github.com/meow-club/clowder-ai-air/pull/35" || quotedTitle != "Fix multi-agent handoff" {
		t.Fatalf("unexpected quote payload: url=%q title=%q", quotedURL, quotedTitle)
	}

	// Valid open-external invokes external opener and blocks unsafe URLs.
	unsafeExternal := marshal(quickBrowserRawMessage{
		Marker: 1,
		Token:  ctrl.nonce,
		Action: "open-external",
		URL:    "javascript:alert(1)",
	})
	if !ctrl.HandleRawMessage(qbWin, unsafeExternal, mainFrame) {
		t.Fatal("expected unsafe open-external to be consumed safely")
	}
	if openedExternal != "" {
		t.Fatalf("unsafe URL must not be opened externally, got %q", openedExternal)
	}
	if !ctrl.HandleRawMessage(qbWin, validExternal, mainFrame) {
		t.Fatal("expected valid open-external to be handled")
	}
	if openedExternal != "https://github.com/meow-club/clowder-ai-air" {
		t.Fatalf("unexpected openedExternal %q", openedExternal)
	}
}

func TestQuickBrowserOverlayAndStartPageTemplates(t *testing.T) {
	js := buildQuickBrowserOverlayJS("tok_123", true)
	if !strings.Contains(js, `attachShadow({ mode: "closed" })`) {
		t.Fatal("overlay must use closed shadow DOM")
	}
	if !strings.Contains(js, `"tok_123"`) {
		t.Fatal("overlay must embed session nonce")
	}
	if !strings.Contains(js, `target !== "_blank"`) {
		t.Fatal("overlay must patch target=_blank navigation")
	}
	if !strings.Contains(js, `::-webkit-scrollbar`) {
		t.Fatal("overlay must inject Clowder quiet scrollbar styles")
	}

	html := buildQuickBrowserStartPageHTML("tok_456", true, desktopWindowAppearance{Dark: false, BackgroundColor: "#f5f1ea"}, true)
	if !strings.Contains(html, `"tok_456"`) || !strings.Contains(html, `action: "navigate"`) || !strings.Contains(html, `#f5f1ea`) || !strings.Contains(html, `::-webkit-scrollbar`) {
		t.Fatal("start page must embed nonce, navigate action, Clowder shell color, and quiet scrollbar styles")
	}

	noRailHTML := buildQuickBrowserStartPageHTML("tok_456", true, desktopWindowAppearance{Dark: false, BackgroundColor: "#f5f1ea"}, false)
	if strings.Contains(noRailHTML, `<header class="rail"`) {
		t.Fatal("start page without embedded rail must omit duplicate header when native chrome host is active")
	}

	chromeHTML := buildQuickBrowserChromeBarHTML(true, desktopWindowAppearance{Dark: false, BackgroundColor: "#f5f1ea"}, "https://github.com/meow-club/clowder-ai-air/pulls")
	if !strings.Contains(chromeHTML, `clowderQBChrome`) || !strings.Contains(chromeHTML, `#f5f1ea`) || !strings.Contains(chromeHTML, `__qbSetTabs`) || !strings.Contains(chromeHTML, `action: "detach"`) {
		t.Fatal("native chrome bar HTML missing bridge handler, shell color, multi-tab renderer, or detach action")
	}

	helperJS := buildQuickBrowserPageHelperJS("tok_789")
	if !strings.Contains(helperJS, `scrollbar-width:thin`) || !strings.Contains(helperJS, `action: "new-tab"`) || strings.Contains(helperJS, `padding-top:`) {
		t.Fatal("page helper JS must use thin transparent scrollbars, open new tabs on _blank/Cmd+click, and omit padding-top")
	}

	syncJS := buildQuickBrowserThemeSyncJS(desktopWindowAppearance{Dark: true, BackgroundColor: "#1c1b19"})
	if !strings.Contains(syncJS, `"dark":true`) || !strings.Contains(syncJS, `"#1c1b19"`) {
		t.Fatalf("unexpected theme sync JS: %s", syncJS)
	}

	// Ensure embedded templates replace all placeholders across macOS/non-macOS and dark/light variants.
	for _, isMac := range []bool{true, false} {
		for _, dark := range []bool{false, true} {
			appear := desktopWindowAppearance{Dark: dark, BackgroundColor: "#f5f1ea"}
			if dark {
				appear.BackgroundColor = "#1c1b19"
			}
			for _, includeRail := range []bool{true, false} {
				out := buildQuickBrowserStartPageHTML("tok_check", isMac, appear, includeRail)
				if out == "" || strings.Contains(out, "{{") {
					t.Fatalf("start page template has unreplaced placeholder (isMac=%v dark=%v rail=%v)", isMac, dark, includeRail)
				}
			}
			chromeOut := buildQuickBrowserChromeBarHTML(isMac, appear, "https://example.com")
			if chromeOut == "" || strings.Contains(chromeOut, "{{") {
				t.Fatalf("chrome bar template has unreplaced placeholder (isMac=%v dark=%v)", isMac, dark)
			}
			overlayOut := buildQuickBrowserOverlayJS("tok_check", isMac)
			if overlayOut == "" || strings.Contains(overlayOut, "{{") {
				t.Fatalf("overlay JS template has unreplaced placeholder (isMac=%v)", isMac)
			}
		}
	}
	if strings.Contains(helperJS, "{{") {
		t.Fatal("page helper JS template has unreplaced placeholder")
	}
}

type stubQuickBrowserOpener struct {
	opened     []string
	hidden     int
	appearance desktopWindowAppearance
}

func (s *stubQuickBrowserOpener) Open(rawURL string) error {
	s.opened = append(s.opened, rawURL)
	return nil
}

func (s *stubQuickBrowserOpener) Hide() {
	s.hidden++
}

func (s *stubQuickBrowserOpener) SetAppearance(req desktopWindowAppearance) {
	s.appearance = req
}

func TestDesktopBridgeQuickBrowserEndpoint(t *testing.T) {
	br, err := startDesktopBridge("http://127.0.0.1:3030", nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer func() { _ = br.Close() }()

	stub := &stubQuickBrowserOpener{}
	br.SetQuickBrowser(stub)

	post := func(token, body string) *http.Response {
		req, err := http.NewRequest(http.MethodPost, br.baseURL+"/quick-browser/open", bytes.NewBufferString(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		if token != "" {
			req.Header.Set(desktopBridgeTokenHdr, token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("Do: %v", err)
		}
		return resp
	}

	// Unauthorized request must be rejected.
	resp := post("bad", `{"url":"https://github.com/org/repo"}`)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp.StatusCode)
	}

	// Unsafe scheme must be rejected.
	resp = post(br.token, `{"url":"javascript:alert(1)"}`)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsafe URL, got %d", resp.StatusCode)
	}

	// Empty URL opens/reveals Quick Browser start page or last URL.
	resp = post(br.token, `{"url":""}`)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for empty URL, got %d", resp.StatusCode)
	}

	// Valid URL normalizes and forwards to quickBrowserOpener.
	resp = post(br.token, `{"url":"https://github.com/meow-club/clowder-ai-air/pull/35"}`)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid URL, got %d", resp.StatusCode)
	}

	if len(stub.opened) != 2 || stub.opened[0] != "" || stub.opened[1] != "https://github.com/meow-club/clowder-ai-air/pull/35" {
		t.Fatalf("unexpected opened URLs: %#v", stub.opened)
	}
}

func TestComputeQuickBrowserDockedLayout(t *testing.T) {
	// Case 1: Plenty of room on the right -> main untouched, browser docks seamlessly beside it.
	workWide := application.Rect{X: 0, Y: 25, Width: 2560, Height: 1415}
	mainLeft := application.Rect{X: 120, Y: 100, Width: 1200, Height: 860}
	got := computeQuickBrowserDockedLayout(mainLeft, workWide, 0, mainWindowMinWidth, quickBrowserMinW, quickBrowserDockGap)
	if got.MainAdjusted || !got.Docked {
		t.Fatalf("case 1 expected MainAdjusted=false Docked=true, got %+v", got)
	}
	if got.NextMain != mainLeft {
		t.Fatalf("case 1 main should stay untouched: got %+v", got.NextMain)
	}
	if got.Browser.X != mainLeft.X+mainLeft.Width+quickBrowserDockGap || got.Browser.Y != mainLeft.Y || got.Browser.Height != mainLeft.Height {
		t.Fatalf("case 1 browser misaligned: %+v", got.Browser)
	}
	if got.Browser.Width != quickBrowserMaxAutoW {
		t.Fatalf("case 1 expected auto width %d, got %d", quickBrowserMaxAutoW, got.Browser.Width)
	}

	// Case 2: Not enough room on the right, but both fit at full width by shifting main left.
	mainCentered := application.Rect{X: 700, Y: 100, Width: 1360, Height: 860}
	got = computeQuickBrowserDockedLayout(mainCentered, workWide, 0, mainWindowMinWidth, quickBrowserMinW, quickBrowserDockGap)
	if !got.MainAdjusted || !got.Docked {
		t.Fatalf("case 2 expected MainAdjusted=true Docked=true, got %+v", got)
	}
	if got.NextMain.Width != mainCentered.Width {
		t.Fatalf("case 2 should shift main without shrinking: got width %d", got.NextMain.Width)
	}
	if got.Browser.X+got.Browser.Width != workWide.X+workWide.Width {
		t.Fatalf("case 2 browser right edge should align with work area right edge: %+v", got.Browser)
	}
	if got.Browser.X != got.NextMain.X+got.NextMain.Width+quickBrowserDockGap {
		t.Fatalf("case 2 gap mismatch: main=%+v browser=%+v", got.NextMain, got.Browser)
	}

	// Case 3: Full-width main on a 1440px laptop display -> cleanly split side-by-side without overlap.
	workLaptop := application.Rect{X: 0, Y: 25, Width: 1440, Height: 875}
	mainFull := application.Rect{X: 0, Y: 25, Width: 1440, Height: 875}
	got = computeQuickBrowserDockedLayout(mainFull, workLaptop, 0, mainWindowMinWidth, quickBrowserMinW, quickBrowserDockGap)
	if !got.MainAdjusted || !got.Docked {
		t.Fatalf("case 3 expected MainAdjusted=true Docked=true, got %+v", got)
	}
	if got.NextMain.X != 0 || got.NextMain.Width < mainWindowMinWidth {
		t.Fatalf("case 3 invalid main rect: %+v", got.NextMain)
	}
	if got.Browser.X != got.NextMain.X+got.NextMain.Width+quickBrowserDockGap {
		t.Fatalf("case 3 windows must sit side-by-side with exact gap: main=%+v browser=%+v", got.NextMain, got.Browser)
	}
	if got.Browser.X+got.Browser.Width != workLaptop.Width {
		t.Fatalf("case 3 browser should fill right side cleanly: %+v", got.Browser)
	}
	if got.Browser.Y != got.NextMain.Y || got.Browser.Height != got.NextMain.Height {
		t.Fatalf("case 3 vertical alignment mismatch: main=%+v browser=%+v", got.NextMain, got.Browser)
	}

	// Secondary monitor with non-zero WorkArea X/Y + user preferred width.
	workSecond := application.Rect{X: 1440, Y: 38, Width: 1920, Height: 1042}
	mainSecond := application.Rect{X: 1440, Y: 38, Width: 1920, Height: 1042}
	got = computeQuickBrowserDockedLayout(mainSecond, workSecond, 620, mainWindowMinWidth, quickBrowserMinW, quickBrowserDockGap)
	if !got.MainAdjusted || !got.Docked || got.Browser.Width != 620 {
		t.Fatalf("secondary monitor preferred width failed: %+v", got)
	}
	if got.NextMain.X != 1440 || got.Browser.X+got.Browser.Width != 1440+1920 {
		t.Fatalf("secondary monitor bounds out of screen: main=%+v browser=%+v", got.NextMain, got.Browser)
	}

	// Case 4: Ultra-narrow screen where mainMinW+gap+browserMinW > work.Width -> fallback undocked right edge.
	workTiny := application.Rect{X: 0, Y: 0, Width: 1024, Height: 700}
	mainTiny := application.Rect{X: 0, Y: 0, Width: 1024, Height: 700}
	got = computeQuickBrowserDockedLayout(mainTiny, workTiny, 0, mainWindowMinWidth, quickBrowserMinW, quickBrowserDockGap)
	if got.MainAdjusted || got.Docked {
		t.Fatalf("case 4 expected fallback undocked without mutating main: %+v", got)
	}
	if got.Browser.X+got.Browser.Width != workTiny.Width || got.Browser.Width != quickBrowserMinW {
		t.Fatalf("case 4 unexpected browser rect: %+v", got.Browser)
	}
}

func TestBuildQuickBrowserWindowOptionsForMacFullscreenSafety(t *testing.T) {
	appear := desktopWindowAppearance{Dark: false, BackgroundColor: "#f5f1ea"}
	macOpts := buildQuickBrowserWindowOptionsForOS("darwin", "https://github.com/org/repo", appear, "tok", "", nil)
	if !macOpts.Frameless {
		t.Fatal("macOS Quick Browser should be frameless with unified Clowder topbar")
	}
	if macOpts.Mac.WindowClass != application.MacWindowClassPanel {
		t.Fatalf("macOS Quick Browser must use NSPanel to stay auxiliary in fullscreen Spaces, got %v", macOpts.Mac.WindowClass)
	}
	wantBehavior := application.MacWindowCollectionBehaviorMoveToActiveSpace | application.MacWindowCollectionBehaviorFullScreenAuxiliary
	if macOpts.Mac.CollectionBehavior != wantBehavior {
		t.Fatalf("macOS CollectionBehavior = %v, want %v (must not default to FullScreenPrimary)", macOpts.Mac.CollectionBehavior, wantBehavior)
	}

	linuxOpts := buildQuickBrowserWindowOptionsForOS("linux", "", appear, "tok", "", nil)
	if linuxOpts.Frameless {
		t.Fatal("Linux Quick Browser should keep native OS decorations")
	}
}

func TestComputeQuickBrowserFullscreenLayout(t *testing.T) {
	screen := application.Rect{X: 0, Y: 0, Width: 1512, Height: 982}
	got := computeQuickBrowserFullscreenLayout(screen, 0, quickBrowserMinW)
	if got.X+got.Width != screen.Width-12 {
		t.Fatalf("fullscreen panel should align 12px inside right edge: %+v", got)
	}
	if got.Y != 12 || got.Height != screen.Height-24 {
		t.Fatalf("fullscreen panel should inset 12px top & bottom: %+v", got)
	}
	if got.Width < 520 || got.Width > 760 {
		t.Fatalf("fullscreen panel auto width out of range: %d", got.Width)
	}

	// Secondary monitor with non-zero origin & user preferred width.
	sec := application.Rect{X: 1512, Y: 0, Width: 2560, Height: 1440}
	gotSec := computeQuickBrowserFullscreenLayout(sec, 700, quickBrowserMinW)
	if gotSec.Width != 700 || gotSec.X != 1512+2560-700-12 {
		t.Fatalf("secondary fullscreen panel rect mismatch: %+v", gotSec)
	}
}
