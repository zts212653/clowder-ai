package main

import (
	"sync"
)

// Win32 message constants used by the Windows activation focus deferrer.
// Kept OS-independent so the state machine is unit-tested on all platforms.
const (
	winMsgDestroy           uint32 = 0x0002 // WM_DESTROY
	winMsgActivate          uint32 = 0x0006 // WM_ACTIVATE
	winMsgSetFocus          uint32 = 0x0007 // WM_SETFOCUS
	winActivateInactive            = 0      // WA_INACTIVE
	winDeferredWebviewFocus uint32 = 0x8000 + 668
)

type winFocusOps struct {
	defWindowProc    func(hwnd uintptr, msg uint32, wp, lp uintptr) uintptr
	extendFrame      func(hwnd uintptr)
	postMessage      func(hwnd uintptr, msg uint32, wp, lp uintptr)
	foregroundWindow func() uintptr
	isWindowEnabled  func(hwnd uintptr) bool
}

type trackedWin struct {
	hwnd            uintptr
	resolveHWND     func() uintptr
	frameless       bool
	focus           func()
	isMinimised     func() bool
	onActivated     func()
	shouldSkipFocus func() bool

	// UI-thread-only fields (mutated solely inside WndProc on the Win32 UI thread).
	activatingDepth int
	pending         bool
	pendingGen      uintptr
}

// winFocusDeferrer works around wailsapp/wails#6595 (WebView2Feedback#5799 /
// wry#1924): Wails v3 synchronously calls MoveFocus(PROGRAMMATIC) inside
// WM_ACTIVATE and its nested WM_SETFOCUS while Windows is still mid-activation,
// which breaks TSF/IME caret anchoring and drops CJK candidate windows to (0,0).
//
// Intercepting WM_ACTIVATE (active states) and activation-nested WM_SETFOCUS
// lets DefWindowProc finish activation first, then posts a custom message to
// focus the WebView2 controller on the next UI message-loop turn.
type winFocusDeferrer struct {
	ops winFocusOps

	mu      sync.Mutex
	entries []*trackedWin
}

func newWinFocusDeferrer(ops winFocusOps) *winFocusDeferrer {
	return &winFocusDeferrer{ops: ops}
}

func (d *winFocusDeferrer) register(entry *trackedWin) {
	if entry == nil {
		return
	}
	d.mu.Lock()
	d.entries = append(d.entries, entry)
	d.mu.Unlock()
}

func (d *winFocusDeferrer) remove(target *trackedWin) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for i, e := range d.entries {
		if e == target {
			d.entries = append(d.entries[:i], d.entries[i+1:]...)
			return
		}
	}
}

func (d *winFocusDeferrer) find(hwnd uintptr) *trackedWin {
	if hwnd == 0 {
		return nil
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, e := range d.entries {
		if e.hwnd == hwnd {
			return e
		}
	}
	for _, e := range d.entries {
		if e.hwnd == 0 && e.resolveHWND != nil {
			if resolved := e.resolveHWND(); resolved != 0 {
				e.hwnd = resolved
				if resolved == hwnd {
					return e
				}
			}
		}
	}
	return nil
}

func (d *winFocusDeferrer) handleMessage(hwnd uintptr, msg uint32, wp, lp uintptr) (uintptr, bool) {
	switch msg {
	case winMsgActivate, winMsgSetFocus, winDeferredWebviewFocus, winMsgDestroy:
	default:
		return 0, false
	}

	entry := d.find(hwnd)
	if entry == nil {
		return 0, false
	}

	switch msg {
	case winMsgDestroy:
		entry.pending = false
		entry.pendingGen++
		d.remove(entry)
		return 0, false

	case winMsgActivate:
		activeState := wp & 0xffff
		minimized := (wp>>16)&0xffff != 0
		if activeState == winActivateInactive {
			entry.pending = false
			entry.pendingGen++
			return 0, false
		}

		entry.activatingDepth++
		var ret uintptr
		if d.ops.defWindowProc != nil {
			ret = d.ops.defWindowProc(hwnd, msg, wp, lp)
		}
		entry.activatingDepth--

		if entry.frameless && d.ops.extendFrame != nil {
			d.ops.extendFrame(hwnd)
		}
		if entry.onActivated != nil {
			entry.onActivated()
		}

		skip := minimized || (entry.shouldSkipFocus != nil && entry.shouldSkipFocus())
		entry.pendingGen++
		if skip {
			entry.pending = false
		} else {
			entry.pending = true
			if d.ops.postMessage != nil {
				d.ops.postMessage(hwnd, winDeferredWebviewFocus, entry.pendingGen, 0)
			}
		}
		return ret, true

	case winMsgSetFocus:
		if entry.activatingDepth <= 0 {
			return 0, false
		}
		var ret uintptr
		if d.ops.defWindowProc != nil {
			ret = d.ops.defWindowProc(hwnd, msg, wp, lp)
		}
		return ret, true

	case winDeferredWebviewFocus:
		if !entry.pending || wp != entry.pendingGen {
			return 0, true
		}
		entry.pending = false
		if d.ops.foregroundWindow != nil && d.ops.foregroundWindow() != hwnd {
			return 0, true
		}
		if entry.isMinimised != nil && entry.isMinimised() {
			return 0, true
		}
		if d.ops.isWindowEnabled != nil && !d.ops.isWindowEnabled(hwnd) {
			return 0, true
		}
		if entry.shouldSkipFocus != nil && entry.shouldSkipFocus() {
			return 0, true
		}
		if entry.focus != nil {
			entry.focus()
		}
		return 0, true
	}

	return 0, false
}
