package procutil

import (
	"os"
	"path/filepath"
	"testing"
)

func TestHostHomeDirPrefersClowderHostHome(t *testing.T) {
	iso := filepath.Join(t.TempDir(), "isolated")
	host := filepath.Join(t.TempDir(), "real-host")

	t.Setenv("HOME", iso)
	t.Setenv("USERPROFILE", iso)
	t.Setenv(HostHomeEnv, "")
	if got := HostHomeDir(); got != iso {
		t.Fatalf("without %s: got %q, want %q", HostHomeEnv, got, iso)
	}

	t.Setenv(HostHomeEnv, "  "+host+"  ")
	if got := HostHomeDir(); got != host {
		t.Fatalf("with %s: got %q, want %q", HostHomeEnv, got, host)
	}
}

func TestRestoreHostHomeEnvRestoresHomeAndWindowsUserProfile(t *testing.T) {
	iso := filepath.Join(t.TempDir(), "isolated")
	host := filepath.Join(t.TempDir(), "real-host")

	t.Setenv("HOME", iso)
	t.Setenv("USERPROFILE", iso)
	t.Setenv(HostHomeEnv, "")
	if got, ok := restoreHostHomeEnvForOS("darwin"); ok || got != "" {
		t.Fatalf("empty %s should be a no-op, got (%q, %v)", HostHomeEnv, got, ok)
	}
	if os.Getenv("HOME") != iso {
		t.Fatalf("HOME mutated on no-op: got %q", os.Getenv("HOME"))
	}

	t.Setenv(HostHomeEnv, host)
	got, ok := restoreHostHomeEnvForOS("darwin")
	if !ok || got != host {
		t.Fatalf("darwin restore: got (%q, %v), want (%q, true)", got, ok, host)
	}
	if os.Getenv("HOME") != host {
		t.Fatalf("HOME not restored on darwin: got %q, want %q", os.Getenv("HOME"), host)
	}
	if os.Getenv("USERPROFILE") != iso {
		t.Fatalf("USERPROFILE unexpectedly changed on darwin: got %q", os.Getenv("USERPROFILE"))
	}

	t.Setenv("HOME", iso)
	t.Setenv("USERPROFILE", iso)
	got, ok = restoreHostHomeEnvForOS("windows")
	if !ok || got != host {
		t.Fatalf("windows restore: got (%q, %v), want (%q, true)", got, ok, host)
	}
	if os.Getenv("HOME") != host || os.Getenv("USERPROFILE") != host {
		t.Fatalf("windows restore mismatch: HOME=%q USERPROFILE=%q want %q", os.Getenv("HOME"), os.Getenv("USERPROFILE"), host)
	}
}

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
