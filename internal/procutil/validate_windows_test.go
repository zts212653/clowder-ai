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

func getShortPathForValidateTest(p string) (string, bool) {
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

func TestValidateLocalDirWindowsJunctionShortNameAndTrailingDots(t *testing.T) {
	t.Parallel()

	base := t.TempDir()
	realDir := filepath.Join(base, "LongValidateLocalDirName", "Repo")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	wantCanon, err := EvalPath(realDir)
	if err != nil {
		t.Fatalf("EvalPath(realDir): %v", err)
	}

	junctionDir := filepath.Join(base, "RepoJunction")
	if err := CreateWindowsJunction(realDir, junctionDir); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}

	// Junction to Windows drive root must be rejected before Stat.
	vol := filepath.VolumeName(base)
	if vol != "" {
		rootJunction := filepath.Join(base, "DriveRootJunction")
		if err := CreateWindowsJunction(vol+`\`, rootJunction); err == nil {
			var statCalls []string
			_, vErr := ValidateLocalDir(rootJunction, LocalDirOptions{
				Stat: func(p string) (os.FileInfo, error) {
					statCalls = append(statCalls, p)
					return os.Stat(p)
				},
			})
			if !errors.Is(vErr, ErrPathIsRoot) {
				t.Fatalf("ValidateLocalDir(drive-root junction) err = %v, want ErrPathIsRoot", vErr)
			}
			if len(statCalls) != 0 {
				t.Fatalf("drive-root junction must be rejected before Stat, got %v", statCalls)
			}
		}
	}

	variants := []string{
		realDir,
		strings.ToLower(realDir),
		strings.ReplaceAll(realDir, `\`, "/") + "/",
		realDir + ".",
		realDir + "...",
		junctionDir,
	}
	if shortDir, ok := getShortPathForValidateTest(realDir); ok && !strings.EqualFold(shortDir, wantCanon) {
		variants = append(variants, shortDir)
	}

	var firstKey string
	for _, v := range variants {
		res, err := ValidateLocalDir(v, LocalDirOptions{})
		if err != nil {
			t.Fatalf("ValidateLocalDir(%q): %v", v, err)
		}
		if res.Path != wantCanon {
			t.Errorf("ValidateLocalDir(%q).Path = %q, want %q", v, res.Path, wantCanon)
		}
		if firstKey == "" {
			firstKey = res.Key
		} else if res.Key != firstKey {
			t.Errorf("ValidateLocalDir(%q).Key = %q, want %q", v, res.Key, firstKey)
		}
	}

	// Verify real system 8.3 short-name canonicalization even when the temp volume disables 8.3 names.
	for _, sysLong := range []string{`C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData`} {
		canonSys, err := EvalPath(sysLong)
		if err != nil {
			continue
		}
		shortSys, ok := getShortPathForValidateTest(canonSys)
		if !ok || strings.EqualFold(shortSys, canonSys) {
			continue
		}
		res, err := ValidateLocalDir(shortSys, LocalDirOptions{})
		if err != nil {
			t.Fatalf("ValidateLocalDir(system short %q): %v", shortSys, err)
		}
		if res.Path != canonSys {
			t.Errorf("ValidateLocalDir(%q).Path = %q, want %q", shortSys, res.Path, canonSys)
		}
		break
	}
}

func TestValidateLocalDirWindowsIllegalSegmentsZeroDiskAccess(t *testing.T) {
	base := t.TempDir()
	origEval := validateLocalDirEvalPath
	var evalCalls, statCalls []string
	validateLocalDirEvalPath = func(p string) (string, error) {
		evalCalls = append(evalCalls, p)
		return origEval(p)
	}
	t.Cleanup(func() { validateLocalDirEvalPath = origEval })

	statSpy := func(p string) (os.FileInfo, error) {
		statCalls = append(statCalls, p)
		return os.Stat(p)
	}

	cases := []struct {
		name    string
		wantErr error
	}{
		{"aux.txt", ErrReservedName},
		{"CON", ErrReservedName},
		{"bad:ads", ErrInvalidChar},
		{"bad*dir", ErrInvalidChar},
	}
	for _, tc := range cases {
		evalCalls = nil
		statCalls = nil
		_, err := ValidateLocalDir(filepath.Join(base, tc.name), LocalDirOptions{Stat: statSpy})
		if !errors.Is(err, tc.wantErr) {
			t.Errorf("ValidateLocalDir(%q) err = %v, want %v", tc.name, err, tc.wantErr)
		}
		if len(evalCalls) != 0 || len(statCalls) != 0 {
			t.Errorf("ValidateLocalDir(%q) touched disk: eval=%v stat=%v", tc.name, evalCalls, statCalls)
		}
	}
}

func TestResolveWithinRootWindowsNTFSJunctionEscape(t *testing.T) {
	t.Parallel()

	base := t.TempDir()
	root := filepath.Join(base, "WorkspaceRoot")
	outside := filepath.Join(base, "OutsideSecret")
	if err := os.MkdirAll(filepath.Join(root, "inside"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Create an NTFS directory junction inside root pointing outside root.
	escapeJunc := filepath.Join(root, "escape-junc")
	if err := CreateWindowsJunction(outside, escapeJunc); err != nil {
		t.Fatalf("CreateWindowsJunction: %v", err)
	}

	// Existing file through escaping junction -> rejected.
	if _, err := ResolveWithinRoot(root, "escape-junc/secret.txt", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
		t.Fatalf("existing file via junction err = %v, want ErrPathOutsideRoot", err)
	}
	// Non-existent leaf under escaping junction -> rejected!
	if _, err := ResolveWithinRoot(root, "escape-junc/brand-new.txt"); !errors.Is(err, ErrPathOutsideRoot) {
		t.Fatalf("new file via junction err = %v, want ErrPathOutsideRoot", err)
	}
	// Deeply nested non-existent leaf under escaping junction -> rejected!
	if _, err := ResolveWithinRoot(root, "escape-junc/nonexistent-sub/new.txt"); !errors.Is(err, ErrPathOutsideRoot) {
		t.Fatalf("deep new file via junction err = %v, want ErrPathOutsideRoot", err)
	}

	// Internal junction pointing to a subdir inside root is allowed and resolves canonically.
	insideJunc := filepath.Join(root, "inside-junc")
	if err := CreateWindowsJunction(filepath.Join(root, "inside"), insideJunc); err != nil {
		t.Fatalf("CreateWindowsJunction inside: %v", err)
	}
	got, err := ResolveWithinRoot(root, "inside-junc/newfile.txt")
	if err != nil {
		t.Fatalf("internal junction newfile: %v", err)
	}
	realInside, _ := EvalPath(filepath.Join(root, "inside"))
	want := filepath.Join(realInside, "newfile.txt")
	if !SamePath(got, want) {
		t.Fatalf("internal junction got %q, want %q", got, want)
	}

	// Junction pointing back to root itself must be rejected when AllowRoot=false.
	sameJunc := filepath.Join(root, "same-root-junc")
	if err := CreateWindowsJunction(root, sameJunc); err != nil {
		t.Fatalf("CreateWindowsJunction same-root: %v", err)
	}
	if gotSame, err := ResolveWithinRoot(root, "same-root-junc", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
		t.Fatalf("junction to root with AllowRoot=false = (%q, %v), want ErrPathOutsideRoot", gotSame, err)
	}
	realRoot, _ := EvalPath(root)
	if gotSame, err := ResolveWithinRoot(root, "same-root-junc", ResolveRootOptions{AllowRoot: true, RequireExisting: true}); err != nil || !SamePath(gotSame, realRoot) {
		t.Fatalf("junction to root with AllowRoot=true = (%q, %v), want %q", gotSame, err, realRoot)
	}
}
