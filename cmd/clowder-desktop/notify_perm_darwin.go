//go:build darwin && !ios && !purego

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Foundation -framework UserNotifications

#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <dispatch/dispatch.h>

// clowderQueryDarwinNotificationStatus returns:
//   0 = unsupported (no bundle identifier or macOS < 11)
//   1 = default (notDetermined)
//   2 = granted (authorized / provisional / ephemeral)
//   3 = denied
static int clowderQueryDarwinNotificationStatus(void) {
    if (@available(macOS 11.0, *)) {
        if ([NSBundle mainBundle].bundleIdentifier == nil) {
            return 0;
        }
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block int result = 1;
        UNUserNotificationCenter *center = [UNUserNotificationCenter currentNotificationCenter];
        [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
            switch (settings.authorizationStatus) {
                case UNAuthorizationStatusAuthorized:
                case UNAuthorizationStatusProvisional:
                    result = 2;
                    break;
                case UNAuthorizationStatusDenied:
                    result = 3;
                    break;
                case UNAuthorizationStatusNotDetermined:
                default:
                    result = 1;
                    break;
            }
            dispatch_semaphore_signal(sem);
        }];
        dispatch_time_t timeout = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, timeout) != 0) {
            return 1;
        }
        return result;
    }
    return 0;
}
*/
import "C"

import (
	"github.com/meow-club/clowder-ai-air/internal/opener"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

func queryNativePermissionState(_ *notifications.NotificationService) string {
	switch int(C.clowderQueryDarwinNotificationStatus()) {
	case 2:
		return permGranted
	case 3:
		return permDenied
	case 1:
		return permDefault
	default:
		return permUnsupported
	}
}

func canOpenOSNotificationSettings() bool {
	return true
}

func openOSNotificationSettings() error {
	return opener.OpenNotificationSettings()
}

func prepareNativeNotifications(_ *notifications.NotificationService) {}

func sendNativeNotification(ns *notifications.NotificationService, opts notifications.NotificationOptions) error {
	return ns.SendNotification(opts)
}
