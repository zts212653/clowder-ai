//go:build darwin && !ios && !purego

package main

/*
#include <stdlib.h>
#include <stdint.h>
void clowderEBShow(void*,const char*,const char*);
void clowderEBRun(void*,const char*,const char*,uint64_t);
int clowderEBAnswer(void*,const char*,int,const char*);
char *clowderEBConsoleLogs(void*,const char*);
*/
import "C"
import (
	"context"
	"errors"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/browser/cdpengine"
)

type platformTab struct{ engine cdpengine.Events }

func (t *browserTab) initPlatform()         {}
func (t *browserTab) platformReady() bool   { return t.created }
func (t *browserTab) controlDialogs() error { return nil }
func (t *browserTab) endCapture()           {}
func (t *browserTab) wakePlatform() error {
	if t.created && !t.host.isActiveTab(t) {
		t.host.native.SetMediaSuspended(t.TabID, false)
	}
	return nil
}
func (t *browserTab) finishPlatform() {}
func (t *browserTab) fail(err error) {
	if err != nil && t.live() {
		t.Loading = false
		t.Error = err.Error()
		t.emit()
	}
}
func (t *browserTab) create() error {
	if !t.host.native.CreateTab(t.TabID, t.URL) {
		return errors.New("failed to create WKWebView tab")
	}
	t.created = true
	return nil
}
func (t *browserTab) prepare(ctx context.Context) error { return t.ready(ctx) }
func (t *browserTab) answerDialog(accept bool, text string) error {
	defer t.clearDialog()
	if !t.host.native.Answer(t.TabID, accept, text) {
		return errors.New("no pending dialog")
	}
	return nil
}
func (t *browserTab) clearDialog() {
	t.engine.Record("Page.javascriptDialogClosed", nil)
	select {
	case <-t.modal:
	default:
	}
}
func (t *browserTab) execute(ctx context.Context, r browserRequest, created bool, out browserMap) error {
	if r.Tool == "browser_console" {
		if err := wkCheck(r); err != nil {
			return err
		}
		v, err := t.readConsoleLogs(ctx, r.Args.Level, r.Args.Limit)
		out["text"] = v
		return err
	}
	if r.Tool == "browser_navigate" && !created {
		err := t.host.onUI(ctx, func() error {
			if err := t.available(); err != nil {
				return err
			}
			action := r.Args.Go
			raw := strings.TrimSpace(r.Args.URL)
			if action == "" {
				action = "navigate"
				if u, err := url.Parse(raw); raw != "" && err == nil && u.Scheme == "" {
					raw = "https://" + raw
				}
			} else if action != "reload" && action != "forward" && action != "back" {
				return errors.New("invalid navigation")
			}
			if action == "back" && !t.CanBack || action == "forward" && !t.CanForward {
				return errors.New("no history entry")
			}
			_, err := t.host.command(browserCommand{TabID: t.TabID, Action: action, URL: raw, Pinned: t.pinned})
			return err
		})
		if err != nil {
			return err
		}
	}
	return wkExecute(ctx, r, out, t.runWK)
}

// Native blocks retain only a numeric ticket. Late callbacks after cancellation
// never dereference a Go pointer or a disposed WebView.
type wkResult struct {
	value string
	err   error
}

var wkPending sync.Map
var wkSeq atomic.Uint64

func (t *browserTab) runWK(ctx context.Context, script string) (string, error) {
	if err := t.ready(ctx); err != nil {
		return "", err
	}
	id := wkSeq.Add(1)
	done := make(chan wkResult, 1)
	wkPending.Store(id, done)
	defer wkPending.Delete(id)
	err := t.host.onUI(ctx, func() error {
		if err := t.available(); err != nil {
			return err
		}
		if len(t.engine.Dialog()) != 0 {
			return errModal
		}
		if script != "" && t.reset.Swap(false) {
			script = "delete window.__clowderRefs;\n" + script
		}
		t.host.native.Run(t.TabID, script, id)
		return nil
	})
	if err != nil {
		return "", err
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-t.gone:
		return "", errors.New("tab closed")
	case <-t.modal:
		return "", errModal
	case v := <-done:
		return v.value, v.err
	}
}

//export clowderEBResult
func clowderEBResult(id C.uint64_t, value, problem *C.char) {
	if ch, ok := wkPending.LoadAndDelete(uint64(id)); ok {
		v := wkResult{value: C.GoString(value)}
		if problem != nil {
			v.err = errors.New(C.GoString(problem))
		}
		ch.(chan wkResult) <- v
	}
}

//export clowderEBAllowed
func clowderEBAllowed(id C.uintptr_t, raw *C.char) C.int {
	darwinEBMu.RLock()
	h := darwinEBHost[uintptr(id)]
	darwinEBMu.RUnlock()
	if h != nil && raw != nil {
		if _, err := h.target(C.GoString(raw)); err == nil {
			return 1
		}
	}
	return 0
}
func (t *browserTab) readConsoleLogs(ctx context.Context, level string, limit int) (string, error) {
	if err := t.ready(ctx); err != nil {
		return "", err
	}
	var raw string
	err := t.host.onUI(ctx, func() error {
		if err := t.available(); err != nil {
			return err
		}
		if len(t.engine.Dialog()) != 0 {
			return errModal
		}
		logs, ok := t.host.native.ConsoleLogs(t.TabID)
		if !ok {
			return errors.New("UNSUPPORTED: console unavailable, use the external Chrome extension")
		}
		raw = logs
		return nil
	})
	if err != nil {
		return "", err
	}
	return wkFilterConsole(raw, level, limit)
}

func (n *cgoDarwinBrowserNative) Run(tab, script string, id uint64) {
	k := C.CString(tab)
	defer C.free(unsafe.Pointer(k))
	s := C.CString(script)
	defer C.free(unsafe.Pointer(s))
	C.clowderEBRun(n.ptr, k, s, C.uint64_t(id))
}
func (n *cgoDarwinBrowserNative) Answer(tab string, accept bool, text string) bool {
	k := C.CString(tab)
	defer C.free(unsafe.Pointer(k))
	s := C.CString(text)
	defer C.free(unsafe.Pointer(s))
	var yes C.int
	if accept {
		yes = 1
	}
	return C.clowderEBAnswer(n.ptr, k, yes, s) != 0
}

func (n *cgoDarwinBrowserNative) ConsoleLogs(tab string) (string, bool) {
	if n.ptr == nil {
		return "", false
	}
	k := C.CString(tab)
	defer C.free(unsafe.Pointer(k))
	raw := C.clowderEBConsoleLogs(n.ptr, k)
	if raw == nil {
		return "", false
	}
	defer C.free(unsafe.Pointer(raw))
	return C.GoString(raw), true
}

func (n *cgoDarwinBrowserNative) Show(tab, info string) {
	k := C.CString(tab)
	defer C.free(unsafe.Pointer(k))
	s := C.CString(info)
	defer C.free(unsafe.Pointer(s))
	C.clowderEBShow(n.ptr, k, s)
}
