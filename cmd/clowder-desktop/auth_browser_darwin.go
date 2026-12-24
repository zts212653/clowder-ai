//go:build darwin && !ios && !purego

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdint.h>
#include <stdlib.h>

void *clowderAuthBrowserOpen(
    uintptr_t handleID,
    const char *titleC,
    const char *loginURLC,
    const char *cookieHostC,
    const char *probeJSC,
    const char *readyCookieNameC,
    const char *staleCookieValueC
);
void clowderAuthBrowserClose(void *sessionPtr);
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/plugins"
)

type darwinAuthResult struct {
	session *plugins.AppUpdateAuthSession
	err     error
}

var (
	darwinAuthNextID atomic.Uintptr
	darwinAuthMap    sync.Map // map[uintptr]chan darwinAuthResult
)

//export clowderAuthBrowserCallback
func clowderAuthBrowserCallback(handleID C.uintptr_t, ok C.int, payloadC *C.char, errC *C.char) {
	id := uintptr(handleID)
	raw, loaded := darwinAuthMap.LoadAndDelete(id)
	if !loaded {
		return
	}
	ch := raw.(chan darwinAuthResult)
	if ok == 0 {
		msg := ""
		if errC != nil {
			msg = strings.TrimSpace(C.GoString(errC))
		}
		if msg == "cancelled" || msg == "" {
			ch <- darwinAuthResult{err: errAuthBrowserCancelled}
		} else {
			ch <- darwinAuthResult{err: errors.New(msg)}
		}
		return
	}
	var sess plugins.AppUpdateAuthSession
	if payloadC != nil {
		if err := json.Unmarshal([]byte(C.GoString(payloadC)), &sess); err != nil {
			ch <- darwinAuthResult{err: err}
			return
		}
	}
	if sess.CapturedAt == "" {
		sess.CapturedAt = time.Now().UTC().Format(time.RFC3339)
	}
	ch <- darwinAuthResult{session: &sess}
}

func captureAuthSessionNative(ctx context.Context, rawReq authBrowserRequest) (*plugins.AppUpdateAuthSession, error) {
	req, targetOrigin, targetHost, err := normalizeAuthBrowserRequest(rawReq)
	if err != nil {
		return nil, err
	}
	probeJS := buildAuthProbeJS(targetOrigin, req.StorageKeys, req.ReadyStorageKey)
	handleID := darwinAuthNextID.Add(1)
	ch := make(chan darwinAuthResult, 1)
	darwinAuthMap.Store(handleID, ch)

	cTitle := C.CString(req.Title)
	cLoginURL := C.CString(req.LoginURL)
	cCookieHost := C.CString(targetHost)
	cProbeJS := C.CString(probeJS)
	cReadyCookie := C.CString(req.ReadyCookieName)
	cStaleCookie := C.CString(req.StaleCookieValue)
	defer C.free(unsafe.Pointer(cTitle))
	defer C.free(unsafe.Pointer(cLoginURL))
	defer C.free(unsafe.Pointer(cCookieHost))
	defer C.free(unsafe.Pointer(cProbeJS))
	defer C.free(unsafe.Pointer(cReadyCookie))
	defer C.free(unsafe.Pointer(cStaleCookie))

	ptr := C.clowderAuthBrowserOpen(C.uintptr_t(handleID), cTitle, cLoginURL, cCookieHost, cProbeJS, cReadyCookie, cStaleCookie)
	if ptr == nil {
		darwinAuthMap.Delete(handleID)
		return nil, errAuthBrowserUnsupported
	}

	select {
	case res := <-ch:
		return res.session, res.err
	case <-ctx.Done():
		darwinAuthMap.Delete(handleID)
		C.clowderAuthBrowserClose(ptr)
		return nil, ctx.Err()
	}
}
