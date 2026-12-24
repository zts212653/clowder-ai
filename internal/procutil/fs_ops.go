package procutil

import (
	"hash/fnv"
	"os"
	"path/filepath"
	"sync"
)

// atomicWriteStripes serializes same-path in-process atomic writes via a fixed
// lock stripe table (zero allocation, zero map growth) so concurrent writers on
// Windows never stampede MoveFileExW into ACCESS_DENIED / SHARING_VIOLATION.
var atomicWriteStripes [64]sync.Mutex

func lockAtomicWritePath(path string) func() {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	h := fnv.New32a()
	_, _ = h.Write([]byte(PathKey(abs)))
	mu := &atomicWriteStripes[h.Sum32()%uint32(len(atomicWriteStripes))]
	mu.Lock()
	return mu.Unlock
}

// Remove removes the named file or empty directory.
// On Windows it clears read-only attributes on regular files when access is denied
// and retries transient sharing/access/lock violations caused by antivirus scanners,
// indexers, or brief concurrent readers.
func Remove(path string) error {
	return removeOS(path)
}

// RemoveAll removes path and any children it contains.
// If path itself is a symlink or Windows NTFS directory junction, it detaches only
// the link without touching the target directory. On Windows it also clears read-only
// bits (e.g. .git/objects/*) and retries transient sharing/pending-delete errors.
func RemoveAll(path string) error {
	if IsLink(path) {
		err := Remove(path)
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	return removeAllOS(path)
}

// WriteFileAtomic writes data to a unique temporary file in path's parent directory
// and atomically replaces path via RenameWithRetry. Using a unique temp file avoids
// Windows SHARING_VIOLATION collisions when concurrent writers update the same file.
func WriteFileAtomic(path string, data []byte, perm os.FileMode) error {
	unlock := lockAtomicWritePath(path)
	defer unlock()
	if perm == 0 {
		perm = 0o644
	}
	dirPerm := os.FileMode(0o755)
	if perm&0o077 == 0 {
		dirPerm = 0o700
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, dirPerm); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".clowder-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		_ = Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = Remove(tmpPath)
		return err
	}
	if err := RenameWithRetry(tmpPath, path); err != nil {
		_ = Remove(tmpPath)
		return err
	}
	return nil
}
