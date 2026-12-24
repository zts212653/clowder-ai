package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestStripWindowsFinalPathPrefix(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{`\\?\C:\Users\Alice\proj`, `C:\Users\Alice\proj`},
		{`\\?\c:\proj`, `c:\proj`},
		{`\\?\C:\`, `C:\`},
		{`\\?\UNC\server\share\dir`, `\\server\share\dir`},
		{`\\?\unc\server\share\dir`, `\\server\share\dir`},
		{`\\?\Volume{12345678-1234-1234-1234-123456789012}\dir`, `\\?\Volume{12345678-1234-1234-1234-123456789012}\dir`},
		{`C:\Users\Alice`, `C:\Users\Alice`},
	}
	for _, tc := range cases {
		if got := stripWindowsFinalPathPrefix(tc.in); got != tc.want {
			t.Errorf("stripWindowsFinalPathPrefix(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestEvalPathBasic(t *testing.T) {
	t.Parallel()

	if _, err := EvalPath(""); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("EvalPath empty: got %v, want os.ErrNotExist", err)
	}
	if _, err := EvalPath("   "); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("EvalPath whitespace: got %v, want os.ErrNotExist", err)
	}

	for _, raw := range []string{
		`\\server\share\dir`,
		`//server/share/dir`,
		`\\?\C:\Windows`,
		`\??\C:\Windows`,
	} {
		if _, err := EvalPath(raw); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("EvalPath(%q) = %v, want os.ErrPermission", raw, err)
		}
	}

	dir := t.TempDir()
	missing := filepath.Join(dir, "does-not-exist")
	if _, err := EvalPath(missing); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("EvalPath(missing) = %v, want os.ErrNotExist", err)
	}

	file := filepath.Join(dir, "hello.txt")
	if err := os.WriteFile(file, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	gotDir, err := EvalPath(dir)
	if err != nil {
		t.Fatalf("EvalPath(dir): %v", err)
	}
	gotFile, err := EvalPath(file)
	if err != nil {
		t.Fatalf("EvalPath(file): %v", err)
	}
	if !HasPathPrefix(gotFile, gotDir) {
		t.Fatalf("EvalPath(file)=%q not within EvalPath(dir)=%q", gotFile, gotDir)
	}

	if runtime.GOOS != "windows" {
		target := filepath.Join(dir, "real-sub")
		if err := os.Mkdir(target, 0o755); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(dir, "sym-sub")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		gotTarget, err := EvalPath(target)
		if err != nil {
			t.Fatal(err)
		}
		gotLink, err := EvalPath(link)
		if err != nil {
			t.Fatal(err)
		}
		if !SamePath(gotLink, gotTarget) {
			t.Fatalf("EvalPath(symlink) = %q, want %q", gotLink, gotTarget)
		}
	}
}
