//go:build windows

package main

import (
	"image/color"
	"testing"
	"time"
)

func TestWindowsTrayPopoverLifecycleAndPaint(t *testing.T) {
	t.Parallel()
	pop := newPlatformTrayPopover().(*windowsTrayPopover)
	pop.Attach(nil, trayPopoverHooks{})
	defer pop.Close()

	pop.mu.Lock()
	hwnd := pop.hwnd
	pop.mu.Unlock()
	if hwnd == 0 {
		t.Fatal("expected windows tray popover HWND to be created")
	}

	avatar := makeTestAvatarPNG(t, color.NRGBA{64, 148, 224, 255})
	pop.Update(trayPopoverState{
		TotalUnread: 3,
		HidePreview: false,
		Dark:        false,
		Locale:      "zh-CN",
		Items: []trayPopoverItem{
			{
				TopicID: "t-1",
				Name:    "小满",
				Preview: "明天一起去拍日出吗？",
				Time:    "10:24",
				Unread:  2,
				Kind:    "friend",
				IconPNG: avatar,
			},
			{
				TopicID: "t-2",
				Name:    "周末摄影群",
				Preview: "阿禾发来了 3 张照片",
				Time:    "10:21",
				Unread:  1,
				Kind:    "group",
			},
		},
	})
	// Trigger show, dark-mode sync, and hide cycles without blocking or crashing.
	pop.post(wmTrayPopoverShow)
	time.Sleep(60 * time.Millisecond)
	pop.Update(trayPopoverState{
		TotalUnread: 3,
		HidePreview: true,
		Dark:        true,
		Locale:      "en",
		Items: []trayPopoverItem{
			{TopicID: "t-1", Name: "Xiaoman", Unread: 3, Kind: "friend", IconPNG: avatar},
		},
	})
	time.Sleep(60 * time.Millisecond)
	pop.Hide()
	time.Sleep(40 * time.Millisecond)
}
