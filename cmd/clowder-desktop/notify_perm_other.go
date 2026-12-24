//go:build !darwin || ios || purego

package main

import (
	"fmt"
	"runtime"

	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

func queryNativePermissionState(ns *notifications.NotificationService) string {
	if ns == nil {
		return permUnsupported
	}
	ok, err := ns.CheckNotificationAuthorization()
	if err != nil {
		return permUnsupported
	}
	if ok {
		return permGranted
	}
	return permDefault
}

func canOpenOSNotificationSettings() bool {
	return runtime.GOOS == "windows"
}

func openOSNotificationSettings() error {
	if runtime.GOOS == "windows" {
		return opener.OpenNotificationSettings()
	}
	return fmt.Errorf("opening notification settings is not supported on %s", runtime.GOOS)
}
