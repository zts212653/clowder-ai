//go:build darwin && !ios && !purego

package main

import (
	"encoding/json"
	"testing"
	"time"
	"unsafe"
)

type fakeDarwinBrowserNative struct {
	installed      bool
	failInstall    bool
	failCreate     bool
	originX        int32
	originY        int32
	hostW          int32
	hostH          int32
	flipped        bool
	focusedReload  bool
	created        map[string]string
	navigated      map[string]string
	presentedTab   string
	presentedFrame [4]int32
	hideCount      int
	actions        []string
	destroyed      []string
	reloadChecks   int
	shown          []string
	answered       []string
	consoleLogs    map[string]string
}

func newFakeDarwinBrowserNative() *fakeDarwinBrowserNative {
	return &fakeDarwinBrowserNative{
		hostW:     1200,
		hostH:     800,
		created:   make(map[string]string),
		navigated: make(map[string]string),
	}
}

func (f *fakeDarwinBrowserNative) Install(_ unsafe.Pointer, _ uintptr) bool {
	if f.failInstall {
		return false
	}
	f.installed = true
	return true
}

func (f *fakeDarwinBrowserNative) HostFrame() (int32, int32, int32, int32, bool, bool) {
	if f.hostW <= 0 || f.hostH <= 0 {
		return 0, 0, 0, 0, false, false
	}
	return f.originX, f.originY, f.hostW, f.hostH, f.flipped, true
}

func (f *fakeDarwinBrowserNative) CreateTab(tabID, rawURL string) bool {
	if f.failCreate {
		return false
	}
	f.created[tabID] = rawURL
	return true
}

func (f *fakeDarwinBrowserNative) Navigate(tabID, rawURL string) {
	f.navigated[tabID] = rawURL
}

func (f *fakeDarwinBrowserNative) Present(tabID string, x, y, w, h int32) {
	f.presentedTab = tabID
	f.presentedFrame = [4]int32{x, y, w, h}
}

func (f *fakeDarwinBrowserNative) HideAll() {
	f.hideCount++
	f.presentedTab = ""
}

func (f *fakeDarwinBrowserNative) SetMediaSuspended(string, bool) {}

func (f *fakeDarwinBrowserNative) Action(tabID string, kind int) {
	f.actions = append(f.actions, tabID+":"+string(rune('0'+kind)))
}

func (f *fakeDarwinBrowserNative) DestroyTab(tabID string) {
	f.destroyed = append(f.destroyed, tabID)
	delete(f.created, tabID)
}

func (f *fakeDarwinBrowserNative) ReloadIfFocused() bool {
	f.reloadChecks++
	return f.focusedReload
}

func (f *fakeDarwinBrowserNative) Close() {}

func TestDarwinContentFrame(t *testing.T) {
	t.Parallel()
	r := [4]int32{600, 80, 1180, 790}
	// Standard AppKit (bottom-left origin): y = hostHeight - bottom = 800 - 790 = 10.
	x, y, w, h := darwinContentFrame(r, 0, 0, 800, false)
	if x != 600 || y != 10 || w != 580 || h != 710 {
		t.Fatalf("non-flipped frame = (%d,%d,%d,%d), want (600,10,580,710)", x, y, w, h)
	}
	// Flipped view (top-left origin): y = top = 80.
	x, y, w, h = darwinContentFrame(r, 12, 24, 800, true)
	if x != 612 || y != 104 || w != 580 || h != 710 {
		t.Fatalf("flipped frame = (%d,%d,%d,%d), want (612,104,580,710)", x, y, w, h)
	}
}

func TestFormatDarwinNavigationError(t *testing.T) {
	t.Parallel()
	if got := formatDarwinNavigationError("NSURLErrorDomain", -999); got != "" {
		t.Fatalf("cancelled should be empty, got %q", got)
	}
	if got := formatDarwinNavigationError("WebKitErrorDomain", 102); got != "" {
		t.Fatalf("frame load interrupted should be empty, got %q", got)
	}
	if got := formatDarwinNavigationError("NSURLErrorDomain", -1003); got != "WKWebView (NSURLError -1003)" {
		t.Fatalf("unexpected NSURLError format: %q", got)
	}
	if got := formatDarwinNavigationError("NSPOSIXErrorDomain", 61); got != "WKWebView (NSPOSIXErrorDomain 61)" {
		t.Fatalf("unexpected custom domain format: %q", got)
	}
}

func TestDarwinBrowserStopDuringStartup(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{tabs: map[string]*browserTab{}, native: fn}
	stop := browserCommand{Action: "stop", TabID: "a"}
	if _, err := h.command(stop); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{Action: "create", TabID: "a", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(stop); err != nil {
		t.Fatal(err)
	}
	s, err := h.command(browserCommand{Action: "state", TabID: "a"})
	if err != nil || s.Error != "" {
		t.Fatalf("stop poisoned tab: err=%v state=%+v", err, s)
	}
}

func TestDarwinBrowserViewportOrderAndLayout(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{tabs: map[string]*browserTab{}, native: fn}
	defer h.shutdown()
	if _, err := h.command(browserCommand{Action: "create", TabID: "t1", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{
		Action: "present", TabID: "t1", Seq: 10,
		Rect: [4]float64{600, 80, 1180, 790}, Width: 1200, Height: 800,
	}); err != nil {
		t.Fatal(err)
	}
	if fn.presentedTab != "t1" || fn.presentedFrame != [4]int32{600, 10, 580, 710} {
		t.Fatalf("unexpected present: tab=%q frame=%v", fn.presentedTab, fn.presentedFrame)
	}
	// Stale seq must not override newer hide.
	if _, err := h.command(browserCommand{Action: "hide", TabID: "t1", Seq: 12}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.command(browserCommand{
		Action: "present", TabID: "t1", Seq: 11,
		Rect: [4]float64{600, 80, 1180, 790}, Width: 1200, Height: 800,
	}); err != nil {
		t.Fatal(err)
	}
	if h.view.Action != "hide" || fn.presentedTab != "" {
		t.Fatalf("stale present won: view=%+v presentedTab=%q", h.view, fn.presentedTab)
	}
}

func TestDarwinBrowserCapacity(t *testing.T) {
	t.Parallel()
	for _, pinned := range []bool{false, true} {
		fn := newFakeDarwinBrowserNative()
		h := &browserHost{tabs: map[string]*browserTab{}, native: fn, started: true}
		defer h.resetSessionTabs()
		for i, id := range []string{"current", "pinned", "other"} {
			h.tabs[id] = &browserTab{
				host:         h,
				browserState: browserState{TabID: id, URL: "https://example.org/" + id},
				used:         time.Unix(int64(i), 0),
				pinned:       id == "pinned" || pinned,
				created:      true,
			}
		}
		h.active = h.tabs["current"]
		fourth := browserCommand{Action: "create", TabID: "fourth", URL: "https://example.org/fourth"}
		state, err := h.command(fourth)
		if err != nil || len(h.tabs) != 3 || h.tabs["current"] != h.active || h.tabs["pinned"] == nil || h.tabs["other"] == nil {
			t.Fatalf("existing page lost: err=%v len=%d", err, len(h.tabs))
		}
		if pinned {
			if len(state.Limit) != 3 {
				t.Fatalf("expected all 3 pinned choices, got %+v", state.Limit)
			}
		} else if len(state.Limit) != 1 || state.Limit[0].TabID != "current" {
			t.Fatalf("expected oldest non-pinned choice, got %+v", state.Limit)
		}
		if _, err := h.command(browserCommand{Action: "destroy", TabID: "other"}); err != nil {
			t.Fatal(err)
		}
		state, err = h.command(fourth)
		if err != nil || len(state.Limit) > 0 || !state.Loading || h.tabs["fourth"] == nil {
			t.Fatalf("slot not released: err=%v state=%+v", err, state)
		}
	}
}

func TestDarwinBrowserNavigationEventsAndReset(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{tabs: map[string]*browserTab{}, native: fn}
	if _, err := h.command(browserCommand{Action: "create", TabID: "t1", URL: "https://example.org/"}); err != nil {
		t.Fatal(err)
	}
	h.handleEvent(darwinEBEvent{Kind: "nav_start", TabID: "t1", NavID: 2, URL: "https://example.org/"})
	// Late failure from stale navigation 1 must be ignored.
	h.handleEvent(darwinEBEvent{Kind: "nav_complete", TabID: "t1", NavID: 1, OK: false, ErrDomain: "NSURLErrorDomain", ErrCode: -1001})
	if !h.tabs["t1"].Loading || h.tabs["t1"].Error != "" {
		t.Fatalf("stale nav_complete mutated state: %+v", h.tabs["t1"].browserState)
	}
	// Current navigation finishes successfully.
	h.handleEvent(darwinEBEvent{Kind: "nav_complete", TabID: "t1", NavID: 2, URL: "https://example.org/", Title: "Example", CanBack: true, OK: true})
	st := h.tabs["t1"].browserState
	if st.Loading || st.Error != "" || st.Title != "Example" || !st.CanBack {
		t.Fatalf("unexpected state after finish: %+v", st)
	}
	// Reset clears session tabs.
	h.resetSessionTabs()
	if len(h.tabs) != 0 || len(fn.destroyed) != 1 {
		t.Fatalf("resetSessionTabs did not clean tabs: tabs=%d destroyed=%v", len(h.tabs), fn.destroyed)
	}
}

func TestDarwinEmbeddedBrowserReloadHook(t *testing.T) {
	prev := browser
	defer func() { browser = prev }()

	fn := newFakeDarwinBrowserNative()
	fn.focusedReload = true
	browser = &browserHost{tabs: map[string]*browserTab{}, native: fn, started: true}
	if !embeddedBrowserHandleReload() {
		t.Fatal("expected reload hook to claim shortcut when embedded webview is focused")
	}
	fn.focusedReload = false
	if embeddedBrowserHandleReload() {
		t.Fatal("expected reload hook to pass through when embedded webview is not focused")
	}
}

func (f *fakeDarwinBrowserNative) Run(string, string, uint64) {}
func (f *fakeDarwinBrowserNative) Answer(tab string, accept bool, text string) bool {
	f.answered = append(f.answered, tab)
	return true
}

func TestDarwinManagedSession(t *testing.T) {
	t.Parallel()
	h := &browserHost{native: newFakeDarwinBrowserNative(), tabs: map[string]*browserTab{}, relayHost: relayHost{selected: map[string]int{}, backend: func() string { return "http://localhost:3030" }}}
	r := browserRequest{Type: "call", Tool: "browser_navigate", SessionID: "one", TopicID: "topic"}
	r.Args.URL = "http://127.0.0.1:3030"
	if _, err := h.newManaged(r); err == nil {
		t.Fatal("allowed host origin")
	}
	r.Args.URL = "https://example.org/"
	tab, err := h.newManaged(r)
	if err != nil {
		t.Fatal(err)
	}
	defer h.resetSessionTabs()
	if tab.TopicID != "topic" || h.managedCount() != 1 {
		t.Fatal(tab.browserState)
	}
	if _, err = h.control(tab, "pause"); err != nil {
		t.Fatal(err)
	}
	h.selected["one"] = tab.BrowserID
	if _, _, err = h.resolve(r); err == nil {
		t.Fatal("paused tab accessible")
	}
	if _, err = h.control(tab, "keep"); err != nil {
		t.Fatal(err)
	}
	h.reap(browserRequest{Type: "clean_all"})
	if !tab.live() || tab.Owner != "" {
		t.Fatal("lost kept tab")
	}
}

func (f *fakeDarwinBrowserNative) Show(tab, info string) { f.shown = append(f.shown, tab) }

func (f *fakeDarwinBrowserNative) ConsoleLogs(tab string) (string, bool) {
	if f.consoleLogs == nil {
		return "[]", true
	}
	v, ok := f.consoleLogs[tab]
	return v, ok
}

func TestDarwinConsoleReadsNativeStore(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	fn.consoleLogs = map[string]string{
		"a": `[{"type":"log","text":"hello"},{"type":"error","text":"err1"}]`,
	}
	h := &browserHost{
		native:    fn,
		tabs:      map[string]*browserTab{},
		relayHost: relayHost{dispatch: func(fn func()) { fn() }},
	}
	tab := &browserTab{
		host:         h,
		browserState: browserState{TabID: "a", URL: "https://example.org/"},
		created:      true,
	}
	h.addTab(tab)
	defer h.shutdown()

	out := browserMap{}
	req := browserRequest{Tool: "browser_console"}
	req.Args.Level = "errors"
	if err := tab.execute(t.Context(), req, false, out); err != nil {
		t.Fatal(err)
	}
	if out["text"] != `[{"type":"error","text":"err1"}]` {
		t.Fatalf("unexpected console logs: %v", out["text"])
	}
}

func TestDarwinMonotonicRevAndSyncControl(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{
		native:    fn,
		tabs:      map[string]*browserTab{},
		relayHost: relayHost{selected: map[string]int{}},
	}
	defer h.shutdown()

	// Empty list returns rev: 0 and managedCount: 0 explicitly.
	emptyList, err := h.command(browserCommand{Action: "list"})
	if err != nil || emptyList.Rev != 0 || emptyList.ManagedCount != 0 || len(emptyList.Tabs) != 0 {
		t.Fatalf("unexpected empty list: %+v err=%v", emptyList, err)
	}
	raw, err := json.Marshal(emptyList)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]json.RawMessage
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if string(decoded["rev"]) != "0" || string(decoded["managedCount"]) != "0" || string(decoded["tabs"]) != "[]" {
		t.Fatalf("unexpected empty list json: %s", raw)
	}

	// Create user tab and verify monotonic rev across stop/reload/control/clean_managed.
	u1, err := h.command(browserCommand{Action: "create", TabID: "u1", URL: "https://example.org/", TopicID: "t1"})
	if err != nil || u1.Rev == 0 || !u1.Loading {
		t.Fatalf("unexpected create state: %+v err=%v", u1, err)
	}
	stopped, err := h.command(browserCommand{Action: "stop", TabID: "u1"})
	if err != nil || stopped.Loading || stopped.Rev <= u1.Rev {
		t.Fatalf("stop must advance rev when loading changes: prev=%+v stopped=%+v err=%v", u1, stopped, err)
	}
	stoppedAgain, err := h.command(browserCommand{Action: "stop", TabID: "u1"})
	if err != nil || stoppedAgain.Rev != stopped.Rev || stoppedAgain.Loading != stopped.Loading {
		t.Fatalf("idempotent stop changed rev/state: first=%+v second=%+v", stopped, stoppedAgain)
	}
	reloaded, err := h.command(browserCommand{Action: "reload", TabID: "u1"})
	if err != nil || !reloaded.Loading || reloaded.Rev <= stopped.Rev {
		t.Fatalf("reload must advance rev with loading=true: prev=%+v reloaded=%+v err=%v", stopped, reloaded, err)
	}

	// Control emits synchronously and returns the same rev as tab state.
	paused, err := h.command(browserCommand{Action: "pause", TabID: "u1"})
	if err != nil || !paused.Paused || paused.Rev != h.tabs["u1"].Rev || paused.Rev <= reloaded.Rev {
		t.Fatalf("control pause must return emitted rev: got=%+v tab=%+v err=%v", paused, h.tabs["u1"].browserState, err)
	}

	// Managed tab creation + clean_managed advances rev and serializes managedCount: 0.
	mReq := browserRequest{Type: "call", SessionID: "s1", TopicID: "t1", Tool: "browser_navigate"}
	mReq.Args.URL = "https://managed.example/"
	mt, err := h.newManaged(mReq)
	if err != nil {
		t.Fatal(err)
	}
	h.selected["s1"] = mt.BrowserID
	// Reading u1 state after managed tab exists must not reuse u1's old rev with a new managedCount.
	u1StateWithManaged, err := h.command(browserCommand{Action: "state", TabID: "u1"})
	if err != nil || u1StateWithManaged.ManagedCount != 1 || u1StateWithManaged.Rev <= paused.Rev {
		t.Fatalf("state after managed count change must carry newer rev: prev=%+v got=%+v", paused, u1StateWithManaged)
	}

	cleaned, err := h.command(browserCommand{Action: "clean_managed"})
	if err != nil || cleaned.ManagedCount != 0 || cleaned.Rev <= u1StateWithManaged.Rev {
		t.Fatalf("clean_managed did not advance rev or clear managedCount: %+v err=%v", cleaned, err)
	}
	if len(cleaned.Tabs) != 1 || cleaned.Tabs[0].Rev != cleaned.Rev || cleaned.Tabs[0].ManagedCount != 0 {
		t.Fatalf("snapshot tab rev/managedCount mismatch after clean_managed: %+v", cleaned.Tabs)
	}

	// clean_managed that only clears h.selected still advances rev.
	h.selected["s2"] = h.tabs["u1"].BrowserID
	revBeforeSelectedClean := h.rev
	cleanedSel, err := h.command(browserCommand{Action: "clean_managed"})
	if err != nil || len(h.selected) != 0 || cleanedSel.Rev <= revBeforeSelectedClean {
		t.Fatalf("clean_managed clearing selected only must advance rev: before=%d got=%+v err=%v", revBeforeSelectedClean, cleanedSel, err)
	}

	// Create failure does not leave Loading=true or omit Error.
	fn.failCreate = true
	failed, err := h.command(browserCommand{Action: "create", TabID: "u2", URL: "https://fail.example/"})
	if err == nil || failed.Loading || failed.Error == "" || failed.Rev <= cleanedSel.Rev {
		t.Fatalf("expected failed create with Loading=false and newer rev, got state=%+v err=%v", failed, err)
	}
}

func TestDarwinOneShotFrontAndKeepLimitDoNotDivergeOnSameRev(t *testing.T) {
	t.Parallel()
	ch := make(chan bridgeSSEEvent, 16)
	h := &browserHost{
		native: newFakeDarwinBrowserNative(),
		tabs:   map[string]*browserTab{},
		bridge: &desktopBridge{clients: map[chan bridgeSSEEvent]struct{}{ch: {}}},
	}
	defer h.shutdown()

	r := browserRequest{SessionID: "one", TopicID: "t"}
	r.Args.URL = "https://example.org/"
	r.Args.Front = true
	tab, err := h.newManaged(r)
	if err != nil {
		t.Fatal(err)
	}
	evState := <-ch
	if evState.Name != "browser_state" {
		t.Fatalf("expected browser_state first, got %s", evState.Name)
	}
	stSSE := evState.Data.(browserState)
	evFront := <-ch
	if evFront.Name != "browser_front" {
		t.Fatalf("expected one-shot browser_front event, got %s", evFront.Name)
	}
	st, err := h.command(browserCommand{Action: "state", TabID: tab.TabID})
	if err != nil {
		t.Fatal(err)
	}
	if stSSE.Rev != st.Rev {
		t.Fatalf("same rev diverged on front: sse=%+v state=%+v", stSSE, st)
	}

	for _, id := range []string{"u1", "u2", "u3"} {
		if _, err := h.command(browserCommand{Action: "create", TabID: id, URL: r.Args.URL}); err != nil {
			t.Fatal(err)
		}
	}
	keep, err := h.command(browserCommand{Action: "keep", TabID: tab.TabID})
	if err != nil || len(keep.Limit) == 0 {
		t.Fatalf("expected full keep limit response: keep=%+v err=%v", keep, err)
	}
	stAfter, err := h.command(browserCommand{Action: "state", TabID: tab.TabID})
	if err != nil {
		t.Fatal(err)
	}
	if keep.Rev == stAfter.Rev && len(keep.Limit) != len(stAfter.Limit) {
		t.Fatalf("same rev diverged on limit: keep=%+v state=%+v", keep, stAfter)
	}
}

func TestDarwinUserDialogDuringCollabHoldGoesToNativeSheet(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{native: fn, tabs: map[string]*browserTab{}}
	tab := &browserTab{host: h, browserState: browserState{TabID: "a", URL: "https://example.org/"}}
	h.addTab(tab)
	defer h.shutdown()
	// A user tab that retained the collaboration strip after an agent command
	// (collabHold) must still hand its dialog to the native sheet instead of
	// recording an engine dialog the agent would have to answer.
	tab.collabHold = time.NewTimer(time.Minute)
	defer tab.stopCollabHold()
	h.handleEvent(darwinEBEvent{Kind: "dialog", TabID: "a", ErrDesc: `{"type":"confirm","message":"Leave?"}`})
	if len(tab.engine.Dialog()) != 0 {
		t.Fatal("dialog recorded into engine for user tab during collabHold")
	}
	if len(fn.shown) != 1 || fn.shown[0] != "a" {
		t.Fatalf("expected native sheet, shown=%v", fn.shown)
	}
}

func TestDarwinAgentDialogExpiresAtCollabHoldEnd(t *testing.T) {
	t.Parallel()
	fn := newFakeDarwinBrowserNative()
	h := &browserHost{native: fn, tabs: map[string]*browserTab{}}
	tab := &browserTab{host: h, browserState: browserState{TabID: "a", URL: "https://example.org/"}}
	h.addTab(tab)
	defer h.shutdown()
	// A dialog captured while the agent operates stays pending in the engine;
	// once the collaboration hold expires the engine dialog must be released so
	// the page's JS thread is not frozen by an invisible dialog.
	tab.Operation = "browser_click"
	h.handleEvent(darwinEBEvent{Kind: "dialog", TabID: "a", ErrDesc: `{"type":"confirm","message":"Continue?"}`})
	if len(tab.engine.Dialog()) == 0 {
		t.Fatal("expected engine dialog while agent operates")
	}
	tab.Operation = ""
	// finish() arms the collaboration hold; the expiry callback calls
	// expireDialog, which answers the native sheet and clears the engine dialog.
	tab.Operator = "agent"
	tab.Step = &browserStep{Tool: "browser_click"}
	tab.finish()
	if tab.collabHold == nil {
		t.Fatal("expected collaboration hold timer")
	}
	tab.collabHold.Stop()
	tab.expireCollabHold()
	if tab.Step != nil || tab.Operator != "" {
		t.Fatal("collaboration strip still visible after expiry")
	}
	if len(tab.engine.Dialog()) != 0 || len(fn.answered) != 1 || fn.answered[0] != "a" {
		t.Fatalf("dialog not released: dialog=%d answered=%v", len(tab.engine.Dialog()), fn.answered)
	}
}

func TestDarwinDialogAndSameDocumentNavigation(t *testing.T) {
	t.Parallel()
	h := &browserHost{native: newFakeDarwinBrowserNative(), tabs: map[string]*browserTab{}}
	tab := &browserTab{host: h, browserState: browserState{TabID: "a", Owner: "s", URL: "https://example.org/"}}
	h.addTab(tab)
	defer h.shutdown()
	for _, kind := range []string{"nav_start", "terminated", "answer"} {
		h.handleEvent(darwinEBEvent{Kind: "dialog", TabID: "a", ErrDesc: `{"type":"confirm","message":"Continue?"}`})
		if len(tab.engine.Dialog()) == 0 {
			t.Fatal("missing dialog")
		}
		switch kind {
		case "answer":
			_ = tab.answerDialog(true, "")
		default:
			h.handleEvent(darwinEBEvent{Kind: kind, TabID: "a"})
		}
		if len(tab.engine.Dialog()) != 0 || len(tab.modal) != 0 {
			t.Fatal(kind)
		}
	}
	tab.Error = ""
	tab.Loading = true
	h.handleEvent(darwinEBEvent{Kind: "cancelled", TabID: "a", URL: "https://example.org/#part"})
	if tab.Loading || tab.Error != "" {
		t.Fatal(tab.browserState)
	}
}
