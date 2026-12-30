package main

import (
	"context"
	"fmt"
	"log"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/meow-club/clowder-ai-air/internal/applog"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

const (
	permGranted     = "granted"
	permDenied      = "denied"
	permDefault     = "default"
	permUnsupported = "unsupported"
)

type notifySendRequest struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Body        string `json:"body"`
	Tag         string `json:"tag"`
	Silent      bool   `json:"silent"`
	Kind        string `json:"kind"`
	TopicID     string `json:"topicId"`
	WorkID      string `json:"workId"`
	WorkVersion int    `json:"workVersion"`
}

type notifyClearRequest struct {
	Tag string `json:"tag"`
}

type notificationClickEvent struct {
	Kind        string `json:"kind,omitempty"`
	TopicID     string `json:"topicId,omitempty"`
	WorkID      string `json:"workId,omitempty"`
	WorkVersion int    `json:"workVersion,omitempty"`
}

type nativeNotifier interface {
	PermissionState() string
	RequestPermission() string
	Send(req notifySendRequest) error
	Clear(tag string) error
	CanOpenSettings() bool
	OpenSettings() error
}

// safeNotificationService wraps Wails' native NotificationService so startup
// failure (e.g. running unbundled `go run` on macOS or headless Linux without
// D-Bus) never prevents the desktop window from opening.
type safeNotificationService struct {
	ns        *notifications.NotificationService
	available atomic.Bool

	mu      sync.RWMutex
	onClick func(notificationClickEvent)
}

func newSafeNotificationService() *safeNotificationService {
	s := &safeNotificationService{
		ns: notifications.New(),
	}
	s.ns.OnNotificationResponse(func(result notifications.NotificationResult) {
		if result.Error != nil {
			log.Printf("warn: desktop notification response error: %v", result.Error)
			return
		}
		ev := clickEventFromUserInfo(result.Response.UserInfo)
		s.mu.RLock()
		cb := s.onClick
		s.mu.RUnlock()
		if cb != nil {
			cb(ev)
		}
	})
	return s
}

func (s *safeNotificationService) SetClickHandler(fn func(notificationClickEvent)) {
	s.mu.Lock()
	s.onClick = fn
	s.mu.Unlock()
}

func (s *safeNotificationService) ServiceName() string {
	return "clowder/safe-notifications"
}

func (s *safeNotificationService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	if err := s.ns.ServiceStartup(ctx, options); err != nil {
		applog.Warn("desktop", "notify.startup_failed", "err", err)
		s.available.Store(false)
		return nil
	}
	prepareNativeNotifications(s.ns)
	s.available.Store(true)
	return nil
}

func (s *safeNotificationService) ServiceShutdown() error {
	if !s.available.Load() {
		return nil
	}
	return s.ns.ServiceShutdown()
}

func (s *safeNotificationService) PermissionState() string {
	if !s.available.Load() {
		return permUnsupported
	}
	return queryNativePermissionState(s.ns)
}

func (s *safeNotificationService) RequestPermission() string {
	if !s.available.Load() {
		return permUnsupported
	}
	granted, err := s.ns.RequestNotificationAuthorization()
	if err != nil {
		log.Printf("warn: request native notification authorization: %v", err)
	}
	// Re-query the exact OS authorization state when available so macOS can
	// distinguish between granted and denied accurately.
	state := queryNativePermissionState(s.ns)
	if state == permDefault && !granted {
		return permDenied
	}
	if granted && state != permGranted {
		return permGranted
	}
	return state
}

func (s *safeNotificationService) Send(req notifySendRequest) error {
	if !s.available.Load() {
		return fmt.Errorf("native notifications unavailable")
	}
	opts, err := buildNativeNotificationOptions(req, runtime.GOOS)
	if err != nil {
		return err
	}
	return sendNativeNotification(s.ns, opts)
}

func (s *safeNotificationService) Clear(tag string) error {
	if !s.available.Load() {
		return nil
	}
	tag = strings.TrimSpace(tag)
	if tag == "" {
		return nil
	}
	_ = s.ns.RemoveDeliveredNotification(tag)
	_ = s.ns.RemovePendingNotification(tag)
	_ = s.ns.RemoveNotification(tag)
	return nil
}

func (s *safeNotificationService) CanOpenSettings() bool {
	return canOpenOSNotificationSettings()
}

func (s *safeNotificationService) OpenSettings() error {
	return openOSNotificationSettings()
}

func clickEventFromUserInfo(info map[string]any) notificationClickEvent {
	var ev notificationClickEvent
	if info == nil {
		return ev
	}
	if v, ok := info["kind"].(string); ok {
		ev.Kind = v
	}
	if v, ok := info["topicId"].(string); ok {
		ev.TopicID = v
	}
	if v, ok := info["workId"].(string); ok {
		ev.WorkID = v
	}
	switch v := info["workVersion"].(type) {
	case float64:
		ev.WorkVersion = int(v)
	case int:
		ev.WorkVersion = v
	case string:
		if n, err := strconv.Atoi(v); err == nil {
			ev.WorkVersion = n
		}
	}
	return ev
}
