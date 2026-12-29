package procutil

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// ResolveParent resolves symlinks, NTFS directory junctions, and Windows 8.3
// short names in p's parent directory (or the longest existing ancestor when
// intermediate directories do not exist yet), without ever resolving p's final
// path element itself. Relative, UNC, and device paths are returned unchanged.
func ResolveParent(p string) string {
	if !filepath.IsAbs(p) || IsUNCOrDevicePath(p) {
		return p
	}
	p = filepath.Clean(p)
	cur := filepath.Dir(p)
	if cur == p {
		return p
	}
	tail := []string{filepath.Base(p)}
	for {
		if resolved, err := EvalPath(cur); err == nil && !IsUNCOrDevicePath(resolved) {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, resolved)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Join(parts...)
		} else if err == nil || !errors.Is(err, os.ErrNotExist) {
			return p
		}
		// Never skip past an existing path (such as a dangling symlink).
		if _, lerr := os.Lstat(cur); !errors.Is(lerr, os.ErrNotExist) {
			return p
		}
		next := filepath.Dir(cur)
		if next == cur {
			return p
		}
		tail = append(tail, filepath.Base(cur))
		cur = next
	}
}

// EvalPath resolves p to its canonical existing filesystem path, following
// symbolic links and (on Windows) NTFS directory junctions and mount points,
// expanding 8.3 short names, and normalizing Win32 trailing dots/spaces.
//
// Unlike filepath.EvalSymlinks on Windows, EvalPath uses handle-based final
// path resolution so directory junctions (mklink /J) cannot bypass containment
// checks. UNC and device paths are rejected without touching the filesystem to
// avoid blocking SMB/MUP timeouts.
func EvalPath(p string) (string, error) {
	if strings.TrimSpace(p) == "" {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: os.ErrNotExist}
	}
	if IsUNCOrDevicePath(p) {
		return "", &os.PathError{Op: "evalpath", Path: p, Err: os.ErrPermission}
	}
	return evalPathOS(p)
}

// stripWindowsFinalPathPrefix converts standard Win32 extended-length prefixes
// returned by GetFinalPathNameByHandle (\\?\X:\... and \\?\UNC\server\share\...)
// back to regular DOS/UNC paths while leaving non-drive device prefixes such as
// \\?\Volume{...}\... intact.
func stripWindowsFinalPathPrefix(p string) string {
	if len(p) >= 8 && strings.EqualFold(p[:8], `\\?\UNC\`) {
		return `\\` + p[8:]
	}
	if len(p) >= 6 && strings.HasPrefix(p, `\\?\`) && isASCIILetter(p[4]) && p[5] == ':' {
		return p[4:]
	}
	return p
}

const maxWinVolumeResolveDepth = 16

type winVolumeOps struct {
	evalDOS        func(path string) (resolved string, unrecognized bool, err error)
	evalReparseDOS func(path string) (string, error)
	finalPathNT    func(path string) (string, error)
	readLink       func(path string) (string, bool)
}

func isASCIIHex(b byte) bool {
	return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f') || (b >= 'A' && b <= 'F')
}

// isBracedGUID reports whether s is a standard 38-byte "{8-4-4-4-12}" GUID.
func isBracedGUID(s string) bool {
	if len(s) != 38 || s[0] != '{' || s[37] != '}' {
		return false
	}
	for i := 1; i < 37; i++ {
		if i == 9 || i == 14 || i == 19 || i == 24 {
			if s[i] != '-' {
				return false
			}
			continue
		}
		if !isASCIIHex(s[i]) {
			return false
		}
	}
	return true
}

func hasNTPrefixBoundary(p, prefix string) bool {
	if len(p) < len(prefix) || !strings.EqualFold(p[:len(prefix)], prefix) {
		return false
	}
	return len(p) == len(prefix) || p[len(prefix)] == '\\'
}

// isNTNetworkDevicePath reports whether an NT device path targets a remote/network
// redirector (SMB/MUP/WebDAV) rather than a local or user-mode volume device.
func isNTNetworkDevicePath(p string) bool {
	for _, prefix := range []string{`\Device\Mup`, `\Device\LanmanRedirector`, `\Device\WebDavRedirector`} {
		if hasNTPrefixBoundary(p, prefix) {
			return true
		}
	}
	return false
}

func isSafeLocalNTDevicePath(p string) bool {
	t := strings.TrimRight(p, `\`)
	return len(t) > len(`\Device\`) && strings.EqualFold(t[:len(`\Device\`)], `\Device\`) && !isNTNetworkDevicePath(t)
}

func isWindowsVolumeGUIDPath(p string) bool {
	for _, prefix := range []string{`\\?\Volume`, `\??\Volume`, `\\?\Global\Volume`, `\??\Global\Volume`} {
		end := len(prefix) + 38
		if len(p) >= end && strings.EqualFold(p[:len(prefix)], prefix) && isBracedGUID(p[len(prefix):end]) &&
			(len(p) == end || p[end] == '\\') {
			return true
		}
	}
	return false
}

// isWindowsVolumeMountTarget reports whether a Windows reparse target points to a
// complete volume root (WinFsp \Device\Volume{GUID}\ or mountvol \\?\Volume{GUID}\)
// rather than a DOS directory junction, sub-path, unknown device, or UNC target.
func isWindowsVolumeMountTarget(target string) bool {
	t := strings.TrimRight(target, `\`)
	for _, prefix := range []string{`\Device\Volume`, `\\?\Volume`, `\??\Volume`, `\\?\Global\Volume`, `\??\Global\Volume`} {
		if len(t) == len(prefix)+38 && strings.EqualFold(t[:len(prefix)], prefix) {
			return isBracedGUID(t[len(prefix):])
		}
	}
	return false
}

// trimNTDevicePrefix verifies targetNT stays within mountNT on the same non-network
// NT volume device and returns the exact relative backslash-separated tail without
// trimming Unicode whitespace (e.g. U+3000 / U+00A0) from filenames.
func trimNTDevicePrefix(targetNT, mountNT string) (string, bool) {
	t := strings.TrimRight(targetNT, `\`)
	m := strings.TrimRight(mountNT, `\`)
	if !isSafeLocalNTDevicePath(t) || !isSafeLocalNTDevicePath(m) {
		return "", false
	}
	if strings.EqualFold(t, m) {
		return "", true
	}
	if len(t) <= len(m) || !strings.EqualFold(t[:len(m)], m) || t[len(m)] != '\\' {
		return "", false
	}
	rel := t[len(m)+1:]
	if strings.ContainsRune(rel, '/') || strings.ContainsRune(rel, 0) {
		return "", false
	}
	for _, seg := range strings.Split(rel, `\`) {
		if seg == "" || seg == "." || seg == ".." {
			return "", false
		}
	}
	return rel, true
}

func joinWindowsVolumeTail(base, rel string) string {
	b := strings.TrimRight(base, `\`)
	if len(b) == 2 && isASCIILetter(b[0]) && b[1] == ':' {
		b += `\`
	}
	if rel == "" {
		return b
	}
	if strings.HasSuffix(b, `\`) {
		return b + rel
	}
	return b + `\` + rel
}

func resolveWindowsLinkStep(baseDir, drivePrefix, target string) (string, bool) {
	if strings.TrimSpace(target) == "" || IsUNCOrDevicePath(target) || hasNTPrefixBoundary(target, `\Device`) {
		return "", false
	}
	var next string
	switch {
	case hasWindowsDriveRootPrefix(target):
		next = cleanWindowsLexicalPath(target)
	case strings.HasPrefix(target, `\`) || strings.HasPrefix(target, "/"):
		if len(drivePrefix) < 2 || drivePrefix[1] != ':' || !isASCIILetter(drivePrefix[0]) {
			return "", false
		}
		next = cleanWindowsLexicalPath(drivePrefix[:2] + target)
	default:
		next = cleanWindowsLexicalPath(joinWindowsVolumeTail(baseDir, target))
	}
	if IsUNCOrDevicePath(next) {
		return "", false
	}
	return next, true
}

// resolveWindowsVolumePath anchors an already-opened handle on an unregistered
// Windows volume (such as a WinFsp/SSHFS directory mount point or DefineDosDevice
// drive where GetFinalPathNameByHandle(VOLUME_NAME_DOS) fails with
// ERROR_UNRECOGNIZED_VOLUME) back to its canonical local mount path.
//
// Any intermediate NTFS junction or symlink pointing outside the mount's parent
// directory is expanded recursively so containment checks still observe the real
// target path, and targetNT must stay under the mount anchor's NT device prefix.
func resolveWindowsVolumePath(abs, targetNT string, depth int, ops winVolumeOps) (string, error) {
	if depth > maxWinVolumeResolveDepth || !isSafeLocalNTDevicePath(targetNT) {
		return "", os.ErrPermission
	}
	cleaned := cleanWindowsLexicalPath(abs)
	if !hasWindowsDriveRootPrefix(cleaned) || IsUNCOrDevicePath(cleaned) {
		return "", os.ErrPermission
	}

	driveRoot := strings.ToUpper(cleaned[:2]) + `\`
	var segs []string
	if rest := strings.TrimLeft(cleaned[3:], `\`); rest != "" {
		segs = strings.Split(rest, `\`)
	}

	ancIdx := -1
	var realParent string
	for k := len(segs) - 1; k >= 0; k-- {
		cand := driveRoot
		if k > 0 {
			cand = driveRoot + strings.Join(segs[:k], `\`)
		}
		resolved, unrecognized, err := ops.evalDOS(cand)
		if unrecognized {
			continue
		}
		if err != nil {
			return "", err
		}
		if IsUNCOrDevicePath(resolved) || !hasWindowsDriveRootPrefix(resolved) {
			return "", os.ErrPermission
		}
		ancIdx = k
		realParent = resolved
		break
	}

	anchor := driveRoot
	if ancIdx >= 0 {
		canonMount, err := ops.evalReparseDOS(joinWindowsVolumeTail(realParent, segs[ancIdx]))
		if err != nil {
			return "", err
		}
		if IsUNCOrDevicePath(canonMount) || !hasWindowsDriveRootPrefix(canonMount) {
			return "", os.ErrPermission
		}
		target, isLink := ops.readLink(canonMount)
		if !isLink {
			return "", os.ErrPermission
		}
		if !isWindowsVolumeMountTarget(target) {
			nextBase, ok := resolveWindowsLinkStep(realParent, canonMount, target)
			if !ok {
				return "", os.ErrPermission
			}
			redirected := nextBase
			if tail := segs[ancIdx+1:]; len(tail) > 0 {
				redirected = joinWindowsVolumeTail(nextBase, strings.Join(tail, `\`))
			}
			return resolveWindowsVolumePath(redirected, targetNT, depth+1, ops)
		}
		anchor = canonMount
	}

	mountNT, err := ops.finalPathNT(anchor)
	if err != nil {
		return "", err
	}
	rel, ok := trimNTDevicePrefix(targetNT, mountNT)
	if !ok {
		return "", os.ErrPermission
	}
	return joinWindowsVolumeTail(anchor, rel), nil
}
