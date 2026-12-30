//go:build windows

package main

import (
	"math"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

const (
	wmTrayPopoverSync    = w32.WM_APP + 41
	wmTrayPopoverShow    = w32.WM_APP + 42
	wmTrayPopoverHide    = w32.WM_APP + 43
	wmTrayPopoverLeave   = w32.WM_APP + 44
	wmTrayPopoverClose   = w32.WM_APP + 45
	wmTrayPopoverHover   = w32.WM_APP + 46
	wmWailsSystray       = w32.WM_USER + 1
	trayHoverTimerID     = 1
	trayHoverShowTimerID = 2
	trayHoverPollMs      = 80
	trayHoverShowDelayMs = 160
	trayHoverThrottle    = 40 * time.Millisecond
	trayHoverDismissDur  = 320 * time.Millisecond

	winCsDropShadow                = 0x00020000
	winMaNoActivate                = 3
	winIdcArrow                    = 32512
	winIdcHand                     = 32649
	winVkLButton                   = 0x01
	winVkRButton                   = 0x02
	winVkEscape                    = 0x1B
	winDwmwaUseImmersiveDarkMode   = 20
	winDwmwaWindowCornerPreference = 33
	winDwmwcpRound                 = 2
)

var (
	modPopUser32 = windows.NewLazySystemDLL("user32.dll")
	modPopDwmapi = windows.NewLazySystemDLL("dwmapi.dll")
	modPopKernel = windows.NewLazySystemDLL("kernel32.dll")

	procPopRegisterClassExW = modPopUser32.NewProc("RegisterClassExW")
	procPopCreateWindowExW  = modPopUser32.NewProc("CreateWindowExW")
	procPopDestroyWindow    = modPopUser32.NewProc("DestroyWindow")
	procPopShowWindow       = modPopUser32.NewProc("ShowWindow")
	procPopSetWindowPos     = modPopUser32.NewProc("SetWindowPos")
	procPopGetWindowRect    = modPopUser32.NewProc("GetWindowRect")
	procPopInvalidateRect   = modPopUser32.NewProc("InvalidateRect")
	procPopGetMessageW      = modPopUser32.NewProc("GetMessageW")
	procPopTranslateMessage = modPopUser32.NewProc("TranslateMessage")
	procPopDispatchMessageW = modPopUser32.NewProc("DispatchMessageW")
	procPopPostMessageW     = modPopUser32.NewProc("PostMessageW")
	procPopPostQuitMessage  = modPopUser32.NewProc("PostQuitMessage")
	procPopDefWindowProcW   = modPopUser32.NewProc("DefWindowProcW")
	procPopSetTimer         = modPopUser32.NewProc("SetTimer")
	procPopKillTimer        = modPopUser32.NewProc("KillTimer")
	procPopGetAsyncKeyState = modPopUser32.NewProc("GetAsyncKeyState")
	procPopMonitorFromPoint = modPopUser32.NewProc("MonitorFromPoint")
	procPopGetMonitorInfoW  = modPopUser32.NewProc("GetMonitorInfoW")
	procPopLoadCursorW      = modPopUser32.NewProc("LoadCursorW")
	procPopSetCursor        = modPopUser32.NewProc("SetCursor")
	procPopGetDpiForWindow  = modPopUser32.NewProc("GetDpiForWindow")
	procPopGetModuleHandleW = modPopKernel.NewProc("GetModuleHandleW")
	procPopDwmSetAttr       = modPopDwmapi.NewProc("DwmSetWindowAttribute")
)

type winPopWndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type winPoint struct {
	X, Y int32
}

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      winPoint
}

var (
	winPopRegistryMu   sync.RWMutex
	winPopRegistry     = map[uintptr]*windowsTrayPopover{}
	winActivePopMu     sync.RWMutex
	winActivePop       *windowsTrayPopover
	winPopClassOnce    sync.Once
	winPopClassErr     error
	winPopWndProcCB    = syscall.NewCallback(winTrayPopoverWndProc)
	winPopClassNamePtr = windows.StringToUTF16Ptr("ClowderTrayPopoverWnd")
)

type winVisibleRow struct {
	topicID string
	index   int
	rect    trayRect
}

type windowsTrayPopover struct {
	mu          sync.Mutex
	hooks       trayPopoverHooks
	state       trayPopoverState
	hwnd        uintptr
	started     bool
	closed      bool
	done        chan struct{}
	anchorHint  trayRect
	trayHWND    uintptr
	trayUID     uint32
	lastHoverAt time.Time

	// UI-thread-only fields (accessed exclusively inside the Win32 message loop).
	visible      bool
	hoverPending bool
	hoverRow     int
	hoverPriv    bool
	scrollY      int
	wheelRem     int
	privacyRect  trayRect
	visibleRows  []winVisibleRow
	popupRect    trayRect
	anchorRect   trayRect
	leftAt       time.Time
	prevMouseDn  bool
	dpi          int
}

func newPlatformTrayPopover() platformTrayPopover {
	return &windowsTrayPopover{
		hoverRow: -1,
		dpi:      96,
	}
}

func trayHoverWindowProc(hwnd uintptr, msg uint32, _, lp uintptr) {
	if msg != wmWailsSystray {
		return
	}
	winActivePopMu.RLock()
	p := winActivePop
	winActivePopMu.RUnlock()
	if p == nil {
		return
	}
	event := lp & 0xffff
	uid := uint32((lp >> 16) & 0xffff)
	switch event {
	case w32.WM_MOUSEMOVE, w32.NIN_POPUPOPEN:
		p.onTrayHoverMessage(hwnd, uid)
	case w32.NIN_POPUPCLOSE:
		p.post(wmTrayPopoverLeave)
	case w32.WM_LBUTTONUP, w32.WM_RBUTTONUP, w32.WM_CONTEXTMENU, w32.WM_LBUTTONDBLCLK, w32.WM_RBUTTONDBLCLK:
		p.Hide()
	}
}

func (p *windowsTrayPopover) Attach(tray *application.SystemTray, hooks trayPopoverHooks) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.hooks = hooks
	p.ensureWorkerLocked()
	p.mu.Unlock()

	winActivePopMu.Lock()
	winActivePop = p
	winActivePopMu.Unlock()

	if tray == nil {
		return
	}
	tray.OnRightClick(func() {
		p.Hide()
		tray.OpenMenu()
	})
}

func (p *windowsTrayPopover) Update(state trayPopoverState) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.state = state
	hwnd := p.hwnd
	p.mu.Unlock()

	if hwnd != 0 {
		procPopPostMessageW.Call(hwnd, wmTrayPopoverSync, 0, 0)
	}
}

func (p *windowsTrayPopover) Hide() {
	p.post(wmTrayPopoverHide)
}

func (p *windowsTrayPopover) Close() {
	winActivePopMu.Lock()
	if winActivePop == p {
		winActivePop = nil
	}
	winActivePopMu.Unlock()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	hwnd := p.hwnd
	done := p.done
	p.mu.Unlock()

	if hwnd != 0 {
		procPopPostMessageW.Call(hwnd, wmTrayPopoverClose, 0, 0)
	}
	if done != nil {
		select {
		case <-done:
		case <-time.After(1200 * time.Millisecond):
		}
	}
}

func (p *windowsTrayPopover) post(msg uint32) {
	p.mu.Lock()
	hwnd := p.hwnd
	closed := p.closed
	p.mu.Unlock()
	if !closed && hwnd != 0 {
		procPopPostMessageW.Call(hwnd, uintptr(msg), 0, 0)
	}
}

func (p *windowsTrayPopover) onTrayHoverMessage(trayHWND uintptr, trayUID uint32) {
	now := time.Now()
	p.mu.Lock()
	if p.closed || len(p.state.Items) == 0 || p.hwnd == 0 {
		p.mu.Unlock()
		return
	}
	p.trayHWND = trayHWND
	p.trayUID = trayUID
	if !p.lastHoverAt.IsZero() && now.Sub(p.lastHoverAt) < trayHoverThrottle {
		p.mu.Unlock()
		return
	}
	p.lastHoverAt = now
	hwnd := p.hwnd
	p.mu.Unlock()
	procPopPostMessageW.Call(hwnd, wmTrayPopoverHover, 0, 0)
}

func resolveWindowsTrayAnchor(trayHWND uintptr, trayUID uint32) (trayRect, bool) {
	if trayHWND != 0 {
		if rc, err := w32.GetSystrayBounds(w32.HWND(trayHWND), trayUID); err == nil && rc != nil {
			if r := (trayRect{int(rc.Left), int(rc.Top), int(rc.Right), int(rc.Bottom)}); r.Width() > 0 && r.Height() > 0 {
				return r, true
			}
		}
	}
	if x, y, ok := w32.GetCursorPos(); ok {
		return trayRect{x - 18, y - 18, x + 18, y + 18}, true
	}
	return trayRect{}, false
}

func (p *windowsTrayPopover) ensureWorkerLocked() {
	if p.started {
		return
	}
	p.started = true
	p.done = make(chan struct{})
	ready := make(chan struct{})
	go p.runMessageLoop(ready, p.done)
	p.mu.Unlock()
	<-ready
	p.mu.Lock()
}

func registerWindowsPopoverClass() error {
	winPopClassOnce.Do(func() {
		hInst, _, _ := procPopGetModuleHandleW.Call(0)
		hCur, _, _ := procPopLoadCursorW.Call(0, winIdcArrow)
		wc := winPopWndClassExW{
			cbSize:        uint32(unsafe.Sizeof(winPopWndClassExW{})),
			style:         winCsDropShadow,
			lpfnWndProc:   winPopWndProcCB,
			hInstance:     hInst,
			hCursor:       hCur,
			lpszClassName: winPopClassNamePtr,
		}
		atom, _, err := procPopRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			winPopClassErr = err
		}
	})
	return winPopClassErr
}

func (p *windowsTrayPopover) runMessageLoop(ready, done chan struct{}) {
	runtime.LockOSThread()
	defer close(done)

	if err := registerWindowsPopoverClass(); err != nil {
		close(ready)
		return
	}
	hInst, _, _ := procPopGetModuleHandleW.Call(0)
	hwnd, _, _ := procPopCreateWindowExW.Call(
		w32.WS_EX_TOPMOST|w32.WS_EX_TOOLWINDOW|w32.WS_EX_NOACTIVATE,
		uintptr(unsafe.Pointer(winPopClassNamePtr)),
		0,
		w32.WS_POPUP|w32.WS_CLIPCHILDREN,
		0, 0, trayPopoverWidthDIP, 120,
		0, 0, hInst, 0,
	)
	if hwnd == 0 {
		close(ready)
		return
	}

	winPopRegistryMu.Lock()
	winPopRegistry[hwnd] = p
	winPopRegistryMu.Unlock()

	p.mu.Lock()
	p.hwnd = hwnd
	shouldClose := p.closed
	p.mu.Unlock()

	p.applyDwmAttributes(hwnd, false)
	close(ready)

	if shouldClose {
		procPopDestroyWindow.Call(hwnd)
	} else {
		var msg winMsg
		for {
			ret, _, _ := procPopGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
			if int32(ret) <= 0 {
				break
			}
			procPopTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			procPopDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}

	winPopRegistryMu.Lock()
	delete(winPopRegistry, hwnd)
	winPopRegistryMu.Unlock()

	p.mu.Lock()
	if p.hwnd == hwnd {
		p.hwnd = 0
	}
	p.mu.Unlock()
}

func (p *windowsTrayPopover) applyDwmAttributes(hwnd uintptr, dark bool) {
	if hwnd == 0 || procPopDwmSetAttr.Find() != nil {
		return
	}
	cornerPref := uint32(winDwmwcpRound)
	procPopDwmSetAttr.Call(hwnd, winDwmwaWindowCornerPreference, uintptr(unsafe.Pointer(&cornerPref)), unsafe.Sizeof(cornerPref))
	var darkVal uint32
	if dark {
		darkVal = 1
	}
	procPopDwmSetAttr.Call(hwnd, winDwmwaUseImmersiveDarkMode, uintptr(unsafe.Pointer(&darkVal)), unsafe.Sizeof(darkVal))
}

func (p *windowsTrayPopover) readDPI(hwnd uintptr) int {
	if procPopGetDpiForWindow.Find() == nil {
		if d, _, _ := procPopGetDpiForWindow.Call(hwnd); d >= 72 && d <= 480 {
			return int(d)
		}
	}
	return 96
}

func (p *windowsTrayPopover) scale(dip int) int {
	return int(math.Round(float64(dip) * float64(p.dpi) / 96.0))
}

func winTrayPopoverWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	winPopRegistryMu.RLock()
	p := winPopRegistry[hwnd]
	winPopRegistryMu.RUnlock()
	if p == nil {
		ret, _, _ := procPopDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
		return ret
	}

	switch msg {
	case wmTrayPopoverSync:
		p.onSync(hwnd)
		return 0
	case wmTrayPopoverHover:
		p.onHover(hwnd)
		return 0
	case wmTrayPopoverShow:
		p.onShow(hwnd)
		return 0
	case wmTrayPopoverHide:
		p.hideUI(hwnd)
		return 0
	case wmTrayPopoverLeave:
		p.cancelPendingHoverShow(hwnd)
		if p.visible && p.leftAt.IsZero() {
			p.leftAt = time.Now()
		}
		return 0
	case wmTrayPopoverClose:
		p.hideUI(hwnd)
		procPopDestroyWindow.Call(hwnd)
		return 0
	case w32.WM_DESTROY:
		procPopPostQuitMessage.Call(0)
		return 0
	case w32.WM_ERASEBKGND:
		return 1
	case w32.WM_MOUSEACTIVATE:
		return winMaNoActivate
	case w32.WM_PAINT:
		p.onPaint(hwnd)
		return 0
	case w32.WM_MOUSEMOVE:
		p.onMouseMove(hwnd, int(int16(lParam&0xffff)), int(int16((lParam>>16)&0xffff)))
		return 0
	case w32.WM_SETCURSOR:
		if p.hoverRow >= 0 || p.hoverPriv {
			hCur, _, _ := procPopLoadCursorW.Call(0, winIdcHand)
			procPopSetCursor.Call(hCur)
			return 1
		}
	case w32.WM_LBUTTONUP:
		p.onClick(hwnd, int(int16(lParam&0xffff)), int(int16((lParam>>16)&0xffff)))
		return 0
	case w32.WM_MOUSEWHEEL:
		p.onWheel(hwnd, int(int16((wParam>>16)&0xffff)))
		return 0
	case w32.WM_TIMER:
		switch wParam {
		case trayHoverTimerID:
			p.onHoverPoll(hwnd)
		case trayHoverShowTimerID:
			p.onHoverShowTimer(hwnd)
		}
		return 0
	}
	ret, _, _ := procPopDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
}

func (p *windowsTrayPopover) isVisible() bool {
	p.mu.Lock()
	v := p.visible
	p.mu.Unlock()
	return v
}

func (p *windowsTrayPopover) snapshotState() trayPopoverState {
	p.mu.Lock()
	st := p.state
	p.mu.Unlock()
	return st
}

func (p *windowsTrayPopover) listViewport(w, h int) trayRect {
	pad := p.scale(trayPopoverPadDIP)
	headerH := p.scale(trayPopoverHeaderHeightDP)
	return trayRect{Left: pad, Top: pad + headerH, Right: w - pad, Bottom: h - pad}
}

func (p *windowsTrayPopover) clampScroll(itemCount int) {
	if itemCount <= trayPopoverMaxVisibleRows {
		p.scrollY = 0
		return
	}
	rowH := p.scale(trayPopoverRowHeightDIP)
	viewH := p.scale(trayPopoverMaxVisibleRows*trayPopoverRowHeightDIP + trayPopoverRowHeightDIP/2)
	p.scrollY = clampInt(p.scrollY, 0, max(0, itemCount*rowH-viewH))
}

func (p *windowsTrayPopover) onSync(hwnd uintptr) {
	st := p.snapshotState()
	if len(st.Items) == 0 {
		p.hideUI(hwnd)
		return
	}
	p.dpi = p.readDPI(hwnd)
	p.clampScroll(len(st.Items))
	if p.hoverRow >= len(st.Items) {
		p.hoverRow = -1
	}
	p.applyDwmAttributes(hwnd, st.Dark)
	if !p.visible {
		return
	}
	p.repositionAndShow(hwnd, st, false)
	procPopInvalidateRect.Call(hwnd, 0, 0)
}

func (p *windowsTrayPopover) cancelPendingHoverShow(hwnd uintptr) {
	if !p.hoverPending {
		return
	}
	p.hoverPending = false
	if hwnd != 0 {
		procPopKillTimer.Call(hwnd, trayHoverShowTimerID)
	}
}

func (p *windowsTrayPopover) refreshAnchorFromTray() {
	p.mu.Lock()
	trayHWND, trayUID := p.trayHWND, p.trayUID
	p.mu.Unlock()
	if anchor, ok := resolveWindowsTrayAnchor(trayHWND, trayUID); ok {
		p.mu.Lock()
		p.anchorHint = anchor
		p.mu.Unlock()
		p.anchorRect = anchor
	}
}

func (p *windowsTrayPopover) onHover(hwnd uintptr) {
	st := p.snapshotState()
	if len(st.Items) == 0 {
		p.hideUI(hwnd)
		return
	}
	p.refreshAnchorFromTray()
	if p.visible {
		p.leftAt = time.Time{}
		return
	}
	if !p.hoverPending {
		p.hoverPending = true
		procPopSetTimer.Call(hwnd, trayHoverShowTimerID, trayHoverShowDelayMs, 0)
	}
}

func (p *windowsTrayPopover) onHoverShowTimer(hwnd uintptr) {
	p.cancelPendingHoverShow(hwnd)
	if p.visible || len(p.snapshotState().Items) == 0 {
		return
	}
	p.refreshAnchorFromTray()
	if px, py, ok := w32.GetCursorPos(); ok && p.anchorRect.Width() > 0 && p.anchorRect.Height() > 0 {
		pad := p.scale(8)
		hit := trayRect{p.anchorRect.Left - pad, p.anchorRect.Top - pad, p.anchorRect.Right + pad, p.anchorRect.Bottom + pad}
		if !hit.Contains(px, py) {
			return
		}
	}
	p.onShow(hwnd)
}

func (p *windowsTrayPopover) onShow(hwnd uintptr) {
	p.cancelPendingHoverShow(hwnd)
	st := p.snapshotState()
	if len(st.Items) == 0 {
		p.hideUI(hwnd)
		return
	}
	p.mu.Lock()
	hint := p.anchorHint
	p.mu.Unlock()
	if hint.Width() > 0 && hint.Height() > 0 {
		p.anchorRect = hint
	}

	p.dpi = p.readDPI(hwnd)
	p.scrollY = 0
	p.wheelRem = 0
	p.hoverRow = -1
	p.hoverPriv = false
	p.leftAt = time.Time{}
	p.prevMouseDn = isWinMouseButtonDown()
	p.applyDwmAttributes(hwnd, st.Dark)
	p.repositionAndShow(hwnd, st, true)
	if nextDPI := p.readDPI(hwnd); nextDPI != p.dpi {
		p.dpi = nextDPI
		p.repositionAndShow(hwnd, st, false)
	}
	p.mu.Lock()
	p.visible = true
	p.mu.Unlock()
	procPopSetTimer.Call(hwnd, trayHoverTimerID, trayHoverPollMs, 0)
	procPopInvalidateRect.Call(hwnd, 0, 0)
}

func (p *windowsTrayPopover) repositionAndShow(hwnd uintptr, st trayPopoverState, showNow bool) {
	popW := p.scale(trayPopoverWidthDIP)
	popH := p.scale(trayPopoverContentHeightDIP(len(st.Items)))
	gap := p.scale(trayPopoverGapDIP)

	anchor := p.anchorRect
	midX := int32((anchor.Left + anchor.Right) / 2)
	midY := int32((anchor.Top + anchor.Bottom) / 2)
	workArea := workAreaForScreenPoint(midX, midY)
	taskbarEdge := 3
	if tb := w32.GetTaskbarPosition(); tb != nil {
		taskbarEdge = int(tb.UEdge)
	}
	x, y := computeTrayPopoverPositionTopDown(anchor, workArea, taskbarEdge, popW, popH, gap)
	p.popupRect = trayRect{Left: x, Top: y, Right: x + popW, Bottom: y + popH}

	procPopSetWindowPos.Call(
		hwnd,
		^uintptr(0), // HWND_TOPMOST
		uintptr(x), uintptr(y), uintptr(popW), uintptr(popH),
		w32.SWP_NOACTIVATE,
	)
	if showNow {
		procPopShowWindow.Call(hwnd, w32.SW_SHOWNOACTIVATE)
	}
}

func (p *windowsTrayPopover) hideUI(hwnd uintptr) {
	p.cancelPendingHoverShow(hwnd)
	if !p.visible {
		return
	}
	p.mu.Lock()
	p.visible = false
	p.mu.Unlock()
	p.hoverRow = -1
	p.hoverPriv = false
	p.wheelRem = 0
	p.leftAt = time.Time{}
	procPopKillTimer.Call(hwnd, trayHoverTimerID)
	procPopShowWindow.Call(hwnd, w32.SW_HIDE)
}

func (p *windowsTrayPopover) onHoverPoll(hwnd uintptr) {
	if !p.visible {
		return
	}
	if esc, _, _ := procPopGetAsyncKeyState.Call(winVkEscape); (esc & 0x8000) != 0 {
		p.hideUI(hwnd)
		return
	}
	px, py, ok := w32.GetCursorPos()
	if !ok {
		return
	}

	var wr w32.RECT
	if r, _, _ := procPopGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&wr))); r != 0 {
		p.popupRect = trayRect{Left: int(wr.Left), Top: int(wr.Top), Right: int(wr.Right), Bottom: int(wr.Bottom)}
	}

	mouseDown := isWinMouseButtonDown()
	if mouseDown && !p.prevMouseDn && !p.popupRect.Contains(px, py) {
		p.prevMouseDn = true
		p.hideUI(hwnd)
		return
	}
	p.prevMouseDn = mouseDown

	if pointInTrayHoverZone(px, py, p.popupRect, p.anchorRect, p.scale(16)) {
		p.leftAt = time.Time{}
		return
	}
	if p.leftAt.IsZero() {
		p.leftAt = time.Now()
		return
	}
	if time.Since(p.leftAt) >= trayHoverDismissDur {
		p.hideUI(hwnd)
	}
}

func isWinMouseButtonDown() bool {
	l, _, _ := procPopGetAsyncKeyState.Call(winVkLButton)
	r, _, _ := procPopGetAsyncKeyState.Call(winVkRButton)
	return (l&0x8000) != 0 || (r&0x8000) != 0
}

func (p *windowsTrayPopover) onMouseMove(hwnd uintptr, x, y int) {
	p.leftAt = time.Time{}
	nextPriv := p.privacyRect.Contains(x, y)
	nextRow := -1
	if !nextPriv {
		for _, row := range p.visibleRows {
			if row.rect.Contains(x, y) {
				nextRow = row.index
				break
			}
		}
	}
	if nextPriv != p.hoverPriv || nextRow != p.hoverRow {
		p.hoverPriv = nextPriv
		p.hoverRow = nextRow
		procPopInvalidateRect.Call(hwnd, 0, 0)
	}
}

func (p *windowsTrayPopover) onClick(hwnd uintptr, x, y int) {
	if p.privacyRect.Contains(x, y) {
		p.mu.Lock()
		cb := p.hooks.OnTogglePrivacy
		p.mu.Unlock()
		if cb != nil {
			go cb()
		}
		return
	}
	for _, row := range p.visibleRows {
		if row.rect.Contains(x, y) && row.topicID != "" {
			topicID := row.topicID
			p.hideUI(hwnd)
			p.mu.Lock()
			cb := p.hooks.OnSelectTopic
			p.mu.Unlock()
			if cb != nil {
				go cb(topicID)
			}
			return
		}
	}
}

func (p *windowsTrayPopover) onWheel(hwnd uintptr, delta int) {
	if delta == 0 {
		return
	}
	st := p.snapshotState()
	prev := p.scrollY
	step := max(1, p.scale(trayPopoverRowHeightDIP)/2)
	if (delta > 0 && p.wheelRem > 0) || (delta < 0 && p.wheelRem < 0) {
		p.wheelRem = 0
	}
	num := -delta*step + p.wheelRem
	dy := num / 120
	p.wheelRem = num % 120
	if dy == 0 {
		return
	}
	p.scrollY += dy
	p.clampScroll(len(st.Items))
	if p.scrollY == prev {
		p.wheelRem = 0
		return
	}
	p.hoverRow = -1
	if hwnd != 0 {
		procPopInvalidateRect.Call(hwnd, 0, 0)
	}
}

func workAreaForScreenPoint(px, py int32) trayRect {
	packed := uintptr(uint32(px)) | (uintptr(uint32(py)) << 32)
	hMon, _, _ := procPopMonitorFromPoint.Call(packed, w32.MONITOR_DEFAULTTONEAREST)
	if hMon != 0 {
		var mi w32.MONITORINFO
		mi.CbSize = uint32(unsafe.Sizeof(mi))
		if r, _, _ := procPopGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&mi))); r != 0 {
			return trayRect{
				Left:   int(mi.RcWork.Left),
				Top:    int(mi.RcWork.Top),
				Right:  int(mi.RcWork.Right),
				Bottom: int(mi.RcWork.Bottom),
			}
		}
	}
	return trayRect{Left: 0, Top: 0, Right: 1920, Bottom: 1040}
}
