package procutil

import (
	"path/filepath"
	"testing"
)

func TestExpandHomePath(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	cases := []struct {
		raw  string
		want string
	}{
		{"", ""},
		{"   \t  ", ""},
		{"~", filepath.Clean(home)},
		{"  ~  ", filepath.Clean(home)},
		{"~/projects/demo", filepath.Join(home, "projects", "demo")},
		{`~\projects\demo`, filepath.Join(home, `projects\demo`)},
		{filepath.Join(home, "a", "b") + string(filepath.Separator), filepath.Join(home, "a", "b")},
	}
	for _, tc := range cases {
		if got := ExpandHomePath(tc.raw); got != tc.want {
			t.Fatalf("ExpandHomePath(%q) = %q, want %q", tc.raw, got, tc.want)
		}
	}
}
