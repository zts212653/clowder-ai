package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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

func TestResolveParent(t *testing.T) {
	t.Parallel()
	for _, raw := range []string{"", "relative/path", `\\server\share\dir`, `//server/share/dir`, `\\?\C:\Windows`} {
		if got := ResolveParent(raw); got != raw {
			t.Fatalf("ResolveParent(%q) = %q, want unchanged", raw, got)
		}
	}
	base := t.TempDir()
	realDir := filepath.Join(base, "real")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{realDir, outside} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	alias := filepath.Join(base, "alias")
	if err := LinkDir(realDir, alias); err != nil {
		t.Fatal(err)
	}
	targetLink := filepath.Join(realDir, "target-link")
	if err := LinkDir(outside, targetLink); err != nil {
		t.Fatal(err)
	}
	evalReal, err := EvalPath(realDir)
	if err != nil {
		t.Fatal(err)
	}
	if got := ResolveParent(base + string(filepath.Separator)); !SamePath(got, ResolveParent(base)) {
		t.Fatalf("trailing separator changed ResolveParent: %q vs %q", got, ResolveParent(base))
	}
	for _, tc := range []struct {
		name string
		in   string
		want string
	}{
		{"linked parent", filepath.Join(alias, "clowder.db"), filepath.Join(evalReal, "clowder.db")},
		{"missing intermediate under linked parent", filepath.Join(alias, "newsub", "clowder.db"), filepath.Join(evalReal, "newsub", "clowder.db")},
		{"preserves final link target", filepath.Join(alias, "target-link"), filepath.Join(evalReal, "target-link")},
	} {
		if got := ResolveParent(tc.in); !SamePath(got, tc.want) {
			t.Errorf("%s: ResolveParent(%q) = %q, want %q", tc.name, tc.in, got, tc.want)
		}
	}
	if runtime.GOOS != "windows" {
		dangling := filepath.Join(base, "dangling")
		if err := os.Symlink(filepath.Join(base, "does-not-exist"), dangling); err != nil {
			t.Fatal(err)
		}
		in := filepath.Join(dangling, "child")
		if got := ResolveParent(in); got != in {
			t.Fatalf("dangling symlink parent was skipped: got %q, want %q", got, in)
		}
	}
}

func TestResolveWindowsVolumePath(t *testing.T) {
	t.Parallel()

	const (
		vol1 = `\Device\Volume{11111111-1111-1111-1111-111111111111}`
		vol2 = `\Device\Volume{22222222-2222-2222-2222-222222222222}`
		vol3 = `\Device\Volume{33333333-3333-3333-3333-333333333333}`
		vol4 = `\Device\Volume{44444444-4444-4444-4444-444444444444}`
	)
	dosMap := map[string]string{
		`c:\`:             `C:\`,
		`c:\users`:        `C:\Users`,
		`c:\users\alice`:  `C:\Users\Alice`,
		`c:\users\a~1`:    `C:\Users\Alice`,
		`c:\proj`:         `C:\Proj`,
		`c:\other`:        `C:\Other`,
		`c:\proj\outlink`: `C:\Other`,
	}
	reparseMap := map[string]string{
		`c:\users\alice\mnt`:   `C:\Users\Alice\Mnt`,
		`c:\users\alice\mnt~1`: `C:\Users\Alice\Mnt`,
		`c:\proj\mnt`:          `C:\Proj\Mnt`,
		`c:\proj\sneaky`:       `C:\Proj\Sneaky`,
		`c:\proj\rel`:          `C:\Proj\Rel`,
		`c:\proj\juncz`:        `C:\Proj\JuncZ`,
		`c:\proj\evilunc`:      `C:\Proj\EvilUNC`,
		`c:\proj\empty`:        `C:\Proj\Empty`,
		`c:\proj\nonlink`:      `C:\Proj\NonLink`,
		`c:\proj\unknown`:      `C:\Proj\Unknown`,
		`c:\proj\loop1`:        `C:\Proj\Loop1`,
		`c:\proj\loop2`:        `C:\Proj\Loop2`,
		`c:\other\mnt`:         `C:\Other\Mnt`,
	}
	linkMap := map[string]string{
		`c:\users\alice\mnt`: vol1 + `\`,
		`c:\proj\mnt`:        `\\?\Volume{22222222-2222-2222-2222-222222222222}\`,
		`c:\other\mnt`:       vol3 + `\`,
		`c:\proj\sneaky`:     `C:\Other\Mnt`,
		`c:\proj\rel`:        `..\Other\Mnt`,
		`c:\proj\juncz`:      `Z:\Secret`,
		`c:\proj\evilunc`:    `\\attacker\share\dir`,
		`c:\proj\empty`:      ``,
		`c:\proj\unknown`:    `\Device\UnknownDev\`,
		`c:\proj\loop1`:      `C:\Proj\Loop2`,
		`c:\proj\loop2`:      `C:\Proj\Loop1`,
	}
	ntMap := map[string]string{
		`c:\users\alice\mnt`: vol1 + `\`,
		`c:\proj\mnt`:        vol2 + `\`,
		`c:\other\mnt`:       vol3 + `\`,
		`z:\`:                vol4 + `\`,
		`y:\`:                `\Device\Mup\server\share`,
	}
	ops := winVolumeOps{
		evalDOS: func(p string) (string, bool, error) {
			if v, ok := dosMap[strings.ToLower(p)]; ok {
				return v, false, nil
			}
			return "", true, errors.New("ERROR_UNRECOGNIZED_VOLUME")
		},
		evalReparseDOS: func(p string) (string, error) {
			if v, ok := reparseMap[strings.ToLower(p)]; ok {
				return v, nil
			}
			return "", os.ErrNotExist
		},
		finalPathNT: func(p string) (string, error) {
			if v, ok := ntMap[strings.ToLower(p)]; ok {
				return v, nil
			}
			return "", os.ErrNotExist
		},
		readLink: func(p string) (string, bool) {
			v, ok := linkMap[strings.ToLower(p)]
			return v, ok
		},
	}

	cases := []struct {
		name     string
		abs      string
		targetNT string
		want     string
		wantErr  error
	}{
		{"winfsp dir mount root", `c:\users\a~1\mnt~1`, vol1 + `\`, `C:\Users\Alice\Mnt`, nil},
		{"winfsp file + inner symlink", `c:\users\a~1\mnt\link.go.`, vol1 + `\src\Real.go`, `C:\Users\Alice\Mnt\src\Real.go`, nil},
		{"preserves trailing U+3000 and U+00A0", `C:\Proj\Mnt\报告.md` + "\u3000", vol2 + `\报告.md` + "\u3000", `C:\Proj\Mnt\报告.md` + "\u3000", nil},
		{"preserves trailing NBSP", `C:\Proj\Mnt\报告.md` + "\u00a0", vol2 + `\报告.md` + "\u00a0", `C:\Proj\Mnt\报告.md` + "\u00a0", nil},
		{"drive root unregistered volume", `z:\repo\README.md`, vol4 + `\Repo\README.md`, `Z:\Repo\README.md`, nil},
		{"drive root itself", `z:\`, vol4 + `\`, `Z:\`, nil},
		{"junction to outside mount exposes real path", `C:\Proj\Sneaky\secret.txt`, vol3 + `\secret.txt`, `C:\Other\Mnt\secret.txt`, nil},
		{"relative symlink to outside mount exposes real path", `C:\Proj\Rel\secret.txt`, vol3 + `\secret.txt`, `C:\Other\Mnt\secret.txt`, nil},
		{"junction parent to outside mount exposes real path", `C:\Proj\OutLink\Mnt\secret.txt`, vol3 + `\secret.txt`, `C:\Other\Mnt\secret.txt`, nil},
		{"junction to unregistered drive exposes real path", `C:\Proj\JuncZ\a.txt`, vol4 + `\Secret\a.txt`, `Z:\Secret\a.txt`, nil},
		{"cross-volume jump inside mount rejected", `C:\Users\Alice\Mnt\jump.txt`, vol3 + `\secret.txt`, "", os.ErrPermission},
		{"non-link / readlink failure rejected", `C:\Proj\NonLink\a.txt`, vol1 + `\a.txt`, "", os.ErrPermission},
		{"unknown device target rejected", `C:\Proj\Unknown\a.txt`, `\Device\UnknownDev\a.txt`, "", os.ErrPermission},
		{"network redirector target rejected", `Y:\secret.txt`, `\Device\Mup\server\share\secret.txt`, "", os.ErrPermission},
		{"unc link target rejected", `C:\Proj\EvilUNC\a.txt`, vol1 + `\a.txt`, "", os.ErrPermission},
		{"empty link target rejected", `C:\Proj\Empty\a.txt`, vol1 + `\a.txt`, "", os.ErrPermission},
		{"symlink loop rejected", `C:\Proj\Loop1\a.txt`, vol1 + `\a.txt`, "", os.ErrPermission},
		{"dotdot in NT tail rejected", `C:\Users\Alice\Mnt\a.txt`, vol1 + `\..\escape.txt`, "", os.ErrPermission},
	}
	for _, tc := range cases {
		got, err := resolveWindowsVolumePath(tc.abs, tc.targetNT, 0, ops)
		if tc.wantErr != nil {
			if !errors.Is(err, tc.wantErr) {
				t.Errorf("%s: got (%q, %v), want err %v", tc.name, got, err, tc.wantErr)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("%s: got (%q, %v), want (%q, nil)", tc.name, got, err, tc.want)
		}
	}
}
