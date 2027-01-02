package plugins

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func editorManager(t *testing.T) *Manager {
	t.Helper()
	m := NewManager(t.TempDir(), nil)
	m.SetBundledDirs()
	resetPluginRegistries(t, m.runners)
	m.Reload()
	return m
}
func sampleTheme() themeFiles {
	return themeFiles{ManifestFileName: []byte(`{"id":"linen","name":"Linen","kind":"extension","version":"1.0","schemaVersion":2,"theme":{"apiVersion":1,"wallpaper":true,"topicParticipants":true,"foldByBlock":true}}`),
		cssFile:             []byte(`:root[data-air-theme="linen"]{--blue:var(--linen-ink);--linen-ink:#123456;--msg:"linen"} @media (min-width:1px){:root[data-air-theme="linen"] :is(a,b),:root[data-air-theme="linen"] button{color:var(--linen-ink)}}`),
		"licenses/font.txt": []byte("license")}
}
func testThemeTransfer(t *testing.T) {
	m := editorManager(t)
	z, err := sampleTheme().archive()
	if err != nil {
		t.Fatal(err)
	}
	src, err := m.InspectTheme(z)
	if err != nil || src.Conflict || len(m.List()) != 0 {
		t.Fatalf("inspect: %v", err)
	}
	if _, err = m.ImportTheme(z, "wrong", "create", ""); !errors.Is(err, ErrThemeChanged) {
		t.Fatal(err)
	}
	src, err = m.ImportTheme(z, src.Revision, "create", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.ImportTheme(z, src.Revision, "create", ""); !errors.Is(err, ErrThemeConflict) {
		t.Fatal(err)
	}
	if _, err = m.SaveTheme("linen", src.Revision, ThemeChange{Name: "Mine"}); !errors.Is(err, ErrThemeReadOnly) {
		t.Fatal(err)
	}
	c := ThemeChange{Name: "我的", Source: "linen", Revision: src.Revision, Values: ThemeValues{Light: map[string]string{"blue": "#126048"}, Dark: map[string]string{"blue": "#82e0c2"}}}
	v, err := m.SaveTheme("", "", c)
	if err != nil {
		t.Fatal(err)
	}
	id := v.Manifest.ID
	if !v.Editable || !strings.Contains(string(v.files[cssFile]), "--linen-ink:#82e0c2") || strings.Count(v.CSS, themeRoot(id)) != 3 || !strings.Contains(v.CSS, `--msg:"linen"`) {
		t.Fatal(string(v.files[cssFile]))
	}
	if err = m.Remove("linen"); err != nil {
		t.Fatal(err)
	}
	c.Values.Dark["blue"] = "#cf7353"
	saved, err := m.SaveTheme(id, v.Revision, c)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.SaveTheme(id, v.Revision, c); !errors.Is(err, ErrThemeChanged) {
		t.Fatal(err)
	}
	out, err := m.ExportTheme(id)
	if err != nil {
		t.Fatal(err)
	}
	m2 := editorManager(t)
	restored, err := m2.ImportTheme(out, saved.Revision, "create", "")
	if err != nil || restored.Editable || restored.Values.Dark["blue"] != "#cf7353" || len(restored.files) != 4 || !bytes.Equal(restored.files[cssFile], saved.files[cssFile]) {
		t.Fatalf("restore: %v", err)
	}
	if theme := restored.Manifest.Theme; theme == nil || !theme.TopicParticipants || !theme.FoldByBlock {
		t.Fatal("lost legacy flags while copying and exporting the package")
	}
	if _, err = m2.ImportTheme(out, restored.Revision, "copy", "第二份"); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(m.dir, id, cssFile), append(saved.files[cssFile], []byte(" ")...), 0600); err != nil {
		t.Fatal(err)
	}
	if v, err = m.ThemeEditor(id, false); err != nil || v.Editable || !v.Flattened {
		t.Fatalf("outside changes: %v", err)
	}
}
func TestThemeAccentLink(t *testing.T) {
	t.Parallel()
	v, err := verifyTheme(sampleTheme())
	if err != nil {
		t.Fatal(err)
	}
	for _, unlink := range []bool{true, false} {
		tail, err := compileTheme("linen", ThemeValues{UnlinkAccent: unlink, Light: map[string]string{"blue": "#123123"}}, v.Aliases)
		if err != nil || strings.Contains(tail, "--linen-ink:#123123;") == unlink {
			t.Fatalf("unlink=%v: %s %v", unlink, tail, err)
		}
	}
}
func TestThemeLimitsAndScope(t *testing.T) {
	t.Parallel()
	m := NewManager(t.TempDir(), nil)
	m.SetBundledDirs()
	for _, bad := range []string{`body{color:red}`, `@media screen{:root[data-air-theme="linen"],body{--x:1}}`, `@import "evil";`, `:root[data-air-theme="linen"]{color:red;background:url("https://example.org")}`, `:root[data-air-theme="linen"]{background:url("assets/missing.png")}`, `@supports (display:grid){:root[data-air-theme="wrong"]{color:green}}`} {
		f := sampleTheme()
		f[cssFile] = append(f[cssFile], bad...)
		if _, err := verifyTheme(f); err == nil {
			t.Fatal(bad)
		}
	}
	for _, field := range []string{`"hook":{}`, `"settings":[]`, `"binary":{}`, `"skills":[]`, `"Id":"evil"`, `"theme":{"apiVersion":1}`} {
		f := sampleTheme()
		f[ManifestFileName] = []byte("{" + field + "," + string(f[ManifestFileName][1:]))
		if _, err := verifyTheme(f); err == nil {
			t.Fatal(field)
		}
	}
	for _, name := range []string{"../theme.css", "assets/../theme.css", "nested/clowder-plugin.json", "tool.js", "assets/other.svg", "licenses/CON.txt", "theme.css"} {
		var b bytes.Buffer
		z := zip.NewWriter(&b)
		for n, data := range sampleTheme() {
			w, _ := z.Create(n)
			_, _ = w.Write(data)
		}
		w, _ := z.Create(name)
		_, _ = w.Write([]byte("test"))
		_ = z.Close()
		if _, err := m.InspectTheme(b.Bytes()); err == nil {
			t.Fatal(name)
		}
	}
	if _, err := compileTheme("test", ThemeValues{Dark: map[string]string{"blue": "#fff;display:none"}}, [2]string{}); err == nil {
		t.Fatal("accepted invalid color")
	}
	f := sampleTheme()
	f[cssFile] = bytes.Repeat([]byte{'x'}, maxThemeCSS+1)
	z, _ := f.archive()
	if _, err := m.InspectTheme(z); !errors.Is(err, ErrThemeSize) {
		t.Fatal(err)
	}
	if staticSVG([]byte(`<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>`)) {
		t.Fatal("active svg")
	}
}
func testThemeParallelCreate(t *testing.T) {
	m := editorManager(t)
	base, err := m.ThemeEditor("catcafe", true)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, name := range []string{" Café ", "ＣＡＦÉ"} {
		wg.Go(func() {
			_, e := m.SaveTheme("", "", ThemeChange{Source: "catcafe", Template: true, Name: name, Revision: base.Revision})
			results <- e
		})
	}
	wg.Wait()
	close(results)
	conflicts := 0
	for err := range results {
		if errors.Is(err, ErrThemeConflict) {
			conflicts++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if conflicts != 1 || len(m.List()) != 1 {
		t.Fatalf("conflicts=%d", conflicts)
	}
}

func newLocalTheme(t *testing.T) (*Manager, ThemePreview, ThemeChange) {
	t.Helper()
	m := editorManager(t)
	template, err := m.ThemeEditor("minimal", true)
	if err != nil {
		t.Fatal(err)
	}
	c := ThemeChange{Name: "Local", Source: "minimal", Template: true, Revision: template.Revision}
	local, err := m.SaveTheme("", "", c)
	if err != nil {
		t.Fatal(err)
	}
	return m, local, c
}

// An installation can stage multiple directories before writing the registry.
// A protected theme later in the batch must also roll back earlier swaps.
func testThemeBatchConflict(t *testing.T) {
	m, local, _ := newLocalTheme(t)
	other := t.TempDir()
	for _, name := range []string{ManifestFileName, cssFile} {
		if err := os.WriteFile(filepath.Join(other, name), sampleTheme()[name], 0600); err != nil {
			t.Fatal(err)
		}
	}
	batch := []discoveredPlugin{
		{Manifest: Manifest{ID: "linen"}, Dir: other},
		{Manifest: Manifest{ID: local.Manifest.ID}, Dir: other},
	}
	prior, err := os.ReadFile(filepath.Join(m.dir, RegistryFileName))
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(m.dir, "linen")
	for _, existed := range []bool{false, true} {
		if existed {
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, cssFile), []byte("original"), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := m.commitInstalledPlugins(batch, nil, "local", other, "", ""); !errors.Is(err, ErrThemeConflict) {
			t.Fatalf("expected protected theme conflict, got %v", err)
		}
		if existed {
			if data, err := os.ReadFile(filepath.Join(dir, cssFile)); err != nil || string(data) != "original" {
				t.Fatalf("earlier update not restored: %q %v", data, err)
			}
		} else if _, err := os.Stat(dir); !os.IsNotExist(err) {
			t.Fatalf("earlier installation survived conflict: %v", err)
		}
		if data, err := os.ReadFile(filepath.Join(m.dir, RegistryFileName)); err != nil || !bytes.Equal(data, prior) {
			t.Fatalf("registry changed after conflict: %v", err)
		}
	}
}

func testThemeRegistry(t *testing.T) {
	m, local, c := newLocalTheme(t)
	archive, err := m.ExportTheme(local.Manifest.ID)
	if err != nil {
		t.Fatal(err)
	}
	source := t.TempDir()
	for name, body := range local.files {
		if err := os.WriteFile(filepath.Join(source, name), body, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := m.Install(t.Context(), InstallRequest{Source: source}); !errors.Is(err, ErrThemeConflict) {
		t.Fatalf("replacement via install: %v", err)
	}
	if check, err := m.ExportTheme(local.Manifest.ID); err != nil || !bytes.Equal(check, archive) {
		t.Fatalf("original changed: %v", err)
	}
	if _, err = m.SetEnabled(local.Manifest.ID, false); err != nil {
		t.Fatal(err)
	}
	if _, err = m.SaveTheme("", "", c); !errors.Is(err, ErrThemeConflict) {
		t.Fatalf("disabled name collision: %v", err)
	}
	if _, err = m.SetEnabled(local.Manifest.ID, true); err != nil {
		t.Fatal(err)
	}
	reg := filepath.Join(m.dir, RegistryFileName)
	before, err := os.ReadFile(reg)
	if err != nil {
		t.Fatal(err)
	}
	stage, err := os.MkdirTemp(m.dir, ".theme-*")
	if err != nil {
		t.Fatal(err)
	}
	next, err := local.derive(local.Manifest.ID, "Edit", ThemeValues{}, true)
	if err != nil {
		t.Fatal(err)
	}
	failWrite := false
	m.mu.Lock()
	err = m.commitTheme(stage, next, themeOwned, local.Manifest.ID, local.Revision, local.Revision, func(RegistryFile) error { failWrite = true; return os.ErrPermission })
	m.mu.Unlock()
	if !failWrite || !errors.Is(err, ErrThemeStore) {
		t.Fatalf("rollback did not run: %v", err)
	}
	if err = os.Remove(stage); err != nil {
		t.Fatal(err)
	}
	if check, err := m.ExportTheme(local.Manifest.ID); err != nil || !bytes.Equal(archive, check) {
		t.Fatal("rollback did not restore package")
	}
	if check, err := os.ReadFile(reg); err != nil || !bytes.Equal(check, before) {
		t.Fatal("rollback did not restore registry")
	}
	c.Name = "Another"
	for _, raw := range []string{"null", "{}", `{"version":2,"plugins":{}}`, `{"version":1,"plugins":null}`, "!"} {
		if err := os.WriteFile(reg, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := m.SaveTheme("", "", c); !errors.Is(err, ErrThemeStore) {
			t.Fatalf("registry %q: %v", raw, err)
		}
		if b, err := os.ReadFile(reg); err != nil || string(b) != raw {
			t.Fatal("registry overwritten")
		}
		if entries, err := os.ReadDir(m.dir); err != nil || len(entries) != 2 {
			t.Fatalf("leaked stage: %v %v", entries, err)
		}
	}
}

func TestThemeSourceVersion(t *testing.T) {
	t.Parallel()
	for _, version := range []string{strings.Repeat("a", 128), strings.Repeat("x", 200), strings.Repeat("雪", 80)} {
		files := sampleTheme()
		files[ManifestFileName] = bytes.Replace(files[ManifestFileName], []byte("1.0"), []byte(version), 1)
		src, err := verifyTheme(files)
		if err != nil || src.Manifest.Version != version {
			t.Fatalf("source version changed: %v", err)
		}
		v, err := src.derive("fresh", "Fresh", ThemeValues{Font: "serif"}, false)
		if err != nil || v.Flattened || v.meta.Compiler != 1 || len(v.files[editorFile]) == 0 || v.Values.Font != "serif" {
			t.Errorf("lost editor metadata with %d-byte version: %v", len(version), err)
			continue
		}
		again, err := verifyTheme(v.files)
		if err != nil || again.meta.Compiler != 1 || again.meta.Version != v.meta.Version || again.Values.Font != "serif" {
			t.Errorf("invalid after reload: %v", err)
		}
		if len(version) <= 128 && v.meta.Version != version {
			t.Error("changed short version")
		}
	}
}

func TestThemeScopeAndFontSource(t *testing.T) {
	t.Parallel()
	root := themeRoot("linen")
	for _, bad := range []string{root + "x{color:red}", root + ".valid," + root + "错误{color:red}", `@font-face{font-family:f;src:local("Arial")}`, `@font-face{font-family:f;src:LoCaL/**/(Arial),url("assets/a.woff2")}`} {
		if _, err := scopeSheet(root+"{--blue:#123123}"+bad, "linen", "linen"); err == nil {
			t.Errorf("accepted %s", bad)
		}
	}
	for _, ok := range []string{root + ".active", root + "[data-theme=dark]", root + " > .sidebar", root + "#app", root + ":is(.a,.b)"} {
		if _, err := scopeSheet(root+"{--blue:#123123}"+ok+"{font-family:system-ui,sans-serif}", "linen", "copy"); err != nil {
			t.Errorf("%s: %v", ok, err)
		}
	}
}

func TestBuildPackAndImportThemeUpdate(t *testing.T) {
	t.Parallel()
	z1, p1, err := BuildThemeZip("minimal", "retro-paper", "复古报纸", "banban", "warm newsprint", "1.0.0", ThemeValues{
		Light:  map[string]string{"paper": "#faf6ee", "blue": "#1f7a6e"},
		Dark:   map[string]string{"paper": "#1c1a17", "blue": "#4db6a8"},
		Font:   "serif",
		Radius: "small",
	})
	if err != nil {
		t.Fatalf("BuildThemeZip v1: %v", err)
	}
	if p1.Swatches == nil || p1.Swatches.Light.Paper != "#faf6ee" || p1.Swatches.Light.Blue != "#1f7a6e" || p1.Swatches.Dark.Paper != "#1c1a17" {
		t.Fatalf("unexpected swatches: %+v", p1.Swatches)
	}
	if !strings.Contains(p1.EffectiveCSS, "#faf6ee") || p1.EffectiveCSS == p1.CSS {
		t.Fatalf("expected EffectiveCSS to include compiled overrides")
	}

	m := NewManager(t.TempDir(), nil)
	m.SetBundledDirs()
	insp1, err := m.InspectTheme(z1)
	if err != nil || insp1.Conflict || insp1.ConflictKind != "" {
		t.Fatalf("InspectTheme v1: err=%v conflict=%v kind=%q", err, insp1.Conflict, insp1.ConflictKind)
	}
	if _, err := m.ImportTheme(z1, insp1.Revision, "create", ""); err != nil {
		t.Fatalf("ImportTheme create v1: %v", err)
	}

	// Build v2 with the same ID: InspectTheme should report same_id with existing metadata.
	z2, _, err := BuildThemeZip("minimal", "retro-paper", "复古报纸 v2", "banban", "warmer", "1.1.0", ThemeValues{
		Light: map[string]string{"paper": "#f7f1e3", "blue": "#1a6b60"},
	})
	if err != nil {
		t.Fatalf("BuildThemeZip v2: %v", err)
	}
	insp2, err := m.InspectTheme(z2)
	if !insp2.Conflict || insp2.ConflictKind != "same_id" || insp2.Existing == nil || insp2.Existing.ID != "retro-paper" || insp2.Existing.Revision == "" {
		t.Fatalf("InspectTheme v2: err=%v conflict=%v kind=%q existing=%+v", err, insp2.Conflict, insp2.ConflictKind, insp2.Existing)
	}
	if _, err := m.ImportTheme(z2, insp2.Revision, "create", ""); !errors.Is(err, ErrThemeConflict) {
		t.Fatalf("expected ErrThemeConflict on create over same_id, got %v", err)
	}
	if _, err := m.UpdateThemeFromZip(z2, insp2.Revision, ""); !errors.Is(err, ErrThemeChanged) {
		t.Fatalf("expected ErrThemeChanged when targetRevision missing, got %v", err)
	}
	if _, err := m.UpdateThemeFromZip(z2, insp2.Revision, "stale-target-etag"); !errors.Is(err, ErrThemeChanged) {
		t.Fatalf("expected ErrThemeChanged on stale targetRevision, got %v", err)
	}
	updated, err := m.UpdateThemeFromZip(z2, insp2.Revision, insp2.Existing.Revision)
	if err != nil || updated.Manifest.Version != "1.1.0" || updated.Manifest.Name != "复古报纸 v2" {
		t.Fatalf("UpdateThemeFromZip v2: err=%v manifest=%+v", err, updated.Manifest)
	}

	// Regression: Window A inspects exported ZIP of local theme-editor theme; Window B edits & saves #abc123;
	// Window A's stale update must fail with ErrThemeChanged and preserve Window B's edit + editable=true.
	tpl, err := m.ThemeEditor("minimal", true)
	if err != nil {
		t.Fatal(err)
	}
	owned, err := m.SaveTheme("", "", ThemeChange{Name: "自建主题", Source: "minimal", Template: true, Revision: tpl.Revision})
	if err != nil {
		t.Fatal(err)
	}
	exportedA, err := m.ExportTheme(owned.Manifest.ID)
	if err != nil {
		t.Fatal(err)
	}
	inspA, err := m.InspectTheme(exportedA)
	if err != nil || inspA.Existing == nil || inspA.Existing.Revision == "" {
		t.Fatalf("InspectTheme exportedA: err=%v existing=%+v", err, inspA.Existing)
	}
	editedB, err := m.SaveTheme(owned.Manifest.ID, owned.Revision, ThemeChange{
		Name:   "自建主题",
		Values: ThemeValues{Light: map[string]string{"paper": "#abc123"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.UpdateThemeFromZip(exportedA, inspA.Revision, inspA.Existing.Revision); !errors.Is(err, ErrThemeChanged) {
		t.Fatalf("stale update must fail with ErrThemeChanged, got %v", err)
	}
	after, err := m.ThemeEditor(owned.Manifest.ID, false)
	if err != nil || !after.Editable || after.Values.Light["paper"] != "#abc123" || after.Revision != editedB.Revision {
		t.Fatalf("target theme corrupted after rejected stale update: err=%v editable=%v paper=%q", err, after.Editable, after.Values.Light["paper"])
	}

	// Name collision with another theme still blocks update.
	zOther, _, err := BuildThemeZip("catcafe", "other-theme", "另一个主题", "", "", "1.0.0", ThemeValues{})
	if err != nil {
		t.Fatalf("BuildThemeZip other: %v", err)
	}
	inspOther, err := m.InspectTheme(zOther)
	if err != nil {
		t.Fatalf("InspectTheme other: %v", err)
	}
	if _, err := m.ImportTheme(zOther, inspOther.Revision, "create", ""); err != nil {
		t.Fatalf("ImportTheme other: %v", err)
	}
	zClash, _, _ := BuildThemeZip("minimal", "retro-paper", "另一个主题", "", "", "1.2.0", ThemeValues{})
	inspClash, _ := m.InspectTheme(zClash)
	if _, err := m.UpdateThemeFromZip(zClash, inspClash.Revision, inspClash.Existing.Revision); !errors.Is(err, ErrThemeConflict) {
		t.Fatalf("expected ErrThemeConflict on update name clash, got %v", err)
	}

	// PackThemeDir validates and packs a directory using the same verifier.
	dir := t.TempDir()
	for name, data := range sampleTheme() {
		dst := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dst, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	packed, pv, err := PackThemeDir(dir)
	if err != nil || len(packed) == 0 || pv.Manifest.ID != "linen" {
		t.Fatalf("PackThemeDir: err=%v id=%q len=%d", err, pv.Manifest.ID, len(packed))
	}
}
