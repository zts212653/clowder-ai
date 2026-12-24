//go:build windows

package procutil

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/windows"
)

func getWindowsShortPathForTest(p string) (string, bool) {
	src, err := windows.UTF16PtrFromString(p)
	if err != nil {
		return "", false
	}
	buf := make([]uint16, len(p)+128)
	for {
		n, err := windows.GetShortPathName(src, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 {
			return "", false
		}
		if n < uint32(len(buf)) {
			return windows.UTF16ToString(buf[:n]), true
		}
		buf = make([]uint16, n+1)
	}
}

func TestCanonicalPathAndSamePathWindowsAliases(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	realDir := filepath.Join(root, "LongProjectDirectoryName238")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	canonReal, err := EvalPath(realDir)
	if err != nil {
		t.Fatalf("EvalPath(realDir): %v", err)
	}
	if strings.HasPrefix(canonReal, `\\?\`) {
		t.Fatalf("EvalPath returned extended prefix: %q", canonReal)
	}

	// Trailing dots, case differences, and forward slashes must resolve to canonReal.
	for _, variant := range []string{
		realDir + ".",
		realDir + "...",
		strings.ToLower(realDir) + ".",
		strings.ReplaceAll(strings.ToLower(realDir), `\`, "/") + "/",
	} {
		gotEval, err := EvalPath(variant)
		if err != nil {
			t.Fatalf("EvalPath(%q): %v", variant, err)
		}
		if gotEval != canonReal {
			t.Fatalf("EvalPath(%q) = %q, want %q", variant, gotEval, canonReal)
		}
		if gotCanon := CanonicalPath(variant); gotCanon != canonReal {
			t.Fatalf("CanonicalPath(%q) = %q, want %q", variant, gotCanon, canonReal)
		}
		if !SamePath(variant, canonReal) {
			t.Fatalf("SamePath(%q, %q) = false, want true", variant, canonReal)
		}
		if CanonicalPathKey(variant) != CanonicalPathKey(canonReal) {
			t.Fatalf("CanonicalPathKey(%q) != CanonicalPathKey(%q)", variant, canonReal)
		}
	}

	// NTFS directory junction: EvalPath and CanonicalPath must traverse it, while
	// SamePath must NOT conflate the junction path itself with its target (preserving
	// symlink/junction escape detection).
	junctionDir := filepath.Join(root, "JunctionAlias")
	if err := CreateWindowsJunction(realDir, junctionDir); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}
	if gotCanon := CanonicalPath(junctionDir); gotCanon != canonReal {
		t.Fatalf("CanonicalPath(junctionDir) = %q, want %q", gotCanon, canonReal)
	}
	if CanonicalPathKey(junctionDir) != CanonicalPathKey(canonReal) {
		t.Fatalf("CanonicalPathKey(junctionDir) = %q, want %q", CanonicalPathKey(junctionDir), CanonicalPathKey(canonReal))
	}
	if SamePath(junctionDir, canonReal) {
		t.Fatalf("SamePath(%q, %q) = true, want false so junction path stays distinct from target", junctionDir, canonReal)
	}

	// Real 8.3 short path check: prefer our temp dir, and fall back to standard
	// system directories (e.g. C:\Program Files -> C:\PROGRA~1) when the temp volume
	// has 8.3 creation disabled for newly created folders.
	var shortDir, longDir string
	for _, candidate := range []string{
		realDir,
		`C:\Program Files`,
		`C:\Program Files (x86)`,
		`C:\ProgramData`,
	} {
		if _, statErr := os.Stat(candidate); statErr != nil {
			continue
		}
		canonCand, evalErr := EvalPath(candidate)
		if evalErr != nil {
			continue
		}
		if s, ok := getWindowsShortPathForTest(canonCand); ok && !strings.EqualFold(s, canonCand) {
			shortDir = s
			longDir = canonCand
			break
		}
	}
	if shortDir == "" {
		t.Logf("no 8.3 short-name alias available on host; skipping live 8.3 probe")
		return
	}
	t.Logf("exercising live Windows 8.3 short-path alias: short=%q long=%q", shortDir, longDir)

	if gotEval, err := EvalPath(shortDir); err != nil || gotEval != longDir {
		t.Fatalf("EvalPath(shortDir=%q) = (%q, %v), want %q", shortDir, gotEval, err, longDir)
	}
	if gotCanon := CanonicalPath(shortDir); gotCanon != longDir {
		t.Fatalf("CanonicalPath(shortDir=%q) = %q, want %q", shortDir, gotCanon, longDir)
	}
	if !SamePath(shortDir, longDir) {
		t.Fatalf("SamePath(shortDir=%q, longDir=%q) = false, want true", shortDir, longDir)
	}
	if PathKey(shortDir) != PathKey(longDir) {
		t.Fatalf("PathKey(shortDir=%q)=%q != PathKey(longDir=%q)=%q", shortDir, PathKey(shortDir), longDir, PathKey(longDir))
	}
	// Non-existent nested child under short vs long path (mirrors missing Downloads\note.md).
	shortChild := filepath.Join(shortDir, "clowder-nonexistent-238", "Downloads", "note.md")
	longChild := filepath.Join(longDir, "clowder-nonexistent-238", "Downloads", "note.md")
	if !SamePath(shortChild, longChild) {
		t.Fatalf("SamePath(shortChild=%q, longChild=%q) = false, want true", shortChild, longChild)
	}
	if !HasPathPrefix(longChild, shortDir) || !HasPathPrefix(shortChild, longDir) {
		t.Fatalf("HasPathPrefix failed across 8.3 short/long paths: short=%q long=%q", shortDir, longDir)
	}
}

func TestExpandWindowsLongPathAncestorFallback(t *testing.T) {
	t.Parallel()

	lookupCalls := 0
	mockLookup := func(p string) (string, bool) {
		lookupCalls++
		if strings.EqualFold(p, `C:\Users\RUNNER~1\AppData\Local\Temp\profile-without-downloads`) {
			return `C:\Users\runneradmin\AppData\Local\Temp\profile-without-downloads`, true
		}
		return "", false
	}

	got := expandWindowsLongPathWith(`C:\Users\RUNNER~1\AppData\Local\Temp\profile-without-downloads\Downloads\note.md`, mockLookup)
	want := `C:\Users\runneradmin\AppData\Local\Temp\profile-without-downloads\Downloads\note.md`
	if got != want {
		t.Fatalf("expandWindowsLongPathWith ancestor fallback = %q, want %q", got, want)
	}

	gotDot := expandWindowsLongPathWith(`C:\Users\RUNNER~1\AppData\Local\Temp\profile-without-downloads\Proj.`, mockLookup)
	wantDot := `C:\Users\runneradmin\AppData\Local\Temp\profile-without-downloads\Proj`
	if gotDot != wantDot {
		t.Fatalf("expandWindowsLongPathWith trailing dot = %q, want %q", gotDot, wantDot)
	}

	// UNC paths must never invoke filesystem lookup.
	beforeCalls := lookupCalls
	unc := expandWindowsLongPathWith(`\\192.0.2.1\share\dir.`, mockLookup)
	if lookupCalls != beforeCalls {
		t.Fatalf("UNC path must not invoke GetLongPathName lookup (calls=%d -> %d)", beforeCalls, lookupCalls)
	}
	if unc != `\\192.0.2.1\share\dir` {
		t.Fatalf("UNC lexical normalization = %q, want %q", unc, `\\192.0.2.1\share\dir`)
	}
}
