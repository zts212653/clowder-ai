//go:build darwin && !ios && !purego

package main

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"
)

func TestDarwinTrayPopoverConcurrentLifecycleAndLateCallbacks(t *testing.T) {
	t.Parallel()

	state := trayPopoverState{
		TotalUnread: 2,
		Locale:      "zh-CN",
		Items:       []trayPopoverItem{{TopicID: "t-1", Name: "小满", Preview: "hi", Unread: 2}},
	}
	// Smoke-check the real CGo bridge symbols end-to-end without blocking on main runloop.
	realPop := newPlatformTrayPopover()
	realPop.Attach(nil, trayPopoverHooks{})
	realPop.Update(state)
	realPop.Hide()
	realPop.Close()

	for range 25 {
		var freed atomic.Bool
		var uafHits, closes, postCloseSelects atomic.Int32
		dummy := new(int)
		checkNative := func(native unsafe.Pointer) {
			if native == nil || freed.Load() {
				uafHits.Add(1)
			}
		}
		p := &darwinTrayPopover{ops: darwinTrayPopoverNativeOps{
			create: func(uintptr) unsafe.Pointer { return unsafe.Pointer(dummy) },
			update: func(native unsafe.Pointer, _ []byte) { checkNative(native) },
			hide:   checkNative,
			close: func(native unsafe.Pointer) {
				if native == nil {
					uafHits.Add(1)
				}
				closes.Add(1)
				freed.Store(true)
			},
		}}
		p.Attach(nil, trayPopoverHooks{
			OnSelectTopic: func(id string) {
				if id == "post-close" {
					postCloseSelects.Add(1)
				}
			},
			OnTogglePrivacy: func() {},
		})
		hid := p.handleID
		if hid == 0 {
			t.Fatal("expected non-zero darwin tray popover handleID")
		}

		var wg sync.WaitGroup
		start := make(chan struct{})
		for i := range 5 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				for range 30 {
					if idx == 4 {
						dispatchDarwinTrayPopoverSelect(hid, "pre-close")
						dispatchDarwinTrayPopoverTogglePrivacy(hid)
					} else {
						p.Update(state)
						p.Hide()
					}
				}
			}(i)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			time.Sleep(time.Millisecond)
			p.Close()
		}()
		close(start)
		wg.Wait()

		// Late callbacks and native ops after Close must be safe no-ops without panicking.
		dispatchDarwinTrayPopoverSelect(hid, "post-close")
		dispatchDarwinTrayPopoverTogglePrivacy(hid)
		p.Update(state)
		p.Hide()
		time.Sleep(2 * time.Millisecond)

		if uafHits.Load() != 0 || closes.Load() != 1 || postCloseSelects.Load() != 0 || lookupDarwinTrayPopover(hid) != nil {
			t.Fatalf("lifecycle invariant broken: uaf=%d closes=%d postCloseSelects=%d leaked=%v",
				uafHits.Load(), closes.Load(), postCloseSelects.Load(), lookupDarwinTrayPopover(hid) != nil)
		}
	}

	// Deterministic post-close hook suppression (zero pre-close goroutines in flight).
	var lateHooks atomic.Int32
	dummy := new(int)
	p := &darwinTrayPopover{ops: darwinTrayPopoverNativeOps{
		create: func(uintptr) unsafe.Pointer { return unsafe.Pointer(dummy) },
		update: func(unsafe.Pointer, []byte) {},
		hide:   func(unsafe.Pointer) {},
		close:  func(unsafe.Pointer) {},
	}}
	p.Attach(nil, trayPopoverHooks{
		OnSelectTopic:   func(string) { lateHooks.Add(1) },
		OnTogglePrivacy: func() { lateHooks.Add(1) },
	})
	hid := p.handleID
	p.Close()
	dispatchDarwinTrayPopoverSelect(hid, "t-1")
	dispatchDarwinTrayPopoverTogglePrivacy(hid)
	time.Sleep(5 * time.Millisecond)
	if lateHooks.Load() != 0 || lookupDarwinTrayPopover(hid) != nil {
		t.Fatalf("post-close hook fired: lateHooks=%d leaked=%v", lateHooks.Load(), lookupDarwinTrayPopover(hid) != nil)
	}
}
