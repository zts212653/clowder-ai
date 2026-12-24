package store

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"unicode"
)

const (
	settingUserName   = "user_name"
	settingUserAvatar = "user_avatar"

	// MaxUserNameRunes caps the local user's display name length.
	MaxUserNameRunes = 48
	// MaxUserAvatarBytes caps uploaded data:image/* base64 avatars (128x128 WebP/JPEG is typically 3-8 KiB).
	MaxUserAvatarBytes = 32 * 1024
)

// UserProfile stores the local human user's identity (single source of truth shared by
// General Settings, message bubbles, Cat Friends card, and Cat Groups).
type UserProfile struct {
	Name   string `json:"name"`
	Avatar string `json:"avatar"`
}

var allowedHumanAvatarMonoTones = map[string]struct{}{
	"slate":      {},
	"blue":       {},
	"sage":       {},
	"amber":      {},
	"rose":       {},
	"violet":     {},
	"teal":       {},
	"terracotta": {},
}

// SanitizeUserName strips control/markup characters and caps length to MaxUserNameRunes.
func SanitizeUserName(raw string) string {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if r == '<' || r == '>' || r == '\r' || r == '\n' || r == '\t' || unicode.IsControl(r) {
			continue
		}
		if count >= MaxUserNameRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

// SanitizeUserAvatar validates and normalizes a human avatar string.
// Supported formats:
//   - "" (default deterministic pastel tone + initial)
//   - "mono:<tone>" where tone is one of the 8 built-in pastel tone keys
//   - "emoji:<emoji>" (1-16 non-control runes)
//   - "data:image/(png|jpeg|webp);base64,<valid-base64>" up to MaxUserAvatarBytes
func SanitizeUserAvatar(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if strings.HasPrefix(s, "mono:") {
		tone := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(s, "mono:")))
		if _, ok := allowedHumanAvatarMonoTones[tone]; !ok {
			return "", fmt.Errorf("unsupported avatar tone %q", tone)
		}
		return "mono:" + tone, nil
	}
	if strings.HasPrefix(s, "emoji:") {
		val := sanitizeEmojiValue(strings.TrimPrefix(s, "emoji:"), 16)
		if val == "" {
			return "", errors.New("avatar emoji cannot be empty")
		}
		return "emoji:" + val, nil
	}
	for _, prefix := range []string{
		"data:image/webp;base64,",
		"data:image/jpeg;base64,",
		"data:image/png;base64,",
	} {
		if strings.HasPrefix(s, prefix) {
			if len(s) > MaxUserAvatarBytes {
				return "", fmt.Errorf("avatar image exceeds %d KiB limit", MaxUserAvatarBytes/1024)
			}
			payload := strings.TrimSpace(strings.TrimPrefix(s, prefix))
			if payload == "" {
				return "", errors.New("avatar image payload is empty")
			}
			if _, err := base64.StdEncoding.DecodeString(payload); err != nil {
				return "", errors.New("avatar image base64 is invalid")
			}
			return prefix + payload, nil
		}
	}
	return "", errors.New("unsupported avatar format")
}

// SanitizeUserAvatarLenient returns the normalized avatar or "" if invalid (safe for untrusted peer payloads).
func SanitizeUserAvatarLenient(raw string) string {
	clean, err := SanitizeUserAvatar(raw)
	if err != nil {
		return ""
	}
	return clean
}

func sanitizeEmojiValue(raw string, maxRunes int) string {
	var b strings.Builder
	count := 0
	for _, r := range strings.TrimSpace(raw) {
		if r == '<' || r == '>' || r == '\r' || r == '\n' || r == '\t' || unicode.IsControl(r) {
			continue
		}
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return strings.TrimSpace(b.String())
}

// GetUserProfile returns the persisted human profile from the settings table.
// Empty Name indicates the user has not explicitly saved a name yet.
func (s *Store) GetUserProfile(ctx context.Context) (UserProfile, error) {
	name, err := s.GetSetting(ctx, settingUserName)
	if err != nil {
		return UserProfile{}, err
	}
	avatar, err := s.GetSetting(ctx, settingUserAvatar)
	if err != nil {
		return UserProfile{}, err
	}
	return UserProfile{
		Name:   SanitizeUserName(name),
		Avatar: SanitizeUserAvatarLenient(avatar),
	}, nil
}

// SetUserProfile validates and persists non-nil fields of the local human profile.
func (s *Store) SetUserProfile(ctx context.Context, name *string, avatar *string) (UserProfile, error) {
	if name != nil {
		cleanName := SanitizeUserName(*name)
		if err := s.SetSetting(ctx, settingUserName, cleanName); err != nil {
			return UserProfile{}, err
		}
	}
	if avatar != nil {
		cleanAvatar, err := SanitizeUserAvatar(*avatar)
		if err != nil {
			return UserProfile{}, err
		}
		if err := s.SetSetting(ctx, settingUserAvatar, cleanAvatar); err != nil {
			return UserProfile{}, err
		}
	}
	return s.GetUserProfile(ctx)
}
