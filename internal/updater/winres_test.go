package updater

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tc-hib/winres"
	"github.com/tc-hib/winres/version"
)

func repoRootFromUpdaterTest(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	root := filepath.Clean(filepath.Join(wd, "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "build", "desktop", "windows", "icon.ico")); err != nil {
		t.Fatalf("expected repo root at %s: %v", root, err)
	}
	return root
}

func TestBuildWinDesktopResourceSet(t *testing.T) {
	t.Parallel()
	root := repoRootFromUpdaterTest(t)

	rs, err := buildWinDesktopResourceSet(root, "v2.1.3-beta.1")
	if err != nil {
		t.Fatalf("buildWinDesktopResourceSet failed: %v", err)
	}

	// Verify app icon exists at resource ID 3 (RT_ICON) as expected by Wails v3.
	ico, err := rs.GetIcon(winres.RT_ICON)
	if err != nil {
		t.Fatalf("expected embedded icon at RT_ICON (ID 3): %v", err)
	}
	if ico == nil {
		t.Fatalf("embedded icon is nil")
	}

	// Verify DPI manifest was embedded and version attribute updated.
	var manifest []byte
	rs.WalkType(winres.RT_MANIFEST, func(_ winres.Identifier, _ uint16, data []byte) bool {
		manifest = data
		return false
	})
	if len(manifest) == 0 {
		t.Fatalf("expected RT_MANIFEST resource")
	}
	if !strings.Contains(string(manifest), `version="2.1.3.0"`) {
		t.Fatalf("expected manifest version 2.1.3.0, got:\n%s", string(manifest))
	}

	// Verify version info was embedded and versions updated.
	var viRaw []byte
	rs.WalkType(winres.RT_VERSION, func(_ winres.Identifier, _ uint16, data []byte) bool {
		viRaw = data
		return false
	})
	if len(viRaw) == 0 {
		t.Fatalf("expected RT_VERSION resource")
	}
	vi, err := version.FromBytes(viRaw)
	if err != nil {
		t.Fatalf("parse RT_VERSION: %v", err)
	}
	if want := [4]uint16{2, 1, 3, 0}; vi.FileVersion != want {
		t.Fatalf("FileVersion = %v, want %v", vi.FileVersion, want)
	}
	if want := [4]uint16{2, 1, 3, 0}; vi.ProductVersion != want {
		t.Fatalf("ProductVersion = %v, want %v", vi.ProductVersion, want)
	}
	tbl := vi.Table()[version.LangDefault]
	if tbl == nil {
		t.Fatalf("missing default language string table in RT_VERSION")
	}
	if got := (*tbl)[version.ProductVersion]; got != "2.1.3-beta.1" {
		t.Fatalf("ProductVersion string = %q, want %q", got, "2.1.3-beta.1")
	}
}

func TestGenerateWinDesktopSysoArchHeaders(t *testing.T) {
	t.Parallel()
	root := repoRootFromUpdaterTest(t)
	tmp := t.TempDir()

	cases := []struct {
		arch        string
		wantMachine uint16
	}{
		{arch: "amd64", wantMachine: 0x8664},
		{arch: "arm64", wantMachine: 0xaa64},
		{arch: "386", wantMachine: 0x014c},
	}

	for _, tc := range cases {
		out := filepath.Join(tmp, "rsrc_windows_"+tc.arch+".syso")
		if err := generateWinDesktopSyso(root, out, tc.arch, "v2.0.40"); err != nil {
			t.Fatalf("generateWinDesktopSyso(%s): %v", tc.arch, err)
		}
		machine, err := readCOFFMachine(out)
		if err != nil {
			t.Fatalf("readCOFFMachine(%s): %v", tc.arch, err)
		}
		if machine != tc.wantMachine {
			t.Fatalf("arch %s COFF machine = 0x%04x, want 0x%04x", tc.arch, machine, tc.wantMachine)
		}
	}
}

func TestPrepareWinDesktopSysoCleanupAndPreexisting(t *testing.T) {
	t.Parallel()
	srcRoot := repoRootFromUpdaterTest(t)
	fakeRoot := t.TempDir()

	// Copy real build/desktop/windows assets into fakeRoot and create cmd/clowder-desktop.
	winSrc := filepath.Join(srcRoot, "build", "desktop", "windows")
	winDst := filepath.Join(fakeRoot, "build", "desktop", "windows")
	desktopPkg := filepath.Join(fakeRoot, "cmd", "clowder-desktop")
	if err := os.MkdirAll(winDst, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(desktopPkg, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"icon.ico", "wails.exe.manifest", "info.json"} {
		data, err := os.ReadFile(filepath.Join(winSrc, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if err := os.WriteFile(filepath.Join(winDst, name), data, 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	sysoPath := filepath.Join(desktopPkg, "rsrc_windows_amd64.syso")

	// 1. Fresh repo: prepare creates .syso and cleanup deletes it.
	cleanup, err := prepareWinDesktopSyso(fakeRoot, "amd64", "v2.0.40")
	if err != nil {
		t.Fatalf("prepareWinDesktopSyso: %v", err)
	}
	if _, err := os.Stat(sysoPath); err != nil {
		t.Fatalf("expected %s to exist after prepare: %v", sysoPath, err)
	}
	cleanup()
	if _, err := os.Stat(sysoPath); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be removed by cleanup, err=%v", sysoPath, err)
	}

	// 2. Pre-existing .syso: prepare preserves it and cleanup does not delete it.
	sentinel := []byte("custom-syso")
	if err := os.WriteFile(sysoPath, sentinel, 0o644); err != nil {
		t.Fatal(err)
	}
	cleanup2, err := prepareWinDesktopSyso(fakeRoot, "amd64", "v2.0.40")
	if err != nil {
		t.Fatalf("prepareWinDesktopSyso preexisting: %v", err)
	}
	cleanup2()
	got, err := os.ReadFile(sysoPath)
	if err != nil {
		t.Fatalf("expected preexisting syso to remain: %v", err)
	}
	if string(got) != string(sentinel) {
		t.Fatalf("preexisting syso modified: got %q", string(got))
	}
}
