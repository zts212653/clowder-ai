package plugins

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

const (
	themeOwned            = "theme-editor"
	maxSourceVersionBytes = 128
)

var (
	ErrThemeConflict = errors.New("主题名称或 ID 已存在，请改名另存")
	ErrThemeChanged  = errors.New("主题内容已变化，请刷新后重试")
	ErrThemeReadOnly = errors.New("原主题只读，请复制后编辑")
	ErrThemeStore    = errors.New("主题未能保存，请检查插件目录及注册表")
)

type ThemeChange struct {
	Name     string      `json:"name"`
	Source   string      `json:"source,omitempty"`
	Template bool        `json:"template,omitempty"`
	Revision string      `json:"revision,omitempty"`
	Values   ThemeValues `json:"values"`
}
type themeMetadata struct {
	Compiler int         `json:"compiler"`
	Length   int         `json:"length"`
	Digest   string      `json:"digest"`
	Source   string      `json:"source"`
	Version  string      `json:"version"`
	Values   ThemeValues `json:"values"`
}
type ThemeExistingInfo struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Version    string `json:"version"`
	SourceType string `json:"sourceType,omitempty"`
	Revision   string `json:"revision,omitempty"`
}

type ThemePreview struct {
	Manifest     themeManifest      `json:"manifest"`
	CSS          string             `json:"css"`
	EffectiveCSS string             `json:"effectiveCss,omitempty"`
	Assets       themeFiles         `json:"assets"`
	Aliases      [2]string          `json:"aliases"`
	Values       ThemeValues        `json:"values"`
	Swatches     *ThemeSwatches     `json:"swatches,omitempty"`
	Revision     string             `json:"revision"`
	Editable     bool               `json:"editable"`
	Conflict     bool               `json:"conflict"`
	ConflictKind string             `json:"conflictKind,omitempty"`
	Existing     *ThemeExistingInfo `json:"existing,omitempty"`
	Flattened    bool               `json:"flattened"`
	files        themeFiles
	meta         themeMetadata
}

func themeDigest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }
func verifyTheme(files themeFiles) (ThemePreview, error) {
	var v ThemePreview
	m, err := parseThemeManifest(files[ManifestFileName])
	if err != nil {
		return v, err
	}
	css := string(files[cssFile])
	sheet, err := scopeSheet(css, m.ID, m.ID)
	if err != nil {
		return v, err
	}
	if m.Icon != "" && !slices.Contains(sheet.Assets, m.Icon) {
		sheet.Assets = append(sheet.Assets, m.Icon)
	}
	if len(sheet.Assets) > 24 {
		return v, ErrThemeSize
	}
	v.Assets = themeFiles{}
	total, licenses := len(css), 0
	for _, name := range sheet.Assets {
		data := files[name]
		if !validThemeAsset(name, data) {
			return v, fmt.Errorf("%w: %s", errResource, name)
		}
		v.Assets[name] = data
		total += len(data)
	}
	for name, data := range files {
		if len(data) > entryLimit(name) {
			return v, ErrThemeSize
		}
		if themeAssetPath.MatchString(name) && v.Assets[name] == nil {
			return v, errResource
		}
		if licenseFile.MatchString(name) {
			licenses += len(data)
			if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
				return v, errResource
			}
		}
	}
	if total > 8<<20 || licenses > 512<<10 {
		return v, ErrThemeSize
	}
	v.files = files
	v.Manifest = m
	v.Revision = files.etag()
	v.CSS = css
	v.EffectiveCSS = css
	v.Aliases = sheet.Aliases
	sw := sheet.Swatches
	v.Swatches = &sw
	if raw, ok := files[editorFile]; ok {
		var meta themeMetadata
		if strictThemeJSON(raw, &meta) != nil {
			return v, errPackage
		}
		if meta.Compiler == 1 && meta.Length > 0 && meta.Length <= len(css) && meta.Digest == themeDigest(css[:meta.Length]) && validPluginIDRe.MatchString(meta.Source) && len(meta.Version) <= maxSourceVersionBytes {
			base, err := scopeSheet(css[:meta.Length], m.ID, m.ID)
			tail, compileErr := compileTheme(m.ID, meta.Values, base.Aliases)
			if err == nil && compileErr == nil && css[meta.Length:] == tail {
				v.CSS = css[:meta.Length]
				v.Aliases = base.Aliases
				v.Values = meta.Values
				v.meta = meta
				return v, nil
			}
		}
		v.Flattened = true
		delete(files, editorFile)
	}
	return v, nil
}

// Freeze the two built-in palettes without changing UI style or language.
func themeTemplate(id string) (ThemePreview, error) {
	if id != "catcafe" && id != "minimal" {
		return ThemePreview{}, errPackage
	}
	root := themeRoot(id)
	light, dark := builtinPalettes[id][0], builtinPalettes[id][1]
	css := root + "{" + light + `--air-wallpaper-preview:linear-gradient(color-mix(in srgb,var(--paper) var(--air-wallpaper-transparency,0%),transparent),color-mix(in srgb,var(--paper) var(--air-wallpaper-transparency,0%),transparent)),var(--air-wallpaper-image,none);}` +
		root + `[data-theme="dark"]{` + dark + "}" +
		root + `[data-air-wallpaper] .app-shell{background:var(--air-wallpaper-preview) center/cover no-repeat;}` +
		root + `[data-air-wallpaper] :is(.main-island,.sidebar,.chat-col,.timeline){background-color:color-mix(in srgb,var(--paper) 65%,transparent);}`
	m := themeManifest{ID: id, Name: id, Kind: "extension", Version: "1.0.0", SchemaVersion: 2, Theme: &ThemeSpec{APIVersion: 1, Wallpaper: true}}
	raw, err := json.Marshal(m)
	if err != nil {
		return ThemePreview{}, err
	}
	return verifyTheme(themeFiles{ManifestFileName: raw, cssFile: []byte(css)})
}

func (v ThemePreview) derive(id, name string, values ThemeValues, edit bool) (ThemePreview, error) {
	sheet, err := scopeSheet(v.CSS, v.Manifest.ID, id)
	if err != nil {
		return ThemePreview{}, err
	}
	tail, err := compileTheme(id, values, sheet.Aliases)
	if err != nil {
		return ThemePreview{}, err
	}
	meta := themeMetadata{Compiler: 1, Length: len(sheet.Text), Digest: themeDigest(sheet.Text), Source: v.Manifest.ID, Version: v.Manifest.Version, Values: values}
	if meta.Values.Light == nil {
		meta.Values.Light = map[string]string{}
	}
	if meta.Values.Dark == nil {
		meta.Values.Dark = map[string]string{}
	}
	if edit {
		meta.Source = v.meta.Source
		meta.Version = v.meta.Version
	} else {
		// The source version is a display hint, never an update target.
		// Keep its original manifest intact and shorten only the copy's provenance.
		if len(meta.Version) > maxSourceVersionBytes {
			const suffix = "…"
			meta.Version = strings.ToValidUTF8(meta.Version[:maxSourceVersionBytes-len(suffix)], "") + suffix
		}
		v.Manifest.Version = "1.0.0"
	}
	v.Manifest.ID = id
	v.Manifest.Name = strings.TrimSpace(name)
	v.files[cssFile] = []byte(sheet.Text + tail)
	v.files[editorFile], err = json.Marshal(meta)
	if err != nil {
		return ThemePreview{}, err
	}
	v.files[ManifestFileName], err = json.Marshal(v.Manifest)
	if err != nil {
		return ThemePreview{}, err
	}
	derived, err := verifyTheme(v.files)
	// A missing or flattened record is valid for a legacy import, never for
	// a file that we just compiled and are about to mark as locally owned.
	if err == nil && derived.meta.Compiler != 1 {
		return ThemePreview{}, errPackage
	}
	return derived, err
}

func (m *Manager) snapshotTheme(id string, reg RegistryFile) (ThemePreview, error) {
	if !validPluginIDRe.MatchString(id) || !validThemePath(id) {
		return ThemePreview{}, errPackage
	}
	lp := m.loadedPluginLocked(id)
	if lp == nil || lp.Err != "" || lp.Manifest.Theme == nil || lp.Superseded {
		return ThemePreview{}, errPackage
	}
	entry := reg.Plugins[id]
	managed := entry.SourceType == themeOwned
	files, err := readThemeDir(filepath.Join(m.dir, id), managed)
	if err != nil {
		return ThemePreview{}, err
	}
	v, err := verifyTheme(files)
	if err != nil {
		return v, err
	}
	if v.Manifest.ID != id {
		return ThemePreview{}, errPackage
	}
	v.Editable = managed && v.meta.Compiler == 1 && entry.ThemeRevision == v.Revision
	return v, nil
}

func (m *Manager) ThemeEditor(id string, template bool) (ThemePreview, error) {
	if template {
		return themeTemplate(id)
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.snapshotTheme(id, m.readRegistryLocked())
}
func (m *Manager) ExportTheme(id string) ([]byte, error) {
	v, err := m.ThemeEditor(id, false)
	if err != nil {
		return nil, err
	}
	return v.files.archive()
}
func nameKey(name string) string {
	return cases.Fold().String(norm.NFKC.String(strings.TrimSpace(name)))
}
func (m *Manager) themeConflict(reg RegistryFile, id, name, exclude string) error {
	if !validThemeName(name) {
		return errors.New("请输入 1–64 个字符的主题名称")
	}
	if exclude == "" {
		_, used := reg.Plugins[id]
		_, err := os.Lstat(filepath.Join(m.dir, id))
		if used || !os.IsNotExist(err) || isReservedThemeID(id, m.hasBundledSeedLocked) {
			return ErrThemeConflict
		}
	}
	if isReservedThemeName(name) {
		return ErrThemeConflict
	}
	key := nameKey(name)
	dirs, err := os.ReadDir(m.dir)
	if err != nil && !os.IsNotExist(err) {
		return ErrThemeStore
	}
	for _, d := range dirs {
		if d.Name() == exclude || !d.IsDir() || strings.HasPrefix(d.Name(), ".") {
			continue
		}
		if strings.EqualFold(d.Name(), id) {
			return ErrThemeConflict
		}
		mf, err := ParseManifest(filepath.Join(m.dir, d.Name()))
		if err == nil && mf.Theme != nil && nameKey(mf.Name) == key {
			return ErrThemeConflict
		}
	}
	return nil
}

func previewZip(data []byte) (ThemePreview, error) {
	f, err := readThemeZip(data)
	if err != nil {
		return ThemePreview{}, err
	}
	return verifyTheme(f)
}

func isReservedThemeID(id string, hasSeed func(string) bool) bool {
	if builtinIDSet()[id] || id == "catcafe" || id == "minimal" {
		return true
	}
	return hasSeed != nil && hasSeed(id)
}

func isReservedThemeName(name string) bool {
	switch nameKey(name) {
	case "猫咖", "简约", "minimal", "cat cafe", "catcafe":
		return true
	}
	return false
}

func (m *Manager) targetThemeRevisionLocked(id string, entry RegistryEntry) (string, error) {
	files, err := readThemeDir(filepath.Join(m.dir, id), entry.SourceType == themeOwned)
	if err != nil {
		return "", err
	}
	etag := files.etag()
	if entry.ThemeRevision != "" && entry.ThemeRevision != etag {
		return "", ErrThemeChanged
	}
	return etag, nil
}

func (m *Manager) inspectConflictLocked(reg RegistryFile, id, name string) (kind string, existing *ThemeExistingInfo) {
	if isReservedThemeID(id, m.hasBundledSeedLocked) || isReservedThemeName(name) {
		return "reserved", nil
	}
	if entry, used := reg.Plugins[id]; used {
		if mf, err := ParseManifest(filepath.Join(m.dir, id)); err == nil && mf.Theme != nil {
			rev, _ := m.targetThemeRevisionLocked(id, entry)
			if rev == "" {
				rev = entry.ThemeRevision
			}
			return "same_id", &ThemeExistingInfo{
				ID:         mf.ID,
				Name:       mf.Name,
				Version:    mf.Version,
				SourceType: entry.SourceType,
				Revision:   rev,
			}
		}
		return "reserved", nil
	}
	if _, err := os.Lstat(filepath.Join(m.dir, id)); !os.IsNotExist(err) {
		return "reserved", nil
	}
	if err := m.themeConflict(reg, id, name, ""); errors.Is(err, ErrThemeConflict) {
		return "name", nil
	}
	return "", nil
}

func (m *Manager) InspectTheme(data []byte) (ThemePreview, error) {
	v, err := previewZip(data)
	if err != nil {
		return v, err
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	reg := m.readRegistryLocked()
	err = m.themeConflict(reg, v.Manifest.ID, v.Manifest.Name, "")
	if errors.Is(err, ErrThemeConflict) {
		v.Conflict = true
		v.ConflictKind, v.Existing = m.inspectConflictLocked(reg, v.Manifest.ID, v.Manifest.Name)
		if v.ConflictKind == "" {
			v.ConflictKind = "name"
		}
		err = nil
	}
	return v, err
}

// InspectThemeZip validates a theme ZIP archive without touching the plugin registry.
func InspectThemeZip(data []byte) (ThemePreview, error) {
	return previewZip(data)
}

// BuildThemeZip compiles a v1 appearance theme ZIP from a built-in template and optional overrides.
func BuildThemeZip(base, id, name, author, description, version string, values ThemeValues) ([]byte, ThemePreview, error) {
	base = strings.TrimSpace(base)
	if base == "" {
		base = "minimal"
	}
	name = strings.TrimSpace(name)
	if !validThemeName(name) {
		return nil, ThemePreview{}, errors.New("请输入 1–64 个字符的主题名称")
	}
	if isReservedThemeName(name) {
		return nil, ThemePreview{}, ErrThemeConflict
	}
	id = strings.TrimSpace(id)
	if id == "" {
		id = themeID()
	}
	if !validPluginIDRe.MatchString(id) || !validThemePath(id) {
		return nil, ThemePreview{}, errors.New("主题 ID 需为 1–32 位小写字母、数字、下划线或连字符")
	}
	if isReservedThemeID(id, nil) {
		return nil, ThemePreview{}, ErrThemeConflict
	}
	tpl, err := themeTemplate(base)
	if err != nil {
		return nil, ThemePreview{}, fmt.Errorf("不支持的底稿模板 %q（可选 minimal 或 catcafe）", base)
	}
	v, err := tpl.derive(id, name, values, false)
	if err != nil {
		return nil, ThemePreview{}, err
	}
	if vStr := strings.TrimSpace(version); vStr != "" {
		v.Manifest.Version = vStr
	}
	v.Manifest.Author = strings.TrimSpace(author)
	v.Manifest.Description = strings.TrimSpace(description)
	rawManifest, err := json.Marshal(v.Manifest)
	if err != nil {
		return nil, ThemePreview{}, err
	}
	v.files[ManifestFileName] = rawManifest
	v, err = verifyTheme(v.files)
	if err != nil {
		return nil, ThemePreview{}, err
	}
	zipBytes, err := v.files.archive()
	if err != nil {
		return nil, ThemePreview{}, err
	}
	return zipBytes, v, nil
}

// PackThemeDir validates a theme directory with the v1 verifier and archives it into a ZIP.
func PackThemeDir(dir string) ([]byte, ThemePreview, error) {
	files, err := readThemeDir(dir, false)
	if err != nil {
		return nil, ThemePreview{}, err
	}
	v, err := verifyTheme(files)
	if err != nil {
		return nil, ThemePreview{}, err
	}
	if isReservedThemeID(v.Manifest.ID, nil) || isReservedThemeName(v.Manifest.Name) {
		return nil, ThemePreview{}, ErrThemeConflict
	}
	zipBytes, err := v.files.archive()
	if err != nil {
		return nil, ThemePreview{}, err
	}
	return zipBytes, v, nil
}

func themeID() string { return "theme-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:20] }
func (m *Manager) ImportTheme(data []byte, revision, mode, name string) (ThemePreview, error) {
	// Inspect is advisory. Check conflicts once during import, under the commit lock.
	v, err := previewZip(data)
	if err != nil {
		return v, err
	}
	if revision != v.Revision {
		return v, ErrThemeChanged
	}
	switch mode {
	case "copy":
		v, err = v.derive(themeID(), name, v.Values, false)
		if err != nil {
			return v, err
		}
		return m.writeTheme(v, "theme-zip", "", "", "")
	case "create":
		return m.writeTheme(v, "theme-zip", "", "", "")
	default:
		return v, errPackage
	}
}

// UpdateThemeFromZip atomically replaces an installed same-ID theme package only when
// both the source ZIP revision and the installed target theme's revision still match.
func (m *Manager) UpdateThemeFromZip(data []byte, revision, targetRevision string) (ThemePreview, error) {
	v, err := previewZip(data)
	if err != nil {
		return v, err
	}
	if revision != v.Revision || strings.TrimSpace(targetRevision) == "" {
		return v, ErrThemeChanged
	}
	return m.writeTheme(v, "theme-zip", "", "", strings.TrimSpace(targetRevision))
}
func (m *Manager) SaveTheme(id, match string, c ThemeChange) (ThemePreview, error) {
	edit := id != ""
	if edit {
		c.Source = id
		c.Template = false
		c.Revision = match
	}
	v, err := m.ThemeEditor(c.Source, c.Template)
	if err != nil {
		return v, err
	}
	if c.Revision != v.Revision {
		return v, ErrThemeChanged
	}
	if edit && !v.Editable {
		return v, ErrThemeReadOnly
	}
	if !edit {
		id = themeID()
	}
	v, err = v.derive(id, c.Name, c.Values, edit)
	if err != nil {
		return v, err
	}
	if c.Template {
		c.Source = ""
	}
	return m.writeTheme(v, themeOwned, c.Source, c.Revision, match)
}

func (m *Manager) writeTheme(v ThemePreview, kind, source, revision, match string) (ThemePreview, error) {
	if err := os.MkdirAll(m.dir, 0755); err != nil {
		return v, ErrThemeStore
	}
	stage, err := os.MkdirTemp(m.dir, ".theme-*")
	if err != nil {
		return v, ErrThemeStore
	}
	defer procutil.RemoveAll(stage)
	for name, data := range v.files {
		dst := filepath.Join(stage, filepath.FromSlash(name))
		if os.MkdirAll(filepath.Dir(dst), 0700) != nil || os.WriteFile(dst, data, 0600) != nil {
			return v, ErrThemeStore
		}
	}
	if _, err := ParseManifest(stage); err != nil {
		return v, errPackage
	}
	m.mu.Lock()
	err = m.commitTheme(stage, v, kind, source, revision, match, m.writeRegistryLocked)
	m.mu.Unlock()
	if err != nil {
		return v, err
	}
	m.Reload()
	v.Editable = kind == themeOwned
	v.Conflict = false
	return v, nil
}

func (m *Manager) commitTheme(stage string, v ThemePreview, kind, source, revision, match string, persist func(RegistryFile) error) error {
	var reg RegistryFile
	raw, err := os.ReadFile(filepath.Join(m.dir, RegistryFileName))
	if err == nil {
		if json.Unmarshal(raw, &reg) != nil || reg.Version != 1 || reg.Plugins == nil {
			return ErrThemeStore
		}
	} else if !os.IsNotExist(err) {
		return ErrThemeStore
	} else {
		reg = RegistryFile{Version: 1, Plugins: map[string]RegistryEntry{}}
	}
	id := v.Manifest.ID
	exclude := ""
	if source != "" {
		current, err := m.snapshotTheme(source, reg)
		if err != nil || current.Revision != revision {
			return ErrThemeChanged
		}
		if match != "" {
			if !current.Editable || match != current.Revision || source != id {
				return ErrThemeReadOnly
			}
			exclude = id
		}
	} else if kind == "theme-zip" && match != "" {
		// Explicit same-ID update via ZIP import: verify target is still an installed theme
		// AND its live revision still matches what the caller inspected.
		if isReservedThemeID(id, m.hasBundledSeedLocked) {
			return ErrThemeConflict
		}
		prev, exists := reg.Plugins[id]
		if !exists {
			return ErrThemeChanged
		}
		prevMF, perr := ParseManifest(filepath.Join(m.dir, id))
		if perr != nil || prevMF.Theme == nil {
			return ErrThemeConflict
		}
		curRev, rerr := m.targetThemeRevisionLocked(id, prev)
		if rerr != nil || curRev == "" || curRev != match {
			return ErrThemeChanged
		}
		exclude = id
	}
	if err := m.themeConflict(reg, id, v.Manifest.Name, exclude); err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	e := RegistryEntry{ID: id, SourceType: kind, Enabled: true, InstalledAt: now}
	dst := filepath.Join(m.dir, id)
	backup := stage + "-previous"
	if exclude != "" {
		e = reg.Plugins[id]
		if kind == "theme-zip" {
			// Imported ZIP updates never inherit local theme-editor write ownership.
			e.SourceType = kind
			e.Enabled = true
		}
		if procutil.RenameWithRetry(dst, backup) != nil {
			return ErrThemeStore
		}
	}
	e.InstalledVersion = v.Manifest.Version
	e.UpdatedAt = now
	e.ThemeRevision = v.Revision
	reg.Plugins[id] = e
	err = procutil.RenameWithRetry(stage, dst)
	if err == nil {
		if err = persist(reg); err != nil && procutil.RenameWithRetry(dst, stage) != nil {
			return errors.New("无法回滚主题，请保留插件目录中的备份")
		}
	}
	if err != nil {
		if exclude != "" && procutil.RenameWithRetry(backup, dst) != nil {
			return errors.New("主题恢复失败，旧版已保留在插件目录的隐藏备份中")
		}
		return ErrThemeStore
	}
	if exclude != "" {
		if err := procutil.RemoveAll(backup); err != nil {
			log.Printf("theme %s backup cleanup: %v", id, err)
		}
	}
	return nil
}

// Portable defaults captured from tokens.css, independent of the selected UI style.
var builtinPalettes = map[string][2]string{
	"minimal": {
		`--shell:#f4f4f1;--canvas:#f5f5f3;--paper:#ffffff;--card:#ffffff;--subtle:#f5f5f3;--elevated:#ffffff;--ink:#37352f;--ink-strong:#171715;--ink-2:rgba(55, 53, 47, 0.7);--ink-3:rgba(55, 53, 47, 0.45);--hairline:rgba(55, 53, 47, 0.085);--blue:#2383e2;--blue-hover:#0b6bcb;--blue-tint:rgba(35, 131, 226, 0.1);--blue-solid:#1d72c8;--blue-solid-hover:#155da8;--blue-on-solid:#ffffff;--r-sm:6px;--r-md:9px;--r-lg:14px;`,
		`--shell:#151514;--canvas:#191918;--paper:#1c1c1b;--card:#232321;--subtle:#242422;--elevated:#242422;--ink:#dcdad6;--ink-strong:#f4f3ef;--ink-2:#b4b1ab;--ink-3:#908d86;--hairline:rgba(255, 255, 255, 0.09);--blue:#3b93ec;--blue-hover:#5aa5f0;--blue-tint:rgba(59, 147, 236, 0.18);--blue-solid:#1f75cb;--blue-solid-hover:#1c6fc3;--blue-on-solid:#ffffff;--r-sm:6px;--r-md:9px;--r-lg:14px;`,
	},
	"catcafe": {
		`--shell:#f2efe9;--canvas:#f5f3ef;--paper:#fffefb;--card:#ffffff;--subtle:#f4f1ec;--elevated:#fffefb;--ink:#3c342d;--ink-strong:#231d18;--ink-2:rgba(60, 52, 45, 0.7);--ink-3:rgba(60, 52, 45, 0.46);--hairline:rgba(74, 56, 38, 0.085);--blue:#b85f2e;--blue-hover:#9e4e22;--blue-tint:rgba(184, 95, 46, 0.11);--blue-solid:#b25a29;--blue-solid-hover:#9a4b20;--blue-on-solid:#ffffff;--r-sm:6px;--r-md:9px;--r-lg:14px;`,
		`--shell:#171412;--canvas:#1a1714;--paper:#1f1b18;--card:#24201c;--subtle:#28231e;--elevated:#28231e;--ink:#e0d8ce;--ink-strong:#f6f0e8;--ink-2:#b8aea2;--ink-3:#968b7f;--hairline:rgba(255, 244, 232, 0.095);--blue:#e08d58;--blue-hover:#ec9f6e;--blue-tint:rgba(224, 141, 88, 0.18);--blue-solid:#b55c2b;--blue-solid-hover:#ac5525;--blue-on-solid:#ffffff;--r-sm:6px;--r-md:9px;--r-lg:14px;`,
	},
}

func hasThemeMetadata(dir, id string) bool {
	_, err := os.Lstat(filepath.Join(dir, id, editorFile))
	return err == nil
}
