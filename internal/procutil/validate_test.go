package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestValidateLocalDirStrictSecurityOrder(t *testing.T) {
	t.Parallel()
	var statCalls []string
	statSpy := func(name string) (os.FileInfo, error) {
		statCalls = append(statCalls, name)
		return os.Stat(name)
	}

	t.Run("pure-string rejections never touch disk", func(t *testing.T) {
		cases := []struct {
			raw     string
			wantErr error
		}{
			{"", ErrPathEmpty},
			{"   ", ErrPathEmpty},
			{"bad\x00dir", ErrInvalidChar},
			{`\\192.0.2.1\share`, ErrPathUNCOrDevice},
			{`//192.0.2.1/share`, ErrPathUNCOrDevice},
			{`/\192.0.2.1/share`, ErrPathUNCOrDevice},
			{`\/192.0.2.1\share`, ErrPathUNCOrDevice},
			{`\\?\C:\Windows`, ErrPathUNCOrDevice},
			{`\\?\UNC\192.0.2.1\share`, ErrPathUNCOrDevice},
			{`\\.\pipe\foo`, ErrPathUNCOrDevice},
			{`\??\C:\Windows`, ErrPathUNCOrDevice},
			{`/??/C:/Windows`, ErrPathUNCOrDevice},
			{`file://192.0.2.1/share`, ErrPathUNCOrDevice},
			{`file:////192.0.2.1/share`, ErrPathUNCOrDevice},
			{`file:///\\192.0.2.1\share`, ErrPathUNCOrDevice},
			{".", ErrPathNotAbs},
			{"..", ErrPathNotAbs},
			{"relative/dir", ErrPathNotAbs},
			{"~/subdir", ErrPathNotAbs}, // ExpandHome is false by default
		}
		if runtime.GOOS == "windows" {
			cases = append(cases,
				struct {
					raw     string
					wantErr error
				}{`C:\`, ErrPathIsRoot},
				struct {
					raw     string
					wantErr error
				}{`C:/`, ErrPathIsRoot},
				struct {
					raw     string
					wantErr error
				}{`C:relative`, ErrPathNotAbs},
			)
		} else {
			cases = append(cases,
				struct {
					raw     string
					wantErr error
				}{"/", ErrPathIsRoot},
				struct {
					raw     string
					wantErr error
				}{"/.", ErrPathIsRoot},
				struct {
					raw     string
					wantErr error
				}{"/tmp/..", ErrPathIsRoot},
				struct {
					raw     string
					wantErr error
				}{"///", ErrPathUNCOrDevice},
			)
		}

		for _, tc := range cases {
			statCalls = nil
			_, err := ValidateLocalDir(tc.raw, LocalDirOptions{Stat: statSpy})
			if !errors.Is(err, tc.wantErr) {
				t.Errorf("ValidateLocalDir(%q) err = %v, want %v", tc.raw, err, tc.wantErr)
			}
			if len(statCalls) != 0 {
				t.Errorf("ValidateLocalDir(%q) touched disk via Stat(%v)", tc.raw, statCalls)
			}
		}
	})

	t.Run("home expansion rejects UNC home before stat", func(t *testing.T) {
		statCalls = nil
		_, err := ValidateLocalDir("~/repo", LocalDirOptions{
			ExpandHome: true,
			HomeDir:    `\\192.0.2.1\home`,
			Stat:       statSpy,
		})
		if !errors.Is(err, ErrPathUNCOrDevice) {
			t.Fatalf("err = %v, want ErrPathUNCOrDevice", err)
		}
		if len(statCalls) != 0 {
			t.Fatalf("expected 0 stat calls, got %v", statCalls)
		}
	})

	t.Run("valid directory, missing directory, regular file, and symlink to root", func(t *testing.T) {
		base := t.TempDir()
		sub := filepath.Join(base, "my-repo")
		if err := os.MkdirAll(sub, 0o755); err != nil {
			t.Fatal(err)
		}
		regularFile := filepath.Join(base, "readme.md")
		if err := os.WriteFile(regularFile, []byte("hi"), 0o644); err != nil {
			t.Fatal(err)
		}
		missing := filepath.Join(base, "does-not-exist")

		statCalls = nil
		res, err := ValidateLocalDir(sub, LocalDirOptions{Stat: statSpy})
		if err != nil {
			t.Fatalf("ValidateLocalDir(%q): %v", sub, err)
		}
		if len(statCalls) != 1 {
			t.Fatalf("expected 1 stat call, got %v", statCalls)
		}
		if res.Path != CanonicalPath(sub) {
			t.Fatalf("res.Path = %q, want %q", res.Path, CanonicalPath(sub))
		}
		if res.Key != CanonicalPathKey(sub) {
			t.Fatalf("res.Key = %q, want %q", res.Key, CanonicalPathKey(sub))
		}
		if res.RealPath == "" {
			t.Fatalf("expected non-empty RealPath")
		}

		// Home expansion succeeds for valid dir.
		resHome, err := ValidateLocalDir("~/my-repo", LocalDirOptions{
			ExpandHome: true,
			HomeDir:    base,
		})
		if err != nil {
			t.Fatalf("ValidateLocalDir(~/my-repo): %v", err)
		}
		if resHome.Key != res.Key {
			t.Fatalf("home expanded key %q != %q", resHome.Key, res.Key)
		}

		// Missing dir -> os.ErrNotExist.
		if _, err := ValidateLocalDir(missing, LocalDirOptions{}); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("missing dir err = %v, want os.ErrNotExist", err)
		}

		// Regular file -> ErrPathNotDir.
		if _, err := ValidateLocalDir(regularFile, LocalDirOptions{}); !errors.Is(err, ErrPathNotDir) {
			t.Fatalf("regular file err = %v, want ErrPathNotDir", err)
		}

		// Symlink pointing to filesystem root must be rejected before Stat.
		if runtime.GOOS != "windows" {
			rootLink := filepath.Join(base, "link-to-root")
			if err := os.Symlink("/", rootLink); err == nil {
				statCalls = nil
				if _, err := ValidateLocalDir(rootLink, LocalDirOptions{Stat: statSpy}); !errors.Is(err, ErrPathIsRoot) {
					t.Fatalf("symlink to root err = %v, want ErrPathIsRoot", err)
				}
				if len(statCalls) != 0 {
					t.Fatalf("symlink to root should be rejected before Stat, got %v", statCalls)
				}
			}
		}
	})
}

func TestValidateFSSegmentAndSanitizeFileName(t *testing.T) {
	t.Parallel()

	valid := []string{
		".env",
		".gitignore",
		".con",
		"README.md",
		"hello world.txt",
		"a.b.c",
		"COM10.txt",
		"NULL.md",
		"CONSOLE",
		"中文文件 (1).md",
	}
	for _, seg := range valid {
		if err := ValidateFSSegment(seg); err != nil {
			t.Errorf("ValidateFSSegment(%q) unexpected err: %v", seg, err)
		}
	}

	invalid := []struct {
		seg     string
		wantErr error
	}{
		{"", ErrInvalidSegment},
		{".", ErrInvalidSegment},
		{"..", ErrInvalidSegment},
		{"a/b", ErrInvalidChar},
		{`a\b`, ErrInvalidChar},
		{"a:b.txt", ErrInvalidChar},
		{"file.txt:$DATA", ErrInvalidChar},
		{"C:evil.txt", ErrInvalidChar},
		{"a<b.txt", ErrInvalidChar},
		{"a>b.txt", ErrInvalidChar},
		{"a|b.txt", ErrInvalidChar},
		{"a?b.txt", ErrInvalidChar},
		{"a*b.txt", ErrInvalidChar},
		{`a"b.txt`, ErrInvalidChar},
		{"bad\x00name.txt", ErrInvalidChar},
		{"bad\x01name.txt", ErrInvalidChar},
		{"bad\nname.txt", ErrInvalidChar},
		{"bad\tname.txt", ErrInvalidChar},
		{"x.", ErrTrailingDotSpace},
		{"x ", ErrTrailingDotSpace},
		{"trail. ", ErrTrailingDotSpace},
		{"trail .", ErrTrailingDotSpace},
		{"...", ErrTrailingDotSpace},
		{"CON", ErrReservedName},
		{"con", ErrReservedName},
		{"PRN.md", ErrReservedName},
		{"AUX", ErrReservedName},
		{"NUL.tar.gz", ErrReservedName},
		{"CONIN$.txt", ErrReservedName},
		{"CONOUT$", ErrReservedName},
		{"COM1.log", ErrReservedName},
		{"lpt9", ErrReservedName},
		{"COM¹.txt", ErrReservedName},
		{"LPT³", ErrReservedName},
		{"CON .txt", ErrReservedName},
	}
	for _, tc := range invalid {
		err := ValidateFSSegment(tc.seg)
		if !errors.Is(err, tc.wantErr) {
			t.Errorf("ValidateFSSegment(%q) = %v, want %v", tc.seg, err, tc.wantErr)
		}
	}

	// SanitizeFileName must always produce a segment that passes ValidateFSSegment.
	dirty := []struct {
		raw      string
		fallback string
		maxRunes int
		want     string
	}{
		{"a<b>.txt", "work.bin", 160, "a_b_.txt"},
		{"evil.html:stream", "work.bin", 160, "evil.html_stream"},
		{"CON.txt", "attachment", 120, "_CON.txt"},
		{"NUL", "file.bin", 96, "_NUL"},
		{"foo. ", "file.bin", 96, "foo"},
		{"...", "file.bin", 96, "file.bin"},
		{"", "file.bin", 96, "file.bin"},
		{"../../CON.txt", "file.bin", 96, "_CON.txt"},
		{`C:\Users\alice\report:v1?.txt`, "file.bin", 96, "report_v1_.txt"},
		{"foo\x00bar\n.txt", "file.bin", 96, "foobar.txt"},
		{strings.Repeat("猫", 120) + ".md", "file.bin", 96, strings.Repeat("猫", 93) + ".md"},
		{"CON." + strings.Repeat("a", 120), "file.bin", 96, "_CON." + strings.Repeat("a", 91)},
		{"", "NUL", 96, "file"},
		{"...", "CON.txt", 96, "file"},
		{"", "bad:fallback", 96, "file"},
		{"", strings.Repeat("x", 40) + ".txt", 16, strings.Repeat("x", 12) + ".txt"},
	}
	for _, tc := range dirty {
		got := SanitizeFileName(tc.raw, tc.fallback, tc.maxRunes)
		if got != tc.want {
			t.Errorf("SanitizeFileName(%q, %q, %d) = %q, want %q", tc.raw, tc.fallback, tc.maxRunes, got, tc.want)
		}
		if err := ValidateFSSegment(got); err != nil {
			t.Errorf("SanitizeFileName(%q) -> %q failed ValidateFSSegment: %v", tc.raw, got, err)
		}
	}
}

func TestResolveWithinRootSecurityAndCreation(t *testing.T) {
	t.Parallel()

	base := t.TempDir()
	root := filepath.Join(base, "workspace")
	outside := filepath.Join(base, "outside")
	if err := os.MkdirAll(filepath.Join(root, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	existingFile := filepath.Join(root, "sub", "hello.txt")
	if err := os.WriteFile(existingFile, []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}

	realRoot, err := EvalPath(root)
	if err != nil {
		t.Fatal(err)
	}

	// Pure-string rejections (invalid root or invalid relPath).
	if _, err := ResolveWithinRoot(`\\192.0.2.1\share`, "a.txt"); !errors.Is(err, ErrPathUNCOrDevice) {
		t.Fatalf("UNC root err = %v, want ErrPathUNCOrDevice", err)
	}
	badRel := []struct {
		rel     string
		wantErr error
	}{
		{"", ErrInvalidSegment},
		{".", ErrInvalidSegment},
		{"..", ErrInvalidSegment},
		{"../outside/secret.txt", ErrInvalidSegment},
		{"sub/../outside", ErrInvalidSegment},
		{"/etc/passwd", ErrPathOutsideRoot},
		{`\Windows\win.ini`, ErrPathOutsideRoot},
		{`C:\Windows\win.ini`, ErrPathOutsideRoot},
		{`C:secret.txt`, ErrPathOutsideRoot},
		{`\\192.0.2.1\share\a.txt`, ErrPathUNCOrDevice},
		{`\\?\C:\Windows`, ErrPathUNCOrDevice},
		{"sub/file.txt:$DATA", ErrInvalidChar},
		{"sub/bad*name.txt", ErrInvalidChar},
		{"sub/bad\x00.txt", ErrInvalidChar},
		{"sub/trail.", ErrTrailingDotSpace},
		{"sub/trail ", ErrTrailingDotSpace},
		{"dir./file.txt", ErrTrailingDotSpace},
		{"CON.txt", ErrReservedName},
		{"sub/NUL/file.txt", ErrReservedName},
	}
	for _, tc := range badRel {
		if got, err := ResolveWithinRoot(root, tc.rel); !errors.Is(err, tc.wantErr) {
			t.Errorf("ResolveWithinRoot(root, %q) = (%q, %v), want %v", tc.rel, got, err, tc.wantErr)
		}
	}

	// AllowRoot allows "" and ".".
	for _, rel := range []string{"", "."} {
		got, err := ResolveWithinRoot(root, rel, ResolveRootOptions{AllowRoot: true})
		if err != nil || !SamePath(got, realRoot) {
			t.Fatalf("ResolveWithinRoot(AllowRoot, %q) = (%q, %v), want %q", rel, got, err, realRoot)
		}
	}

	// Existing file resolves cleanly.
	got, err := ResolveWithinRoot(root, "sub/hello.txt", ResolveRootOptions{RequireExisting: true})
	if err != nil {
		t.Fatalf("existing file: %v", err)
	}
	wantExisting, _ := EvalPath(existingFile)
	if !SamePath(got, wantExisting) {
		t.Fatalf("existing file got %q want %q", got, wantExisting)
	}

	// Non-existent nested file for creation succeeds when RequireExisting is false, fails when true.
	gotNew, err := ResolveWithinRoot(root, "sub/newdir/newfile.txt")
	if err != nil {
		t.Fatalf("new file creation path: %v", err)
	}
	wantNew := filepath.Join(realRoot, "sub", "newdir", "newfile.txt")
	if !SamePath(gotNew, wantNew) {
		t.Fatalf("new file got %q want %q", gotNew, wantNew)
	}
	if _, err := ResolveWithinRoot(root, "sub/newdir/newfile.txt", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("RequireExisting on missing file err = %v, want os.ErrNotExist", err)
	}

	// Intermediate regular file cannot act as parent directory.
	if _, err := ResolveWithinRoot(root, "sub/hello.txt/child.txt"); !errors.Is(err, ErrPathNotDir) {
		t.Fatalf("child under regular file err = %v, want ErrPathNotDir", err)
	}

	// Symlink escape tests (existing target, non-existent leaf under escaping symlink, dangling symlink).
	if runtime.GOOS != "windows" {
		escapeDir := filepath.Join(root, "escape-dir")
		if err := os.Symlink(outside, escapeDir); err != nil {
			t.Fatal(err)
		}
		if _, err := ResolveWithinRoot(root, "escape-dir/secret.txt", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("symlink existing escape err = %v, want ErrPathOutsideRoot", err)
		}
		if _, err := ResolveWithinRoot(root, "escape-dir/brand-new.txt"); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("symlink new-leaf escape err = %v, want ErrPathOutsideRoot", err)
		}
		if _, err := ResolveWithinRoot(root, "escape-dir/nested/brand-new.txt"); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("symlink deep new-leaf escape err = %v, want ErrPathOutsideRoot", err)
		}
		if _, err := ResolveWithinRoot(root, "escape-dir/missing.txt", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("symlink RequireExisting escape err = %v, want ErrPathOutsideRoot", err)
		}

		// Dangling symlink pointing outside root must be rejected for creation.
		dangling := filepath.Join(root, "dangling-out")
		if err := os.Symlink(filepath.Join(outside, "not-created-yet"), dangling); err != nil {
			t.Fatal(err)
		}
		if _, err := ResolveWithinRoot(root, "dangling-out/new.txt"); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("dangling symlink creation err = %v, want ErrPathOutsideRoot", err)
		}
		if _, err := ResolveWithinRoot(root, "dangling-out/new.txt", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("dangling symlink RequireExisting err = %v, want ErrPathOutsideRoot", err)
		}

		// PreserveLeafSymlink allows managed leaf symlink inside verified root parent, but still blocks escaping parent.
		if gotLeaf, err := ResolveWithinRoot(root, "escape-dir", ResolveRootOptions{PreserveLeafSymlink: true}); err != nil || !SamePath(gotLeaf, filepath.Join(realRoot, "escape-dir")) {
			t.Fatalf("PreserveLeafSymlink leaf = (%q, %v), want %q", gotLeaf, err, filepath.Join(realRoot, "escape-dir"))
		}
		if gotLeaf, err := ResolveWithinRoot(root, "escape-dir", ResolveRootOptions{PreserveLeafSymlink: true, RequireExisting: true}); err != nil || !SamePath(gotLeaf, filepath.Join(realRoot, "escape-dir")) {
			t.Fatalf("PreserveLeafSymlink+RequireExisting leaf = (%q, %v), want %q", gotLeaf, err, filepath.Join(realRoot, "escape-dir"))
		}
		if _, err := ResolveWithinRoot(root, "missing-leaf", ResolveRootOptions{PreserveLeafSymlink: true, RequireExisting: true}); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("PreserveLeafSymlink+RequireExisting missing leaf err = %v, want os.ErrNotExist", err)
		}
		if _, err := ResolveWithinRoot(root, "escape-dir/child", ResolveRootOptions{PreserveLeafSymlink: true}); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("PreserveLeafSymlink escaping parent err = %v, want ErrPathOutsideRoot", err)
		}

		// Symlink pointing back to root itself must be rejected when AllowRoot=false, and allowed when AllowRoot=true.
		sameLink := filepath.Join(root, "same-root")
		if err := os.Symlink(root, sameLink); err != nil {
			t.Fatal(err)
		}
		if got, err := ResolveWithinRoot(root, "same-root", ResolveRootOptions{RequireExisting: true}); !errors.Is(err, ErrPathOutsideRoot) {
			t.Fatalf("symlink to root with AllowRoot=false = (%q, %v), want ErrPathOutsideRoot", got, err)
		}
		if got, err := ResolveWithinRoot(root, "same-root", ResolveRootOptions{AllowRoot: true, RequireExisting: true}); err != nil || !SamePath(got, realRoot) {
			t.Fatalf("symlink to root with AllowRoot=true = (%q, %v), want %q", got, err, realRoot)
		}

		// POSIX native filenames containing literal backslashes must not be split when AllowOSSegments=true.
		if err := os.MkdirAll(filepath.Join(root, "a"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "a", "b"), []byte("nested"), 0o644); err != nil {
			t.Fatal(err)
		}
		literalName := `a\b`
		if err := os.WriteFile(filepath.Join(root, literalName), []byte("literal"), 0o644); err != nil {
			t.Fatal(err)
		}
		gotLit, err := ResolveWithinRoot(root, literalName, ResolveRootOptions{RequireExisting: true, AllowOSSegments: true})
		if err != nil {
			t.Fatalf("ResolveWithinRoot literal backslash: %v", err)
		}
		data, err := os.ReadFile(gotLit)
		if err != nil || string(data) != "literal" {
			t.Fatalf("ResolveWithinRoot(%q) read %q (err=%v), want %q", literalName, string(data), err, "literal")
		}
	}
}

func TestValidateWindowsDirPathSegments(t *testing.T) {
	t.Parallel()

	okCases := []string{
		`C:\Users\alice\repo`,
		`C:\Users\alice\repo.`,
		`C:\Users\alice\repo...`,
		`D:\work\my-project (1)`,
	}
	for _, p := range okCases {
		if err := validateWindowsDirPathSegments(p); err != nil {
			t.Errorf("validateWindowsDirPathSegments(%q) = %v, want nil", p, err)
		}
	}

	badCases := []struct {
		path    string
		wantErr error
	}{
		{`C:\tmp\aux.txt`, ErrReservedName},
		{`C:\tmp\CON\sub`, ErrReservedName},
		{`C:\tmp\NUL.`, ErrReservedName},
		{`C:\tmp\COM1`, ErrReservedName},
		{`C:\tmp\bad:ads`, ErrInvalidChar},
		{`C:\tmp\bad*dir`, ErrInvalidChar},
		{`C:\tmp\bad?dir`, ErrInvalidChar},
		{`C:\tmp\bad<dir>`, ErrInvalidChar},
		{"C:\\tmp\\bad\x01dir", ErrInvalidChar},
	}
	for _, tc := range badCases {
		if err := validateWindowsDirPathSegments(tc.path); !errors.Is(err, tc.wantErr) {
			t.Errorf("validateWindowsDirPathSegments(%q) = %v, want %v", tc.path, err, tc.wantErr)
		}
	}
}
