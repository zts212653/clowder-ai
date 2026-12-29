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
		var freed, watchPostClose atomic.Bool
		var uafHits, closes, postCloseHooks atomic.Int32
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
		onHook := func() {
			if watchPostClose.Load() {
				postCloseHooks.Add(1)
			}
		}
		p.Attach(nil, trayPopoverHooks{
			OnSelectTopic:   func(string) { onHook() },
			OnTogglePrivacy: onHook,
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
						dispatchDarwinTrayPopoverSelect(hid, "t-1")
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
		time.Sleep(2 * time.Millisecond)
		watchPostClose.Store(true)
		dispatchDarwinTrayPopoverSelect(hid, "t-1")
		dispatchDarwinTrayPopoverTogglePrivacy(hid)
		p.Update(state)
		p.Hide()
		time.Sleep(2 * time.Millisecond)

		if uafHits.Load() != 0 || closes.Load() != 1 || postCloseHooks.Load() != 0 || lookupDarwinTrayPopover(hid) != nil {
			t.Fatalf("lifecycle invariant broken: uaf=%d closes=%d postCloseHooks=%d leaked=%v",
				uafHits.Load(), closes.Load(), postCloseHooks.Load(), lookupDarwinTrayPopover(hid) != nil)
		}
	}
}
