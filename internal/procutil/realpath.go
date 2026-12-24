package procutil

import (
	"os"
	"strings"
)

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
