//go:build darwin && !ios && !purego

package main

/*
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdint.h>
#include <stdlib.h>

void clowderEnableOverlayScrollbars(void);
void *clowderQBChromeAttach(void *nsWindowPtr, double singleRailH, double multiRailH, const char *chromeHTML, const char *pageHelperJS, const char *startPageHTML, const char *initialURL, uintptr_t handleID);
int clowderQBChromeOpenURL(void *hostPtr, const char *urlC, int forceNewTab);
void clowderQBChromeSelectTab(void *hostPtr, int tabID);
void clowderQBChromeSelectTabByIndex(void *hostPtr, int index);
void clowderQBChromeCycleTab(void *hostPtr, int delta);
int clowderQBChromeCloseTab(void *hostPtr, int tabID);
void clowderQBChromeNavigateActive(void *hostPtr, const char *urlC);
void clowderQBChromeEval(void *hostPtr, const char *js);
void clowderQBChromeSetThemeAllTabs(void *hostPtr, const char *chromeThemeJS, const char *pageThemeJS);
void clowderQBChromeReadActiveState(void *hostPtr, char **outURL, char **outTitle, int *outBack, int *outFwd, int *outTabCount);
void clowderQBChromeNavAction(void *hostPtr, int kind);
void clowderQBChromeFocusBar(void *hostPtr);
void clowderQBChromeClose(void *hostPtr);
*/
import "C"

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
)

func initPlatformOverlayScrollbars() {
	C.clowderEnableOverlayScrollbars()
}

var (
	darwinQBChromeSeq atomic.Uintptr
	darwinQBChromeMu  sync.RWMutex
	darwinQBChromeCBs = make(map[uintptr]func(quickBrowserChromeAction))
)

//export clowderQBChromeCallback
func clowderQBChromeCallback(handleID C.uintptr_t, actionC *C.char, tabID C.int, urlC *C.char, titleC *C.char) {
	darwinQBChromeMu.RLock()
	fn := darwinQBChromeCBs[uintptr(handleID)]
	darwinQBChromeMu.RUnlock()
	if fn == nil {
		return
	}
	act := quickBrowserChromeAction{
		Action: C.GoString(actionC),
		TabID:  int(tabID),
		URL:    C.GoString(urlC),
		Title:  C.GoString(titleC),
	}
	go fn(act)
}

type darwinQuickBrowserChromeHost struct {
	mu       sync.Mutex
	hostPtr  unsafe.Pointer
	handleID uintptr
}

func newPlatformQuickBrowserChromeHost() quickBrowserChromeHost {
	return &darwinQuickBrowserChromeHost{}
}

func (d *darwinQuickBrowserChromeHost) Attach(
	win *application.WebviewWindow,
	appear desktopWindowAppearance,
	initialURL string,
	pageHelperJS string,
	startPageHTML string,
	onAction func(quickBrowserChromeAction),
) bool {
	if win == nil {
		return false
	}
	nsWin := win.NativeWindow()
	if nsWin == nil {
		return false
	}
	id := darwinQBChromeSeq.Add(1)
	darwinQBChromeMu.Lock()
	darwinQBChromeCBs[id] = onAction
	darwinQBChromeMu.Unlock()

	html := buildQuickBrowserChromeBarHTML(true, appear, initialURL)
	cHTML := C.CString(html)
	cHelper := C.CString(pageHelperJS)
	cStart := C.CString(startPageHTML)
	cInitURL := C.CString(initialURL)
	defer C.free(unsafe.Pointer(cHTML))
	defer C.free(unsafe.Pointer(cHelper))
	defer C.free(unsafe.Pointer(cStart))
	defer C.free(unsafe.Pointer(cInitURL))

	ptr := C.clowderQBChromeAttach(
		nsWin,
		C.double(quickBrowserMacRailH),
		C.double(quickBrowserMacMultiTabRailH),
		cHTML,
		cHelper,
		cStart,
		cInitURL,
		C.uintptr_t(id),
	)
	if ptr == nil {
		darwinQBChromeMu.Lock()
		delete(darwinQBChromeCBs, id)
		darwinQBChromeMu.Unlock()
		return false
	}

	d.mu.Lock()
	d.hostPtr = ptr
	d.handleID = id
	d.mu.Unlock()
	return true
}

func (d *darwinQuickBrowserChromeHost) OpenTab(rawURL string, forceNew bool) int {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return 0
	}
	cURL := C.CString(rawURL)
	defer C.free(unsafe.Pointer(cURL))
	force := C.int(0)
	if forceNew {
		force = 1
	}
	return int(C.clowderQBChromeOpenURL(ptr, cURL, force))
}

func (d *darwinQuickBrowserChromeHost) SelectTab(tabID int) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeSelectTab(ptr, C.int(tabID))
	}
}

func (d *darwinQuickBrowserChromeHost) SelectTabByIndex(index int) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeSelectTabByIndex(ptr, C.int(index))
	}
}

func (d *darwinQuickBrowserChromeHost) CycleTab(delta int) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeCycleTab(ptr, C.int(delta))
	}
}

func (d *darwinQuickBrowserChromeHost) CloseTab(tabID int) int {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return 0
	}
	return int(C.clowderQBChromeCloseTab(ptr, C.int(tabID)))
}

func (d *darwinQuickBrowserChromeHost) NavigateActive(rawURL string) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return
	}
	cURL := C.CString(rawURL)
	defer C.free(unsafe.Pointer(cURL))
	C.clowderQBChromeNavigateActive(ptr, cURL)
}

func (d *darwinQuickBrowserChromeHost) SyncFromPage() (pageURL, pageTitle string, canBack, canFwd bool, tabCount int) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return "", "", false, false, 0
	}
	var cURL, cTitle *C.char
	var cBack, cFwd, cCount C.int
	C.clowderQBChromeReadActiveState(ptr, &cURL, &cTitle, &cBack, &cFwd, &cCount)
	if cURL != nil {
		pageURL = C.GoString(cURL)
		C.free(unsafe.Pointer(cURL))
	}
	if cTitle != nil {
		pageTitle = C.GoString(cTitle)
		C.free(unsafe.Pointer(cTitle))
	}
	return pageURL, pageTitle, cBack != 0, cFwd != 0, int(cCount)
}

func (d *darwinQuickBrowserChromeHost) SetAppearance(appear desktopWindowAppearance) {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr == nil {
		return
	}
	norm := normalizeQuickBrowserAppearance(appear)
	payload, _ := json.Marshal(map[string]any{
		"dark":  norm.Dark,
		"shell": norm.BackgroundColor,
	})
	chromeJS := "window.__qbSetTheme && window.__qbSetTheme(" + string(payload) + ");"
	pageJS := buildQuickBrowserThemeSyncJS(norm)
	cChrome := C.CString(chromeJS)
	cPage := C.CString(pageJS)
	defer C.free(unsafe.Pointer(cChrome))
	defer C.free(unsafe.Pointer(cPage))
	C.clowderQBChromeSetThemeAllTabs(ptr, cChrome, cPage)
}

func (d *darwinQuickBrowserChromeHost) FocusAddressBar() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeFocusBar(ptr)
	}
}

func (d *darwinQuickBrowserChromeHost) GoBack() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeNavAction(ptr, 1)
	}
}

func (d *darwinQuickBrowserChromeHost) GoForward() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeNavAction(ptr, 2)
	}
}

func (d *darwinQuickBrowserChromeHost) Reload() {
	d.mu.Lock()
	ptr := d.hostPtr
	d.mu.Unlock()
	if ptr != nil {
		C.clowderQBChromeNavAction(ptr, 3)
	}
}

func (d *darwinQuickBrowserChromeHost) Close() {
	d.mu.Lock()
	ptr := d.hostPtr
	id := d.handleID
	d.hostPtr = nil
	d.handleID = 0
	d.mu.Unlock()
	if id != 0 {
		darwinQBChromeMu.Lock()
		delete(darwinQBChromeCBs, id)
		darwinQBChromeMu.Unlock()
	}
	if ptr != nil {
		C.clowderQBChromeClose(ptr)
	}
}
