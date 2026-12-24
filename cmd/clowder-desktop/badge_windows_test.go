//go:build windows

package main

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func waitForCondition(t *testing.T, timeout time.Duration, fn func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if fn() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", msg)
}

func TestWindowsDockBadgeCoalescingAndClear(t *testing.T) {
	t.Parallel()
	var (
		mu         sync.Mutex
		applied    []string
		cleared    int
		initCount  atomic.Int32
		uninitCnt  atomic.Int32
		firstStart = make(chan struct{}, 1)
		release    = make(chan struct{})
		once       sync.Once
	)

	b := &windowsDockBadge{
		closeTimeout: 500 * time.Millisecond,
		hwndFn:       func() uintptr { return 0x1234 },
		initCOMFn: func() (bool, error) {
			initCount.Add(1)
			return true, nil
		},
		uninitCOMFn: func() {
			uninitCnt.Add(1)
		},
		applyFn: func(hwnd uintptr, label string, desc string) error {
			if hwnd != 0x1234 {
				return fmt.Errorf("unexpected hwnd: %x", hwnd)
			}
			mu.Lock()
			applied = append(applied, label)
			mu.Unlock()
			once.Do(func() {
				firstStart <- struct{}{}
				<-release
			})
			return nil
		},
		clearFn: func(hwnd uintptr) error {
			if hwnd != 0x1234 {
				return fmt.Errorf("unexpected hwnd: %x", hwnd)
			}
			mu.Lock()
			cleared++
			mu.Unlock()
			return nil
		},
	}

	// Kick off the first update and wait until the worker is blocked inside applyFn.
	if err := b.SetLabel("1"); err != nil {
		t.Fatalf("SetLabel(1): %v", err)
	}
	select {
	case <-firstStart:
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not start first apply")
	}

	// Rapid concurrent updates while worker is busy must coalesce to last-write-wins.
	var wg sync.WaitGroup
	for i := 2; i <= 50; i++ {
		lbl := fmt.Sprintf("%d", i)
		wg.Add(1)
		go func(s string) {
			defer wg.Done()
			if err := b.SetLabel(s); err != nil {
				t.Errorf("SetLabel(%s): %v", s, err)
			}
		}(lbl)
	}
	wg.Wait()

	// Guarantee a known final label is written last.
	if err := b.SetLabel("99+"); err != nil {
		t.Fatalf("SetLabel(99+): %v", err)
	}
	close(release)

	waitForCondition(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(applied) >= 2 && applied[len(applied)-1] == "99+"
	}, "final coalesced label 99+")

	// Explicit clear before Close.
	if err := b.SetLabel(""); err != nil {
		t.Fatalf("SetLabel(empty): %v", err)
	}
	waitForCondition(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(applied) >= 3 && applied[len(applied)-1] == ""
	}, "explicit clear label")

	// Close is idempotent and balances COM init/uninit.
	b.Close()
	b.Close()
	if initCount.Load() != 1 || uninitCnt.Load() != 1 {
		t.Fatalf("COM init/uninit mismatch: init=%d uninit=%d", initCount.Load(), uninitCnt.Load())
	}
	mu.Lock()
	if cleared != 1 {
		t.Fatalf("expected clearOnClose once, got %d", cleared)
	}
	mu.Unlock()

	// SetLabel after Close must be ignored.
	if err := b.SetLabel("7"); err != nil {
		t.Fatalf("SetLabel after Close: %v", err)
	}
}

func TestWindowsDockBadgeSkipsZeroHWNDAndReapplies(t *testing.T) {
	t.Parallel()
	var (
		hwndVal atomic.Uintptr
		mu      sync.Mutex
		applied []string
	)
	b := &windowsDockBadge{
		closeTimeout: 500 * time.Millisecond,
		hwndFn:       func() uintptr { return hwndVal.Load() },
		initCOMFn:    func() (bool, error) { return true, nil },
		uninitCOMFn:  func() {},
		applyFn: func(hwnd uintptr, label string, _ string) error {
			mu.Lock()
			applied = append(applied, fmt.Sprintf("%x:%s", hwnd, label))
			mu.Unlock()
			return nil
		},
		clearFn: func(uintptr) error { return nil },
	}
	defer b.Close()

	ctrl := &wailsBadgeController{
		goos:     "windows",
		platform: b,
	}

	if err := ctrl.SetCount(5); err != nil {
		t.Fatalf("SetCount(5): %v", err)
	}
	// Give worker a moment to observe hwnd == 0 and skip.
	time.Sleep(50 * time.Millisecond)
	mu.Lock()
	if len(applied) != 0 {
		t.Fatalf("expected no apply when hwnd=0, got %v", applied)
	}
	mu.Unlock()

	// Once the window HWND becomes available, Reapply applies the cached count.
	hwndVal.Store(0x5678)
	ctrl.Reapply()
	waitForCondition(t, 2*time.Second, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(applied) == 1 && applied[0] == "5678:5"
	}, "reapply after HWND becomes available")
}

func TestWindowsDockBadgeCloseBoundedTimeout(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	unblock := make(chan struct{})
	var closeHandleCount atomic.Int32

	b := &windowsDockBadge{
		closeTimeout: 80 * time.Millisecond,
		hwndFn:       func() uintptr { return 0x9999 },
		initCOMFn:    func() (bool, error) { return true, nil },
		uninitCOMFn:  func() {},
		applyFn: func(uintptr, string, string) error {
			close(started)
			<-unblock
			return nil
		},
		clearFn: func(uintptr) error { return nil },
		closeEventFn: func(ev windows.Handle) error {
			closeHandleCount.Add(1)
			return windows.CloseHandle(ev)
		},
	}

	if err := b.SetLabel("3"); err != nil {
		t.Fatalf("SetLabel(3): %v", err)
	}
	<-started

	start := time.Now()
	b.Close()
	elapsed := time.Since(start)
	if elapsed >= time.Second {
		t.Fatalf("Close() blocked too long: %v", elapsed)
	}
	if closeHandleCount.Load() != 0 {
		t.Fatalf("expected wakeEvent to stay open while worker is blocked, got %d closes", closeHandleCount.Load())
	}

	// Let the blocked worker exit cleanly and verify it closes wakeEvent and clears state.
	close(unblock)
	waitForCondition(t, 2*time.Second, func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		return closeHandleCount.Load() == 1 && !b.started && b.wakeEvent == 0 && b.done == nil
	}, "delayed post-timeout worker cleanup")
}

func TestWindowsDockBadgeConcurrentSetLabelAndClose(t *testing.T) {
	t.Parallel()
	var (
		initCount        atomic.Int32
		uninitCount      atomic.Int32
		closeHandleCount atomic.Int32
	)
	b := &windowsDockBadge{
		closeTimeout: 500 * time.Millisecond,
		hwndFn:       func() uintptr { return 0x2468 },
		initCOMFn: func() (bool, error) {
			initCount.Add(1)
			return true, nil
		},
		uninitCOMFn: func() {
			uninitCount.Add(1)
		},
		applyFn: func(uintptr, string, string) error { return nil },
		clearFn: func(uintptr) error { return nil },
		closeEventFn: func(ev windows.Handle) error {
			closeHandleCount.Add(1)
			return windows.CloseHandle(ev)
		},
	}

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				if err := b.SetLabel(fmt.Sprintf("%d", (id+j)%99)); err != nil {
					t.Errorf("concurrent SetLabel failed: %v", err)
				}
			}
		}(i)
	}
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			time.Sleep(time.Millisecond)
			b.Close()
		}()
	}
	wg.Wait()
	b.Close()

	waitForCondition(t, 2*time.Second, func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		return !b.started && b.wakeEvent == 0 && b.done == nil
	}, "worker state cleared after concurrent SetLabel and Close")

	if initCount.Load() != uninitCount.Load() {
		t.Fatalf("COM init/uninit mismatch: init=%d uninit=%d", initCount.Load(), uninitCount.Load())
	}
	if closeHandleCount.Load() != initCount.Load() && initCount.Load() > 0 {
		t.Fatalf("expected wakeEvent close count (%d) to match worker starts (%d)", closeHandleCount.Load(), initCount.Load())
	}
}

func TestWindowsDockBadgeWorkerInitFailureCleansState(t *testing.T) {
	t.Parallel()
	var closeHandleCount atomic.Int32
	b := &windowsDockBadge{
		closeTimeout: 500 * time.Millisecond,
		hwndFn:       func() uintptr { return 0x1357 },
		initCOMFn:    func() (bool, error) { return false, errors.New("com init boom") },
		closeEventFn: func(ev windows.Handle) error {
			closeHandleCount.Add(1)
			return windows.CloseHandle(ev)
		},
	}

	if err := b.SetLabel("2"); err != nil {
		t.Fatalf("SetLabel(2): %v", err)
	}
	waitForCondition(t, 2*time.Second, func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		return closeHandleCount.Load() == 1 && !b.started && b.wakeEvent == 0 && b.done == nil && !b.hasPending
	}, "worker cleanup after COM init failure")
}

func TestWindowsDockBadgeCloseWithoutStart(t *testing.T) {
	t.Parallel()
	b := &windowsDockBadge{
		closeTimeout: 100 * time.Millisecond,
		hwndFn:       func() uintptr { return 0 },
	}
	b.Close()
	b.Close()
	if err := b.SetLabel("1"); err != nil {
		t.Fatalf("SetLabel after Close: %v", err)
	}
}

func TestIsInvalidWindowError(t *testing.T) {
	t.Parallel()
	cases := []struct {
		err  error
		want bool
	}{
		{nil, false},
		{errors.New("other error"), false},
		{windows.ERROR_INVALID_WINDOW_HANDLE, true},
		{syscall.Errno(badgeHrInvalidWindowHandle), true},
		{syscall.Errno(badgeHrInvalidHandle), true},
		{fmt.Errorf("wrapped: %w", syscall.Errno(badgeHrInvalidWindowHandle)), true},
	}
	for _, tc := range cases {
		if got := isInvalidWindowError(tc.err); got != tc.want {
			t.Fatalf("isInvalidWindowError(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}
