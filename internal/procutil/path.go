package procutil

import (
	"net/url"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// IsUNCOrDevicePath reports whether raw looks like a Windows UNC/network path
// (\\server\share, //server/share, /\server/share, \/server\share),
// a Windows device or NT object manager namespace path
// (\\?\..., \\.\..., \??\..., /??/...), or a remote/UNC/malformed file:// URI
// (file://host/..., file:////host/..., file:///\\host\...).
// Local file:// URIs including POSIX paths, localhost, file:///C:/..., and
// two-slash Windows drive URIs (file://C:/...) return false.
// Rejecting remote/UNC/device paths before touching the filesystem prevents
// blocking SMB/MUP timeouts (~21s) and NetNTLMv2 credential leaks on Windows.
func IsUNCOrDevicePath(raw string) bool {
	s := strings.TrimSpace(raw)
	if s == "" {
		return false
	}
	if len(s) >= 7 && strings.EqualFold(s[:7], "file://") {
		_, _, ok := ParseLocalFileURI(s)
		return !ok
	}
	return hasUNCOrDevicePrefix(s)
}

func isASCIILetter(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')
}

// isWindowsDriveHost reports whether h is a bare Windows drive specifier like "C:" or "c:".
func isWindowsDriveHost(h string) bool {
	return len(h) == 2 && isASCIILetter(h[0]) && h[1] == ':'
}

// hasWindowsDriveRootPrefix reports whether s starts with a Windows drive root ("C:/" or "C:\").
func hasWindowsDriveRootPrefix(s string) bool {
	return len(s) >= 3 && isASCIILetter(s[0]) && s[1] == ':' && (s[2] == '/' || s[2] == '\\')
}

func hasUNCOrDevicePrefix(s string) bool {
	if len(s) >= 2 && (s[0] == '\\' || s[0] == '/') && (s[1] == '\\' || s[1] == '/') {
		return true
	}
	// NT object manager namespace prefix: \??\..., /??/..., \??/..., /??\..., or bare \?? / /??
	if len(s) >= 3 && (s[0] == '\\' || s[0] == '/') && s[1] == '?' && s[2] == '?' &&
		(len(s) == 3 || s[3] == '\\' || s[3] == '/') {
		return true
	}
	return false
}

// ParseLocalFileURI parses a local file:// URI into a decoded local filesystem path
// and optional URL fragment (without '#').
//
// Supported local forms:
//   - file:///Users/alice/file.md
//   - file://localhost/Users/alice/file.md
//   - file:///C:/Users/alice/file.md
//   - file://localhost/C:/Users/alice/file.md
//   - file://C:/Users/alice/file.md (and lowercase drive letters)
//
// Remote hosts, UNC/device namespaces, userinfo authorities, malformed URIs,
// and empty paths are rejected (ok == false).
func ParseLocalFileURI(raw string) (localPath string, fragment string, ok bool) {
	s := strings.TrimSpace(raw)
	if len(s) < 7 || !strings.EqualFold(s[:7], "file://") || strings.ContainsRune(s, 0) {
		return "", "", false
	}
	after := s[7:]
	if hasUNCOrDevicePrefix(after) {
		return "", "", false
	}
	trimmedLeft := strings.TrimLeft(after, "/")
	if strings.HasPrefix(trimmedLeft, `\`) || hasUNCOrDevicePrefix(trimmedLeft) {
		return "", "", false
	}
	u, err := url.Parse(s)
	if err != nil || !strings.EqualFold(u.Scheme, "file") || u.User != nil {
		return "", "", false
	}
	if u.Host != "" && len(after) >= len(u.Host) && strings.EqualFold(after[:len(u.Host)], u.Host) {
		afterHost := after[len(u.Host):]
		if hasUNCOrDevicePrefix(afterHost) {
			return "", "", false
		}
		trimmedAfterHost := strings.TrimLeft(afterHost, "/")
		if strings.HasPrefix(trimmedAfterHost, `\`) || hasUNCOrDevicePrefix(trimmedAfterHost) {
			return "", "", false
		}
	}
	if hasUNCOrDevicePrefix(u.Path) {
		return "", "", false
	}
	trimmedPath := strings.TrimLeft(u.Path, "/")
	if strings.HasPrefix(trimmedPath, `\`) || hasUNCOrDevicePrefix(trimmedPath) {
		return "", "", false
	}

	var p string
	switch {
	case u.Host == "" || strings.EqualFold(u.Host, "localhost"):
		if u.Path == "" {
			return "", "", false
		}
		p = u.Path
		if len(p) >= 4 && p[0] == '/' && hasWindowsDriveRootPrefix(p[1:]) {
			p = p[1:]
		}
	case isWindowsDriveHost(u.Host):
		if !strings.HasPrefix(u.Path, "/") {
			return "", "", false
		}
		p = u.Host + u.Path
	default:
		return "", "", false
	}

	if p == "" || hasUNCOrDevicePrefix(p) {
		return "", "", false
	}
	return p, u.Fragment, true
}

// PathKey returns a normalized comparison key for an OS file path.
// On Windows it expands 8.3 short path segments (via GetLongPathName on the
// longest existing ancestor without traversing symlinks or junctions), trims
// Win32 trailing dots/spaces per path segment, normalizes separators to '\',
// and folds case.
func PathKey(p string) string {
	return osPathKey(p)
}

// CanonicalPath returns a normalized display/storage path for p.
// On Windows, absolute local paths resolve symlinks, NTFS directory junctions,
// 8.3 short names, Win32 trailing dots/spaces, and on-disk casing (falling back
// to the longest existing ancestor when the leaf does not exist yet). UNC and
// device paths are returned without touching the filesystem.
// On non-Windows platforms, CanonicalPath cleans the path without rewriting
// user-facing symlinks.
func CanonicalPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	return canonicalPathOS(trimmed)
}

// CanonicalPathKey returns a normalized comparison key derived from CanonicalPath.
// On Windows it collapses 8.3 short names, trailing dots/spaces, case/slash
// variants, symlinks, and NTFS directory junctions onto the same key.
func CanonicalPathKey(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	return canonicalPathKeyOS(trimmed)
}

// PathKeyForOS returns a pure lexical comparison key for an OS file path using
// the path-comparison rules of goos ("windows" folds case, normalizes separators
// to '\', and trims Win32 trailing dots/spaces per segment; other OSes preserve
// case and segment punctuation).
func PathKeyForOS(p, goos string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if goos == "windows" {
		return strings.ToLower(cleanWindowsLexicalPath(trimmed))
	}
	return filepath.Clean(trimmed)
}

// trimWin32PathSegment applies Win32 path component normalization: trailing ASCII
// dots and spaces are stripped from ordinary components while preserving "." and "..".
func trimWin32PathSegment(seg string) string {
	if seg == "" || seg == "." || seg == ".." {
		return seg
	}
	return strings.TrimRight(seg, ". ")
}

func cleanWindowsRelativeRest(rest string) string {
	parts := strings.Split(rest, "/")
	cleanedParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		t := trimWin32PathSegment(seg)
		if t == "" {
			continue
		}
		cleanedParts = append(cleanedParts, t)
	}
	if len(cleanedParts) == 0 {
		return "."
	}
	return path.Clean(strings.Join(cleanedParts, "/"))
}

func cleanWindowsRootedRest(rest string) string {
	parts := strings.Split(rest, "/")
	cleanedParts := make([]string, 0, len(parts))
	for _, seg := range parts {
		t := trimWin32PathSegment(seg)
		if t == "" {
			continue
		}
		cleanedParts = append(cleanedParts, t)
	}
	if len(cleanedParts) == 0 {
		return "/"
	}
	return path.Clean("/" + strings.Join(cleanedParts, "/"))
}

// cleanWindowsLexicalPath applies pure lexical Windows normalization: converts
// '/' to '\', trims Win32 trailing dots and spaces per segment, cleans redundant
// "." and ".." segments, and preserves drive roots ("C:\") and UNC prefixes ("\\").
func cleanWindowsLexicalPath(trimmed string) string {
	if trimmed == "" {
		return ""
	}
	normalized := strings.ReplaceAll(trimmed, `\`, "/")
	switch {
	case hasWindowsDriveRootPrefix(normalized):
		drive := normalized[:2]
		rest := cleanWindowsRootedRest(normalized[2:])
		return drive + strings.ReplaceAll(rest, "/", `\`)
	case len(normalized) >= 2 && isASCIILetter(normalized[0]) && normalized[1] == ':':
		drive := normalized[:2]
		rest := normalized[2:]
		if rest == "" {
			return drive
		}
		cleaned := cleanWindowsRelativeRest(rest)
		if cleaned == "." {
			return drive
		}
		return drive + strings.ReplaceAll(cleaned, "/", `\`)
	case strings.HasPrefix(normalized, "//"):
		// Preserve UNC / device prefix slashes while trimming ordinary segments.
		body := strings.TrimLeft(normalized, "/")
		if body == "" {
			return `\\`
		}
		parts := strings.Split(body, "/")
		cleanedParts := make([]string, 0, len(parts))
		for i, seg := range parts {
			if i == 0 && (seg == "?" || seg == ".") {
				cleanedParts = append(cleanedParts, seg)
				continue
			}
			t := trimWin32PathSegment(seg)
			if t == "" {
				continue
			}
			cleanedParts = append(cleanedParts, t)
		}
		if len(cleanedParts) == 0 {
			return `\\`
		}
		return `\\` + strings.Join(cleanedParts, `\`)
	case strings.HasPrefix(normalized, "/"):
		return strings.ReplaceAll(cleanWindowsRootedRest(normalized), "/", `\`)
	default:
		return strings.ReplaceAll(cleanWindowsRelativeRest(normalized), "/", `\`)
	}
}

func pathKeyForOS(p, goos string) string {
	return PathKeyForOS(p, goos)
}

// SamePath reports whether two OS file paths refer to the same cleaned path
// (case-insensitively and across 8.3 short names / Win32 trailing dots on Windows,
// without traversing symlinks or junctions).
func SamePath(a, b string) bool {
	ka := osPathKey(a)
	kb := osPathKey(b)
	return ka != "" && ka == kb
}

func samePathForOS(a, b, goos string) bool {
	ka := pathKeyForOS(a, goos)
	kb := pathKeyForOS(b, goos)
	return ka != "" && ka == kb
}

// HasPathPrefix reports whether target equals root or resides strictly beneath root,
// comparing case-insensitively and across 8.3 short names / Win32 trailing dots on Windows.
func HasPathPrefix(target, root string) bool {
	return hasPathPrefixKeys(osPathKey(target), osPathKey(root), runtime.GOOS)
}

func hasPathPrefixForOS(target, root, goos string) bool {
	return hasPathPrefixKeys(pathKeyForOS(target, goos), pathKeyForOS(root, goos), goos)
}

func hasPathPrefixKeys(kt, kr, goos string) bool {
	if kt == "" || kr == "" {
		return false
	}
	if kt == kr {
		return true
	}
	sep := string(filepath.Separator)
	if goos == "windows" {
		sep = `\`
	}
	if strings.HasSuffix(kr, sep) {
		return strings.HasPrefix(kt, kr)
	}
	return strings.HasPrefix(kt, kr+sep)
}

// IsFilesystemRoot reports whether p resolves to a filesystem root (e.g. "/" on POSIX
// or a Windows drive root such as "C:\" or "C:/"). Empty, relative, and UNC/device paths
// return false.
func IsFilesystemRoot(p string) bool {
	return isFilesystemRootForOS(p, runtime.GOOS)
}

func isFilesystemRootForOS(p, goos string) bool {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" || IsUNCOrDevicePath(trimmed) {
		return false
	}
	if goos == "windows" {
		if !hasWindowsDriveRootPrefix(trimmed) {
			return false
		}
		rest := strings.ReplaceAll(trimmed[2:], `\`, "/")
		return cleanWindowsRootedRest(rest) == "/"
	}
	if !strings.HasPrefix(trimmed, "/") {
		return false
	}
	return path.Clean(trimmed) == "/"
}
