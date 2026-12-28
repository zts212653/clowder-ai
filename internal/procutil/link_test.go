package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeWindowsLinkTarget(t *testing.T) {
	t.Parallel()
	cases := []struct {
		in   string
		want string
	}{
		{in: `C:\Users\demo\skills`, want: `C:\Users\demo\skills`},
		{in: `\??\C:\Users\demo\skills`, want: `C:\Users\demo\skills`},
		{in: `\\?\C:\Users\demo\skills`, want: `C:\Users\demo\skills`},
		{in: `\??\d:\work space\技能`, want: `d:\work space\技能`},
		{in: `\??\UNC\server\share\dir`, want: `\\server\share\dir`},
		{in: `\\?\UNC\server\share\dir`, want: `\\server\share\dir`},
		{in: `\??\Volume{1234}\foo`, want: `\??\Volume{1234}\foo`},
		{in: `  `, want: ``},
	}
	for _, tc := range cases {
		if got := normalizeWindowsLinkTarget(tc.in); got != tc.want {
			t.Errorf("normalizeWindowsLinkTarget(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestLinkDirAndFileRoundTrip(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	srcDir := filepath.Join(root, "src dir")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(srcDir, "hello.txt")
	if err := os.WriteFile(sentinel, []byte("v1"), 0o644); err != nil {
		t.Fatal(err)
	}

	dirLink := filepath.Join(root, "dir-link")
	if err := LinkDir(srcDir, dirLink); err != nil {
		t.Fatalf("LinkDir: %v", err)
	}
	target, ok := ReadLink(dirLink)
	if !ok || !SamePath(target, srcDir) {
		t.Fatalf("ReadLink(dirLink) = (%q, %v), want SamePath(%q)", target, ok, srcDir)
	}
	if !IsLink(dirLink) {
		t.Fatalf("IsLink(dirLink) = false, want true")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatalf("ReadDir(root): %v", err)
	}
	gotDirs := map[string]bool{}
	for _, e := range entries {
		gotDirs[e.Name()] = DirEntryIsDir(root, e)
	}
	if !gotDirs["src dir"] || gotDirs["dir-link"] {
		t.Fatalf("DirEntryIsDir = %+v, want src dir=true and ordinary dir-link=false", gotDirs)
	}
	if got, err := os.ReadFile(filepath.Join(dirLink, "hello.txt")); err != nil || string(got) != "v1" {
		t.Fatalf("read via dirLink: err=%v body=%q", err, string(got))
	}
	if err := os.Remove(dirLink); err != nil {
		t.Fatalf("remove dirLink: %v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "v1" {
		t.Fatalf("removing dirLink damaged source file: err=%v body=%q", err, string(got))
	}

	fileLink := filepath.Join(root, "file-link.txt")
	if err := LinkFile(sentinel, fileLink); err != nil {
		t.Fatalf("LinkFile: %v", err)
	}
	if got, err := os.ReadFile(fileLink); err != nil || string(got) != "v1" {
		t.Fatalf("read via fileLink: err=%v body=%q", err, string(got))
	}
	if err := os.Remove(fileLink); err != nil {
		t.Fatalf("remove fileLink: %v", err)
	}
	if got, err := os.ReadFile(sentinel); err != nil || string(got) != "v1" {
		t.Fatalf("removing fileLink damaged source file: err=%v body=%q", err, string(got))
	}
}

func TestIsWindowsSymlinkPrivilegeErrNonPrivilege(t *testing.T) {
	t.Parallel()
	if IsWindowsSymlinkPrivilegeErr(nil) {
		t.Fatalf("expected false for nil error")
	}
	if IsWindowsSymlinkPrivilegeErr(errors.New("unrelated")) {
		t.Fatalf("expected false for unrelated error")
	}
}

func TestIsWindowsVolumeMountTarget(t *testing.T) {
	t.Parallel()
	const guid = "{11111111-2222-3333-4444-555555555555}"
	for _, tc := range []struct {
		target string
		want   bool
	}{
		{`\Device\Volume` + guid + `\`, true},
		{`\Device\Volume` + guid, true},
		{`\\?\Volume` + guid + `\`, true},
		{`\??\Volume` + guid + `\`, true},
		{`\\?\Global\Volume` + guid + `\`, true},
		{`\Device\Volume` + guid + `\sub`, false},
		{`\\?\Volume` + guid + `\sub`, false},
		{`\Device\Volume{not-a-guid}\`, false},
		{`\Device\UnknownDevice\`, false},
		{`\Device\Mup\attacker\share`, false},
		{`\\attacker\share\dir`, false},
		{`C:\Users\Alice\proj`, false},
		{``, false},
	} {
		if got := isWindowsVolumeMountTarget(tc.target); got != tc.want {
			t.Errorf("isWindowsVolumeMountTarget(%q) = %v, want %v", tc.target, got, tc.want)
		}
	}
}
