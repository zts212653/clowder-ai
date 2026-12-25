package store

import (
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

const (
	// MaxTitleRunes caps short identifier/title fields (title, name, displayName, alias, label).
	MaxTitleRunes = 200

	// MaxSummaryRunes caps medium descriptive fields (summary, description, desc, note, goal, reason).
	MaxSummaryRunes = 2000

	// MaxPromptRunes caps longer rule/summary/prompt metadata (memory prompt, approval summary, handoff goal).
	MaxPromptRunes = 4000

	// MaxCheckCmdBytes caps shell condition scripts on recurring schedules.
	MaxCheckCmdBytes = 64 << 10 // 64 KiB

	// MaxSchedulePromptBytes caps recurring schedule prompts and companion short-body writes.
	MaxSchedulePromptBytes = 256 << 10 // 256 KiB

	// MaxContentBytes caps full-body markdown/instruction/message text (aligned with 2 MiB work HTML cap
	// and safely within the 4 MiB large-JSON HTTP request body limit).
	MaxContentBytes = 2 << 20 // 2 MiB
)

// ErrFieldTooLong is the sentinel error wrapped by FieldLengthError when an input exceeds its allowed limit.
var ErrFieldTooLong = errors.New("field exceeds maximum length")

// FieldLengthError describes which field violated which length bound.
type FieldLengthError struct {
	Field string
	Limit int
	Unit  string // "runes" or "bytes"
	Got   int
}

func (e *FieldLengthError) Error() string {
	return fmt.Sprintf("%s exceeds maximum length of %d %s (got %d)", e.Field, e.Limit, e.Unit, e.Got)
}

func (e *FieldLengthError) Unwrap() error { return ErrFieldTooLong }

// TruncateRunes caps s at max runes; max <= 0 returns s unchanged. Shared
// short-title truncation for store writes and migration tooling.
func TruncateRunes(s string, max int) string {
	if max <= 0 {
		return s
	}
	r := []rune(s)
	if len(r) <= max {
		return s
	}
	return string(r[:max])
}

// CheckMaxRunes returns a FieldLengthError wrapping ErrFieldTooLong when the trimmed value exceeds maxRunes.
func CheckMaxRunes(field, value string, maxRunes int) error {
	if maxRunes <= 0 {
		return nil
	}
	trimmed := strings.TrimSpace(value)
	// Fast path: UTF-8 byte length is always >= rune count.
	if len(trimmed) <= maxRunes {
		return nil
	}
	if n := utf8.RuneCountInString(trimmed); n > maxRunes {
		return &FieldLengthError{Field: field, Limit: maxRunes, Unit: "runes", Got: n}
	}
	return nil
}

// CheckMaxBytes returns a FieldLengthError wrapping ErrFieldTooLong when value exceeds maxBytes bytes.
func CheckMaxBytes(field, value string, maxBytes int) error {
	if maxBytes <= 0 {
		return nil
	}
	if n := len(value); n > maxBytes {
		return &FieldLengthError{Field: field, Limit: maxBytes, Unit: "bytes", Got: n}
	}
	return nil
}

// CheckMaxRuneList validates every item in values against maxRunes.
func CheckMaxRuneList(field string, values []string, maxRunes int) error {
	for _, v := range values {
		if err := CheckMaxRunes(field, v, maxRunes); err != nil {
			return err
		}
	}
	return nil
}

// ClipRunes truncates s to at most maxRunes runes plus an ellipsis when s exceeds maxRunes.
// It is used on read paths so historical oversized records never amplify list responses.
func ClipRunes(s string, maxRunes int) (string, bool) {
	if maxRunes <= 0 || len(s) <= maxRunes {
		return s, false
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s, false
	}
	runes := []rune(s)
	return string(runes[:maxRunes]) + "…", true
}

// ClipBytes truncates s on a valid UTF-8 boundary to at most maxBytes bytes plus an ellipsis.
func ClipBytes(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 || len(s) <= maxBytes {
		return s, false
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end] + "…", true
}
