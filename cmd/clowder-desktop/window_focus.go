package main

import (
	"sync"
)

// Win32 message constants used by the Windows frameless window lifecycle
// interceptor (deferred activation focus + live maximized work-area clamping).
// Kept OS-independent so the state machine is unit-tested on all platforms.
const (
	winMsgDestroy               uint32 = 0x0002 // WM_DESTROY
	winMsgActivate              uint32 = 0x0006 // WM_ACTIVATE
	winMsgSetFocus              uint32 = 0x0007 // WM_SETFOCUS
	winMsgShowWindow            uint32 = 0x0018 // WM_SHOWWINDOW
	winMsgSettingChange         uint32 = 0x001A // WM_SETTINGCHANGE
	winMsgDisplayChange         uint32 = 0x007E // WM_DISPLAYCHANGE
	winMsgNCCalcSize            uint32 = 0x0083 // WM_NCCALCSIZE
	winMsgDPIChanged            uint32 = 0x02E0 // WM_DPICHANGED
	winSPISetWorkArea                  = 0x002F // SPI_SETWORKAREA
	winActivateInactive                = 0      // WA_INACTIVE
	winFitFirstShow             uint32 = 0x8000 + 670
	winDeferredWebviewFocus     uint32 = 0x8000 + 668
	winRefreshMaximisedWorkArea uint32 = 0x8000 + 669
)

type winRect struct{ Left, Top, Right, Bottom int32 }

func (r winRect) empty() bool { return r.Right <= r.Left || r.Bottom <= r.Top }

type winFocusOps struct {
	taskbarCreatedMsg uint32
	defWindowProc     func(hwnd uintptr, msg uint32, wp, lp uintptr) uintptr
	extendFrame       func(hwnd uintptr)
	postMessage       func(hwnd uintptr, msg uint32, wp, lp uintptr)
	foregroundWindow  func() uintptr
	isWindowEnabled   func(hwnd uintptr) bool
	isMaximised       func(hwnd uintptr) bool
	isVisible         func(hwnd uintptr) bool
	workArea          func(hwnd uintptr, rect *winRect) (winRect, bool)
	windowRect        func(hwnd uintptr) (winRect, bool)
	clientScreenRect  func(hwnd uintptr) (winRect, bool)
	nccalcRect        func(lp uintptr) *winRect
	setWindowRect     func(hwnd uintptr, rect winRect)
}

type trackedWin struct {
	hwnd            uintptr
	resolveHWND     func() uintptr
	frameless       bool
	focus           func()
	isMinimised     func() bool
	isFullscreen    func() bool
	onActivated     func()
	shouldSkipFocus func() bool

	// UI-thread-only fields (mutated solely inside WndProc on the Win32 UI thread).
	shown                  bool
	activatingDepth        int
	pending                bool
	pendingGen             uintptr
	workAreaRefreshPending bool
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

func (d *winFocusDeferrer) isWorkAreaRefreshTrigger(msg uint32, wp uintptr) bool {
	switch msg {
	case winMsgDisplayChange, winMsgDPIChanged:
		return true
	case winMsgSettingChange:
		return wp == winSPISetWorkArea
	case winMsgShowWindow:
		return wp != 0
	default:
		return d.ops.taskbarCreatedMsg != 0 && msg == d.ops.taskbarCreatedMsg
	}
}

func (d *winFocusDeferrer) isMaximisedFrameless(hwnd uintptr, entry *trackedWin) bool {
	return entry.frameless &&
		d.ops.isMaximised != nil && d.ops.isMaximised(hwnd) &&
		(entry.isMinimised == nil || !entry.isMinimised()) &&
		(entry.isFullscreen == nil || !entry.isFullscreen())
}

func (d *winFocusDeferrer) handleMessage(hwnd uintptr, msg uint32, wp, lp uintptr) (uintptr, bool) {
	switch msg {
	case winMsgActivate, winMsgSetFocus, winDeferredWebviewFocus, winMsgDestroy,
		winMsgNCCalcSize, winRefreshMaximisedWorkArea, winFitFirstShow:
	default:
		if !d.isWorkAreaRefreshTrigger(msg, wp) {
			return 0, false
		}
	}

	entry := d.find(hwnd)
	if entry == nil {
		return 0, false
	}

	switch msg {
	case winMsgDestroy:
		entry.pending, entry.workAreaRefreshPending = false, false
		entry.pendingGen++
		d.remove(entry)
		return 0, false

	case winFitFirstShow:
		if !entry.frameless || d.ops.isMaximised == nil || d.ops.isMaximised(hwnd) ||
			(entry.isMinimised != nil && entry.isMinimised()) || (entry.isFullscreen != nil && entry.isFullscreen()) ||
			d.ops.isVisible == nil || !d.ops.isVisible(hwnd) || d.ops.windowRect == nil || d.ops.workArea == nil || d.ops.setWindowRect == nil {
			return 0, true
		}
		// Wails centres without resizing. Use outer bounds in physical pixels,
		// matching SetWindowPos even on secondary monitors with negative origins.
		r, ok := d.ops.windowRect(hwnd)
		if !ok || r.empty() {
			return 0, true
		}
		work, ok := d.ops.workArea(hwnd, &r)
		if !ok || work.empty() {
			return 0, true
		}
		fit := r
		if r.Right-r.Left > work.Right-work.Left {
			fit.Left, fit.Right = work.Left, work.Right
		}
		if r.Bottom-r.Top > work.Bottom-work.Top {
			fit.Top, fit.Bottom = work.Top, work.Bottom
		}
		if fit != r {
			d.ops.setWindowRect(hwnd, fit)
		}
		return 0, true

	case winMsgNCCalcSize:
		// Clamp maximized frameless client rect to the monitor's live rcWork rather
		// than Wails v3's cached ScreenManager.PhysicalWorkArea, which can lag
		// behind SPI_SETWORKAREA / WM_DPICHANGED / Explorer restarts.
		if wp == 0 || lp == 0 || !d.isMaximisedFrameless(hwnd, entry) ||
			d.ops.nccalcRect == nil || d.ops.workArea == nil {
			return 0, false
		}
		rc := d.ops.nccalcRect(lp)
		if rc == nil {
			return 0, false
		}
		work, ok := d.ops.workArea(hwnd, rc)
		if !ok || work.empty() {
			return 0, false
		}
		*rc = work
		return 0, true

	case winRefreshMaximisedWorkArea:
		entry.workAreaRefreshPending = false
		if !d.isMaximisedFrameless(hwnd, entry) ||
			(d.ops.isVisible != nil && !d.ops.isVisible(hwnd)) ||
			d.ops.workArea == nil || d.ops.setWindowRect == nil {
			return 0, true
		}
		work, ok := d.ops.workArea(hwnd, nil)
		if !ok || work.empty() {
			return 0, true
		}
		if d.ops.clientScreenRect != nil {
			if cur, curOK := d.ops.clientScreenRect(hwnd); curOK && cur == work {
				return 0, true
			}
		}
		d.ops.setWindowRect(hwnd, work)
		return 0, true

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

	default:
		if msg == winMsgShowWindow && wp != 0 && entry.frameless && !entry.shown {
			entry.shown = true
			if d.ops.postMessage != nil && d.ops.isMaximised != nil && !d.ops.isMaximised(hwnd) {
				d.ops.postMessage(hwnd, winFitFirstShow, 0, 0)
			}
		}
		if d.isWorkAreaRefreshTrigger(msg, wp) && d.isMaximisedFrameless(hwnd, entry) && !entry.workAreaRefreshPending && d.ops.postMessage != nil {
			entry.workAreaRefreshPending = true
			d.ops.postMessage(hwnd, winRefreshMaximisedWorkArea, 0, 0)
		}
		return 0, false
	}
}
