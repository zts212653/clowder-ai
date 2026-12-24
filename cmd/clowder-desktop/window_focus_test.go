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
