//go:build (!darwin || ios || purego) && !windows

package main

import "github.com/wailsapp/wails/v3/pkg/application"

func applyPlatformAppIcon(_ *application.WebviewWindow, _ bool) {}

func cleanupPlatformAppIcon() {}
