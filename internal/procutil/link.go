package procutil

import (
	"io/fs"
	"os"
	"strings"
)

// LinkPath creates a filesystem link at linkPath pointing to target.
// On non-Windows platforms it uses os.Symlink.
// On Windows it tries os.Symlink first and, when symlink creation fails
// (for example, non-admin accounts without Developer Mode), falls back to:
//   - an NTFS directory junction for local directories (no admin privilege required)
//   - a same-volume hard link for regular files (no admin privilege required)
//
// If none of these succeed (for example cross-volume files or non-NTFS volumes),
// it returns an error so callers can fall back to copying.
func LinkPath(target, linkPath string) error {
	info, err := os.Stat(target)
	if err != nil {
		return err
	}
	if info.IsDir() {
		return LinkDir(target, linkPath)
	}
	return LinkFile(target, linkPath)
}

// LinkDir creates a directory link at linkPath pointing to target.
// On Windows without symlink privileges, local directories fall back to an NTFS
// directory junction, which works for standard unprivileged users.
func LinkDir(target, linkPath string) error {
	return linkDirWithSymlink(target, linkPath, os.Symlink)
}

// LinkFile creates a file link at linkPath pointing to target.
// On Windows without symlink privileges, regular files on the same volume fall
// back to a hard link via os.Link, which works for standard unprivileged users.
func LinkFile(target, linkPath string) error {
	return linkFileWithSymlink(target, linkPath, os.Symlink)
}

// ReadLink reports whether path is a symlink or (on Windows) an NTFS directory
// junction / mount point, returning its normalized target path.
// Unlike raw os.Readlink on Windows, it strips leading `\??\` or `\\?\` prefixes
// for local drive and UNC paths so callers can pass the result directly to SamePath.
func ReadLink(path string) (string, bool) {
	fi, err := os.Lstat(path)
	if err != nil {
		return "", false
	}
	return readLinkFromInfo(path, fi)
}

// IsLink reports whether path is a symlink or (on Windows) an NTFS mount point / junction.
func IsLink(path string) bool {
	_, ok := ReadLink(path)
	return ok
}

// IsLinkInfo reports whether a FileInfo obtained from os.Lstat represents a
// symlink (or on Windows, a symlink/reparse point candidate). When accurate
// differentiation from non-link reparse points (such as cloud placeholders) is
// required, prefer ReadLink or IsLink with the path.
func IsLinkInfo(fi fs.FileInfo) bool {
	if fi == nil {
		return false
	}
	return isLinkFileInfo(fi)
}

// DirEntryIsDir reports whether entry inside parentDir represents a directory
// or (on Windows) an active directory volume mount point (such as a WinFsp/SSHFS
// or mountvol volume root). Regular symlinks and NTFS directory junctions retain
// Go's non-following DirEntry.IsDir semantics and never trigger network probes.
func DirEntryIsDir(parentDir string, entry fs.DirEntry) bool {
	if entry == nil {
		return false
	}
	if entry.IsDir() {
		return true
	}
	return dirEntryIsDirOS(parentDir, entry)
}

// IsWindowsSymlinkPrivilegeErr reports whether err is Windows
// ERROR_PRIVILEGE_NOT_HELD returned when creating a symlink without
// SeCreateSymbolicLinkPrivilege (for example, a standard Windows account
// without Developer Mode). Always returns false on non-Windows platforms.
func IsWindowsSymlinkPrivilegeErr(err error) bool {
	if err == nil {
		return false
	}
	return isWindowsSymlinkPrivilegeErr(err)
}

func normalizeWindowsLinkTarget(target string) string {
	t := strings.TrimSpace(target)
	if t == "" {
		return ""
	}
	for _, uncPrefix := range []string{`\??\UNC\`, `\\?\UNC\`, `\??\Global\UNC\`, `\\?\Global\UNC\`} {
		if len(t) > len(uncPrefix) && strings.EqualFold(t[:len(uncPrefix)], uncPrefix) {
			return `\\` + t[len(uncPrefix):]
		}
	}
	for _, devPrefix := range []string{`\??\Global\`, `\\?\Global\`, `\??\`, `\\?\`} {
		if len(t) > len(devPrefix) && strings.EqualFold(t[:len(devPrefix)], devPrefix) {
			rest := t[len(devPrefix):]
			if len(rest) >= 2 && rest[1] == ':' && isASCIIAlpha(rest[0]) {
				return rest
			}
		}
	}
	return t
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}
