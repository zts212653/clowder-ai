//go:build windows

package procutil

import (
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func osPathKey(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if IsUNCOrDevicePath(trimmed) || !isWindowsAbsPath(trimmed) {
		return PathKeyForOS(trimmed, "windows")
	}
	expanded := expandWindowsLongPath(trimmed)
	return PathKeyForOS(expanded, "windows")
}

func canonicalPathOS(trimmed string) string {
	if trimmed == "" || IsUNCOrDevicePath(trimmed) {
		return trimmed
	}
	if !isWindowsAbsPath(trimmed) {
		return cleanWindowsLexicalPath(trimmed)
	}
	if resolved, ok := evalWindowsLongestExisting(trimmed); ok {
		return resolved
	}
	return cleanWindowsLexicalPath(expandWindowsLongPath(trimmed))
}

func canonicalPathKeyOS(trimmed string) string {
	if trimmed == "" {
		return ""
	}
	if IsUNCOrDevicePath(trimmed) || !isWindowsAbsPath(trimmed) {
		return PathKeyForOS(trimmed, "windows")
	}
	return PathKeyForOS(canonicalPathOS(trimmed), "windows")
}

func isWindowsAbsPath(p string) bool {
	return hasWindowsDriveRootPrefix(p)
}

// expandWindowsLongPath resolves Windows 8.3 short path components and on-disk casing
// via GetLongPathName without following symlinks or NTFS directory junctions.
// When the full target does not exist yet, it expands the longest existing ancestor
// and reattaches the remaining lexical tail.
func expandWindowsLongPath(p string) string {
	return expandWindowsLongPathWith(p, getWindowsLongPathName)
}

func expandWindowsLongPathWith(p string, lookup func(string) (string, bool)) string {
	cleaned := cleanWindowsLexicalPath(p)
	if cleaned == "" || IsUNCOrDevicePath(cleaned) || !isWindowsAbsPath(cleaned) {
		return cleaned
	}
	if long, ok := lookup(cleaned); ok {
		return cleanWindowsLexicalPath(long)
	}
	var tail []string
	cur := cleaned
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cleaned
		}
		tail = append(tail, filepath.Base(cur))
		if long, ok := lookup(parent); ok {
			out := long
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return cleanWindowsLexicalPath(out)
		}
		cur = parent
	}
}

func getWindowsLongPathName(p string) (string, bool) {
	src, err := windows.UTF16PtrFromString(p)
	if err != nil {
		return "", false
	}
	buf := make([]uint16, len(p)+128)
	for {
		n, err := windows.GetLongPathName(src, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 {
			return "", false
		}
		if n < uint32(len(buf)) {
			return windows.UTF16ToString(buf[:n]), true
		}
		buf = make([]uint16, n+1)
	}
}

// evalWindowsLongestExisting resolves p through EvalPath (following 8.3 short names,
// trailing dots/spaces, symlinks, and NTFS junctions). If p does not exist yet, it
// resolves the longest existing ancestor and appends the cleaned remaining tail.
func evalWindowsLongestExisting(p string) (string, bool) {
	if resolved, err := EvalPath(p); err == nil {
		if IsUNCOrDevicePath(resolved) {
			return resolved, true
		}
		return cleanWindowsLexicalPath(resolved), true
	}
	cleaned := cleanWindowsLexicalPath(p)
	if cleaned == "" || IsUNCOrDevicePath(cleaned) || !isWindowsAbsPath(cleaned) {
		return "", false
	}
	var tail []string
	cur := cleaned
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", false
		}
		tail = append(tail, filepath.Base(cur))
		if resolved, err := EvalPath(parent); err == nil {
			if IsUNCOrDevicePath(resolved) {
				out := resolved
				for i := len(tail) - 1; i >= 0; i-- {
					out = filepath.Join(out, tail[i])
				}
				return out, true
			}
			out := resolved
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return cleanWindowsLexicalPath(out), true
		}
		cur = parent
	}
}
