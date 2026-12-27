//go:build windows

package main

import (
	"log"
	"sync"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/w32"
)

type windowsAppIconManager struct {
	mu          sync.Mutex
	ownedBig    w32.HICON
	ownedSmall  w32.HICON
	createBig   func([]byte) (w32.HICON, error)
	createSmall func([]byte) (w32.HICON, error)
	applyIcons  func(hwnd uintptr, big, small w32.HICON)
	destroyIcon func(w32.HICON) bool
}

var defaultWindowsAppIcon = &windowsAppIconManager{
	createBig:   w32.CreateLargeHIconFromImage,
	createSmall: w32.CreateSmallHIconFromImage,
	applyIcons: func(hwnd uintptr, big, small w32.HICON) {
		h := w32.HWND(hwnd)
		if !w32.IsWindow(h) {
			return
		}
		if big != 0 {
			w32.SetApplicationIcon(hwnd, big)
			w32.SendMessage(h, w32.WM_SETICON, w32.ICON_BIG, uintptr(big))
		}
		if small != 0 {
			w32.SetWindowIcon(h, small)
		}
	},
	destroyIcon: w32.DestroyIcon,
}

func (m *windowsAppIconManager) Set(hwnd uintptr, pngData []byte) error {
	if hwnd == 0 || len(pngData) == 0 {
		return nil
	}
	big, err := m.createBig(pngData)
	if err != nil {
		return err
	}
	small, err := m.createSmall(pngData)
	if err != nil {
		m.destroyIcon(big)
		return err
	}

	m.mu.Lock()
	oldBig, oldSmall := m.ownedBig, m.ownedSmall
	m.applyIcons(hwnd, big, small)
	m.ownedBig, m.ownedSmall = big, small
	m.mu.Unlock()

	if oldBig != 0 {
		m.destroyIcon(oldBig)
	}
	if oldSmall != 0 {
		m.destroyIcon(oldSmall)
	}
	return nil
}

func (m *windowsAppIconManager) Cleanup() {
	m.mu.Lock()
	oldBig, oldSmall := m.ownedBig, m.ownedSmall
	m.ownedBig, m.ownedSmall = 0, 0
	m.mu.Unlock()

	if oldBig != 0 {
		m.destroyIcon(oldBig)
	}
	if oldSmall != 0 {
		m.destroyIcon(oldSmall)
	}
}

func applyPlatformAppIcon(win *application.WebviewWindow, dark bool) {
	if win == nil {
		return
	}
	application.InvokeAsync(func() {
		native := win.NativeWindow()
		if native == nil {
			return
		}
		if err := defaultWindowsAppIcon.Set(uintptr(native), appIconForTheme(dark)); err != nil {
			log.Printf("desktop: windows app icon update failed: %v", err)
		}
	})
}

func cleanupPlatformAppIcon() {
	defaultWindowsAppIcon.Cleanup()
}
