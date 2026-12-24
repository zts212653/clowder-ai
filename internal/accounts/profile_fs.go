package accounts

import (
	"bytes"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/meow-club/clowder-ai-air/internal/procutil"
)

// --- Shared filesystem helpers for preserving host config/skills/MCP inside isolated profiles ---

func resolveCanonicalPath(p string) string {
	if strings.TrimSpace(p) == "" {
		return ""
	}
	if abs, err := filepath.Abs(p); err == nil {
		p = abs
	}
	p = filepath.Clean(p)
	if real, err := procutil.EvalPath(p); err == nil {
		return filepath.Clean(real)
	}
	var tail []string
	cur := p
	for {
		parent := filepath.Dir(cur)
		base := filepath.Base(cur)
		if parent == cur {
			break
		}
		tail = append(tail, base)
		if real, err := procutil.EvalPath(parent); err == nil {
			out := real
			for i := len(tail) - 1; i >= 0; i-- {
				out = filepath.Join(out, tail[i])
			}
			return filepath.Clean(out)
		}
		cur = parent
	}
	return p
}

func pathsOverlap(a, b string) bool {
	ra := resolveCanonicalPath(a)
	rb := resolveCanonicalPath(b)
	if ra == "" || rb == "" {
		return false
	}
	return procutil.SamePath(ra, rb) || procutil.HasPathPrefix(ra, rb) || procutil.HasPathPrefix(rb, ra)
}

func ensureSymlinkIfMissing(src, dst string) {
	_ = linkOrCopyIfMissing(src, dst, procutil.LinkPath)
}

func linkOrCopyIfMissing(src, dst string, symlinkFn func(oldname, newname string) error) error {
	return linkOrCopyIfMissingWithMode(src, dst, symlinkFn, true)
}

func linkOrCopyIfMissingWithMode(src, dst string, symlinkFn func(oldname, newname string) error, allowDirCopy bool) error {
	if src == "" || dst == "" {
		return nil
	}
	info, err := os.Stat(src)
	if err != nil {
		return err
	}
	if procutil.SamePath(resolveCanonicalPath(src), resolveCanonicalPath(dst)) {
		return nil
	}
	if info.IsDir() && pathsOverlap(src, dst) {
		if _, err := os.Lstat(dst); err == nil {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return err
		}
		if symlinkFn != nil {
			_ = symlinkFn(src, dst)
		}
		return nil
	}
	if dstInfo, err := os.Lstat(dst); err == nil {
		// Existing symlinks / Windows NTFS junctions pointing to src always reflect live host updates;
		// stale links pointing elsewhere are replaced below.
		if target, isLink := procutil.ReadLink(dst); isLink {
			if target != "" {
				if !filepath.IsAbs(target) {
					target = filepath.Join(filepath.Dir(dst), target)
				}
				if procutil.SamePath(resolveCanonicalPath(target), resolveCanonicalPath(src)) {
					return nil
				}
			}
			_ = procutil.Remove(dst)
		} else {
			// Copy-fallback targets (e.g. Windows without Developer Mode): refresh when host changed.
			if info.IsDir() {
				if !allowDirCopy || !dstInfo.IsDir() {
					return nil
				}
				return copyDirFallback(src, dst)
			}
			if dstInfo.IsDir() {
				return nil
			}
			if fileMatchesSource(src, dst, info, dstInfo) {
				return nil
			}
			return copyFileFallback(src, dst, info.Mode().Perm())
		}
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	if symlinkFn != nil {
		if err := symlinkFn(src, dst); err == nil {
			return nil
		}
	}
	// Fall back to recursive copy when symlinks are unavailable (e.g. Windows
	// without Developer Mode or administrator privileges).
	if info.IsDir() {
		if !allowDirCopy {
			return nil
		}
		return copyDirFallback(src, dst)
	}
	return copyFileFallback(src, dst, info.Mode().Perm())
}

func fileMatchesSource(src, dst string, srcInfo, dstInfo fs.FileInfo) bool {
	if os.SameFile(srcInfo, dstInfo) {
		return true
	}
	if srcInfo.Size() != dstInfo.Size() {
		return false
	}
	return filesEqual(src, dst)
}

func filesEqual(a, b string) bool {
	fa, err := os.Open(a)
	if err != nil {
		return false
	}
	defer fa.Close()
	fb, err := os.Open(b)
	if err != nil {
		return false
	}
	defer fb.Close()
	bufA := make([]byte, 64<<10)
	bufB := make([]byte, 64<<10)
	for {
		na, errA := io.ReadFull(fa, bufA)
		nb, errB := io.ReadFull(fb, bufB)
		if na != nb || !bytes.Equal(bufA[:na], bufB[:nb]) {
			return false
		}
		if (errA == io.EOF || errA == io.ErrUnexpectedEOF) && (errB == io.EOF || errB == io.ErrUnexpectedEOF) {
			return true
		}
		if errA != nil || errB != nil {
			return false
		}
	}
}

func copyFileFallback(src, dst string, perm fs.FileMode) error {
	srcInfo, err := os.Stat(src)
	if err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	if perm == 0 {
		perm = 0o600
	}
	dir := filepath.Dir(dst)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := io.Copy(tmp, in); err != nil {
		_ = tmp.Close()
		_ = procutil.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = procutil.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	_ = os.Chtimes(tmpPath, srcInfo.ModTime(), srcInfo.ModTime())
	if err := procutil.RenameWithRetry(tmpPath, dst); err != nil {
		_ = procutil.Remove(tmpPath)
		return err
	}
	return nil
}

func copyDirFallback(src, dst string) error {
	if pathsOverlap(src, dst) {
		return nil
	}
	if err := os.MkdirAll(dst, 0o700); err != nil {
		return err
	}
	canonDstRoot := resolveCanonicalPath(dst)
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		target := dst
		if rel != "." {
			target = filepath.Join(dst, rel)
		}
		// Never write through an existing symlink or Windows junction inside dst
		// or into a directory that escapes dst.
		if rel != "." {
			if procutil.IsLink(target) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			canonParent := resolveCanonicalPath(filepath.Dir(target))
			if canonDstRoot != "" && !procutil.SamePath(canonParent, canonDstRoot) && !procutil.HasPathPrefix(canonParent, canonDstRoot) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
		}
		if d.IsDir() {
			return os.MkdirAll(target, 0o700)
		}
		if d.Type()&os.ModeSymlink != 0 {
			// Skip nested symlinks pointing outside or resolve regular targets safely.
			resolved, err := os.Stat(p)
			if err != nil || resolved.IsDir() {
				return nil
			}
			if tInfo, err := os.Stat(target); err == nil && !tInfo.IsDir() && fileMatchesSource(p, target, resolved, tInfo) {
				return nil
			}
			return copyFileFallback(p, target, resolved.Mode().Perm())
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		if tInfo, err := os.Stat(target); err == nil && !tInfo.IsDir() && fileMatchesSource(p, target, info, tInfo) {
			return nil
		}
		return copyFileFallback(p, target, info.Mode().Perm())
	})
}

func symlinkHostItems(hostDir, profileDir string, names ...string) {
	symlinkHostItemsWithFn(hostDir, profileDir, procutil.LinkPath, names...)
}

func symlinkHostItemsWithFn(hostDir, profileDir string, symlinkFn func(oldname, newname string) error, names ...string) {
	if hostDir == "" || profileDir == "" || procutil.SamePath(hostDir, profileDir) {
		return
	}
	for _, name := range names {
		_ = linkOrCopyIfMissing(filepath.Join(hostDir, name), filepath.Join(profileDir, name), symlinkFn)
	}
}
