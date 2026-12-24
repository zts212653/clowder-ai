//go:build windows

package main

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type winAuthTestMSG struct {
	HWND    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      struct{ X, Y int32 }
}

func TestWinAuthBrowserCancelBeforeStartSkipsWindow(t *testing.T) {
	t.Parallel()
	sess := &winAuthBrowserSession{
		resultCh: make(chan winAuthBrowserResult, 1),
	}
	sess.closing.Store(true)
	sess.startOnUI()

	if sess.hwnd != 0 {
		t.Fatalf("expected no window created when cancelled before start, got hwnd=0x%x", sess.hwnd)
	}
	select {
	case res := <-sess.resultCh:
		if !errors.Is(res.err, errAuthBrowserCancelled) {
			t.Fatalf("expected errAuthBrowserCancelled, got %v", res.err)
		}
	default:
		t.Fatal("expected finish result immediately on pre-cancelled startOnUI")
	}
}

func TestWinAuthBrowserRequestCloseIdempotentWithoutWindow(t *testing.T) {
	t.Parallel()
	sess := &winAuthBrowserSession{
		resultCh: make(chan winAuthBrowserResult, 1),
	}
	sess.requestClose()
	sess.requestClose()
	if !sess.closing.Load() {
		t.Fatal("expected closing=true after requestClose")
	}
	sess.closeWindowOnUI()
	sess.closeWindowOnUI()
	if !sess.closed.Load() {
		t.Fatal("expected closed=true after closeWindowOnUI")
	}
	select {
	case res := <-sess.resultCh:
		if !errors.Is(res.err, errAuthBrowserCancelled) {
			t.Fatalf("expected errAuthBrowserCancelled, got %v", res.err)
		}
	default:
		t.Fatal("expected finish result after closeWindowOnUI")
	}
}

// TestWinAuthBrowserLiveCaptureAndAsyncClose exercises the real WebView2
// cookie+storage capture and async WM_CLOSE teardown path (regression test for
// the 0xc0000005 crash caused by destroying the WebView2 controller
// synchronously inside GetCookiesCompletedHandler::Invoke).
func TestWinAuthBrowserLiveCaptureAndAsyncClose(t *testing.T) {
	if os.Getenv("CLOWDER_TEST_REAL_WEBVIEW2") != "1" {
		return
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	t.Setenv("AppData", t.TempDir())
	authBrowserSkipShowForTest = true
	defer func() { authBrowserSkipShowForTest = false }()

	ole32 := windows.NewLazySystemDLL("ole32.dll")
	coInit := ole32.NewProc("CoInitializeEx")
	_, _, _ = coInit.Call(0, 2) // COINIT_APARTMENTTHREADED

	matches, _ := filepath.Glob(`C:\Program Files (x86)\Microsoft\EdgeWebView\Application\*\EBWebView\x64\EmbeddedBrowserWebView.dll`)
	if len(matches) == 0 {
		t.Fatal("EmbeddedBrowserWebView.dll not installed")
	}
	hMod, err := windows.LoadLibrary(matches[len(matches)-1])
	if err != nil {
		t.Fatalf("LoadLibrary: %v", err)
	}
	defer windows.FreeLibrary(hMod)

	var round int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if round == 2 && r.Header.Get("Cookie") != "" {
			http.Error(w, "stale cookie leaked into isolated login window", http.StatusInternalServerError)
			return
		}
		sid := fmt.Sprintf("secret-cookie-%d", round)
		tok := fmt.Sprintf("jwt-%d", round)
		http.SetCookie(w, &http.Cookie{
			Name:     "sso_sid",
			Value:    sid,
			Path:     "/",
			HttpOnly: true,
		})
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = fmt.Fprintf(w, `<!doctype html><html><body><script>
if (%d === 2 && localStorage.getItem("token")) { throw new Error("stale localStorage leaked"); }
localStorage.setItem("token", %q);
</script>ok</body></html>`, round, tok)
	}))
	defer srv.Close()

	req, origin, _, err := normalizeAuthBrowserRequest(authBrowserRequest{
		Title:           "Auth Browser Live Test",
		LoginURL:        srv.URL + "/login",
		CookieURL:       srv.URL + "/",
		StorageKeys:     []string{"token"},
		ReadyStorageKey: "token",
		ReadyCookieName: "sso_sid",
	})
	if err != nil {
		t.Fatal(err)
	}

	user32 := windows.NewLazySystemDLL("user32.dll")
	peekMsg := user32.NewProc("PeekMessageW")
	translateMsg := user32.NewProc("TranslateMessage")
	dispatchMsg := user32.NewProc("DispatchMessageW")

	runOnce := func(idx int, wantToken string) {
		round = idx
		sess := &winAuthBrowserSession{
			req:          req,
			targetOrigin: origin,
			probeJS:      buildAuthProbeJS(origin, req.StorageKeys, req.ReadyStorageKey),
			resultCh:     make(chan winAuthBrowserResult, 1),
		}
		sess.startOnUI()

		deadline := time.Now().Add(20 * time.Second)
		var got *winAuthBrowserResult
		var afterGot time.Time

		for time.Now().Before(deadline) {
			var msg winAuthTestMSG
			for {
				r, _, _ := peekMsg.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1) // PM_REMOVE
				if r == 0 {
					break
				}
				_, _, _ = translateMsg.Call(uintptr(unsafe.Pointer(&msg)))
				_, _, _ = dispatchMsg.Call(uintptr(unsafe.Pointer(&msg)))
			}
			if got == nil {
				select {
				case res := <-sess.resultCh:
					got = &res
					afterGot = time.Now().Add(1500 * time.Millisecond)
				default:
				}
			} else if time.Now().After(afterGot) {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if got == nil {
			t.Fatalf("round %d: timed out waiting for auth capture", idx)
		}
		if got.err != nil {
			t.Fatalf("round %d: unexpected capture error: %v", idx, got.err)
		}
		if got.session == nil || len(got.session.Cookies) == 0 || got.session.Storage["token"] != wantToken {
			t.Fatalf("round %d: unexpected captured session: %+v", idx, got.session)
		}
		if !sess.closed.Load() || sess.hwnd != 0 {
			t.Fatalf("round %d: expected auth window fully closed after async teardown, closed=%v hwnd=0x%x", idx, sess.closed.Load(), sess.hwnd)
		}
	}

	runOnce(1, "jwt-1")
	runOnce(2, "jwt-2")
}
