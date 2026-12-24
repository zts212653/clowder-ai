package storage

import (
	"path/filepath"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func TestJunction(t *testing.T) {
	t.Parallel()
	root := t.TempDir()
	file(t, filepath.Join(root, "file"))
	alias := filepath.Join(root, "link")
	if out, err := procutil.Command("cmd", "/c", "mklink", "/J", alias, root).CombinedOutput(); err != nil {
		t.Fatal(string(out), err)
	}
	v := scanRoots(t.Context(), Sources{}, []Entry{{Path: root}, {Path: alias}}, 100, nil)
	if v.Files != 1 || v.SkippedCount != 1 {
		t.Fatal(v)
	}
}

func TestStorageDesktopCaches(t *testing.T) {
	root := t.TempDir()
	t.Setenv("APPDATA", root)
	s := Sources{DataPath: filepath.Join(t.TempDir(), "clowder.db")}
	items, err := s.dataEntries(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	var roots []Entry
	for _, e := range items {
		if e.Category == "desktop_webview" || e.Category == "quick_browser" {
			roots = append(roots, e)
		}
	}
	if len(scanRoots(t.Context(), s, roots, 100, nil).Entries) != 0 {
		t.Fatal("absent caches listed")
	}
	file(t, filepath.Join(root, "clowder-desktop.exe", "EBWebView", "sample"))
	file(t, filepath.Join(root, "Clowder AI", "QuickBrowser", "sample"))
	v := scanRoots(t.Context(), s, roots, 100, nil)
	if len(v.Entries) != 2 || v.Files != 2 || v.CleanBytes != 0 {
		t.Fatal(v)
	}
}
