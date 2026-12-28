//go:build windows

package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func TestEvalPathWindowsJunction(t *testing.T) {
	t.Parallel()

	proj := t.TempDir()
	outside := t.TempDir()
	outsideSub := filepath.Join(outside, "nested")
	if err := os.MkdirAll(outsideSub, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outsideSub, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	junc := filepath.Join(proj, "junc")
	if out, err := Command("cmd", "/c", "mklink", "/J", junc, outside).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J failed: %v\n%s", err, string(out))
	}

	wantOutside, err := EvalPath(outside)
	if err != nil {
		t.Fatalf("EvalPath(outside): %v", err)
	}
	if strings.HasPrefix(wantOutside, `\\?\`) {
		t.Fatalf("EvalPath(outside) kept extended prefix: %q", wantOutside)
	}

	gotJunc, err := EvalPath(junc)
	if err != nil {
		t.Fatalf("EvalPath(junc): %v", err)
	}
	if !SamePath(gotJunc, wantOutside) {
		t.Fatalf("EvalPath(junc) = %q, want %q", gotJunc, wantOutside)
	}

	gotNested, err := EvalPath(filepath.Join(junc, "nested", "secret.txt"))
	if err != nil {
		t.Fatalf("EvalPath(junc/nested/secret.txt): %v", err)
	}
	wantFile, err := EvalPath(outsideFile)
	if err != nil {
		t.Fatalf("EvalPath(outsideFile): %v", err)
	}
	if !SamePath(gotNested, wantFile) {
		t.Fatalf("EvalPath(junc/nested/secret.txt) = %q, want %q", gotNested, wantFile)
	}

	// Case-insensitive and Win32 trailing-dot path variants resolve to the same canonical path.
	gotLower, err := EvalPath(strings.ToLower(outside))
	if err != nil {
		t.Fatalf("EvalPath(lower): %v", err)
	}
	if !SamePath(gotLower, wantOutside) {
		t.Fatalf("EvalPath(lower) = %q, want %q", gotLower, wantOutside)
	}
	gotDot, err := EvalPath(outside + ".")
	if err != nil {
		t.Fatalf("EvalPath(trailing dot): %v", err)
	}
	if !SamePath(gotDot, wantOutside) {
		t.Fatalf("EvalPath(trailing dot) = %q, want %q", gotDot, wantOutside)
	}

	// Dangling junction must return os.ErrNotExist.
	danglingTarget := filepath.Join(t.TempDir(), "gone")
	if err := os.MkdirAll(danglingTarget, 0o755); err != nil {
		t.Fatal(err)
	}
	dangling := filepath.Join(proj, "dangling")
	if out, err := Command("cmd", "/c", "mklink", "/J", dangling, danglingTarget).CombinedOutput(); err != nil {
		t.Fatalf("mklink /J dangling failed: %v\n%s", err, string(out))
	}
	if err := Remove(danglingTarget); err != nil {
		t.Fatal(err)
	}
	if _, err := EvalPath(dangling); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("EvalPath(dangling) = %v, want os.ErrNotExist", err)
	}
}

// serial: mutates package-level windowsFinalPathByHandle and windowsVolumeReadLink hooks.
func TestEvalPathAndDirEntryWindowsVolumeMountFallback(t *testing.T) {
	base := t.TempDir()
	proj := filepath.Join(base, "proj")
	otherProj := filepath.Join(base, "other-proj")
	volBacking := filepath.Join(base, "winfsp-backing")
	for _, d := range []string{proj, otherProj, volBacking} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// Create three read-only files differing only by trailing Unicode whitespace (U+3000 / U+00A0).
	files := []struct {
		name string
		body string
	}{
		{"报告.md", "plain"},
		{"报告.md\u3000", "ideographic-space"},
		{"报告.md\u00a0", "nbsp"},
	}
	for _, f := range files {
		p := filepath.Join(volBacking, f.name)
		if err := os.WriteFile(p, []byte(f.body), 0o444); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { _ = RemoveAll(volBacking) })

	// Mount volBacking at proj\mnt and point an escaping junction from otherProj\escape -> proj\mnt.
	mnt := filepath.Join(proj, "mnt")
	if err := CreateWindowsJunction(volBacking, mnt); err != nil {
		t.Fatalf("CreateWindowsJunction(mnt): %v", err)
	}
	escape := filepath.Join(otherProj, "escape")
	if err := CreateWindowsJunction(mnt, escape); err != nil {
		t.Fatalf("CreateWindowsJunction(escape): %v", err)
	}
	plainJunc := filepath.Join(proj, "plain-junc")
	if err := CreateWindowsJunction(otherProj, plainJunc); err != nil {
		t.Fatalf("CreateWindowsJunction(plainJunc): %v", err)
	}

	canonBacking, err := EvalPath(volBacking)
	if err != nil {
		t.Fatal(err)
	}
	canonMnt := filepath.Join(filepath.Dir(canonBacking), "proj", "mnt")
	const fakeGUID = "{11111111-2222-3333-4444-555555555555}"

	origFinal := windowsFinalPathByHandle
	origReadLink := windowsVolumeReadLink
	t.Cleanup(func() {
		windowsFinalPathByHandle = origFinal
		windowsVolumeReadLink = origReadLink
	})
	windowsVolumeReadLink = func(p string) (string, bool) {
		if SamePath(p, mnt) {
			return `\Device\Volume` + fakeGUID + `\`, true
		}
		return origReadLink(p)
	}

	// Verify DirEntryIsDir expands confirmed volume mount points but not ordinary NTFS junctions.
	entries, err := os.ReadDir(proj)
	if err != nil {
		t.Fatal(err)
	}
	dirFlags := map[string]bool{}
	for _, e := range entries {
		dirFlags[e.Name()] = DirEntryIsDir(proj, e)
	}
	if !dirFlags["mnt"] || dirFlags["plain-junc"] {
		t.Fatalf("DirEntryIsDir flags = %+v, want mnt=true plain-junc=false", dirFlags)
	}

	// Exercise the real evalPathOS entry point under ERROR_UNRECOGNIZED_VOLUME (1005) and Volume GUID responses.
	for _, mode := range []string{"1005", "guid"} {
		t.Run(mode, func(t *testing.T) {
			fallbackHits := 0
			windowsFinalPathByHandle = func(h windows.Handle, flags uint32) (string, error) {
				raw, callErr := origFinal(h, flags)
				if callErr != nil || flags != winVolumeNameDOS {
					return raw, callErr
				}
				stripped := filepath.Clean(stripWindowsFinalPathPrefix(raw))
				if !HasPathPrefix(stripped, canonBacking) {
					return raw, nil
				}
				fallbackHits++
				if mode == "1005" {
					return "", windows.ERROR_UNRECOGNIZED_VOLUME
				}
				rel, rErr := filepath.Rel(canonBacking, stripped)
				if rErr != nil || rel == "." {
					return `\\?\Volume` + fakeGUID + `\`, nil
				}
				return `\\?\Volume` + fakeGUID + `\` + rel, nil
			}

			gotMount, err := EvalPath(mnt)
			if err != nil || !SamePath(gotMount, canonMnt) {
				t.Fatalf("EvalPath(mnt) = (%q, %v), want %q", gotMount, err, canonMnt)
			}
			for _, f := range files {
				viaMount := filepath.Join(mnt, f.name)
				got, err := EvalPath(viaMount)
				if err != nil {
					t.Fatalf("EvalPath(%q): %v", f.name, err)
				}
				wantInfo, err := os.Stat(filepath.Join(volBacking, f.name))
				if err != nil {
					t.Fatal(err)
				}
				gotInfo, err := os.Stat(got)
				if err != nil || !os.SameFile(wantInfo, gotInfo) {
					t.Fatalf("EvalPath(%q) -> %q does not refer to same file (err=%v)", f.name, got, err)
				}
				data, err := os.ReadFile(got)
				if err != nil || string(data) != f.body {
					t.Fatalf("ReadFile(%q) = (%q, %v), want %q", got, string(data), err, f.body)
				}
			}
			// ResolveWithinRoot accepts files inside the authorized project's mount point
			// and rejects an escaping junction from another project pointing to that mount.
			if resolved, rErr := ResolveWithinRoot(proj, filepath.Join("mnt", "报告.md"), ResolveRootOptions{RequireExisting: true}); rErr != nil || !SamePath(resolved, filepath.Join(canonMnt, "报告.md")) {
				t.Fatalf("ResolveWithinRoot(proj, mnt/报告.md) = (%q, %v), want %q", resolved, rErr, filepath.Join(canonMnt, "报告.md"))
			}
			if _, err := ResolveWithinRoot(otherProj, filepath.Join("escape", "报告.md"), ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
				t.Fatalf("ResolveWithinRoot(otherProj, escape/报告.md) = %v, want ErrPathOutsideRoot", err)
			}
			if fallbackHits == 0 {
				t.Fatalf("expected fallback path to execute in mode %s", mode)
			}
		})
	}
}
