package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/wailsapp/wails/v3/pkg/services/notifications"
)

const (
	// Wails v3 (notifications_windows.go) base64-encodes the entire NotificationOptions
	// struct into <toast launch="...">. Windows enforces a 2048-char limit on launch
	// attributes, so cap Windows title/body rune lengths to stay safely below the limit
	// even for worst-case 3-byte UTF-8 CJK text.
	winToastMaxTitleRunes = 100
	winToastMaxBodyRunes  = 200
)

func buildNativeNotificationOptions(req notifySendRequest, goos string) (notifications.NotificationOptions, error) {
	title := strings.TrimSpace(req.Title)
	if title == "" {
		return notifications.NotificationOptions{}, fmt.Errorf("notification title cannot be empty")
	}
	body := strings.TrimSpace(req.Body)

	id := strings.TrimSpace(req.ID)
	if id == "" {
		id = strings.TrimSpace(req.Tag)
	}
	if id == "" {
		id = fmt.Sprintf("clowder-%d", time.Now().UnixNano())
	}

	userInfo := map[string]any{}
	if req.Kind != "" {
		userInfo["kind"] = req.Kind
	}
	if req.TopicID != "" {
		userInfo["topicId"] = req.TopicID
	}
	if req.WorkID != "" {
		userInfo["workId"] = req.WorkID
	}
	if req.WorkVersion > 0 {
		userInfo["workVersion"] = strconv.Itoa(req.WorkVersion)
	}

	threadID := strings.TrimSpace(req.Tag)
	if goos == "windows" {
		// Workaround for two upstream Wails v3.1.0 / go-ole v1.3.0 Windows bugs:
		// 1. Wails maps non-empty ThreadID to <header id="..." title="..."></header>
		//    without the mandatory Windows Toast `arguments` attribute (and exposes
		//    internal `clowder:topic:<id>` tags as visible header text), which causes
		//    Windows 11 to drop the visual body and render a generic "New notification".
		// 2. go-ole's NewHString passes utf8.RuneCountInString instead of UTF-16 code
		//    unit length to WindowsCreateString, truncating the tail of the toast XML
		//    whenever Title/Body contains 4-byte supplementary-plane runes (> U+FFFF).
		// Remove these workarounds once upstream Wails/go-ole fixes both issues.
		threadID = ""
		title = truncateRunesWithEllipsis(sanitizeWindowsToastText(title), winToastMaxTitleRunes)
		if title == "" {
			title = "Clowder AI"
		}
		body = truncateRunesWithEllipsis(sanitizeWindowsToastText(body), winToastMaxBodyRunes)
	}

	opts := notifications.NotificationOptions{
		ID:       id,
		Title:    title,
		Body:     body,
		ThreadID: threadID,
		Data:     userInfo,
	}
	if req.Silent {
		opts.Sound = &notifications.NotificationSound{Silent: true}
	}
	return opts, nil
}

// sanitizeWindowsToastText removes supplementary-plane runes (> U+FFFF) and any
// immediately trailing emoji joiner/variation selector so UTF-16 length matches
// utf8.RuneCountInString for go-ole@v1.3.0 NewHString.
func sanitizeWindowsToastText(s string) string {
	if s == "" {
		return ""
	}
	hasNonBMP := false
	for _, r := range s {
		if r > 0xFFFF {
			hasNonBMP = true
			break
		}
	}
	if !hasNonBMP {
		return s
	}

	var b strings.Builder
	b.Grow(len(s))
	prevStripped := false
	lastWritten := rune(0)
	for _, r := range s {
		if r > 0xFFFF {
			prevStripped = true
			continue
		}
		if prevStripped && (r == 0xFE0F || r == 0x200D) {
			continue
		}
		if prevStripped && r == ' ' && lastWritten == ' ' {
			prevStripped = false
			continue
		}
		prevStripped = false
		b.WriteRune(r)
		lastWritten = r
	}
	return strings.TrimSpace(b.String())
}

func truncateRunesWithEllipsis(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	if maxRunes == 1 {
		return "…"
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes-1 {
			break
		}
		b.WriteRune(r)
		count++
	}
	b.WriteRune('…')
	return b.String()
}
