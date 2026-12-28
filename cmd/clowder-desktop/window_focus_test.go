package main

import "testing"

type postedMsg struct {
	hwnd uintptr
	msg  uint32
	wp   uintptr
	lp   uintptr
}

func TestWinFocusDeferrerActivateDefersFocusAndBlocksNestedSetFocus(t *testing.T) {
	const mainHWND uintptr = 0x1001
	var (
		events       []string
		posted       []postedMsg
		focusCalls   int
		activeNotify int
		extendCalls  int
		d            *winFocusDeferrer
	)

	d = newWinFocusDeferrer(winFocusOps{
		defWindowProc: func(hwnd uintptr, msg uint32, wp, lp uintptr) uintptr {
			switch msg {
			case winMsgActivate:
				events = append(events, "def:activate")
				// Simulate Win32 DefWindowProc synchronously dispatching WM_SETFOCUS.
				if _, handled := d.handleMessage(hwnd, winMsgSetFocus, 0, 0); !handled {
					t.Error("expected nested WM_SETFOCUS during WM_ACTIVATE to be intercepted")
				}
			case winMsgSetFocus:
				events = append(events, "def:setfocus")
			}
			return 0
		},
		extendFrame: func(hwnd uintptr) {
			if hwnd != mainHWND {
				t.Errorf("extendFrame hwnd = %#x, want %#x", hwnd, mainHWND)
			}
			extendCalls++
			events = append(events, "extend")
		},
		postMessage: func(hwnd uintptr, msg uint32, wp, lp uintptr) {
			posted = append(posted, postedMsg{hwnd: hwnd, msg: msg, wp: wp, lp: lp})
			events = append(events, "post")
		},
		foregroundWindow: func() uintptr { return mainHWND },
		isWindowEnabled:  func(uintptr) bool { return true },
	})

	d.register(&trackedWin{
		resolveHWND: func() uintptr { return mainHWND },
		frameless:   true,
		focus: func() {
			focusCalls++
			events = append(events, "focus")
		},
		isMinimised: func() bool { return false },
		onActivated: func() {
			activeNotify++
			events = append(events, "activated")
		},
	})

	// WA_ACTIVE (1), not minimized
	if _, handled := d.handleMessage(mainHWND, winMsgActivate, 1, 0); !handled {
		t.Fatal("expected WM_ACTIVATE(WA_ACTIVE) to be handled")
	}
	if focusCalls != 0 {
		t.Fatalf("focus must not run synchronously inside WM_ACTIVATE, got %d calls", focusCalls)
	}
	if extendCalls != 1 || activeNotify != 1 {
		t.Fatalf("extendCalls=%d activeNotify=%d, want 1/1", extendCalls, activeNotify)
	}
	if len(posted) != 1 || posted[0].msg != winDeferredWebviewFocus {
		t.Fatalf("expected 1 deferred focus post, got %+v", posted)
	}

	// Next message-loop tick delivers the posted deferred focus message.
	if _, handled := d.handleMessage(posted[0].hwnd, posted[0].msg, posted[0].wp, posted[0].lp); !handled {
		t.Fatal("expected deferred focus message to be handled")
	}
	if focusCalls != 1 {
		t.Fatalf("focusCalls = %d, want 1", focusCalls)
	}

	wantOrder := []string{"def:activate", "def:setfocus", "extend", "activated", "post", "focus"}
	if len(events) != len(wantOrder) {
		t.Fatalf("events = %v, want %v", events, wantOrder)
	}
	for i := range wantOrder {
		if events[i] != wantOrder[i] {
			t.Fatalf("events[%d] = %q, want %q (all: %v)", i, events[i], wantOrder[i], events)
		}
	}
}

func TestWinFocusDeferrerSetFocusOutsideActivatePassesThrough(t *testing.T) {
	const mainHWND uintptr = 0x2002
	d := newWinFocusDeferrer(winFocusOps{})
	d.register(&trackedWin{hwnd: mainHWND})

	if _, handled := d.handleMessage(mainHWND, winMsgSetFocus, 0, 0); handled {
		t.Fatal("standalone WM_SETFOCUS must pass through to Wails for Tab focus handoff")
	}
}

func TestWinFocusDeferrerInactiveCancelsPendingDeferredFocus(t *testing.T) {
	const mainHWND uintptr = 0x3003
	var (
		posted     []postedMsg
		focusCalls int
	)
	d := newWinFocusDeferrer(winFocusOps{
		defWindowProc:    func(uintptr, uint32, uintptr, uintptr) uintptr { return 0 },
		postMessage:      func(hwnd uintptr, msg uint32, wp, lp uintptr) { posted = append(posted, postedMsg{hwnd, msg, wp, lp}) },
		foregroundWindow: func() uintptr { return mainHWND },
		isWindowEnabled:  func(uintptr) bool { return true },
	})
	d.register(&trackedWin{
		hwnd:  mainHWND,
		focus: func() { focusCalls++ },
	})

	// WA_CLICKACTIVE (2)
	d.handleMessage(mainHWND, winMsgActivate, 2, 0)
	if len(posted) != 1 {
		t.Fatalf("expected 1 posted message, got %d", len(posted))
	}

	// Window deactivates before the posted message is processed.
	if _, handled := d.handleMessage(mainHWND, winMsgActivate, winActivateInactive, 0); handled {
		t.Fatal("WA_INACTIVE must pass through to Wails")
	}

	// Late arrival of the stale posted message must be ignored.
	d.handleMessage(posted[0].hwnd, posted[0].msg, posted[0].wp, posted[0].lp)
	if focusCalls != 0 {
		t.Fatalf("stale deferred focus ran after WA_INACTIVE: focusCalls=%d", focusCalls)
	}
}

func TestWinFocusDeferrerGuardsAndEmbeddedBrowserYield(t *testing.T) {
	const mainHWND uintptr = 0x4004
	var (
		posted         []postedMsg
		focusCalls     int
		fgHWND         = mainHWND
		minimised      bool
		enabled        = true
		skipForBrowser bool
	)
	d := newWinFocusDeferrer(winFocusOps{
		defWindowProc:    func(uintptr, uint32, uintptr, uintptr) uintptr { return 0 },
		postMessage:      func(hwnd uintptr, msg uint32, wp, lp uintptr) { posted = append(posted, postedMsg{hwnd, msg, wp, lp}) },
		foregroundWindow: func() uintptr { return fgHWND },
		isWindowEnabled:  func(uintptr) bool { return enabled },
	})
	d.register(&trackedWin{
		hwnd:            mainHWND,
		focus:           func() { focusCalls++ },
		isMinimised:     func() bool { return minimised },
		shouldSkipFocus: func() bool { return skipForBrowser },
	})

	// 1. Minimized activation flag in HIWORD(wParam) must not post deferred focus.
	d.handleMessage(mainHWND, winMsgActivate, (1<<16)|1, 0)
	if len(posted) != 0 {
		t.Fatalf("minimized WM_ACTIVATE should not post focus, got %d", len(posted))
	}

	// 2. Embedded browser owning activation must not post main-webview focus.
	skipForBrowser = true
	d.handleMessage(mainHWND, winMsgActivate, 1, 0)
	if len(posted) != 0 {
		t.Fatalf("embedded browser activation should skip main focus post, got %d", len(posted))
	}
	skipForBrowser = false

	// 3. Foreground lost before deferred tick -> skip focus.
	d.handleMessage(mainHWND, winMsgActivate, 1, 0)
	fgHWND = 0x9999
	d.handleMessage(posted[0].hwnd, posted[0].msg, posted[0].wp, posted[0].lp)
	if focusCalls != 0 {
		t.Fatalf("expected focus skipped when foreground changed, got %d", focusCalls)
	}
	fgHWND = mainHWND

	// 4. Minimised before deferred tick -> skip focus.
	d.handleMessage(mainHWND, winMsgActivate, 1, 0)
	minimised = true
	d.handleMessage(posted[1].hwnd, posted[1].msg, posted[1].wp, posted[1].lp)
	if focusCalls != 0 {
		t.Fatalf("expected focus skipped when minimised, got %d", focusCalls)
	}
	minimised = false

	// 5. Window disabled (modal dialog open) -> skip focus.
	d.handleMessage(mainHWND, winMsgActivate, 1, 0)
	enabled = false
	d.handleMessage(posted[2].hwnd, posted[2].msg, posted[2].wp, posted[2].lp)
	if focusCalls != 0 {
		t.Fatalf("expected focus skipped when disabled, got %d", focusCalls)
	}
	enabled = true

	// 6. Embedded browser claims focus before deferred tick -> skip focus.
	d.handleMessage(mainHWND, winMsgActivate, 1, 0)
	skipForBrowser = true
	d.handleMessage(posted[3].hwnd, posted[3].msg, posted[3].wp, posted[3].lp)
	if focusCalls != 0 {
		t.Fatalf("expected focus skipped when embedded browser owns focus, got %d", focusCalls)
	}
	skipForBrowser = false

	// 7. Rapid double activation: stale first message ignored, latest runs once.
	d.handleMessage(mainHWND, winMsgActivate, 1, 0)
	d.handleMessage(mainHWND, winMsgActivate, 2, 0)
	d.handleMessage(posted[4].hwnd, posted[4].msg, posted[4].wp, posted[4].lp)
	if focusCalls != 0 {
		t.Fatalf("expected superseded deferred message to be ignored, got %d", focusCalls)
	}
	d.handleMessage(posted[5].hwnd, posted[5].msg, posted[5].wp, posted[5].lp)
	if focusCalls != 1 {
		t.Fatalf("expected latest deferred message to invoke focus once, got %d", focusCalls)
	}

	// 8. WM_DESTROY unregisters the window and passes through to Wails.
	if _, handled := d.handleMessage(mainHWND, winMsgDestroy, 0, 0); handled {
		t.Fatal("WM_DESTROY must pass through to Wails")
	}
	if d.find(mainHWND) != nil {
		t.Fatal("expected window entry to be removed on WM_DESTROY")
	}
}

func TestWinFocusDeferrerNCCalcSizeClampsMaximisedFramelessToLiveWorkArea(t *testing.T) {
	t.Parallel()
	const mainHWND, fakeLP uintptr = 0x5005, 0x1234
	maximised, minimised, fullscreen, workOK := true, false, false, true
	liveWork := winRect{0, 0, 3120, 1960}
	proposed := winRect{-20, -20, 3140, 1980}
	var gotProposed winRect

	d := newWinFocusDeferrer(winFocusOps{
		isMaximised: func(uintptr) bool { return maximised },
		nccalcRect: func(lp uintptr) *winRect {
			if lp != fakeLP {
				return nil
			}
			return &proposed
		},
		workArea: func(_ uintptr, r *winRect) (winRect, bool) {
			if r != nil {
				gotProposed = *r
			}
			return liveWork, workOK
		},
	})
	entry := &trackedWin{
		hwnd:         mainHWND,
		frameless:    true,
		isMinimised:  func() bool { return minimised },
		isFullscreen: func() bool { return fullscreen },
	}
	d.register(entry)

	if ret, handled := d.handleMessage(mainHWND, winMsgNCCalcSize, 1, fakeLP); !handled || ret != 0 {
		t.Fatalf("WM_NCCALCSIZE maximised = (%d, %v), want (0, true)", ret, handled)
	}
	if gotProposed != (winRect{-20, -20, 3140, 1980}) || proposed != liveWork {
		t.Fatalf("gotProposed=%+v proposed=%+v, want clamped %+v", gotProposed, proposed, liveWork)
	}

	for _, tc := range []struct {
		name  string
		setup func()
		wp    uintptr
		lp    uintptr
	}{
		{"wParam=0", nil, 0, fakeLP},
		{"lParam=0", nil, 1, 0},
		{"not maximised", func() { maximised = false }, 1, fakeLP},
		{"minimised while maximised", func() { minimised = true }, 1, fakeLP},
		{"fullscreen", func() { fullscreen = true }, 1, fakeLP},
		{"non-frameless", func() { entry.frameless = false }, 1, fakeLP},
		{"monitor query failed", func() { workOK = false }, 1, fakeLP},
		{"empty work area", func() { liveWork = winRect{} }, 1, fakeLP},
	} {
		maximised, minimised, fullscreen, workOK, entry.frameless = true, false, false, true, true
		liveWork = winRect{0, 0, 3120, 1960}
		proposed = winRect{-20, -20, 3140, 1980}
		if tc.setup != nil {
			tc.setup()
		}
		if _, handled := d.handleMessage(mainHWND, winMsgNCCalcSize, tc.wp, tc.lp); handled {
			t.Fatalf("%s: expected pass-through, got handled=true", tc.name)
		}
		if proposed != (winRect{-20, -20, 3140, 1980}) {
			t.Fatalf("%s: proposed rect mutated on pass-through: %+v", tc.name, proposed)
		}
	}
}

func TestWinFocusDeferrerWorkAreaRefreshCoalescesAndRepairsDrift(t *testing.T) {
	t.Parallel()
	const mainHWND uintptr = 0x6006
	const taskbarCreated uint32 = 0xC123
	maximised, minimised, fullscreen, visible := true, false, false, true
	liveWork := winRect{0, 0, 3120, 1960}
	clientRect := winRect{0, 0, 3120, 2040}
	var posted []postedMsg
	var applied []winRect

	d := newWinFocusDeferrer(winFocusOps{
		taskbarCreatedMsg: taskbarCreated,
		isMaximised:       func(uintptr) bool { return maximised },
		isVisible:         func(uintptr) bool { return visible },
		postMessage: func(hwnd uintptr, msg uint32, wp, lp uintptr) {
			posted = append(posted, postedMsg{hwnd, msg, wp, lp})
		},
		workArea:         func(uintptr, *winRect) (winRect, bool) { return liveWork, true },
		clientScreenRect: func(uintptr) (winRect, bool) { return clientRect, true },
		setWindowRect:    func(_ uintptr, r winRect) { applied = append(applied, r); clientRect = r },
	})
	d.register(&trackedWin{
		hwnd:         mainHWND,
		frameless:    true,
		isMinimised:  func() bool { return minimised },
		isFullscreen: func() bool { return fullscreen },
	})

	// Unrelated messages must pass through without scheduling refresh.
	if _, h := d.handleMessage(mainHWND, winMsgSettingChange, 0, 0); h {
		t.Fatal("unrelated WM_SETTINGCHANGE must pass through")
	}
	if _, h := d.handleMessage(mainHWND, winMsgShowWindow, 0, 0); h {
		t.Fatal("WM_SHOWWINDOW(hide) must pass through")
	}
	if len(posted) != 0 {
		t.Fatalf("expected 0 refresh posts, got %+v", posted)
	}

	// Work-area / display / DPI / Explorer-restart / show triggers pass through and coalesce.
	for _, ev := range []struct {
		msg uint32
		wp  uintptr
	}{
		{winMsgSettingChange, winSPISetWorkArea},
		{winMsgDisplayChange, 0},
		{winMsgDPIChanged, 0},
		{taskbarCreated, 0},
		{winMsgShowWindow, 1},
	} {
		if _, h := d.handleMessage(mainHWND, ev.msg, ev.wp, 0); h {
			t.Fatalf("msg %#x must pass through to Wails", ev.msg)
		}
	}
	if len(posted) != 1 || posted[0].msg != winRefreshMaximisedWorkArea {
		t.Fatalf("expected 1 coalesced refresh post, got %+v", posted)
	}

	// Deferred refresh fixes drifted rect once, then no-ops when already aligned.
	if _, h := d.handleMessage(mainHWND, winRefreshMaximisedWorkArea, 0, 0); !h {
		t.Fatal("winRefreshMaximisedWorkArea must be handled")
	}
	if len(applied) != 1 || applied[0] != liveWork {
		t.Fatalf("applied = %+v, want [%+v]", applied, liveWork)
	}
	d.handleMessage(mainHWND, winMsgSettingChange, winSPISetWorkArea, 0)
	d.handleMessage(mainHWND, winRefreshMaximisedWorkArea, 0, 0)
	if len(posted) != 2 || len(applied) != 1 {
		t.Fatalf("aligned window should repost (%d) but not reapply (%d)", len(posted), len(applied))
	}

	// Hidden, restored, minimised, or fullscreen states skip repositioning.
	clientRect = winRect{0, 0, 3120, 2080}
	for _, mutate := range []func(){
		func() { visible = false },
		func() { maximised = false },
		func() { minimised = true },
		func() { fullscreen = true },
	} {
		visible, maximised, minimised, fullscreen = true, true, false, false
		mutate()
		d.handleMessage(mainHWND, winRefreshMaximisedWorkArea, 0, 0)
	}
	if len(applied) != 1 {
		t.Fatalf("guarded states must skip setWindowRect, got %+v", applied)
	}
}
func TestNormalFirstShowFitsWorkArea(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct{ window, work, want winRect }{
		{winRect{-9, -33, 1288, 704}, winRect{0, 0, 1280, 672}, winRect{0, 0, 1280, 672}},
		{winRect{-1500, 15, -600, 815}, winRect{-1600, 40, 0, 760}, winRect{-1500, 40, -600, 760}},
		{winRect{10, 10, 900, 650}, winRect{0, 0, 1280, 672}, winRect{}},
	} {
		var posted uint32
		var got winRect
		d := newWinFocusDeferrer(winFocusOps{
			isMaximised:   func(uintptr) bool { return false },
			isVisible:     func(uintptr) bool { return true },
			postMessage:   func(_ uintptr, msg uint32, _, _ uintptr) { posted = msg },
			workArea:      func(uintptr, *winRect) (winRect, bool) { return tc.work, true },
			windowRect:    func(uintptr) (winRect, bool) { return tc.window, true },
			setWindowRect: func(_ uintptr, r winRect) { got = r },
		})
		d.register(&trackedWin{hwnd: 1, frameless: true})
		d.handleMessage(1, winMsgShowWindow, 1, 0)
		if posted == 0 {
			t.Fatal("missing deferred first show")
		}
		d.handleMessage(1, posted, 0, 0)
		if got != tc.want {
			t.Errorf("got %v want %v", got, tc.want)
		}
		posted = 0
		d.handleMessage(1, winMsgShowWindow, 1, 0)
		if posted != 0 {
			t.Error("later shows must preserve user placement")
		}
	}
}
