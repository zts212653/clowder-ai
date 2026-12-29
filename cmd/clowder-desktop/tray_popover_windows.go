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
	wmTrayPopoverSync   = w32.WM_APP + 41
	wmTrayPopoverShow   = w32.WM_APP + 42
	wmTrayPopoverHide   = w32.WM_APP + 43
	wmTrayPopoverLeave  = w32.WM_APP + 44
	wmTrayPopoverClose  = w32.WM_APP + 45
	trayHoverTimerID    = 1
	trayHoverPollMs     = 80
	trayHoverDismissDur = 320 * time.Millisecond

	winWsPopup        = 0x80000000
	winWsClipChildren = 0x02000000
	winWsExTopmost    = 0x00000008
	winWsExToolWindow = 0x00000080
	winWsExNoActivate = 0x08000000
	winCsDropShadow   = 0x00020000

	winSwHide           = 0
	winSwShowNoActivate = 4
	winMaNoActivate     = 3

	winIdcArrow        = 32512
	winIdcHand         = 32649
	winVkLButton       = 0x01
	winVkRButton       = 0x02
	winVkEscape        = 0x1B
	winWmDestroy       = 0x0002
	winWmPaint         = 0x000F
	winWmEraseBkgnd    = 0x0014
	winWmSetCursor     = 0x0020
	winWmMouseActivate = 0x0021
	winWmTimer         = 0x0113
	winWmMouseMove     = 0x0200
	winWmLButtonUp     = 0x0202
	winWmMouseWheel    = 0x020A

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
	procPopGetCursorPos     = modPopUser32.NewProc("GetCursorPos")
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
	mu         sync.Mutex
	hooks      trayPopoverHooks
	state      trayPopoverState
	hwnd       uintptr
	started    bool
	closed     bool
	done       chan struct{}
	anchorHint trayRect

	// UI-thread-only fields (accessed exclusively inside the Win32 message loop).
	visible     bool
	hoverRow    int
	hoverPriv   bool
	scrollY     int
	wheelRem    int
	privacyRect trayRect
	visibleRows []winVisibleRow
	popupRect   trayRect
	anchorRect  trayRect
	leftAt      time.Time
	prevMouseDn bool
	dpi         int
}

func newPlatformTrayPopover() platformTrayPopover {
	return &windowsTrayPopover{
		hoverRow: -1,
		dpi:      96,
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

	if tray == nil {
		return
	}
	tray.OnMouseEnter(func() {
		p.requestShowFromCursor()
	})
	tray.OnMouseLeave(func() {
		p.post(wmTrayPopoverLeave)
	})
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

func (p *windowsTrayPopover) requestShowFromCursor() {
	var pt winPoint
	if r, _, _ := procPopGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); r != 0 {
		p.mu.Lock()
		p.anchorHint = trayRect{
			Left:   int(pt.X) - 18,
			Top:    int(pt.Y) - 18,
			Right:  int(pt.X) + 18,
			Bottom: int(pt.Y) + 18,
		}
		hwnd := p.hwnd
		hasItems := len(p.state.Items) > 0
		closed := p.closed
		p.mu.Unlock()
		if !closed && hasItems && hwnd != 0 {
			procPopPostMessageW.Call(hwnd, wmTrayPopoverShow, 0, 0)
		}
	}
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
		winWsExTopmost|winWsExToolWindow|winWsExNoActivate,
		uintptr(unsafe.Pointer(winPopClassNamePtr)),
		0,
		winWsPopup|winWsClipChildren,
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
	case wmTrayPopoverShow:
		p.onShow(hwnd)
		return 0
	case wmTrayPopoverHide:
		p.hideUI(hwnd)
		return 0
	case wmTrayPopoverLeave:
		if p.visible && p.leftAt.IsZero() {
			p.leftAt = time.Now()
		}
		return 0
	case wmTrayPopoverClose:
		p.hideUI(hwnd)
		procPopDestroyWindow.Call(hwnd)
		return 0
	case winWmDestroy:
		procPopPostQuitMessage.Call(0)
		return 0
	case winWmEraseBkgnd:
		return 1
	case winWmMouseActivate:
		return winMaNoActivate
	case winWmPaint:
		p.onPaint(hwnd)
		return 0
	case winWmMouseMove:
		x := int(int16(lParam & 0xffff))
		y := int(int16((lParam >> 16) & 0xffff))
		p.onMouseMove(hwnd, x, y)
		return 0
	case winWmSetCursor:
		if p.hoverRow >= 0 || p.hoverPriv {
			hCur, _, _ := procPopLoadCursorW.Call(0, winIdcHand)
			procPopSetCursor.Call(hCur)
			return 1
		}
	case winWmLButtonUp:
		x := int(int16(lParam & 0xffff))
		y := int(int16((lParam >> 16) & 0xffff))
		p.onClick(hwnd, x, y)
		return 0
	case winWmMouseWheel:
		delta := int(int16((wParam >> 16) & 0xffff))
		p.onWheel(hwnd, delta)
		return 0
	case winWmTimer:
		if wParam == trayHoverTimerID {
			p.onHoverPoll(hwnd)
		}
		return 0
	}
	ret, _, _ := procPopDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return ret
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

func (p *windowsTrayPopover) onShow(hwnd uintptr) {
	st := p.snapshotState()
	if len(st.Items) == 0 {
		p.hideUI(hwnd)
		return
	}
	p.mu.Lock()
	p.anchorRect = p.anchorHint
	p.mu.Unlock()

	p.dpi = p.readDPI(hwnd)
	p.scrollY = 0
	p.wheelRem = 0
	p.hoverRow = -1
	p.hoverPriv = false
	p.leftAt = time.Time{}
	p.prevMouseDn = isWinMouseButtonDown()
	p.applyDwmAttributes(hwnd, st.Dark)
	p.repositionAndShow(hwnd, st, true)
	p.visible = true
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
		procPopShowWindow.Call(hwnd, winSwShowNoActivate)
	}
}

func (p *windowsTrayPopover) hideUI(hwnd uintptr) {
	if !p.visible {
		return
	}
	p.visible = false
	p.hoverRow = -1
	p.hoverPriv = false
	p.wheelRem = 0
	p.leftAt = time.Time{}
	procPopKillTimer.Call(hwnd, trayHoverTimerID)
	procPopShowWindow.Call(hwnd, winSwHide)
}

func (p *windowsTrayPopover) onHoverPoll(hwnd uintptr) {
	if !p.visible {
		return
	}
	if esc, _, _ := procPopGetAsyncKeyState.Call(winVkEscape); (esc & 0x8000) != 0 {
		p.hideUI(hwnd)
		return
	}

	var pt winPoint
	if r, _, _ := procPopGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); r == 0 {
		return
	}
	px, py := int(pt.X), int(pt.Y)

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
