//go:build windows

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/wailsapp/wails/v3/pkg/application"
	w "github.com/wailsapp/wails/v3/pkg/w32"
	"golang.org/x/sys/windows"
)

const (
	authWinClassName = "ClowderAuthBrowserWindow"
	authWinWidth     = 980
	authWinHeight    = 740
	authPollTimerID  = 1
	authPollInterval = 600 // ms

	wmClose   = 0x0010
	wmDestroy = 0x0002
	wmSize    = 0x0005
	wmTimer   = 0x0113

	wsOverlappedWindow = 0x00CF0000
	wsClipChildren     = 0x02000000
	smCXScreen         = 0
	smCYScreen         = 1
	swShow             = 5
)

var (
	authUser32              = windows.NewLazySystemDLL("user32.dll")
	authKernel32            = windows.NewLazySystemDLL("kernel32.dll")
	procGetModuleHandleW    = authKernel32.NewProc("GetModuleHandleW")
	procRegisterClassExW    = authUser32.NewProc("RegisterClassExW")
	procCreateWindowExW     = authUser32.NewProc("CreateWindowExW")
	procDefWindowProcW      = authUser32.NewProc("DefWindowProcW")
	procDestroyWindow       = authUser32.NewProc("DestroyWindow")
	procPostMessageW        = authUser32.NewProc("PostMessageW")
	procShowWindow          = authUser32.NewProc("ShowWindow")
	procSetForegroundWindow = authUser32.NewProc("SetForegroundWindow")
	procGetSystemMetrics    = authUser32.NewProc("GetSystemMetrics")
	procSetTimer            = authUser32.NewProc("SetTimer")
	procKillTimer           = authUser32.NewProc("KillTimer")
	procLoadCursorW         = authUser32.NewProc("LoadCursorW")

	authClassOnce              sync.Once
	authClassErr               error
	authWindows                sync.Map // map[uintptr]*winAuthBrowserSession
	authBrowserSkipShowForTest bool

	scriptCallbackTable = [11]uintptr{
		callbackTable[0], callbackTable[1], callbackTable[2],
		syscall.NewCallback(func(c *wvCallback, hr uintptr, res *uint16) uintptr {
			// Pass *uint16 through *wvObject parameter slot without touching fields.
			c.invoke(hr, (*wvObject)(unsafe.Pointer(res)))
			return 0
		}),
	}
)

type winWndClassExW struct {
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

type winAuthBrowserResult struct {
	session *plugins.AppUpdateAuthSession
	err     error
}

type winAuthBrowserSession struct {
	req            authBrowserRequest
	targetOrigin   string
	probeJS        string
	tempProfileDir string

	hwnd       uintptr
	env        *wvObject
	ctrl       *wvObject
	web        *wvObject
	navRemove  func() error
	navigated  bool
	probing    bool
	capturing  bool
	closing    atomic.Bool
	closed     atomic.Bool
	finishOnce sync.Once
	resultCh   chan winAuthBrowserResult
}

func (s *winAuthBrowserSession) finish(sess *plugins.AppUpdateAuthSession, err error) {
	s.finishOnce.Do(func() {
		s.resultCh <- winAuthBrowserResult{session: sess, err: err}
	})
}

// requestClose schedules window teardown on the Win32 message queue instead of
// destroying the HWND/WebView2 controller synchronously inside a WebView2 COM
// completion callback (which triggers use-after-free 0xc0000005 on unwind).
func (s *winAuthBrowserSession) requestClose() {
	if s.closing.Swap(true) {
		return
	}
	if s.hwnd != 0 {
		_, _, _ = procKillTimer.Call(s.hwnd, authPollTimerID)
		if ok, _, _ := procPostMessageW.Call(s.hwnd, wmClose, 0, 0); ok != 0 {
			return
		}
	}
	if application.Get() != nil {
		application.InvokeAsync(s.closeWindowOnUI)
	}
}

func (s *winAuthBrowserSession) releaseWebViewOnUI() {
	if s.navRemove != nil {
		_ = s.navRemove()
		s.navRemove = nil
	}
	if s.web != nil {
		s.web.release()
		s.web = nil
	}
	if s.ctrl != nil {
		_ = s.ctrl.call(24) // ICoreWebView2Controller::Close
		s.ctrl.release()
		s.ctrl = nil
	}
	if s.env != nil {
		s.env.release()
		s.env = nil
	}
	if s.tempProfileDir != "" {
		dir := s.tempProfileDir
		s.tempProfileDir = ""
		go func() {
			for i := 0; i < 10; i++ {
				time.Sleep(300 * time.Millisecond)
				if err := procutil.RemoveAll(dir); err == nil {
					return
				}
			}
		}()
	}
}

func (s *winAuthBrowserSession) closeWindowOnUI() {
	s.closing.Store(true)
	if s.closed.Swap(true) {
		return
	}
	hwnd := s.hwnd
	if hwnd != 0 {
		_, _, _ = procKillTimer.Call(hwnd, authPollTimerID)
	}
	// Close and release WebView2 objects cleanly on the UI message loop before
	// destroying the host HWND so child WebView2 windows tear down gracefully.
	s.releaseWebViewOnUI()
	if hwnd != 0 {
		_, _, _ = procDestroyWindow.Call(hwnd)
	} else {
		s.finish(nil, errAuthBrowserCancelled)
	}
}

func (s *winAuthBrowserSession) cleanupOnDestroy() {
	s.closing.Store(true)
	s.closed.Store(true)
	if s.hwnd != 0 {
		_, _, _ = procKillTimer.Call(s.hwnd, authPollTimerID)
		authWindows.Delete(s.hwnd)
		s.hwnd = 0
	}
	s.releaseWebViewOnUI()
	s.finish(nil, errAuthBrowserCancelled)
}

func (s *winAuthBrowserSession) resizeWebView() {
	if s.hwnd == 0 || s.ctrl == nil {
		return
	}
	rc := w.GetClientRect(w.HWND(s.hwnd))
	_ = s.ctrl.putBounds(w.RECT{Right: rc.Right - rc.Left, Bottom: rc.Bottom - rc.Top})
}

func (s *winAuthBrowserSession) triggerProbe() {
	if s.closing.Load() || s.closed.Load() || s.web == nil || s.probing || s.capturing {
		return
	}
	s.probing = true
	cb := callback(func(hr uintptr, rawPtr *wvObject) {
		s.probing = false
		if s.closing.Load() || s.closed.Load() || s.capturing {
			return
		}
		if hresult(hr) != nil || rawPtr == nil {
			return
		}
		jsonText := windows.UTF16PtrToString((*uint16)(unsafe.Pointer(rawPtr)))
		var probe authProbeResult
		if err := json.Unmarshal([]byte(jsonText), &probe); err != nil {
			return
		}
		if !probe.Ready {
			return
		}
		s.captureCookies(probe.Storage)
	})
	cb.id = iid("49511172-cc67-4bca-9923-137112f4c4cc") // ICoreWebView2ExecuteScriptCompletedHandler
	cb.table = &scriptCallbackTable
	defer drop(cb)
	if err := s.web.call(29, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(s.probeJS))), word(cb)); err != nil {
		s.probing = false
	}
}

func (s *winAuthBrowserSession) captureCookies(storage map[string]string) {
	if s.closing.Load() || s.closed.Load() || s.web == nil || s.capturing {
		return
	}
	s.capturing = true
	web2, err := s.web.query(iid("9E8F0CF8-E670-4B5E-B2BC-73E061E3184C")) // ICoreWebView2_2
	if err != nil || web2 == nil {
		s.capturing = false
		s.finish(nil, fmt.Errorf("无法读取浏览器 Cookie 管理器: %w", err))
		s.requestClose()
		return
	}
	defer web2.release()

	var cookieMgr *wvObject
	if err := web2.call(66, uintptr(unsafe.Pointer(&cookieMgr))); err != nil || cookieMgr == nil {
		s.capturing = false
		s.finish(nil, fmt.Errorf("无法获取 Cookie 管理器: %w", err))
		s.requestClose()
		return
	}
	defer cookieMgr.release()

	cb := callback(func(hr uintptr, list *wvObject) {
		s.capturing = false
		if s.closing.Load() || s.closed.Load() {
			return
		}
		if err := hresult(hr); err != nil {
			return
		}
		cookies := extractWebView2Cookies(list)
		if !hasRequiredAuthCookie(cookies, s.req.ReadyCookieName) {
			return
		}
		sess := &plugins.AppUpdateAuthSession{
			Cookies:    cookies,
			Storage:    storage,
			CapturedAt: time.Now().UTC().Format(time.RFC3339),
		}
		applog.Info("desktop", "auth_browser.captured", "cookies", len(cookies), "storageKeys", len(storage))
		s.finish(sess, nil)
		s.requestClose()
	})
	cb.id = iid("5A4F5069-5C15-47C3-8646-F4DE1C116670") // ICoreWebView2GetCookiesCompletedHandler
	defer drop(cb)
	if err := cookieMgr.call(5, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(s.req.CookieURL))), word(cb)); err != nil {
		s.capturing = false
	}
}

func extractWebView2Cookies(list *wvObject) []plugins.AppUpdateCookie {
	if list == nil {
		return nil
	}
	var count uint32
	if err := list.call(3, uintptr(unsafe.Pointer(&count))); err != nil || count == 0 {
		return nil
	}
	out := make([]plugins.AppUpdateCookie, 0, count)
	for i := uint32(0); i < count; i++ {
		var item *wvObject
		if err := list.call(4, uintptr(i), uintptr(unsafe.Pointer(&item))); err != nil || item == nil {
			continue
		}
		name, err1 := item.text(3)
		val, err2 := item.text(4)
		domain, _ := item.text(6)
		pathStr, _ := item.text(7)
		var httpOnly, secure int32
		_ = item.call(10, uintptr(unsafe.Pointer(&httpOnly)))
		_ = item.call(14, uintptr(unsafe.Pointer(&secure)))
		item.release()
		if err1 == nil && err2 == nil && name != "" {
			out = append(out, plugins.AppUpdateCookie{
				Name:     name,
				Value:    val,
				Domain:   domain,
				Path:     pathStr,
				HTTPOnly: httpOnly != 0,
				Secure:   secure != 0,
			})
		}
	}
	return out
}

func authBrowserWndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	raw, ok := authWindows.Load(hwnd)
	if ok {
		sess := raw.(*winAuthBrowserSession)
		switch msg {
		case wmSize:
			sess.resizeWebView()
			return 0
		case wmTimer:
			if wParam == authPollTimerID && sess.navigated {
				sess.triggerProbe()
			}
			return 0
		case wmClose:
			sess.closeWindowOnUI()
			return 0
		case wmDestroy:
			sess.cleanupOnDestroy()
			return 0
		}
	}
	r, _, _ := procDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return r
}

func ensureAuthWindowClass() error {
	authClassOnce.Do(func() {
		hInst, _, _ := procGetModuleHandleW.Call(0)
		cursor, _, _ := procLoadCursorW.Call(0, 32512) // IDC_ARROW
		clsName := windows.StringToUTF16Ptr(authWinClassName)
		wc := winWndClassExW{
			cbSize:        uint32(unsafe.Sizeof(winWndClassExW{})),
			lpfnWndProc:   syscall.NewCallback(authBrowserWndProc),
			hInstance:     hInst,
			hCursor:       cursor,
			hbrBackground: 6, // COLOR_WINDOW + 1
			lpszClassName: clsName,
		}
		atom, _, err := procRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			authClassErr = fmt.Errorf("register auth window class: %w", err)
		}
	})
	return authClassErr
}

func (s *winAuthBrowserSession) startOnUI() {
	if s.closing.Load() || s.closed.Load() {
		s.finish(nil, errAuthBrowserCancelled)
		return
	}
	if err := ensureAuthWindowClass(); err != nil {
		s.finish(nil, err)
		return
	}
	hInst, _, _ := procGetModuleHandleW.Call(0)
	sw, _, _ := procGetSystemMetrics.Call(smCXScreen)
	sh, _, _ := procGetSystemMetrics.Call(smCYScreen)
	x := int(sw)/2 - authWinWidth/2
	y := int(sh)/2 - authWinHeight/2
	if x < 40 {
		x = 40
	}
	if y < 40 {
		y = 40
	}
	hwnd, _, err := procCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(authWinClassName))),
		uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(s.req.Title))),
		wsOverlappedWindow|wsClipChildren,
		uintptr(x), uintptr(y), authWinWidth, authWinHeight,
		0, 0, hInst, 0,
	)
	if hwnd == 0 {
		s.finish(nil, fmt.Errorf("创建登录窗口失败: %w", err))
		return
	}
	s.hwnd = hwnd
	authWindows.Store(hwnd, s)
	if !authBrowserSkipShowForTest {
		_, _, _ = procShowWindow.Call(hwnd, swShow)
		_, _, _ = procSetForegroundWindow.Call(hwnd)
	}
	applog.Info("desktop", "auth_browser.open", "origin", s.targetOrigin)

	attachEnv := func(env *wvObject, err error) {
		if err != nil {
			applog.Warn("desktop", "auth_browser.env_failed", "err", err)
			s.finish(nil, fmt.Errorf("初始化内置浏览器失败: %w", err))
			s.requestClose()
			return
		}
		if s.closing.Load() || s.closed.Load() {
			env.release()
			return
		}
		s.env = env
		cb := callback(func(hr uintptr, ctrl *wvObject) {
			if err := hresult(hr); err != nil {
				applog.Warn("desktop", "auth_browser.controller_failed", "err", err)
				s.finish(nil, fmt.Errorf("创建内置浏览器视图失败: %w", err))
				s.requestClose()
				return
			}
			if s.closing.Load() || s.closed.Load() {
				_ = ctrl.call(24)
				return
			}
			syscall.SyscallN(ctrl.table[1], word(ctrl)) // AddRef
			s.ctrl = ctrl
			if err := ctrl.call(25, uintptr(unsafe.Pointer(&s.web))); err != nil {
				applog.Warn("desktop", "auth_browser.webview_failed", "err", err)
				s.finish(nil, fmt.Errorf("获取内置浏览器接口失败: %w", err))
				s.requestClose()
				return
			}
			s.resizeWebView()
			_ = ctrl.call(4, 1) // put_IsVisible(TRUE)

			// Listen to NavigationCompleted (slot 15) so login completion triggers only after navigation lands.
			navCB := callback(func(_ uintptr, _ *wvObject) {
				if !s.closing.Load() && !s.closed.Load() {
					s.navigated = true
					s.triggerProbe()
				}
			})
			navCB.id = iid("d33a35bf-1c49-4f98-93ab-006e0533fe1c")
			var tok int64
			if err := s.web.call(15, word(navCB), uintptr(unsafe.Pointer(&tok))); err == nil {
				webRef := s.web
				s.navRemove = func() error { return webRef.call(16, uintptr(tok)) }
			}
			drop(navCB)

			if err := s.web.call(5, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(s.req.LoginURL)))); err != nil {
				applog.Warn("desktop", "auth_browser.navigate_failed", "err", err)
				s.finish(nil, fmt.Errorf("打开登录页失败: %w", err))
				s.requestClose()
				return
			}
			_, _, _ = procSetTimer.Call(s.hwnd, authPollTimerID, authPollInterval, 0)
		})
		cb.id = iid("6c4819f3-c9b7-4260-8127-c9f5bde7f68c") // ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
		defer drop(cb)
		if err := env.call(3, s.hwnd, word(cb)); err != nil {
			applog.Warn("desktop", "auth_browser.create_controller_call_failed", "err", err)
			s.finish(nil, fmt.Errorf("创建内置浏览器控制器失败: %w", err))
			s.requestClose()
		}
	}

	tmpDir, tmpErr := os.MkdirTemp("", "clowder-auth-profile-*")
	if tmpErr != nil {
		applog.Warn("desktop", "auth_browser.isolated_dir_failed", "err", tmpErr)
		s.finish(nil, fmt.Errorf("创建独立登录目录失败: %w", tmpErr))
		s.requestClose()
		return
	}
	s.tempProfileDir = tmpDir
	if envErr := createBrowserEnvironmentWithDir(tmpDir, func(env *wvObject, _ bool, err error) {
		attachEnv(env, err)
	}); envErr != nil {
		applog.Warn("desktop", "auth_browser.start_failed", "err", envErr)
		s.finish(nil, fmt.Errorf("启动内置浏览器失败: %w", envErr))
		s.requestClose()
	}
}

func captureAuthSessionNative(ctx context.Context, rawReq authBrowserRequest) (*plugins.AppUpdateAuthSession, error) {
	req, targetOrigin, _, err := normalizeAuthBrowserRequest(rawReq)
	if err != nil {
		return nil, err
	}
	if application.Get() == nil {
		return nil, errAuthBrowserUnsupported
	}
	sess := &winAuthBrowserSession{
		req:          req,
		targetOrigin: targetOrigin,
		probeJS:      buildAuthProbeJS(targetOrigin, req.StorageKeys, req.ReadyStorageKey),
		resultCh:     make(chan winAuthBrowserResult, 1),
	}
	application.InvokeAsync(sess.startOnUI)

	select {
	case res := <-sess.resultCh:
		return res.session, res.err
	case <-ctx.Done():
		sess.closing.Store(true)
		application.InvokeAsync(sess.closeWindowOnUI)
		return nil, ctx.Err()
	}
}
