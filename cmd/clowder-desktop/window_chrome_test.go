package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
)

type stubWindowController struct {
	mu         sync.Mutex
	state      desktopWindowState
	minimised  int
	toggledMax int
	closed     int
	lastAppear desktopWindowAppearance
	appearErr  error
}

func (s *stubWindowController) State() desktopWindowState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

func (s *stubWindowController) Minimise() {
	s.mu.Lock()
	s.minimised++
	s.mu.Unlock()
}

func (s *stubWindowController) ToggleMaximise() {
	s.mu.Lock()
	s.toggledMax++
	s.state.Maximised = !s.state.Maximised
	s.mu.Unlock()
}

func (s *stubWindowController) Close() {
	s.mu.Lock()
	s.closed++
	s.mu.Unlock()
}

func (s *stubWindowController) SetAppearance(req desktopWindowAppearance) error {
	if strings.TrimSpace(req.BackgroundColor) != "" {
		if _, _, _, err := parseHexRGB(req.BackgroundColor); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.appearErr != nil {
		return s.appearErr
	}
	s.lastAppear = req
	return nil
}

func TestBuildMainWindowOptionsForOS(t *testing.T) {
	t.Parallel()
	macOpts := buildMainWindowOptionsForOS("darwin", "http://127.0.0.1:4321")
	if !macOpts.EnableFileDrop {
		t.Fatalf("macOS window must enable native file drop for real local path resolution")
	}
	if macOpts.Frameless {
		t.Fatalf("macOS window must keep Frameless=false to preserve native traffic lights")
	}
	if !macOpts.Mac.TitleBar.AppearsTransparent || !macOpts.Mac.TitleBar.FullSizeContent || !macOpts.Mac.TitleBar.HideTitle {
		t.Fatalf("macOS titlebar must be transparent full-size content without native title: %+v", macOpts.Mac.TitleBar)
	}
	if !macOpts.Mac.TitleBar.UseToolbar || !macOpts.Mac.TitleBar.HideToolbarSeparator || macOpts.Mac.TitleBar.ToolbarStyle != application.MacToolbarStyleUnifiedCompact {
		t.Fatalf("macOS titlebar must use unified compact toolbar without separator: %+v", macOpts.Mac.TitleBar)
	}

	if len(macOpts.Permissions) != 0 {
		t.Fatalf("macOS window must leave Permissions empty, got %+v", macOpts.Permissions)
	}

	winOpts := buildMainWindowOptionsForOS("windows", "http://127.0.0.1:4321")
	if !winOpts.EnableFileDrop {
		t.Fatalf("Windows window must enable native file drop for real local path resolution")
	}
	if !winOpts.Frameless {
		t.Fatalf("Windows window must enable Frameless for unified custom titlebar")
	}
	if winOpts.Windows.DisableFramelessWindowDecorations {
		t.Fatalf("Windows window must retain native rounded corners & shadow decorations")
	}
	if winOpts.Windows.NonClientRegionSupport || winOpts.Windows.WebView2CompositionHosting {
		t.Fatalf("Windows window must stay on HWND-hosted WebView2 (drag/resize use wails:drag & wails:resize:* across all WebView2 runtimes)")
	}
	if v, ok := winOpts.Permissions[application.PermissionMicrophone]; !ok || v != application.PermissionDefault {
		t.Fatalf("Windows window must set PermissionMicrophone=PermissionDefault, got ok=%v v=%v", ok, v)
	}
	if v, ok := winOpts.Permissions[application.PermissionClipboardRead]; !ok || v != application.PermissionAllow {
		t.Fatalf("Windows window must set PermissionClipboardRead=PermissionAllow, got ok=%v v=%v", ok, v)
	}

	linuxOpts := buildMainWindowOptionsForOS("linux", "http://127.0.0.1:4321")
	if linuxOpts.Frameless {
		t.Fatalf("Linux window should keep native OS decorations")
	}
	if len(linuxOpts.Permissions) != 0 {
		t.Fatalf("Linux window must leave Permissions empty, got %+v", linuxOpts.Permissions)
	}
	if !supportsCustomTitlebarForOS("darwin") || !supportsCustomTitlebarForOS("windows") || supportsCustomTitlebarForOS("linux") {
		t.Fatalf("unexpected custom titlebar support matrix")
	}

	reloaded := 0
	optsWithReload := buildMainWindowOptionsForOS("windows", "http://127.0.0.1:4321", func() { reloaded++ })
	optsWithReload.KeyBindings["CmdOrCtrl+R"](nil)
	if reloaded != 1 {
		t.Fatalf("expected CmdOrCtrl+R keybinding to delegate to custom reload callback, got %d", reloaded)
	}
}

func TestDesktopReloadWindowURLRestoresBootstrapAndBustsCache(t *testing.T) {
	t.Parallel()
	br := &desktopBridge{baseURL: "http://127.0.0.1:54321", token: "tok-reload"}
	shell := &desktopShell{bridge: br}
	shell.backendCtrl = newDesktopBackendController(
		&backendTarget{URL: "http://127.0.0.1:4200", Attached: false},
		"127.0.0.1:4200",
		"",
		"v2.1.3",
		&shell.quitting,
	)

	first := shell.reloadMainWindowURL()
	second := shell.reloadMainWindowURL()
	if first == "" || second == "" || first == second {
		t.Fatalf("expected distinct non-empty reload URLs, got first=%q second=%q", first, second)
	}
	u, err := url.Parse(first)
	if err != nil {
		t.Fatalf("parse reload URL: %v", err)
	}
	if u.Query().Get("_desktop_reload") != "1" {
		t.Fatalf("expected _desktop_reload=1, got %q", u.RawQuery)
	}
	if !strings.HasPrefix(u.Fragment, desktopBridgeHashPrefix) {
		t.Fatalf("expected desktop bridge bootstrap fragment, got %q", u.Fragment)
	}
}

func TestParseHexRGB(t *testing.T) {
	t.Parallel()
	r, g, b, err := parseHexRGB("#f5f1ea")
	if err != nil || r != 0xf5 || g != 0xf1 || b != 0xea {
		t.Fatalf("parseHexRGB(#f5f1ea) = (%d,%d,%d,%v)", r, g, b, err)
	}
	if _, _, _, err := parseHexRGB("#fff"); err == nil {
		t.Fatalf("expected short hex to fail")
	}
	if _, _, _, err := parseHexRGB("zzzzzz"); err == nil {
		t.Fatalf("expected non-hex to fail")
	}
}

func TestDesktopBridgeWindowControlEndpointsAndSSE(t *testing.T) {
	t.Parallel()
	br, err := startDesktopBridge("http://127.0.0.1:4190", nil, nil)
	if err != nil {
		t.Fatalf("startDesktopBridge: %v", err)
	}
	defer func() { _ = br.Close() }()

	ctrl := &stubWindowController{
		state: desktopWindowState{Maximised: false, Fullscreen: false, Focused: true},
	}
	br.SetWindowController(ctrl)

	doReq := func(method, path string, body any, withAuth bool) *http.Response {
		t.Helper()
		var buf bytes.Buffer
		if body != nil {
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				t.Fatalf("encode body: %v", err)
			}
		}
		req, err := http.NewRequest(method, br.baseURL+path, &buf)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if withAuth {
			req.Header.Set(desktopBridgeTokenHdr, br.token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do req %s %s: %v", method, path, err)
		}
		return resp
	}

	// Auth enforced
	resp := doReq(http.MethodGet, "/window/state", nil, false)
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp.StatusCode)
	}

	// GET /window/state
	resp = doReq(http.MethodGet, "/window/state", nil, true)
	var st desktopWindowState
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		resp.Body.Close()
		t.Fatalf("decode state: %v", err)
	}
	resp.Body.Close()
	if !st.Focused || st.Maximised {
		t.Fatalf("unexpected initial state: %+v", st)
	}

	// Window action endpoints
	for _, tc := range []struct {
		path string
		body any
		want int
	}{
		{"/window/minimise", nil, http.StatusOK},
		{"/window/toggle-maximise", nil, http.StatusOK},
		{"/window/close", nil, http.StatusOK},
		{"/window/appearance", desktopWindowAppearance{Dark: true, BackgroundColor: "#171412"}, http.StatusOK},
		{"/window/appearance", desktopWindowAppearance{Dark: true, BackgroundColor: "bad"}, http.StatusBadRequest},
	} {
		r := doReq(http.MethodPost, tc.path, tc.body, true)
		r.Body.Close()
		if r.StatusCode != tc.want {
			t.Fatalf("POST %s status = %d, want %d", tc.path, r.StatusCode, tc.want)
		}
	}

	ctrl.mu.Lock()
	if ctrl.minimised != 1 || ctrl.toggledMax != 1 || ctrl.closed != 1 {
		t.Fatalf("unexpected action counts: min=%d max=%d close=%d", ctrl.minimised, ctrl.toggledMax, ctrl.closed)
	}
	if !ctrl.lastAppear.Dark || ctrl.lastAppear.BackgroundColor != "#171412" {
		t.Fatalf("unexpected last appearance: %+v", ctrl.lastAppear)
	}
	ctrl.mu.Unlock()

	// SSE initial window_state snapshot + live update
	sseResp, err := http.Get(br.baseURL + "/events?token=" + br.token)
	if err != nil {
		t.Fatalf("open SSE: %v", err)
	}
	defer sseResp.Body.Close()

	type sseMsg struct {
		event string
		data  string
	}
	gotCh := make(chan sseMsg, 4)
	go func() {
		sc := bufio.NewScanner(sseResp.Body)
		var curEvent string
		for sc.Scan() {
			line := sc.Text()
			if strings.HasPrefix(line, "event: ") {
				curEvent = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				gotCh <- sseMsg{event: curEvent, data: strings.TrimPrefix(line, "data: ")}
			}
		}
	}()

	select {
	case msg := <-gotCh:
		if msg.event != "window_state" {
			t.Fatalf("first SSE event = %q, want window_state", msg.event)
		}
		var snap desktopWindowState
		if err := json.Unmarshal([]byte(msg.data), &snap); err != nil {
			t.Fatalf("unmarshal snapshot: %v", err)
		}
		if !snap.Maximised {
			t.Fatalf("expected snapshot maximised=true after toggle, got %+v", snap)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for initial window_state SSE")
	}

	br.EmitWindowState(desktopWindowState{Maximised: false, Fullscreen: true, Focused: true})
	select {
	case msg := <-gotCh:
		if msg.event != "window_state" {
			t.Fatalf("second SSE event = %q, want window_state", msg.event)
		}
		var live desktopWindowState
		if err := json.Unmarshal([]byte(msg.data), &live); err != nil {
			t.Fatalf("unmarshal live: %v", err)
		}
		if !live.Fullscreen || live.Maximised {
			t.Fatalf("unexpected live state: %+v", live)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for live window_state SSE")
	}
}

func TestWailsWindowControllerReadsLiveFocusAndDeduplicates(t *testing.T) {
	t.Parallel()
	var mu sync.Mutex
	cur := desktopWindowState{Focused: false}
	var emitted []desktopWindowState

	ctrl := &wailsWindowController{
		readState: func() desktopWindowState {
			mu.Lock()
			defer mu.Unlock()
			return cur
		},
		onChange: func(st desktopWindowState) {
			emitted = append(emitted, st)
		},
	}
	ctrl.last = ctrl.State()

	// Duplicate unchanged event must not emit.
	ctrl.emitIfChanged()
	if len(emitted) != 0 {
		t.Fatalf("expected 0 emissions when unchanged, got %+v", emitted)
	}

	// Simulate hide -> show recovery where native window is live-focused again.
	mu.Lock()
	cur = desktopWindowState{Focused: true}
	mu.Unlock()
	ctrl.emitIfChanged()
	ctrl.emitIfChanged() // repeated event while still focused deduplicates

	mu.Lock()
	cur = desktopWindowState{Focused: false}
	mu.Unlock()
	ctrl.emitIfChanged()

	mu.Lock()
	cur = desktopWindowState{Focused: true, Maximised: true}
	mu.Unlock()
	ctrl.emitIfChanged()

	want := []desktopWindowState{
		{Focused: true},
		{Focused: false},
		{Focused: true, Maximised: true},
	}
	if len(emitted) != len(want) {
		t.Fatalf("emitted len = %d (%+v), want %d (%+v)", len(emitted), emitted, len(want), want)
	}
	for i := range want {
		if emitted[i] != want[i] {
			t.Fatalf("emitted[%d] = %+v, want %+v", i, emitted[i], want[i])
		}
	}
}

func TestWailsWindowControllerSetAppearanceNotifiesThemeChangeOncePerFlip(t *testing.T) {
	t.Parallel()
	var themes []bool
	ctrl := &wailsWindowController{
		onThemeChange: func(dark bool) {
			themes = append(themes, dark)
		},
	}

	if err := ctrl.SetAppearance(desktopWindowAppearance{Dark: false, BackgroundColor: "#f2efe9"}); err != nil {
		t.Fatalf("light SetAppearance: %v", err)
	}
	if err := ctrl.SetAppearance(desktopWindowAppearance{Dark: false, BackgroundColor: "#f4f4f1"}); err != nil {
		t.Fatalf("duplicate light SetAppearance: %v", err)
	}
	if err := ctrl.SetAppearance(desktopWindowAppearance{Dark: true, BackgroundColor: "#171412"}); err != nil {
		t.Fatalf("dark SetAppearance: %v", err)
	}
	if err := ctrl.SetAppearance(desktopWindowAppearance{Dark: true, BackgroundColor: "bad"}); err == nil {
		t.Fatalf("expected invalid hex error")
	}
	if err := ctrl.SetAppearance(desktopWindowAppearance{Dark: false}); err != nil {
		t.Fatalf("light-only SetAppearance: %v", err)
	}

	want := []bool{false, true, false}
	if len(themes) != len(want) {
		t.Fatalf("themes = %v, want %v", themes, want)
	}
	for i := range want {
		if themes[i] != want[i] {
			t.Fatalf("themes[%d] = %v, want %v", i, themes[i], want[i])
		}
	}

	// Verify embedded light & dark icon pairs are populated and distinct.
	if bytes.Equal(appIconForTheme(false), appIconForTheme(true)) {
		t.Fatalf("expected distinct light/dark app icons")
	}
	if bytes.Equal(dockIconForTheme(false), dockIconForTheme(true)) {
		t.Fatalf("expected distinct light/dark dock icons")
	}
	if bytes.Equal(trayIconForTheme(false), trayIconForTheme(true)) {
		t.Fatalf("expected distinct light/dark tray icons")
	}
}
