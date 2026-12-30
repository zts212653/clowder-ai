package plugins

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"image/png"
	"io"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/image/webp"
)

const (
	ThemeUploadLimit = 10 << 20
	maxThemeCSS      = 256 << 10
	editorFile       = "theme-editor.json"
	cssFile          = "theme.css"
)

var (
	ErrThemeSize = errors.New("主题超出文件数量或大小限制")
	errPackage   = errors.New("需要一个有效的 v1 纯外观主题包")
	errResource  = errors.New("资源格式无效或未引用")
	licenseFile  = regexp.MustCompile(`^licenses/[A-Za-z0-9_-][A-Za-z0-9._-]*\.txt$`)
)

type themeFiles map[string][]byte

func entryLimit(name string) int {
	switch name {
	case ManifestFileName, editorFile:
		return 64 << 10
	case cssFile:
		return maxThemeCSS
	}
	if themeAssetPath.MatchString(name) {
		return 4 << 20
	}
	if licenseFile.MatchString(name) {
		return 512 << 10
	}
	return 0
}

var reservedThemeName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)`)

func validThemePath(name string) bool {
	for _, seg := range strings.Split(name, "/") {
		if reservedThemeName.MatchString(seg) || strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") || strings.ContainsAny(seg, `<>|"?*`) {
			return false
		}
	}
	return fs.ValidPath(name) && name != "." && !strings.ContainsAny(name, "\\:\x00") && filepath.IsLocal(filepath.FromSlash(name)) && !strings.HasSuffix(name, ".") && !strings.HasSuffix(name, " ")
}

type themeReader struct {
	files  themeFiles
	seen   map[string]bool
	budget int
}

func newThemeReader() *themeReader { return &themeReader{themeFiles{}, map[string]bool{}, 9 << 20} }
func (r *themeReader) add(name string, src io.ReadCloser) error {
	defer src.Close()
	key := strings.ToLower(name)
	limit := entryLimit(name)
	if limit == 0 || !validThemePath(name) || r.seen[key] {
		return errPackage
	}
	if len(r.files) >= 64 {
		return ErrThemeSize
	}
	limit = min(limit, r.budget)
	data, err := io.ReadAll(io.LimitReader(src, int64(limit+1)))
	if err != nil || len(data) == 0 {
		return errPackage
	}
	if len(data) > limit {
		return ErrThemeSize
	}
	r.budget -= len(data)
	r.seen[key] = true
	r.files[name] = data
	return nil
}

// Never extract user-controlled ZIP paths. Only the validated file set is written.
func readThemeZip(data []byte) (themeFiles, error) {
	if len(data) > ThemeUploadLimit {
		return nil, ErrThemeSize
	}
	z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, errPackage
	}
	if len(z.File) > 64 {
		return nil, ErrThemeSize
	}
	prefix := ""
	found := false
	for _, f := range z.File {
		name := strings.TrimSuffix(f.Name, "/")
		if !validThemePath(name) || f.Flags&1 != 0 || (!f.Mode().IsRegular() && !f.Mode().IsDir()) {
			return nil, errPackage
		}
		if path.Base(name) == ManifestFileName {
			if found || strings.Count(name, "/") > 1 {
				return nil, errPackage
			}
			prefix = strings.TrimSuffix(name, ManifestFileName)
			found = true
		}
	}
	if !found {
		return nil, errPackage
	}
	r := newThemeReader()
	dirs := map[string]bool{}
	for _, f := range z.File {
		rel, ok := strings.CutPrefix(f.Name, prefix)
		if !ok {
			return nil, errPackage
		}
		if f.Mode().IsDir() {
			if dirs[rel] || (rel != "" && rel != "assets/" && rel != "licenses/") || f.UncompressedSize64 != 0 {
				return nil, errPackage
			}
			dirs[rel] = true
			continue
		}
		if entryLimit(rel) == 0 {
			return nil, errPackage
		}
		if f.UncompressedSize64 > uint64(entryLimit(rel)) {
			return nil, ErrThemeSize
		}
		src, err := f.Open()
		if err != nil {
			return nil, errPackage
		}
		if err = r.add(rel, src); err != nil {
			return nil, err
		}
	}
	return r.files, nil
}

func readThemeDir(dir string, managed bool) (themeFiles, error) {
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return nil, errPackage
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, errPackage
	}
	defer root.Close()
	r := newThemeReader()
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return errPackage
		}
		if d.IsDir() {
			if name == "." || name == "assets" || name == "licenses" {
				return nil
			}
			if managed {
				return errPackage
			}
			return fs.SkipDir
		}
		if !managed && entryLimit(name) == 0 {
			return nil
		}
		if !d.Type().IsRegular() || entryLimit(name) == 0 {
			return errPackage
		}
		f, err := root.Open(filepath.FromSlash(name))
		if err != nil {
			return errPackage
		}
		return r.add(name, f)
	})
	return r.files, err
}

func (files themeFiles) etag() string {
	h := sha256.New()
	for _, name := range slices.Sorted(maps.Keys(files)) {
		fmt.Fprintf(h, "%d:%s:%d:", len(name), name, len(files[name]))
		h.Write(files[name])
	}
	return fmt.Sprintf(`"%x"`, h.Sum(nil))
}

func (files themeFiles) archive() ([]byte, error) {
	var b bytes.Buffer
	z := zip.NewWriter(&b)
	for _, name := range slices.Sorted(maps.Keys(files)) {
		w, err := z.Create(name)
		if err != nil {
			return nil, err
		}
		if _, err = w.Write(files[name]); err != nil {
			return nil, err
		}
	}
	if err := z.Close(); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// Strict object schemas. Reject case-variant duplicate keys before Go decodes
// them into the same field, including in the optional editor metadata.
func strictThemeJSON(data []byte, dst any) error {
	if !utf8.Valid(data) {
		return errPackage
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	var check func(int) error
	check = func(depth int) error {
		t, err := dec.Token()
		if err != nil || depth > 8 {
			return errPackage
		}
		if t != json.Delim('{') {
			if t == json.Delim('[') || t == nil {
				return errPackage
			}
			return nil
		}
		seen := map[string]bool{}
		for dec.More() {
			field, err := dec.Token()
			key, ok := field.(string)
			key = strings.ToLower(key)
			if err != nil || !ok || seen[key] {
				return errPackage
			}
			seen[key] = true
			if err := check(depth + 1); err != nil {
				return err
			}
		}
		_, err = dec.Token()
		return err
	}
	if check(0) != nil {
		return errPackage
	}
	if _, err := dec.Token(); err != io.EOF {
		return errPackage
	}
	dec = json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(dst) != nil {
		return errPackage
	}
	return nil
}

func validThemeName(s string) bool {
	return strings.TrimSpace(s) != "" && utf8.RuneCountInString(s) <= 64 && strings.IndexFunc(s, unicode.IsControl) < 0
}

type themeManifest struct {
	SchemaVersion int        `json:"schemaVersion"`
	Kind          string     `json:"kind"`
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	Version       string     `json:"version"`
	Author        string     `json:"author,omitempty"`
	Description   string     `json:"description,omitempty"`
	Homepage      string     `json:"homepage,omitempty"`
	Icon          string     `json:"icon,omitempty"`
	Color         string     `json:"color,omitempty"`
	Theme         *ThemeSpec `json:"theme"`
}

func parseThemeManifest(data []byte) (themeManifest, error) {
	var m themeManifest
	if strictThemeJSON(data, &m) != nil || !validPluginIDRe.MatchString(m.ID) || !validThemePath(m.ID) || !validThemeName(m.Name) || m.Theme == nil || m.Kind != "extension" || m.Version == "" || (m.Icon != "" && (!themeAssetPath.MatchString(m.Icon) || strings.HasSuffix(m.Icon, ".woff2"))) {
		return m, errPackage
	}
	var full Manifest
	if json.Unmarshal(data, &full) != nil || full.Validate() != nil || full.Theme == nil || full.ID != m.ID {
		return m, errPackage
	}
	m.Name = full.Name
	return m, nil
}

var svgShape = regexp.MustCompile(`^(svg|g|path|rect|circle|ellipse|line|polyline|polygon|title|desc)$`)
var svgAttr = regexp.MustCompile(`^(xmlns|viewBox|width|height|d|cx|cy|x|y|x1|x2|y1|y2|r|rx|ry|fill|fill-rule|clip-rule|stroke|stroke-width|stroke-linecap|stroke-linejoin|opacity|fill-opacity|stroke-opacity|transform|points|preserveAspectRatio)$`)

func staticSVG(data []byte) bool {
	dec := xml.NewDecoder(bytes.NewReader(data))
	depth, roots := 0, 0
	for {
		tok, err := dec.Token()
		if err != nil {
			return err == io.EOF && depth == 0 && roots == 1
		}
		switch t := tok.(type) {
		case xml.StartElement:
			if depth == 0 {
				roots++
				if t.Name.Local != "svg" {
					return false
				}
			}
			depth++
			if depth > 32 || !svgShape.MatchString(t.Name.Local) || t.Name.Space != "http://www.w3.org/2000/svg" {
				return false
			}
			for _, a := range t.Attr {
				if a.Name.Space != "" || !svgAttr.MatchString(a.Name.Local) || strings.ContainsAny(a.Value, "\\") || strings.Contains(strings.ToLower(a.Value), "url") {
					return false
				}
			}
		case xml.EndElement:
			depth--
		case xml.CharData:
			if depth == 0 && len(bytes.TrimSpace(t)) != 0 {
				return false
			}
		case xml.Comment:
		default:
			return false
		}
	}
}
func validThemeAsset(name string, data []byte) bool {
	switch path.Ext(name) {
	case ".svg":
		return staticSVG(data)
	case ".woff2":
		return len(data) >= 48 && string(data[:4]) == "wOF2" && binary.BigEndian.Uint32(data[8:12]) == uint32(len(data)) && binary.BigEndian.Uint32(data[16:20]) <= 32<<20
	case ".png", ".webp":
		config := png.DecodeConfig
		if path.Ext(name) == ".webp" {
			config = webp.DecodeConfig
		}
		c, err := config(bytes.NewReader(data))
		return err == nil && c.Width > 0 && c.Height > 0 && c.Width <= 8192 && c.Height <= 8192 && c.Width*c.Height <= 32<<20
	}
	return false
}
