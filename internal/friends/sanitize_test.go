package friends

import (
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestSanitizeFileNameCrossPlatformSafety(t *testing.T) {
	t.Parallel()

	cases := []struct {
		raw  string
		want string
	}{
		{"", "file.bin"},
		{"   ", "file.bin"},
		{"...", "file.bin"},
		{"../../secret.txt", "secret.txt"},
		{`C:\Users\alice\report:v1?.txt`, "report_v1_.txt"},
		{"evil.html:stream", "evil.html_stream"},
		{"CON.txt", "_CON.txt"},
		{"NUL", "_NUL"},
		{"com1.log", "_com1.log"},
		{"foo. ", "foo"},
		{"bad\x00name\n.txt", "badname.txt"},
		{"中文报告 (1).pdf", "中文报告 (1).pdf"},
	}

	for _, tc := range cases {
		got := SanitizeFileName(tc.raw)
		if got != tc.want {
			t.Errorf("SanitizeFileName(%q) = %q, want %q", tc.raw, got, tc.want)
		}
		if err := procutil.ValidateFSSegment(got); err != nil {
			t.Errorf("SanitizeFileName(%q) -> %q failed ValidateFSSegment: %v", tc.raw, got, err)
		}
	}

	longRaw := strings.Repeat("a", 120) + ".tar.gz"
	gotLong := SanitizeFileName(longRaw)
	if len([]rune(gotLong)) > 96 {
		t.Fatalf("expected max 96 runes, got %d (%q)", len([]rune(gotLong)), gotLong)
	}
	if err := procutil.ValidateFSSegment(gotLong); err != nil {
		t.Fatalf("long sanitized name %q failed ValidateFSSegment: %v", gotLong, err)
	}
}
