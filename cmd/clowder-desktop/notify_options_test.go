package main

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

func TestBuildNativeNotificationOptionsWindows(t *testing.T) {
	t.Parallel()
	req := notifySendRequest{
		ID:          "clowder:topic:abc-123",
		Title:       "已完成 · 🚀 发布计划",
		Body:        "斑斑·丰 🐾 已完成验证 ✅",
		Tag:         "clowder:topic:abc-123",
		Silent:      true,
		Kind:        "done",
		TopicID:     "abc-123",
		WorkID:      "work-1",
		WorkVersion: 2,
	}

	opts, err := buildNativeNotificationOptions(req, "windows")
	if err != nil {
		t.Fatalf("buildNativeNotificationOptions(windows) failed: %v", err)
	}
	if opts.ThreadID != "" {
		t.Fatalf("expected empty ThreadID on windows to avoid invalid Wails <header>, got %q", opts.ThreadID)
	}
	if opts.ID != "clowder:topic:abc-123" {
		t.Fatalf("expected ID preserved, got %q", opts.ID)
	}
	if opts.Sound == nil || !opts.Sound.Silent {
		t.Fatalf("expected silent sound option, got %+v", opts.Sound)
	}
	if opts.Data["kind"] != "done" || opts.Data["topicId"] != "abc-123" || opts.Data["workId"] != "work-1" || opts.Data["workVersion"] != "2" {
		t.Fatalf("unexpected userInfo: %+v", opts.Data)
	}

	// Ensure UTF-16 code unit count matches rune count (required by go-ole@v1.3.0 NewHString).
	for name, val := range map[string]string{"title": opts.Title, "body": opts.Body} {
		u16Len := len(utf16.Encode([]rune(val)))
		runeLen := utf8.RuneCountInString(val)
		if u16Len != runeLen {
			t.Fatalf("%s UTF-16 length (%d) != rune count (%d): %q", name, u16Len, runeLen, val)
		}
	}
	if opts.Title != "已完成 · 发布计划" {
		t.Fatalf("expected clean BMP title without double spaces, got %q", opts.Title)
	}
	if opts.Body != "斑斑·丰 已完成验证 ✅" {
		t.Fatalf("expected clean BMP body without double spaces, got %q", opts.Body)
	}
}

func TestBuildNativeNotificationOptionsWindowsEmojiOnlyTitleFallback(t *testing.T) {
	t.Parallel()
	opts, err := buildNativeNotificationOptions(notifySendRequest{
		Title: "🚀🎉",
		Body:  "完成",
		Tag:   "clowder:topic:emoji",
	}, "windows")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if opts.Title != "Clowder AI" {
		t.Fatalf("expected fallback title %q, got %q", "Clowder AI", opts.Title)
	}
}

func TestBuildNativeNotificationOptionsWindowsLaunchPayloadUnderLimit(t *testing.T) {
	t.Parallel()
	longTitle := strings.Repeat("长标题测试", 60) // 300 Chinese runes
	longBody := strings.Repeat("这是一段非常长的通知正文内容用于压测", 30)

	opts, err := buildNativeNotificationOptions(notifySendRequest{
		ID:      "clowder:topic:89a5ad55-9e27-4fac-b2ed-b169e175e364",
		Title:   longTitle,
		Body:    longBody,
		Tag:     "clowder:topic:89a5ad55-9e27-4fac-b2ed-b169e175e364",
		Silent:  true,
		Kind:    "ping",
		TopicID: "89a5ad55-9e27-4fac-b2ed-b169e175e364",
	}, "windows")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if utf8.RuneCountInString(opts.Title) > winToastMaxTitleRunes {
		t.Fatalf("title exceeded limit: %d", utf8.RuneCountInString(opts.Title))
	}
	if utf8.RuneCountInString(opts.Body) > winToastMaxBodyRunes {
		t.Fatalf("body exceeded limit: %d", utf8.RuneCountInString(opts.Body))
	}

	// Simulate Wails v3 NotificationPayload base64 launch attribute size check (< 2048 chars).
	payload := struct {
		Action  string                            `json:"action"`
		Options notifications.NotificationOptions `json:"payload,omitempty"`
	}{
		Action:  notifications.DefaultActionIdentifier,
		Options: opts,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	encoded := base64.StdEncoding.EncodeToString(raw)
	if len(encoded) >= 2048 {
		t.Fatalf("encoded Windows launch attribute too large (%d >= 2048)", len(encoded))
	}
}

func TestBuildNativeNotificationOptionsNonWindowsPreservesThreadIDAndEmoji(t *testing.T) {
	t.Parallel()
	for _, goos := range []string{"darwin", "linux"} {
		opts, err := buildNativeNotificationOptions(notifySendRequest{
			Title:   "已完成 · 🚀 发布计划",
			Body:    "斑斑·丰 🐾 搞定了",
			Tag:     "clowder:topic:t-1",
			Kind:    "done",
			TopicID: "t-1",
		}, goos)
		if err != nil {
			t.Fatalf("goos=%s unexpected error: %v", goos, err)
		}
		if opts.ThreadID != "clowder:topic:t-1" {
			t.Fatalf("goos=%s expected ThreadID preserved, got %q", goos, opts.ThreadID)
		}
		if opts.Title != "已完成 · 🚀 发布计划" || opts.Body != "斑斑·丰 🐾 搞定了" {
			t.Fatalf("goos=%s expected emojis preserved, got title=%q body=%q", goos, opts.Title, opts.Body)
		}
	}
}

func TestBuildNativeNotificationOptionsValidationAndIDFallback(t *testing.T) {
	t.Parallel()
	if _, err := buildNativeNotificationOptions(notifySendRequest{Title: "   "}, "windows"); err == nil {
		t.Fatal("expected error for blank title")
	}

	optsFromTag, err := buildNativeNotificationOptions(notifySendRequest{Title: "ok", Tag: "tag-1"}, "darwin")
	if err != nil || optsFromTag.ID != "tag-1" {
		t.Fatalf("expected ID fallback to tag, got opts=%+v err=%v", optsFromTag, err)
	}

	optsGenerated, err := buildNativeNotificationOptions(notifySendRequest{Title: "ok"}, "windows")
	if err != nil || !strings.HasPrefix(optsGenerated.ID, "clowder-") {
		t.Fatalf("expected generated ID fallback, got opts=%+v err=%v", optsGenerated, err)
	}
}
