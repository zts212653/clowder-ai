//go:build windows

package main

import (
	"errors"
	"fmt"
	"log"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

const (
	badgeCoInitApartmentThreaded = 0x2
	badgeCoInitDisableOLE1DDE    = 0x4
	badgeHrSOK                   = 0x0
	badgeHrSFalse                = 0x1
	badgeHrInvalidWindowHandle   = 0x80070578 // HRESULT_FROM_WIN32(ERROR_INVALID_WINDOW_HANDLE)
	badgeHrInvalidHandle         = 0x80070006 // E_HANDLE
	badgeQsAllInput              = 0x04FF
	badgeWaitFailed              = 0xFFFFFFFF
	badgePmRemove                = 0x0001
	defaultBadgeCloseTimeout     = 1500 * time.Millisecond
)

var (
	modBadgeUser32                = windows.NewLazySystemDLL("user32.dll")
	procMsgWaitForMultipleObjects = modBadgeUser32.NewProc("MsgWaitForMultipleObjects")
)

type badgeUpdate struct {
	label string
	desc  string
}

type windowsDockBadge struct {
	mu           sync.Mutex
	win          *application.WebviewWindow
	hwnd         atomic.Uintptr
	closed       bool
	started      bool
	hasPending   bool
	pending      badgeUpdate
	wakeEvent    windows.Handle
	done         chan struct{}
	closeTimeout time.Duration

	// Test hooks; nil in production.
	hwndFn       func() uintptr
	initCOMFn    func() (bool, error)
	uninitCOMFn  func()
	applyFn      func(hwnd uintptr, label string, desc string) error
	clearFn      func(hwnd uintptr) error
	closeEventFn func(windows.Handle) error
}

func newPlatformDockBadge(win *application.WebviewWindow) platformDockBadge {
	b := &windowsDockBadge{
		win:          win,
		closeTimeout: defaultBadgeCloseTimeout,
	}
	b.cacheAndLoadHWND()
	return b
}

func (w *windowsDockBadge) cacheAndLoadHWND() uintptr {
	if h := w.hwnd.Load(); h != 0 {
		return h
	}
	var h uintptr
	if w.hwndFn != nil {
		h = w.hwndFn()
	} else if w.win != nil {
		if native := w.win.NativeWindow(); native != nil {
			h = uintptr(native)
		}
	}
	if h != 0 {
		w.hwnd.Store(h)
	}
	return h
}

func (w *windowsDockBadge) SetLabel(label string) error {
	if w.win == nil && w.hwndFn == nil {
		return nil
	}
	w.cacheAndLoadHWND()

	var desc string
	if label != "" {
		desc = dt(fmt.Sprintf("%s 条待读", label), fmt.Sprintf("%s unread", label))
	}

	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return nil
	}
	w.pending = badgeUpdate{label: label, desc: desc}
	w.hasPending = true
	wakeEvent, err := w.ensureWorkerLocked()
	if err != nil {
		w.hasPending = false
		w.mu.Unlock()
		log.Printf("desktop: windows badge: start worker failed: %v", err)
		return err
	}
	var setErr error
	if wakeEvent != 0 {
		setErr = windows.SetEvent(wakeEvent)
	}
	w.mu.Unlock()
	if setErr != nil {
		log.Printf("desktop: windows badge: SetEvent failed: %v", setErr)
		return setErr
	}
	return nil
}

func (w *windowsDockBadge) ensureWorkerLocked() (windows.Handle, error) {
	if w.started {
		return w.wakeEvent, nil
	}
	ev, err := windows.CreateEvent(nil, 0, 0, nil)
	if err != nil {
		return 0, err
	}
	done := make(chan struct{})
	w.wakeEvent = ev
	w.done = done
	w.started = true
	go w.runWorker(ev, done)
	return ev, nil
}

func (w *windowsDockBadge) runWorker(wakeEvent windows.Handle, done chan struct{}) {
	// Lock to a dedicated OS thread and intentionally do not unlock on exit
	// so Go terminates the thread cleanly without leaking COM TLS state.
	runtime.LockOSThread()
	// Worker exclusively owns wakeEvent closing and lifecycle state cleanup so
	// normal close, delayed post-timeout exit, and abnormal exit never leak or
	// double-close the handle and never leave a dead started worker behind.
	defer func() {
		w.mu.Lock()
		ev := w.wakeEvent
		w.wakeEvent = 0
		w.started = false
		w.done = nil
		w.hasPending = false
		closeFn := w.closeEventFn
		w.mu.Unlock()
		if ev != 0 {
			var err error
			if closeFn != nil {
				err = closeFn(ev)
			} else {
				err = windows.CloseHandle(ev)
			}
			if err != nil {
				log.Printf("desktop: windows badge: CloseHandle failed: %v", err)
			}
		}
		close(done)
	}()

	if w.initCOMFn != nil {
		coInit, err := w.initCOMFn()
		if err != nil {
			log.Printf("desktop: windows badge: COM init failed: %v", err)
			return
		}
		if coInit && w.uninitCOMFn != nil {
			defer w.uninitCOMFn()
		}
	} else {
		hr := w32.CoInitializeEx(badgeCoInitApartmentThreaded | badgeCoInitDisableOLE1DDE)
		if hr == badgeHrSOK || hr == badgeHrSFalse {
			defer w32.CoUninitialize()
		} else {
			log.Printf("desktop: windows badge: CoInitializeEx failed: HRESULT 0x%08X", uint32(hr))
			return
		}
	}

	var taskbar *w32.ITaskbarList3
	// Registered after CoUninitialize so LIFO releases taskbar before outer CoUninitialize.
	defer func() {
		if taskbar != nil {
			taskbar.Release()
			taskbar = nil
		}
	}()

	for {
		pumpSTAMessages()

		w.mu.Lock()
		if w.closed {
			w.mu.Unlock()
			w.clearOnClose(taskbar)
			return
		}
		if w.hasPending {
			req := w.pending
			w.hasPending = false
			w.mu.Unlock()
			w.applyState(&taskbar, req)
			continue
		}
		w.mu.Unlock()

		waitRes, _, err := procMsgWaitForMultipleObjects.Call(
			1,
			uintptr(unsafe.Pointer(&wakeEvent)),
			0,
			uintptr(windows.INFINITE),
			badgeQsAllInput,
		)
		runtime.KeepAlive(&wakeEvent)
		if uint32(waitRes) == badgeWaitFailed {
			log.Printf("desktop: windows badge: MsgWaitForMultipleObjects failed: %v", err)
			return
		}
	}
}

func pumpSTAMessages() {
	var msg w32.MSG
	for w32.PeekMessage(&msg, 0, 0, 0, badgePmRemove) {
		w32.TranslateMessage(&msg)
		w32.DispatchMessage(&msg)
	}
}

func (w *windowsDockBadge) applyState(taskbar **w32.ITaskbarList3, req badgeUpdate) {
	hwnd := w.cacheAndLoadHWND()
	if hwnd == 0 {
		return
	}
	if w.applyFn != nil {
		if err := w.applyFn(hwnd, req.label, req.desc); err != nil {
			log.Printf("desktop: windows badge: set overlay %q failed: %v", req.label, err)
		}
		return
	}
	if !w32.IsWindow(w32.HWND(hwnd)) {
		return
	}
	if *taskbar == nil {
		tb, err := w32.NewTaskbarList3()
		if err != nil {
			log.Printf("desktop: windows badge: NewTaskbarList3 failed: %v", err)
			return
		}
		*taskbar = tb
	}
	if req.label == "" {
		if err := (*taskbar).SetOverlayIcon(w32.HWND(hwnd), 0, nil); err != nil && !isInvalidWindowError(err) {
			log.Printf("desktop: windows badge: clear overlay failed: %v", err)
		}
		return
	}
	pngBytes, err := renderBadgePNG(req.label)
	if err == nil {
		pngBytes, err = smallBadgePNG(pngBytes, w32.GetSystemMetrics(w32.SM_CXSMICON), w32.GetSystemMetrics(w32.SM_CYSMICON))
	}
	if err != nil {
		log.Printf("desktop: windows badge: render PNG %q failed: %v", req.label, err)
		return
	}
	hicon, err := w32.CreateSmallHIconFromImage(pngBytes)
	if err != nil {
		log.Printf("desktop: windows badge: CreateSmallHIconFromImage %q failed: %v", req.label, err)
		return
	}
	defer w32.DestroyIcon(hicon)

	var desc *uint16
	if req.desc != "" {
		desc, _ = syscall.UTF16PtrFromString(req.desc)
	}
	if err := (*taskbar).SetOverlayIcon(w32.HWND(hwnd), hicon, desc); err != nil && !isInvalidWindowError(err) {
		log.Printf("desktop: windows badge: SetOverlayIcon %q failed: %v", req.label, err)
	}
}

func (w *windowsDockBadge) clearOnClose(taskbar *w32.ITaskbarList3) {
	hwnd := w.hwnd.Load()
	if hwnd == 0 {
		return
	}
	if w.clearFn != nil {
		if err := w.clearFn(hwnd); err != nil {
			log.Printf("desktop: windows badge: clear on close failed: %v", err)
		}
		return
	}
	if taskbar != nil && w32.IsWindow(w32.HWND(hwnd)) {
		if err := taskbar.SetOverlayIcon(w32.HWND(hwnd), 0, nil); err != nil && !isInvalidWindowError(err) {
			log.Printf("desktop: windows badge: clear on close failed: %v", err)
		}
	}
}

func isInvalidWindowError(err error) bool {
	var errno syscall.Errno
	if !errors.As(err, &errno) {
		return false
	}
	code := uint32(errno)
	return errno == windows.ERROR_INVALID_WINDOW_HANDLE ||
		code == badgeHrInvalidWindowHandle ||
		code == badgeHrInvalidHandle
}

func (w *windowsDockBadge) Close() {
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.closed = true
	w.hasPending = false
	wakeEvent := w.wakeEvent
	done := w.done
	timeout := w.closeTimeout
	if timeout <= 0 {
		timeout = defaultBadgeCloseTimeout
	}
	var setErr error
	if wakeEvent != 0 {
		setErr = windows.SetEvent(wakeEvent)
	}
	w.mu.Unlock()

	if setErr != nil {
		log.Printf("desktop: windows badge: Close SetEvent failed: %v", setErr)
	}
	if done == nil {
		return
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		// Worker retains sole ownership of wakeEvent and closes it when exiting.
		log.Printf("desktop: windows badge: worker close timed out after %v", timeout)
	}
}
