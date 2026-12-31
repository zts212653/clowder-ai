//go:build windows

package main

import (
	"errors"
	"testing"

	"github.com/wailsapp/wails/v3/pkg/w32"
)

func TestWindowsAppIconManagerReplacesAndCleansUpHandles(t *testing.T) {
	t.Parallel()
	var nextID uintptr = 100
	var applied [][2]w32.HICON
	var destroyed []w32.HICON

	mgr := &windowsAppIconManager{
		createBig: func(_ []byte) (w32.HICON, error) {
			nextID++
			return w32.HICON(nextID), nil
		},
		createSmall: func(_ []byte) (w32.HICON, error) {
			nextID++
			return w32.HICON(nextID), nil
		},
		applyIcons: func(_ uintptr, big, small w32.HICON) {
			applied = append(applied, [2]w32.HICON{big, small})
		},
		destroyIcon: func(h w32.HICON) bool {
			destroyed = append(destroyed, h)
			return true
		},
	}

	if err := mgr.Set(0x1234, appIconForTheme(false)); err != nil {
		t.Fatalf("first Set failed: %v", err)
	}
	if len(applied) != 1 || len(destroyed) != 0 {
		t.Fatalf("after first Set: applied=%v destroyed=%v", applied, destroyed)
	}
	firstBig, firstSmall := applied[0][0], applied[0][1]

	if err := mgr.Set(0x1234, appIconForTheme(true)); err != nil {
		t.Fatalf("second Set failed: %v", err)
	}
	if len(applied) != 2 || len(destroyed) != 2 {
		t.Fatalf("after second Set: applied=%v destroyed=%v", applied, destroyed)
	}
	if destroyed[0] != firstBig || destroyed[1] != firstSmall {
		t.Fatalf("expected previous icons (%v, %v) destroyed, got %v", firstBig, firstSmall, destroyed)
	}

	mgr.Cleanup()
	if len(destroyed) != 4 {
		t.Fatalf("after Cleanup: expected 4 destroyed handles, got %v", destroyed)
	}
}

func TestWindowsAppIconManagerDestroysBigOnSmallFailure(t *testing.T) {
	t.Parallel()
	var destroyed []w32.HICON
	mgr := &windowsAppIconManager{
		createBig:   func(_ []byte) (w32.HICON, error) { return w32.HICON(777), nil },
		createSmall: func(_ []byte) (w32.HICON, error) { return 0, errors.New("boom") },
		applyIcons:  func(_ uintptr, _, _ w32.HICON) { t.Fatalf("applyIcons must not run on error") },
		destroyIcon: func(h w32.HICON) bool {
			destroyed = append(destroyed, h)
			return true
		},
	}
	if err := mgr.Set(0x1234, appIconForTheme(false)); err == nil {
		t.Fatalf("expected error from createSmall failure")
	}
	if len(destroyed) != 1 || destroyed[0] != w32.HICON(777) {
		t.Fatalf("expected big handle 777 cleaned up on error, got %v", destroyed)
	}
}
