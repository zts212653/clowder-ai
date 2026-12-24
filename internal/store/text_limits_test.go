package store

import (
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestCheckMaxRunes(t *testing.T) {
	t.Parallel()
	exact := strings.Repeat("猫", MaxTitleRunes)
	if err := CheckMaxRunes("title", "  "+exact+"  ", MaxTitleRunes); err != nil {
		t.Fatalf("expected exact boundary (%d runes) to pass, got %v", MaxTitleRunes, err)
	}
	over := strings.Repeat("猫", MaxTitleRunes+1)
	err := CheckMaxRunes("title", over, MaxTitleRunes)
	if !errors.Is(err, ErrFieldTooLong) {
		t.Fatalf("expected ErrFieldTooLong for %d runes, got %v", MaxTitleRunes+1, err)
	}
	if !strings.Contains(err.Error(), "title") || !strings.Contains(err.Error(), "200") {
		t.Fatalf("expected field name and limit in error message, got %q", err.Error())
	}
}

func TestCheckMaxBytes(t *testing.T) {
	t.Parallel()
	if err := CheckMaxBytes("text", strings.Repeat("a", 16), 16); err != nil {
		t.Fatalf("expected exact byte limit to pass, got %v", err)
	}
	if err := CheckMaxBytes("text", strings.Repeat("a", 17), 16); !errors.Is(err, ErrFieldTooLong) {
		t.Fatalf("expected ErrFieldTooLong, got %v", err)
	}
}

func TestClipRunesAndBytes(t *testing.T) {
	t.Parallel()
	if got, clipped := ClipRunes("你好世界", 4); clipped || got != "你好世界" {
		t.Fatalf("unexpected clip at exact boundary: got=%q clipped=%v", got, clipped)
	}
	got, clipped := ClipRunes("你好世界！", 4)
	if !clipped || got != "你好世界…" {
		t.Fatalf("unexpected rune clip: got=%q clipped=%v", got, clipped)
	}

	s := strings.Repeat("中", 10) // 30 bytes
	clippedBytes, ok := ClipBytes(s, 10)
	if !ok || !utf8.ValidString(clippedBytes) || !strings.HasSuffix(clippedBytes, "…") {
		t.Fatalf("expected valid UTF-8 clipped string, got %q (ok=%v)", clippedBytes, ok)
	}
	if gotTrimmed := strings.TrimSuffix(clippedBytes, "…"); len(gotTrimmed) > 10 {
		t.Fatalf("clipped prefix exceeded 10 bytes: %d", len(gotTrimmed))
	}
}
