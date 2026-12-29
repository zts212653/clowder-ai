//go:build !darwin && !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

type noopTrayPopover struct{}

func newPlatformTrayPopover() platformTrayPopover {
	return &noopTrayPopover{}
}

func (*noopTrayPopover) Attach(*application.SystemTray, trayPopoverHooks) {}
func (*noopTrayPopover) Update(trayPopoverState)                          {}
func (*noopTrayPopover) Hide()                                            {}
func (*noopTrayPopover) Close()                                           {}
