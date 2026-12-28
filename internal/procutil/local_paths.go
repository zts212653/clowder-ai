package procutil

import (
	"os"
	"path/filepath"
	"strings"
)

// LocalPathInfo describes a verified, normalized local file or directory path.
type LocalPathInfo struct {
	Path  string
	Name  string
	IsDir bool
	Size  int64
}

// InspectLocalPaths cleans, rejects NUL/UNC/device paths, deduplicates case-insensitively
// (per PathKey), stats up to maxItems existing local filesystem paths, and returns metadata.
func InspectLocalPaths(rawPaths []string, maxItems int) []LocalPathInfo {
	if maxItems <= 0 {
		return nil
	}
	items := make([]LocalPathInfo, 0, min(len(rawPaths), maxItems))
	seen := make(map[string]bool, len(rawPaths))
	for _, raw := range rawPaths {
		if len(items) >= maxItems {
			break
		}
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsRune(trimmed, 0) || IsUNCOrDevicePath(trimmed) {
			continue
		}
		clean := filepath.Clean(trimmed)
		if IsUNCOrDevicePath(clean) {
			continue
		}
		if abs, err := filepath.Abs(clean); err == nil {
			clean = abs
		}
		if IsUNCOrDevicePath(clean) {
			continue
		}
		key := PathKey(clean)
		if seen[key] {
			continue
		}
		info, err := os.Stat(clean)
		if err != nil {
			continue
		}
		seen[key] = true
		var size int64
		if !info.IsDir() {
			size = info.Size()
		}
		items = append(items, LocalPathInfo{
			Path:  clean,
			Name:  filepath.Base(clean),
			IsDir: info.IsDir(),
			Size:  size,
		})
	}
	return items
}
