//go:build (!darwin && !windows) || ios || purego

package main

import (
	"fmt"
	"runtime"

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
	return false
}

func openOSNotificationSettings() error {
	return fmt.Errorf("opening notification settings is not supported on %s", runtime.GOOS)
}

func prepareNativeNotifications(_ *notifications.NotificationService) {}

func sendNativeNotification(ns *notifications.NotificationService, opts notifications.NotificationOptions) error {
	return ns.SendNotification(opts)
}
