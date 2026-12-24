package procutil

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Sentinel errors returned by ValidateLocalDir, ResolveWithinRoot, and ValidateFSSegment.
var (
	ErrPathEmpty        = errors.New("path is required")
	ErrPathUNCOrDevice  = errors.New("UNC, device, and remote file:// paths are not supported")
	ErrPathNotAbs       = errors.New("path must be an absolute path")
	ErrPathIsRoot       = errors.New("filesystem or drive root is not allowed")
	ErrPathNotDir       = errors.New("path is not a directory")
	ErrPathOutsideRoot  = fmt.Errorf("path escapes root directory: %w", os.ErrPermission)
	ErrInvalidSegment   = errors.New("invalid path segment")
	ErrInvalidChar      = errors.New("path segment contains invalid characters")
	ErrTrailingDotSpace = errors.New("path segment cannot end with a dot or space")
	ErrReservedName     = errors.New("path segment is a reserved Windows device name")
)

const windowsInvalidFileNameChars = `<>:"|?*`

// validateLocalDirEvalPath allows unit tests to verify zero disk/EvalPath access on pure-string rejections.
var validateLocalDirEvalPath = EvalPath

// LocalDirOptions configures ValidateLocalDir. The zero value enforces strict validation:
// no home expansion, absolute local paths only, filesystem/drive roots rejected.
type LocalDirOptions struct {
	// ExpandHome expands a leading "~", "~/", or "~\" before validating.
	// If HomeDir is non-empty, it is used instead of os.UserHomeDir().
	ExpandHome bool
	HomeDir    string
	// AllowRelative resolves non-UNC relative paths via filepath.Abs.
	AllowRelative bool
	// AllowRoot permits filesystem or Windows drive roots ("/", "C:\").
	AllowRoot bool
	// Stat optionally overrides os.Stat (useful in tests verifying zero disk access on rejection).
	Stat func(string) (os.FileInfo, error)
}

// LocalDirResult holds the validated and normalized directory identity returned by ValidateLocalDir.
type LocalDirResult struct {
	// Path is the canonical display/storage path: on Windows it resolves junctions,
	// symlinks, 8.3 short names, casing, and Win32 trailing dots/spaces; on POSIX it
	// preserves user-facing symlinks while cleaning redundant separators.
	Path string
	// RealPath is the physical on-disk path returned by EvalPath.
	RealPath string
	// Key is the canonical comparison key suitable for cross-platform deduplication.
	Key string
}

// ValidateLocalDir validates a local directory path in a strict security order:
//  1. Pure-string checks (zero disk access): rejects empty paths, NUL bytes,
//     UNC/device/remote file:// paths (before and after optional ~ expansion),
//     relative paths (unless AllowRelative), and filesystem/drive roots (unless AllowRoot).
//  2. EvalPath resolution: resolves symlinks, Windows NTFS directory junctions,
//     Win32 8.3 short names, and trailing dots/spaces, then re-checks UNC/device/root
//     before statting.
//  3. Stat check: verifies the target exists and is a directory.
func ValidateLocalDir(raw string, opts LocalDirOptions) (LocalDirResult, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return LocalDirResult{}, ErrPathEmpty
	}
	if strings.ContainsRune(trimmed, 0) {
		return LocalDirResult{}, fmt.Errorf("%w: path contains NUL byte", ErrInvalidChar)
	}
	if IsUNCOrDevicePath(trimmed) {
		return LocalDirResult{}, ErrPathUNCOrDevice
	}

	p := trimmed
	if opts.ExpandHome && (p == "~" || strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`)) {
		home := strings.TrimSpace(opts.HomeDir)
		if home == "" {
			var err error
			home, err = os.UserHomeDir()
			if err != nil {
				return LocalDirResult{}, fmt.Errorf("%w: home directory unavailable", ErrPathNotAbs)
			}
			home = strings.TrimSpace(home)
		}
		if home == "" {
			return LocalDirResult{}, fmt.Errorf("%w: home directory unavailable", ErrPathNotAbs)
		}
		if IsUNCOrDevicePath(home) {
			return LocalDirResult{}, ErrPathUNCOrDevice
		}
		if p == "~" {
			p = home
		} else {
			p = filepath.Join(home, p[2:])
		}
		if IsUNCOrDevicePath(p) {
			return LocalDirResult{}, ErrPathUNCOrDevice
		}
	}

	if !opts.AllowRelative {
		if !filepath.IsAbs(p) {
			return LocalDirResult{}, ErrPathNotAbs
		}
	} else {
		abs, err := filepath.Abs(p)
		if err != nil {
			return LocalDirResult{}, err
		}
		if IsUNCOrDevicePath(abs) {
			return LocalDirResult{}, ErrPathUNCOrDevice
		}
		p = abs
	}

	clean := filepath.Clean(p)
	if clean == "" || clean == "." || !filepath.IsAbs(clean) {
		return LocalDirResult{}, ErrPathNotAbs
	}
	if IsUNCOrDevicePath(clean) {
		return LocalDirResult{}, ErrPathUNCOrDevice
	}
	if !opts.AllowRoot && (IsFilesystemRoot(clean) || filepath.Dir(clean) == clean) {
		return LocalDirResult{}, ErrPathIsRoot
	}
	if runtime.GOOS == "windows" {
		if err := validateWindowsDirPathSegments(clean); err != nil {
			return LocalDirResult{}, err
		}
	}

	realPath, err := validateLocalDirEvalPath(clean)
	if err != nil {
		return LocalDirResult{}, err
	}
	if IsUNCOrDevicePath(realPath) {
		return LocalDirResult{}, ErrPathUNCOrDevice
	}
	if !opts.AllowRoot && (IsFilesystemRoot(realPath) || filepath.Dir(realPath) == realPath) {
		return LocalDirResult{}, ErrPathIsRoot
	}

	statFn := opts.Stat
	if statFn == nil {
		statFn = os.Stat
	}
	info, err := statFn(realPath)
	if err != nil {
		return LocalDirResult{}, err
	}
	if !info.IsDir() {
		return LocalDirResult{}, ErrPathNotDir
	}

	displayPath := clean
	if runtime.GOOS == "windows" {
		displayPath = cleanWindowsLexicalPath(realPath)
	}
	if displayPath == "" {
		return LocalDirResult{}, ErrPathEmpty
	}
	if IsUNCOrDevicePath(displayPath) {
		return LocalDirResult{}, ErrPathUNCOrDevice
	}
	if !opts.AllowRoot && (IsFilesystemRoot(displayPath) || filepath.Dir(displayPath) == displayPath) {
		return LocalDirResult{}, ErrPathIsRoot
	}

	key := PathKeyForOS(displayPath, runtime.GOOS)
	if key == "" {
		return LocalDirResult{}, ErrPathEmpty
	}
	return LocalDirResult{
		Path:     displayPath,
		RealPath: realPath,
		Key:      key,
	}, nil
}

// ResolveRootOptions configures ResolveWithinRoot.
type ResolveRootOptions struct {
	// AllowRoot permits relPath == "" or "." to resolve to the root directory itself.
	AllowRoot bool
	// RequireExisting requires the resolved target itself to exist on disk.
	RequireExisting bool
	// PreserveLeafSymlink skips EvalPath on the final segment when it is a managed symlink,
	// while still verifying every ancestor directory resolves inside root.
	PreserveLeafSymlink bool
	// AllowOSSegments relaxes Win32-only segment restrictions (':', trailing dot/space,
	// reserved device names) on non-Windows OSes when inspecting pre-existing repository files.
	// On Windows, strict Win32 segment validation is always enforced.
	AllowOSSegments bool
}

// ResolveWithinRoot resolves a relative path safely inside root in a strict security order:
//  1. Pure-string validation (zero disk access): rejects empty/UNC/device root, rejects
//     UNC/device/absolute/drive-prefixed/NUL relPath, and validates every path segment
//     against cross-platform Win32 naming rules (rejecting '..', invalid chars, ':' NTFS ADS,
//     trailing dot/space, and Windows reserved device names).
//  2. Resolves root via EvalPath and walks relPath top-down, calling EvalPath on every
//     existing component (covering symlinks and NTFS directory junctions) and verifying
//     each resolved component remains within realRoot via HasPathPrefix.
//  3. When a non-existent tail is reached (and RequireExisting is false), attaches the
//     pre-validated remaining segments onto the deepest verified real directory and
//     re-checks HasPathPrefix against realRoot.
func ResolveWithinRoot(root, relPath string, opts ...ResolveRootOptions) (string, error) {
	var opt ResolveRootOptions
	if len(opts) > 0 {
		opt = opts[0]
	}

	trimmedRoot := strings.TrimSpace(root)
	if trimmedRoot == "" {
		return "", ErrPathEmpty
	}
	if strings.ContainsRune(trimmedRoot, 0) {
		return "", fmt.Errorf("%w: root contains NUL byte", ErrInvalidChar)
	}
	if IsUNCOrDevicePath(trimmedRoot) {
		return "", ErrPathUNCOrDevice
	}

	if strings.ContainsRune(relPath, 0) {
		return "", fmt.Errorf("%w: path contains NUL byte", ErrInvalidChar)
	}
	if IsUNCOrDevicePath(relPath) {
		return "", ErrPathUNCOrDevice
	}
	strictWin32 := !opt.AllowOSSegments || runtime.GOOS == "windows"
	if strictWin32 {
		if hasAbsoluteOrDrivePrefix(relPath) {
			return "", ErrPathOutsideRoot
		}
	} else {
		if filepath.IsAbs(relPath) || strings.HasPrefix(relPath, "/") {
			return "", ErrPathOutsideRoot
		}
	}

	var segments []string
	if relPath == "" || relPath == "." {
		if !opt.AllowRoot {
			return "", ErrInvalidSegment
		}
	} else {
		var candidate string
		if strictWin32 {
			candidate = strings.TrimRight(relPath, `/\`)
		} else {
			candidate = strings.TrimRight(relPath, "/")
		}
		if candidate == "" {
			return "", ErrInvalidSegment
		}
		if strictWin32 {
			segments = strings.FieldsFunc(candidate, func(r rune) bool { return r == '/' || r == '\\' })
		} else {
			segments = strings.FieldsFunc(candidate, func(r rune) bool { return r == '/' })
		}
		if len(segments) == 0 {
			return "", ErrInvalidSegment
		}
		for _, seg := range segments {
			if strictWin32 {
				if err := ValidateFSSegment(seg); err != nil {
					return "", err
				}
				continue
			}
			if seg == "" || seg == "." || seg == ".." {
				return "", ErrInvalidSegment
			}
			if strings.ContainsRune(seg, 0) || strings.ContainsRune(seg, '/') {
				return "", ErrInvalidChar
			}
		}
	}

	rootAbs, err := filepath.Abs(trimmedRoot)
	if err != nil {
		return "", err
	}
	if IsUNCOrDevicePath(rootAbs) {
		return "", ErrPathUNCOrDevice
	}
	realRoot, err := EvalPath(rootAbs)
	if err != nil {
		return "", err
	}
	if IsUNCOrDevicePath(realRoot) {
		return "", ErrPathUNCOrDevice
	}
	if len(segments) == 0 {
		return realRoot, nil
	}

	cur := realRoot
	for i, seg := range segments {
		isLast := i == len(segments)-1
		next := filepath.Join(cur, seg)
		if isLast && opt.PreserveLeafSymlink {
			if !HasPathPrefix(next, realRoot) || (!opt.AllowRoot && SamePath(next, realRoot)) {
				return "", ErrPathOutsideRoot
			}
			if opt.RequireExisting {
				if _, lerr := os.Lstat(next); lerr != nil {
					return "", lerr
				}
			}
			return next, nil
		}

		linfo, lerr := os.Lstat(next)
		if errors.Is(lerr, os.ErrNotExist) {
			if opt.RequireExisting {
				return "", lerr
			}
			finalPath := filepath.Join(append([]string{cur}, segments[i:]...)...)
			if !HasPathPrefix(finalPath, realRoot) {
				return "", ErrPathOutsideRoot
			}
			return finalPath, nil
		}
		if lerr != nil {
			return "", lerr
		}

		evalNext, eErr := EvalPath(next)
		if eErr != nil {
			if IsLinkInfo(linfo) {
				if !opt.RequireExisting {
					return "", ErrPathOutsideRoot
				}
				if target, ok := ReadLink(next); ok {
					if IsUNCOrDevicePath(target) {
						return "", ErrPathOutsideRoot
					}
					if !filepath.IsAbs(target) {
						target = filepath.Join(filepath.Dir(next), target)
					}
					if !HasPathPrefix(filepath.Clean(target), realRoot) {
						return "", ErrPathOutsideRoot
					}
				}
			}
			return "", eErr
		}
		if IsUNCOrDevicePath(evalNext) || !HasPathPrefix(evalNext, realRoot) {
			return "", ErrPathOutsideRoot
		}
		if !isLast {
			st, sErr := os.Stat(evalNext)
			if sErr != nil {
				return "", sErr
			}
			if !st.IsDir() {
				return "", ErrPathNotDir
			}
		}
		cur = evalNext
	}

	if !HasPathPrefix(cur, realRoot) || (!opt.AllowRoot && SamePath(cur, realRoot)) {
		return "", ErrPathOutsideRoot
	}
	return cur, nil
}

// validateWindowsDirPathSegments rejects Windows-illegal characters (including NTFS ADS ':')
// and reserved device names in directory path components purely lexically, before EvalPath
// or Stat ever touches the filesystem. Trailing dots/spaces are intentionally allowed here
// because ValidateLocalDir canonicalizes existing Win32 paths via EvalPath.
func validateWindowsDirPathSegments(clean string) error {
	rest := clean
	if vol := filepath.VolumeName(clean); vol != "" {
		rest = clean[len(vol):]
	} else if len(clean) >= 2 && isASCIILetter(clean[0]) && clean[1] == ':' {
		rest = clean[2:]
	}
	for _, seg := range strings.FieldsFunc(rest, func(r rune) bool { return r == '/' || r == '\\' }) {
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		for _, r := range seg {
			if r < 0x20 || unicode.IsControl(r) || strings.ContainsRune(windowsInvalidFileNameChars, r) {
				return ErrInvalidChar
			}
		}
		if IsReservedWindowsDeviceName(seg) {
			return ErrReservedName
		}
	}
	return nil
}

func hasAbsoluteOrDrivePrefix(p string) bool {
	if p == "" {
		return false
	}
	if filepath.IsAbs(p) || strings.HasPrefix(p, "/") || strings.HasPrefix(p, `\`) {
		return true
	}
	return len(p) >= 2 && isASCIILetter(p[0]) && p[1] == ':'
}

func isInvalidCrossPlatformFileNameRune(r rune) bool {
	return r == '/' || r == '\\' || r < 0x20 || unicode.IsControl(r) || strings.ContainsRune(windowsInvalidFileNameChars, r)
}

func isTrimmedEdgeFileNameRune(r rune) bool {
	return r == '.' || unicode.IsSpace(r)
}

// IsReservedWindowsDeviceName reports whether name matches a Windows reserved
// device name (with or without an extension, case-insensitive).
func IsReservedWindowsDeviceName(name string) bool {
	base := name
	if idx := strings.IndexByte(base, '.'); idx >= 0 {
		base = base[:idx]
	}
	base = strings.ToUpper(strings.TrimSpace(base))
	switch base {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	if strings.HasPrefix(base, "COM") || strings.HasPrefix(base, "LPT") {
		rest := base[3:]
		if len(rest) == 1 && rest[0] >= '1' && rest[0] <= '9' {
			return true
		}
		if rest == "¹" || rest == "²" || rest == "³" {
			return true
		}
	}
	return false
}

// ValidateFSSegment validates a single cross-platform filesystem path segment
// using strict Win32 + POSIX naming rules:
//   - non-empty, not "." or ".."
//   - no path separators ('/', '\'), control characters (< 0x20 / C0/C1), or
//     Windows reserved characters (< > : " | ? *), which also blocks NTFS ADS (':')
//   - no trailing dot or whitespace (which Win32 silently strips)
//   - no Windows reserved device names (CON, PRN, AUX, NUL, CONIN$, CONOUT$, COM1-9, LPT1-9)
func ValidateFSSegment(seg string) error {
	if seg == "" || seg == "." || seg == ".." {
		return ErrInvalidSegment
	}
	for _, r := range seg {
		if isInvalidCrossPlatformFileNameRune(r) {
			return ErrInvalidChar
		}
	}
	if lastRune, _ := utf8.DecodeLastRuneInString(seg); isTrimmedEdgeFileNameRune(lastRune) {
		return ErrTrailingDotSpace
	}
	if IsReservedWindowsDeviceName(seg) {
		return ErrReservedName
	}
	if !filepath.IsLocal(seg) {
		return ErrInvalidSegment
	}
	return nil
}

// SanitizeFileName normalizes an untrusted filename into a single cross-platform
// safe filename that satisfies ValidateFSSegment. If cleaning yields an empty or
// invalid name, fallback is returned (defaulting to "file" if fallback is empty or invalid).
func SanitizeFileName(raw, fallback string, maxRunes int) string {
	safeFallback := fallback
	if safeFallback == "" || ValidateFSSegment(safeFallback) != nil {
		safeFallback = "file"
	}
	if maxRunes > 0 && len([]rune(safeFallback)) > maxRunes {
		safeFallback = truncateCrossPlatformFileName(safeFallback, "file", maxRunes)
		if ValidateFSSegment(safeFallback) != nil {
			safeFallback = "file"
		}
	}
	s := strings.TrimSpace(raw)
	s = strings.TrimRight(s, `/\`)
	if idx := strings.LastIndexAny(s, `/\`); idx >= 0 {
		s = s[idx+1:]
	}
	if s == "" {
		return safeFallback
	}

	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch {
		case r == 0 || unicode.IsControl(r):
			continue
		case isInvalidCrossPlatformFileNameRune(r):
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}

	cleaned := strings.TrimFunc(b.String(), isTrimmedEdgeFileNameRune)
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return safeFallback
	}

	cleaned = truncateCrossPlatformFileName(cleaned, safeFallback, maxRunes)
	if IsReservedWindowsDeviceName(cleaned) {
		cleaned = "_" + cleaned
		cleaned = truncateCrossPlatformFileName(cleaned, safeFallback, maxRunes)
	}
	if err := ValidateFSSegment(cleaned); err != nil {
		return safeFallback
	}
	return cleaned
}

func truncateCrossPlatformFileName(cleaned, fallback string, maxRunes int) string {
	if maxRunes <= 0 {
		return cleaned
	}
	runes := []rune(cleaned)
	if len(runes) <= maxRunes {
		return cleaned
	}
	ext := filepath.Ext(cleaned)
	extRunes := []rune(ext)
	if len(extRunes) > 0 && len(extRunes) < 20 && len(extRunes) < maxRunes {
		stem := strings.TrimRightFunc(string(runes[:maxRunes-len(extRunes)]), isTrimmedEdgeFileNameRune)
		if stem == "" {
			stem = "_"
		}
		return stem + ext
	}
	truncated := strings.TrimRightFunc(string(runes[:maxRunes]), isTrimmedEdgeFileNameRune)
	if truncated == "" {
		return fallback
	}
	return truncated
}
