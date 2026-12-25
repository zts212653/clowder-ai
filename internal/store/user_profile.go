package store

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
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
	// MaxAgentAvatarBytes caps uploaded data:image/* base64 avatars for team members
	// (aligned with migration.MaxAvatarDataURLBytes so both UI uploads and legacy imports pass).
	MaxAgentAvatarBytes = 64 * 1024
)

// ErrInvalidAvatar is returned when an avatar value fails format or raster integrity validation.
var ErrInvalidAvatar = errors.New("invalid avatar")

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
	if strings.HasPrefix(strings.ToLower(s), "data:image/") {
		return SanitizeAvatarDataURL(s, MaxUserAvatarBytes)
	}
	return "", fmt.Errorf("%w: unsupported format", ErrInvalidAvatar)
}

// SanitizeAgentAvatar validates and normalizes a team member avatar string.
// Supported formats:
//   - "" (follow active UI style default)
//   - "data:image/(webp|jpeg|png);base64,<valid-base64>" up to MaxAgentAvatarBytes
//   - short paths, sentinels, URLs, or identifiers (e.g. "/avatars/...", "glyph:", "emoji:...", "mono:...") up to MaxTitleRunes
func SanitizeAgentAvatar(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if strings.HasPrefix(strings.ToLower(s), "data:") {
		return SanitizeAvatarDataURL(s, MaxAgentAvatarBytes)
	}
	if err := CheckMaxRunes("avatar", s, MaxTitleRunes); err != nil {
		return "", err
	}
	return s, nil
}

// SanitizeAvatarDataURL validates and normalizes a raster avatar data URL
// (data:image/(webp|jpeg|png);base64,...) up to maxBytes, verifying both base64
// validity and container completeness so truncated or forged images are rejected.
func SanitizeAvatarDataURL(raw string, maxBytes int) (string, error) {
	s := strings.TrimSpace(raw)
	lower := strings.ToLower(s)
	for _, prefix := range []string{
		"data:image/webp;base64,",
		"data:image/jpeg;base64,",
		"data:image/png;base64,",
	} {
		if !strings.HasPrefix(lower, prefix) {
			continue
		}
		payload := strings.TrimSpace(s[len(prefix):])
		if payload == "" {
			return "", fmt.Errorf("%w: image payload is empty", ErrInvalidAvatar)
		}
		normalized := prefix + payload
		if maxBytes > 0 && len(normalized) > maxBytes {
			return "", &FieldLengthError{Field: "avatar", Limit: maxBytes, Unit: "bytes", Got: len(normalized)}
		}
		decoded, err := base64.StdEncoding.DecodeString(payload)
		if err != nil {
			return "", fmt.Errorf("%w: image base64 is invalid", ErrInvalidAvatar)
		}
		if !isCompleteRasterAvatar(prefix, decoded) {
			return "", fmt.Errorf("%w: image payload is truncated or invalid", ErrInvalidAvatar)
		}
		return normalized, nil
	}
	return "", fmt.Errorf("%w: unsupported format", ErrInvalidAvatar)
}

var pngMagicHeader = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}

func isCompleteRasterAvatar(prefix string, b []byte) bool {
	switch prefix {
	case "data:image/png;base64,":
		return isCompletePNG(b)
	case "data:image/jpeg;base64,":
		return isCompleteJPEG(b)
	case "data:image/webp;base64,":
		return isCompleteWebP(b)
	default:
		return false
	}
}

func isCompletePNG(b []byte) bool {
	if len(b) < 24 || !bytes.Equal(b[:8], pngMagicHeader) {
		return false
	}
	pos := 8
	for pos+12 <= len(b) {
		chunkLen := uint64(binary.BigEndian.Uint32(b[pos : pos+4]))
		chunkType := string(b[pos+4 : pos+8])
		if pos == 8 && chunkType != "IHDR" {
			return false
		}
		next := uint64(pos) + 12 + chunkLen
		if next > uint64(len(b)) {
			return false
		}
		if chunkType == "IEND" {
			return chunkLen == 0
		}
		pos = int(next)
	}
	return false
}

func isCompleteJPEG(b []byte) bool {
	end := len(b)
	for end > 2 && b[end-1] == 0 {
		end--
	}
	return end >= 16 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF && b[end-2] == 0xFF && b[end-1] == 0xD9
}

func isCompleteWebP(b []byte) bool {
	if len(b) < 20 || string(b[0:4]) != "RIFF" || string(b[8:12]) != "WEBP" {
		return false
	}
	switch string(b[12:16]) {
	case "VP8 ", "VP8L", "VP8X":
	default:
		return false
	}
	riffSize := uint64(binary.LittleEndian.Uint32(b[4:8]))
	total := uint64(len(b))
	return riffSize >= 12 && 8+riffSize <= total && total <= 8+riffSize+1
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
