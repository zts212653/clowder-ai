package plugins

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func testAppearancePackageLifecycle(t *testing.T) {
	src := t.TempDir()
	if err := os.MkdirAll(filepath.Join(src, "assets"), 0755); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{
		ManifestFileName:       `{"id":"linen","kind":"extension","schemaVersion":2,"name":"Linen","version":"1.2.0","theme":{"apiVersion":1,"foldByBlock":true,"wallpaper":true}}`,
		"theme.css":            `:root[data-air-theme="linen"] {color:black}`,
		"assets/regular.woff2": "font", "assets/mark.svg": "image", "private.css": "private", "assets/unused.js": "script",
	} {
		if err := os.WriteFile(filepath.Join(src, name), []byte(data), 0644); err != nil {
			t.Fatal(err)
		}
	}
	mgr := NewManager(t.TempDir(), nil)
	mgr.SetBundledDirs()
	resetPluginRegistries(t, mgr.runners)
	if _, err := mgr.Install(context.Background(), InstallRequest{Source: src}); err != nil {
		t.Fatal(err)
	}
	check := func(enabled bool) {
		t.Helper()
		list := mgr.List()
		if len(list) != 1 || (list[0].Theme != nil) != enabled || (enabled && (!list[0].Theme.FoldByBlock || !list[0].Theme.Wallpaper)) {
			t.Fatalf("theme: %+v", list)
		}
		for _, name := range []string{"theme.css", "assets/mark.svg", "assets/regular.woff2", "private.css", "assets/unused.js", "clowder-plugin.json", "assets/missing.png", "assets/sub/other.svg"} {
			f, _, html, err := mgr.OpenView("linen", name)
			want := enabled && (name == "theme.css" || name == "assets/mark.svg" || name == "assets/regular.woff2")
			if f != nil {
				f.Close()
			}
			if html || (err == nil) != want {
				t.Errorf("%q enabled=%v err=%v", name, enabled, err)
			}
		}
	}
	check(true)
	for _, enabled := range []bool{false, true} {
		if _, err := mgr.SetEnabled("linen", enabled); err != nil {
			t.Fatal(err)
		}
		check(enabled)
	}
	if err := mgr.Remove("linen"); err != nil {
		t.Fatal(err)
	}
	if len(mgr.List()) != 0 {
		t.Fatal("theme still installed")
	}
	if _, _, _, err := mgr.OpenView("linen", "theme.css"); err == nil {
		t.Fatal("removed stylesheet still served")
	}
	if _, err := os.Stat(filepath.Join(src, "theme.css")); err != nil {
		t.Fatal("removed source")
	}
}

func TestAppearancePackageContract(t *testing.T) {
	t.Parallel()
	for _, extra := range []string{
		`"theme":{"apiVersion":3}`,
		`"theme":{"apiVersion":1},"uiSlots":[{"slot":"sidebar_nav","title":"Menu","entry":"index.html"}]`,
		`"theme":{"apiVersion":1},"hook":{}`,
		`"theme":{"apiVersion":1},"service":{"command":["test-service"]}`,
		`"theme":{"apiVersion":1},"host":{}`,
	} {
		var mf Manifest
		if err := json.Unmarshal([]byte(`{"id":"linen","name":"Linen","kind":"extension","schemaVersion":2,`+extra+"}"), &mf); err != nil {
			t.Fatal(err)
		}
		if mf.Validate() == nil {
			t.Errorf("invalid theme accepted: %s", extra)
		}
	}
}
