//go:build (!darwin || ios || purego) && !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

type noopDockBadge struct{}

func newPlatformDockBadge(_ *application.WebviewWindow) platformDockBadge {
	return &noopDockBadge{}
}

func (n *noopDockBadge) SetLabel(_ string) error { return nil }
func (n *noopDockBadge) Close()                  {}
