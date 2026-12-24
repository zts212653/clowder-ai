package opener

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestValidateURL(t *testing.T) {
	t.Parallel()
	for _, target := range []string{"https://example.org/a%20b?x=1&y=2#top", "http://127.0.0.1:8080/", "mailto:hi@example.org", "tel:+8612345"} {
		got, err := ValidateURL(" " + target + " ")
		if err != nil || got != target {
			t.Errorf("ValidateURL(%q) = %q, %v", target, got, err)
		}
	}
	for _, raw := range []string{
		"", "https:///missing-host", "http://:8080", "mailto:", "tel:",
		"javascript:alert(1)", "file:///tmp/a", "data:text/html,hi", "ms-settings:notifications",
		"https://example.org/\x00", "https://example.org/\n", "tel:1\t2",
		"https://example.org/" + strings.Repeat("x", 4096),
	} {
		if err := OpenURL(raw, URLOptions{}); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	if err := OpenURL("https://example.org/", URLOptions{BrowserID: "unregistered"}); !errors.Is(err, errors.ErrUnsupported) {
		t.Errorf("unavailable browser: %v", err)
	}
}

func TestFileSafety(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	blockedExts := []string{
		".exe", ".bat", ".cmd", ".com", ".msi", ".msp", ".mst", ".msu",
		".ps1", ".ps2", ".psc1", ".psm1", ".psd1",
		".vbs", ".vbe", ".scr", ".pif", ".reg",
		".hta", ".js", ".jse", ".wsf", ".wsh", ".ws",
		".lnk", ".url", ".msc", ".cpl", ".scf", ".inf",
		".application", ".appref-ms", ".library-ms", ".search-ms", ".settingcontent-ms",
		".diagcab", ".gadget", ".chm", ".jar", ".jnlp",
		".docm", ".xlsm", ".pptm",
		".sh", ".bash", ".zsh", ".desktop",
		".app", ".command", ".action", ".pkg", ".dmg", ".workflow", ".scpt", ".osascript", ".inetloc", ".webloc",
	}
	for _, ext := range blockedExts {
		name := "probe" + ext
		if !IsBlockedDefaultOpenExt(name) {
			t.Errorf("expected IsBlockedDefaultOpenExt(%q) = true", name)
		}
		upper := "PROBE" + strings.ToUpper(ext)
		if !IsBlockedDefaultOpenExt(upper) {
			t.Errorf("expected IsBlockedDefaultOpenExt(%q) = true", upper)
		}
		file := filepath.Join(dir, name)
		if err := os.WriteFile(file, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if err := OpenFile(file); !errors.Is(err, os.ErrPermission) {
			t.Errorf("OpenFile(%s): got %v, want os.ErrPermission", name, err)
		}
	}

	// Trailing dot/whitespace bypass variants.
	for _, bypass := range []string{
		"probe.hta.",
		"probe.hta...",
		"probe.hta. . ",
		"probe.hta \t ",
		`C:\Users\alice\Temp\probe.hta. `,
		`\\?\C:\Users\alice\Temp\probe.lnk.`,
		"/tmp/run.js...",
	} {
		if !IsBlockedDefaultOpenExt(bypass) {
			t.Errorf("expected trailing-dot/space bypass %q to be blocked", bypass)
		}
	}
	trailingFile := filepath.Join(dir, "trailing.hta.")
	if err := os.WriteFile(trailingFile, nil, 0600); err == nil {
		if err := OpenFile(trailingFile); !errors.Is(err, os.ErrPermission) {
			t.Errorf("OpenFile(%q): got %v, want os.ErrPermission", trailingFile, err)
		}
	}

	// Windows NTFS ADS bypass variants.
	for _, ads := range []string{
		"foo.txt:evil.hta",
		"probe.hta:stream",
		"probe.hta::$DATA",
		`C:\Users\alice\foo.txt:evil.hta`,
		`\\?\C:\Users\alice\foo.txt:evil.hta`,
		`C:\Users\alice\dir:hidden\safe.txt`,
		"/tmp/foo.txt:evil.hta",
	} {
		if !HasNTFSADS(ads) {
			t.Errorf("expected HasNTFSADS(%q) = true", ads)
		}
		if !IsBlockedDefaultOpenExt(ads) {
			t.Errorf("expected ADS path %q to be blocked", ads)
		}
	}
	if err := OpenFile(filepath.Join(dir, "foo.txt:evil.hta")); !errors.Is(err, os.ErrPermission) {
		t.Errorf("OpenFile(ADS): got %v, want os.ErrPermission", err)
	}

	// Executable directory bundles (macOS .app/.workflow/.action/.scptd) must also be blocked.
	for _, bundle := range []string{"Evil.app", "Auto.workflow", "Run.action", "Script.scptd"} {
		bundleDir := filepath.Join(dir, bundle)
		if err := os.MkdirAll(bundleDir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := OpenFile(bundleDir); !errors.Is(err, os.ErrPermission) {
			t.Errorf("OpenFile(dir %s): got %v, want os.ErrPermission", bundle, err)
		}
	}

	// Symlink bypass: harmless symlink pointing to blocked file or bundle must be rejected.
	targetHTA := filepath.Join(dir, "payload.hta")
	if err := os.WriteFile(targetHTA, []byte("<script/>"), 0600); err != nil {
		t.Fatal(err)
	}
	harmlessLink := filepath.Join(dir, "readme.txt")
	if err := os.Symlink(targetHTA, harmlessLink); err == nil {
		if err := OpenFile(harmlessLink); !errors.Is(err, os.ErrPermission) {
			t.Errorf("OpenFile(symlink to .hta): got %v, want os.ErrPermission", err)
		}
		chainedLink := filepath.Join(dir, "notes.pdf")
		if err := os.Symlink(harmlessLink, chainedLink); err == nil {
			if err := OpenFile(chainedLink); !errors.Is(err, os.ErrPermission) {
				t.Errorf("OpenFile(chained symlink to .hta): got %v, want os.ErrPermission", err)
			}
		}
	}
	safeTarget := filepath.Join(dir, "plain.txt")
	if err := os.WriteFile(safeTarget, []byte("hello"), 0600); err != nil {
		t.Fatal(err)
	}
	evilNameLink := filepath.Join(dir, "disguised.hta")
	if err := os.Symlink(safeTarget, evilNameLink); err == nil {
		if err := OpenFile(evilNameLink); !errors.Is(err, os.ErrPermission) {
			t.Errorf("OpenFile(.hta symlink to .txt): got %v, want os.ErrPermission", err)
		}
	}
	// Harmless symlink to harmless file passes validation.
	goodLink := filepath.Join(dir, "good.txt")
	if err := os.Symlink(safeTarget, goodLink); err == nil {
		if _, err := ValidateDefaultOpenPath(goodLink); err != nil {
			t.Errorf("ValidateDefaultOpenPath(safe symlink): unexpected err %v", err)
		}
	}

	// Harmless files and valid Windows drive paths must remain allowed.
	for _, name := range []string{
		"DESIGN.md", "notes.txt", "shot.png", "report.pdf", "demo.mp4", "main.go",
		"spec.docx", "budget.xlsx", "slides.pptx", "data.json", "Makefile",
		`C:\Users\alice\docs\report.pdf`,
		`\\?\C:\Users\alice\docs\notes.txt`,
		`C:\dir.hta\Makefile`,
	} {
		if HasNTFSADS(name) {
			t.Errorf("unexpected HasNTFSADS(%q) = true", name)
		}
		if IsBlockedDefaultOpenExt(name) {
			t.Errorf("unexpectedly blocked harmless path %q", name)
		}
	}
	// Regular (non-bundle) directory passes validation.
	normalDir := filepath.Join(dir, "docs")
	if err := os.MkdirAll(normalDir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := ValidateDefaultOpenPath(normalDir); err != nil {
		t.Errorf("ValidateDefaultOpenPath(normalDir): unexpected err %v", err)
	}

	for _, action := range []func(string) error{OpenFile, RevealPath} {
		for _, path := range []string{"", ".", "relative.txt", dir + "\x00ignored"} {
			if err := action(path); err == nil {
				t.Errorf("accepted path %q", path)
			}
		}
		if err := action(filepath.Join(dir, "missing.txt")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("missing file: %v", err)
		}
	}
}

func TestPOSIXCommands(t *testing.T) {
	t.Parallel()
	const file = "/home/我的文档/a b,#.pdf"
	const address = "https://example.org/?q=x&y=2#top"
	for _, tc := range []struct{ got, want []string }{
		{openCommand("darwin", file).Args, []string{"open", file}},
		{openCommand("darwin", address).Args, []string{"open", address}},
		{revealCommand("darwin", file, false).Args, []string{"open", "-R", file}},
		{openCommand("linux", address).Args, []string{"xdg-open", address}},
		{openCommand("linux", file).Args, []string{"xdg-open", file}},
		{revealCommand("linux", file, false).Args, []string{"xdg-open", "/home/我的文档"}},
		{revealCommand("linux", "/home/我的文档", true).Args, []string{"xdg-open", "/home/我的文档"}},
	} {
		if !slices.Equal(tc.got, tc.want) {
			t.Errorf("got %q, want %q", tc.got, tc.want)
		}
	}
	args := showItemsArgs(file)
	if !slices.Contains(args, "org.freedesktop.FileManager1.ShowItems") || !slices.Contains(args, "['file:///home/%E6%88%91%E7%9A%84%E6%96%87%E6%A1%A3/a%20b,%23.pdf']") {
		t.Errorf("unexpected D-Bus arguments: %q", args)
	}
}

func TestOpenerRejectsUNCAndDevicePathsBeforeStat(t *testing.T) {
	t.Parallel()
	badPaths := []string{
		`\\192.0.2.1\share\doc.txt`,
		`//192.0.2.1/share/doc.txt`,
		`\\?\C:\Windows\win.ini`,
		`\\.\pipe\demo`,
		`\??\C:\Windows\win.ini`,
		`file://192.0.2.1/share/doc.txt`,
	}
	for _, raw := range badPaths {
		if _, err := ValidateDefaultOpenPath(raw); !errors.Is(err, os.ErrPermission) {
			t.Errorf("ValidateDefaultOpenPath(%q) err = %v, want os.ErrPermission", raw, err)
		}
		if err := RevealPath(raw); !errors.Is(err, os.ErrPermission) {
			t.Errorf("RevealPath(%q) err = %v, want os.ErrPermission", raw, err)
		}
		if err := OpenFile(raw); !errors.Is(err, os.ErrPermission) {
			t.Errorf("OpenFile(%q) err = %v, want os.ErrPermission", raw, err)
		}
	}
}
