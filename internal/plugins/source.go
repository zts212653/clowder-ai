package plugins

import (
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

func normalizeSource(raw string) (sourceType string, normalized string) {
	s := strings.TrimSpace(raw)
	if s == "" || procutil.IsUNCOrDevicePath(s) {
		return "", ""
	}
	// Existing local path takes precedence.
	if expanded := expandOSPath(s); expanded != "" && !procutil.IsUNCOrDevicePath(expanded) {
		if _, err := os.Stat(expanded); err == nil {
			if abs, err := filepath.Abs(expanded); err == nil {
				return "local", abs
			}
			return "local", expanded
		}
	}
	lower := strings.ToLower(s)
	if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
		if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") || strings.HasSuffix(lower, ".zip") {
			return "archive", s
		}
		return "git", s
	}
	if strings.HasPrefix(lower, "git@") || strings.HasPrefix(lower, "ssh://") {
		return "git", s
	}
	if strings.HasPrefix(lower, "file://") {
		if norm, ok := normalizeLocalFileGitURL(s); ok {
			return "git", norm
		}
		return "", ""
	}
	if strings.HasPrefix(lower, "github.com/") {
		return "git", "https://" + s
	}
	// Shorthand "owner/repo" (no spaces, single slash, not starting with . or /).
	if !strings.HasPrefix(s, ".") && !strings.HasPrefix(s, "/") && !strings.ContainsAny(s, ` \:`) {
		if parts := strings.Split(s, "/"); len(parts) == 2 && parts[0] != "" && parts[1] != "" {
			return "git", "https://github.com/" + s + ".git"
		}
	}
	return "local", expandOSPath(s)
}

// normalizeLocalFileGitURL validates a local file:// URI and rewrites an explicit
// localhost authority (e.g. file://localhost/C:/... or file://LOCALHOST/tmp/...)
// to the hostless form (file:///...), preventing Git for Windows from misreading
// file://localhost/C:/... as a UNC path (//localhost/C:/...).
func normalizeLocalFileGitURL(raw string) (string, bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 7 || !strings.EqualFold(s[:7], "file://") || procutil.IsUNCOrDevicePath(s) {
		return "", false
	}
	u, err := url.Parse(s)
	if err != nil || u == nil || !strings.EqualFold(u.Scheme, "file") || u.User != nil {
		return "", false
	}
	if strings.EqualFold(u.Host, "localhost") {
		if !strings.HasPrefix(u.Path, "/") {
			return "", false
		}
		norm := *u
		norm.Scheme = "file"
		norm.Host = ""
		normalized := norm.String()
		if procutil.IsUNCOrDevicePath(normalized) {
			return "", false
		}
		return normalized, true
	}
	return s, true
}

func resolveUpdateSource(sourceType, rawSource string) (string, error) {
	s := strings.TrimSpace(rawSource)
	if procutil.IsUNCOrDevicePath(s) {
		return "", fmt.Errorf("不支持 UNC、设备或远端 file:// 插件源路径：%s", s)
	}
	if sourceType == "git" && len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		norm, ok := normalizeLocalFileGitURL(s)
		if !ok {
			return "", fmt.Errorf("不支持 UNC、设备或远端 file:// 插件源路径：%s", s)
		}
		return norm, nil
	}
	return s, nil
}
