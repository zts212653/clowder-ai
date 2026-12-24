package engine

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
	"github.com/meow-club/clowder-ai-air/internal/runtime"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

const (
	maxToolImageBytes      = 15 << 20 // 15 MB cap per tool image snapshot
	maxImagesPerToolResult = 8
	toolImageIDPrefix      = "timg_"
)

type toolUseRecord struct {
	name  string
	input string
}

var toolImageExtByMIME = map[string]string{
	"image/png":                ".png",
	"image/jpeg":               ".jpg",
	"image/gif":                ".gif",
	"image/webp":               ".webp",
	"image/svg+xml":            ".svg",
	"image/bmp":                ".bmp",
	"image/avif":               ".avif",
	"image/x-icon":             ".ico",
	"image/vnd.microsoft.icon": ".ico",
}

var toolImageMIMEByExt = map[string]string{
	".png":  "image/png",
	".jpg":  "image/jpeg",
	".jpeg": "image/jpeg",
	".gif":  "image/gif",
	".webp": "image/webp",
	".svg":  "image/svg+xml",
	".bmp":  "image/bmp",
	".avif": "image/avif",
	".ico":  "image/x-icon",
}

// persistToolResultImages snapshots any images viewed or captured by a successful tool call
// into the topic's attachment directory with SHA-256 content-addressed deduplication, returning
// lightweight URL references suitable for SSE streaming and SQLite persistence.
func (e *Engine) persistToolResultImages(
	topicID, toolName, toolInput, cwd string,
	rawImages []runtime.ToolImage,
) []store.ToolImage {
	topicDir, err := e.TopicAttachmentsDir(topicID)
	if err != nil || strings.TrimSpace(topicDir) == "" {
		return nil
	}

	hintPath := ""
	if isImageViewOrScreenshotTool(toolName) {
		hintPath = extractImagePathFromToolCall(toolName, toolInput, cwd)
	}

	candidates := make([]runtime.ToolImage, 0, len(rawImages)+1)
	if len(rawImages) > 0 {
		for idx, img := range rawImages {
			// When a tool (e.g. Claude Read) provides both file_path in tool_use and inline
			// base64 in tool_result, carry over the filename/path for display and right-click actions.
			if idx == 0 && len(rawImages) == 1 && hintPath != "" {
				if strings.TrimSpace(img.Path) == "" {
					img.Path = hintPath
				}
				if strings.TrimSpace(img.Name) == "" {
					img.Name = cleanToolImageDisplayName(filepath.Base(hintPath))
				}
			}
			candidates = append(candidates, img)
		}
	} else if hintPath != "" {
		candidates = append(candidates, runtime.ToolImage{
			Path: hintPath,
			Name: cleanToolImageDisplayName(filepath.Base(hintPath)),
		})
	}

	if len(candidates) == 0 {
		return nil
	}

	dirReady := false
	seenIDs := map[string]bool{}
	out := make([]store.ToolImage, 0, len(candidates))

	for _, cand := range candidates {
		if len(out) >= maxImagesPerToolResult {
			break
		}
		data, resolvedPath, ok := loadToolImageBytes(cand, cwd)
		if !ok || len(data) == 0 || len(data) > maxToolImageBytes {
			continue
		}
		mimeType := detectSafeToolImageMIME(data, cand.MimeType, firstNonEmpty(cand.Name, resolvedPath))
		if mimeType == "" {
			continue
		}

		sum := sha256.Sum256(data)
		attID := toolImageIDPrefix + hex.EncodeToString(sum[:12])
		if seenIDs[attID] {
			continue
		}
		seenIDs[attID] = true

		if !dirReady {
			if err := os.MkdirAll(topicDir, 0o700); err != nil {
				return nil
			}
			dirReady = true
		}

		name := resolveToolImageName(cand.Name, resolvedPath, toolName, mimeType)
		if !hasExistingToolImage(topicDir, attID) {
			destName := attID + "__" + sanitizeToolImageFileName(name)
			destPath := filepath.Join(topicDir, destName)
			if err := writeToolImageAtomic(destPath, data); err != nil {
				continue
			}
		}

		displayPath := formatToolImageDisplayPath(resolvedPath, cwd)
		out = append(out, store.ToolImage{
			URL:      fmt.Sprintf("/api/v1/topics/%s/attachments/%s", url.PathEscape(topicID), url.PathEscape(attID)),
			Name:     name,
			Path:     displayPath,
			MimeType: mimeType,
			Size:     int64(len(data)),
		})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func isImageViewOrScreenshotTool(toolName string) bool {
	raw := strings.TrimSpace(toolName)
	if raw == "" {
		return false
	}
	lower := strings.ToLower(raw)
	if strings.Contains(lower, "screenshot") {
		return true
	}

	// Normalize MCP prefixes (e.g. "mcp__server__read_file" or "server:view_image").
	base := lower
	if idx := strings.LastIndex(base, "__"); idx >= 0 && idx+2 < len(base) {
		base = base[idx+2:]
	}
	if idx := strings.LastIndex(base, ":"); idx >= 0 && idx+1 < len(base) {
		base = base[idx+1:]
	}
	norm := strings.NewReplacer("-", "_", " ", "_").Replace(base)

	switch norm {
	case "read", "read_file", "view_file", "view_image", "image_view", "imageview",
		"read_image", "open_image", "inspect_image", "show_image", "cat":
		return true
	}

	// ACP tool_call titles occasionally embed the action + path (e.g. "Read docs/shot.png", "File assets/icon.png").
	for _, prefix := range []string{"read ", "view ", "inspect ", "open ", "file "} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func extractImagePathFromToolCall(toolName, rawInput, cwd string) string {
	candidates := extractCandidatePathsFromToolInput(rawInput)
	if len(candidates) == 0 {
		// Check ACP-style titles like "Read path/to/img.png".
		trimmed := strings.TrimSpace(toolName)
		lower := strings.ToLower(trimmed)
		for _, prefix := range []string{"read ", "view ", "inspect ", "open ", "file "} {
			if strings.HasPrefix(lower, prefix) {
				rest := strings.Trim(strings.TrimSpace(trimmed[len(prefix):]), "\"'`")
				if rest != "" {
					candidates = append(candidates, rest)
				}
				break
			}
		}
	}

	for _, raw := range candidates {
		cleaned := strings.TrimSpace(raw)
		if cleaned == "" {
			continue
		}
		if !hasImageFileExtension(cleaned) {
			continue
		}
		resolved := resolveToolImageLocalPath(cleaned, cwd)
		if resolved != "" {
			return resolved
		}
	}
	return ""
}

func extractCandidatePathsFromToolInput(rawInput string) []string {
	s := strings.TrimSpace(rawInput)
	if s == "" {
		return nil
	}
	if strings.HasPrefix(s, "{") {
		var obj map[string]any
		if json.Unmarshal([]byte(s), &obj) == nil {
			keys := []string{
				"file_path", "filePath", "path", "filepath", "file",
				"target_file", "Path", "TargetFile", "AbsolutePath",
				"absolute_path", "image_path", "output_path", "save_path",
				"screenshot_path",
			}
			out := make([]string, 0, 2)
			for _, k := range keys {
				if v, ok := obj[k].(string); ok && strings.TrimSpace(v) != "" {
					out = append(out, strings.TrimSpace(v))
				}
			}
			return out
		}
	}
	if !strings.ContainsAny(s, "\r\n") && len(s) < 1024 {
		trimmed := strings.Trim(s, "\"'`")
		if hasImageFileExtension(trimmed) {
			return []string{trimmed}
		}
	}
	return nil
}

func hasImageFileExtension(p string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(p)))
	_, ok := toolImageMIMEByExt[ext]
	return ok
}

func resolveToolImageLocalPath(rawPath, cwd string) string {
	p := strings.TrimSpace(rawPath)
	if p == "" || procutil.IsUNCOrDevicePath(p) {
		return ""
	}
	if len(p) >= 7 && strings.EqualFold(p[:7], "file://") {
		localPath, _, ok := procutil.ParseLocalFileURI(p)
		if !ok {
			return ""
		}
		p = localPath
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if home, err := os.UserHomeDir(); err == nil && home != "" {
			p = filepath.Join(home, p[2:])
		}
	}
	if procutil.IsUNCOrDevicePath(p) {
		return ""
	}
	if !filepath.IsAbs(p) {
		if strings.TrimSpace(cwd) == "" || procutil.IsUNCOrDevicePath(cwd) {
			return ""
		}
		p = filepath.Join(cwd, p)
	}
	clean := filepath.Clean(p)
	if procutil.IsUNCOrDevicePath(clean) {
		return ""
	}
	return clean
}

func loadToolImageBytes(cand runtime.ToolImage, cwd string) ([]byte, string, bool) {
	resolvedPath := ""
	if strings.TrimSpace(cand.Path) != "" {
		resolvedPath = resolveToolImageLocalPath(cand.Path, cwd)
	}

	if b64 := strings.TrimSpace(cand.Data); b64 != "" {
		cleaned := stripBase64Whitespace(b64)
		// Fast pre-check before allocating decode buffer.
		if int64(len(cleaned))*3/4 > maxToolImageBytes+1024 {
			return nil, resolvedPath, false
		}
		decoded, err := base64.StdEncoding.DecodeString(cleaned)
		if err != nil {
			decoded, err = base64.RawStdEncoding.DecodeString(cleaned)
		}
		if err == nil && len(decoded) > 0 && len(decoded) <= maxToolImageBytes {
			return decoded, resolvedPath, true
		}
	}

	if resolvedPath != "" {
		info, err := os.Stat(resolvedPath)
		if err != nil || info.IsDir() || info.Size() <= 0 || info.Size() > maxToolImageBytes {
			return nil, resolvedPath, false
		}
		data, err := os.ReadFile(resolvedPath)
		if err != nil || len(data) == 0 || len(data) > maxToolImageBytes {
			return nil, resolvedPath, false
		}
		return data, resolvedPath, true
	}

	return nil, resolvedPath, false
}

func stripBase64Whitespace(s string) string {
	if !strings.ContainsAny(s, " \t\r\n") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case ' ', '\t', '\r', '\n':
			continue
		default:
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

func detectSafeToolImageMIME(data []byte, declaredMIME, nameHint string) string {
	if len(data) == 0 {
		return ""
	}
	head := data
	if len(head) > 512 {
		head = head[:512]
	}

	// Check AVIF ISO-BMFF container (http.DetectContentType returns application/octet-stream).
	if len(head) >= 12 && bytes.Equal(head[4:8], []byte("ftyp")) {
		brand := string(head[8:12])
		if brand == "avif" || brand == "avis" {
			return "image/avif"
		}
	}

	detected := strings.ToLower(http.DetectContentType(head))
	if idx := strings.IndexByte(detected, ';'); idx >= 0 {
		detected = strings.TrimSpace(detected[:idx])
	}
	if _, ok := toolImageExtByMIME[detected]; ok {
		return detected
	}

	// SVG is XML/text so DetectContentType reports text/xml or text/plain.
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(nameHint)))
	decl := strings.ToLower(strings.TrimSpace(declaredMIME))
	if ext == ".svg" || decl == "image/svg+xml" {
		sample := bytes.ToLower(bytes.TrimSpace(head))
		if bytes.Contains(sample, []byte("<svg")) {
			return "image/svg+xml"
		}
	}
	return ""
}

func resolveToolImageName(explicitName, resolvedPath, toolName, mimeType string) string {
	name := cleanToolImageDisplayName(explicitName)
	if name == "" && resolvedPath != "" {
		name = cleanToolImageDisplayName(filepath.Base(resolvedPath))
	}
	if name == "" {
		lowerTool := strings.ToLower(toolName)
		if strings.Contains(lowerTool, "screenshot") {
			name = "screenshot"
		} else {
			name = "image"
		}
	}
	ext := strings.ToLower(filepath.Ext(name))
	if _, ok := toolImageMIMEByExt[ext]; !ok {
		if wantExt, ok := toolImageExtByMIME[mimeType]; ok {
			name += wantExt
		}
	}
	return name
}

func cleanToolImageDisplayName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || s == "." || s == "/" {
		return ""
	}
	base := filepath.Base(s)
	// Strip Clowder attachment ID prefix ("<attID>__orig.png") if an agent read a topic attachment.
	if idx := strings.Index(base, "__"); idx >= 8 && idx+2 < len(base) {
		base = base[idx+2:]
	}
	return strings.TrimSpace(base)
}

func sanitizeToolImageFileName(name string) string {
	base := filepath.Base(strings.TrimSpace(name))
	if base == "" || base == "." || base == ".." {
		return "image.png"
	}
	var b strings.Builder
	for _, r := range base {
		switch {
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('_')
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	out := strings.TrimSpace(b.String())
	if out == "" || out == "." || out == ".." {
		return "image.png"
	}
	if len(out) > 120 {
		ext := filepath.Ext(out)
		stem := strings.TrimSuffix(out, ext)
		if len(stem) > 100 {
			stem = stem[:100]
		}
		out = stem + ext
	}
	return out
}

func hasExistingToolImage(dir, attID string) bool {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	prefix := attID + "__"
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasPrefix(entry.Name(), prefix) {
			return true
		}
	}
	return false
}

func writeToolImageAtomic(destPath string, data []byte) error {
	dir := filepath.Dir(destPath)
	tmp, err := os.CreateTemp(dir, ".timg-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = procutil.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	if err := procutil.RenameWithRetry(tmpPath, destPath); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	return nil
}

func formatToolImageDisplayPath(resolvedPath, cwd string) string {
	if resolvedPath == "" {
		return ""
	}
	if cwd != "" {
		if rel, err := filepath.Rel(cwd, resolvedPath); err == nil && !strings.HasPrefix(rel, "..") && rel != "." {
			return filepath.ToSlash(rel)
		}
	}
	return resolvedPath
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
