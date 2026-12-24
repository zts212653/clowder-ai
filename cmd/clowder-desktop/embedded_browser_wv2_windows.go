package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/sys/windows"
)

// Slots include inherited methods, per WebView2.h (1.0.2903.40).
type wvObject struct{ table *[73]uintptr }

func word[T any](p *T) uintptr { return uintptr(unsafe.Pointer(p)) }

func hresult(hr uintptr) error {
	if int32(hr) < 0 {
		return fmt.Errorf("WebView2 HRESULT 0x%08x", uint32(hr))
	}
	return nil
}

//go:uintptrescapes
func (o *wvObject) call(slot int, args ...uintptr) error {
	hr, _, _ := syscall.SyscallN(o.table[slot], append([]uintptr{word(o)}, args...)...)
	return hresult(hr)
}

func (o *wvObject) release() {
	if o != nil {
		syscall.SyscallN(o.table[2], word(o))
	}
}

func iid(s string) windows.GUID {
	g, err := windows.GUIDFromString("{" + s + "}")
	if err != nil {
		panic(err)
	}
	return g
}

func (o *wvObject) query(g windows.GUID) (*wvObject, error) {
	var obj *wvObject
	err := o.call(0, uintptr(unsafe.Pointer(&g)), uintptr(unsafe.Pointer(&obj)))
	return obj, err
}

func (o *wvObject) text(slot int) (string, error) {
	var p *uint16
	if err := o.call(slot, uintptr(unsafe.Pointer(&p))); err != nil {
		return "", err
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(p))
	return windows.UTF16PtrToString(p), nil
}

// COM owns references after registration. Keep Go objects reachable until the
// last Release, including completions arriving after a tab has been closed.
type wvCallback struct {
	table   *[11]uintptr
	refs    atomic.Int32
	invoke  func(uintptr, *wvObject)
	options *wvOptions
	id      windows.GUID
}

var wvHandles sync.Map

func (c *wvCallback) owner() (any, *atomic.Int32) {
	if c.options != nil {
		return c.options, &c.options.refs
	}
	return c, &c.refs
}
func retain(c *wvCallback) uintptr { _, refs := c.owner(); return uintptr(refs.Add(1)) }

func drop(c *wvCallback) uintptr {
	root, refs := c.owner()
	n := refs.Add(-1)
	if n == 0 {
		wvHandles.Delete(root)
	}
	return uintptr(n)
}

var unknownID = iid("00000000-0000-0000-C000-000000000046")
var optionIDs = []windows.GUID{iid("2fde08a8-1e9a-4766-8c05-95a9ceb9d1c5"), iid("ff85c98a-1ba7-4a6b-90c8-2b752c89e9e2"), iid("7c7ecf51-e918-5caf-853c-e9a2bcc27775")}

func callbackQuery(c *wvCallback, g *windows.GUID, out **wvCallback) uintptr {
	*out = c
	if c.options == nil && *g != unknownID && *g != c.id {
		*out = nil
		return uintptr(windows.E_NOINTERFACE)
	}
	if c.options != nil {
		*out = nil
		for i, id := range optionIDs {
			if *g == id || (*g == unknownID && i == 0) {
				*out = c.options.parts[i]
				break
			}
		}
		if *out == nil {
			return uintptr(windows.E_NOINTERFACE)
		}
	}
	retain(*out)
	return 0
}

var callbackTable = [11]uintptr{syscall.NewCallback(callbackQuery), syscall.NewCallback(retain), syscall.NewCallback(drop),
	syscall.NewCallback(func(c *wvCallback, a uintptr, b *wvObject) uintptr { c.invoke(a, b); return 0 })}

// TrySuspend returns a BOOL, not an interface pointer.
var suspendTable = [11]uintptr{callbackTable[0], callbackTable[1], callbackTable[2],
	syscall.NewCallback(func(c *wvCallback, hr, _ uintptr) uintptr { c.invoke(hr, nil); return 0 })}

func callback(fn func(uintptr, *wvObject)) *wvCallback {
	c := &wvCallback{table: &callbackTable, invoke: fn}
	retain(c)
	wvHandles.Store(c, true)
	return c
}

type wvOptions struct {
	refs    atomic.Int32
	parts   [3]*wvCallback
	style   uint32
	overlay atomic.Bool
}

var emptyString = syscall.NewCallback(func(_ uintptr, out *uintptr) uintptr { *out = 0; return 0 })
var zeroBOOL = syscall.NewCallback(func(_ uintptr, out *uint32) uintptr { *out = 0; return 0 })
var ignoreOption = syscall.NewCallback(func(uintptr, uintptr) uintptr { return 0 })
var allocTask = windows.NewLazySystemDLL("ole32.dll").NewProc("CoTaskMemAlloc")
var moveTask = windows.NewLazySystemDLL("kernel32.dll").NewProc("RtlMoveMemory")
var targetVersion = syscall.NewCallback(func(_ uintptr, out *uintptr) uintptr {
	u := windows.StringToUTF16("109.0.1518.0")
	p, _, _ := allocTask.Call(uintptr(len(u) * 2))
	if p == 0 {
		return uintptr(windows.E_OUTOFMEMORY)
	}
	moveTask.Call(p, uintptr(unsafe.Pointer(&u[0])), uintptr(len(u)*2))
	*out = p
	return 0
})
var optionTables = [3][11]uintptr{
	{3: emptyString, ignoreOption, emptyString, ignoreOption, targetVersion, ignoreOption, zeroBOOL, ignoreOption},
	{3: zeroBOOL, ignoreOption},
	{3: syscall.NewCallback(func(c *wvCallback, out *uint32) uintptr {
		*out = c.options.style
		c.options.overlay.Store(true)
		return 0
	}),
		syscall.NewCallback(func(c *wvCallback, v uint32) uintptr { c.options.style = v; return 0 })},
}

func init() {
	for i := range optionTables {
		copy(optionTables[i][:3], callbackTable[:3])
	}
}

func newOptions() *wvOptions {
	opts := &wvOptions{style: 1} // FLUENT_OVERLAY
	for i := range optionTables {
		opts.parts[i] = &wvCallback{table: &optionTables[i], options: opts}
	}
	opts.refs.Store(1)
	wvHandles.Store(opts, true)
	return opts
}

func createBrowserEnvironment(done func(*wvObject, bool, error)) error {
	root, err := os.UserConfigDir()
	if err != nil {
		return err
	}
	dir, err := filepath.Abs(filepath.Join(root, "Clowder AI", "QuickBrowser"))
	if err != nil {
		return err
	}
	return createBrowserEnvironmentWithDir(dir, done)
}

func createBrowserEnvironmentWithDir(dir string, done func(*wvObject, bool, error)) error {
	dir, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	var module windows.Handle
	// Wails has already loaded the installed runtime. Use its entry point and
	// explicit profile parameter, without changing process environment variables.
	if err = windows.GetModuleHandleEx(windows.GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, windows.StringToUTF16Ptr("EmbeddedBrowserWebView.dll"), &module); err != nil {
		return err
	}
	proc, err := windows.GetProcAddress(module, "CreateWebViewEnvironmentWithOptionsInternal")
	if err != nil {
		return err
	}
	opts := newOptions()
	defer drop(opts.parts[0])
	cb := callback(func(hr uintptr, env *wvObject) {
		if err := hresult(hr); err != nil {
			done(nil, false, err)
			return
		}
		ext, err := env.query(iid("43c22296-3bbd-43a4-9c00-5c0df6dd29a2"))
		if err != nil {
			done(nil, false, err)
			return
		}
		defer ext.release()
		actual, err := ext.text(15)
		if err == nil && !procutil.SamePath(dir, actual) {
			err = fmt.Errorf("WebView2 profile mismatch")
		}
		if err != nil {
			done(nil, false, err)
			return
		}
		syscall.SyscallN(env.table[1], word(env))
		done(env, opts.overlay.Load(), nil)
	})
	cb.id = iid("4e8a3389-c9d8-4bd2-b6b5-124fee6cc14d")
	defer drop(cb)
	hr, _, _ := syscall.SyscallN(proc, 1, 0, uintptr(unsafe.Pointer(windows.StringToUTF16Ptr(dir))), word(opts.parts[0]), word(cb))
	return hresult(hr)
}
